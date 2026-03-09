// ============================================================
// src/index.ts
// Main entry point for the Sui Arbitrage Bot.
// Initializes all clients, starts the scan loop, and handles
// graceful shutdown.
// ============================================================

import { SuiClient, getFullnodeUrl } from "@mysten/sui/client";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { Transaction } from "@mysten/sui/transactions";
import { DeepBookClient } from "@mysten/deepbook-v3";
import { CONFIG, logConfig } from "./config";
import { scanPrices } from "./scanner";
import { calculateArbitrageProfit, meetsMinProfitThreshold, toHumanDecimal } from "./math";
import { buildArbTransaction, executeTransaction } from "./executor";
import { logger } from "./utils/logger";
import { sleep } from "./utils/retry";
import { ArbOpportunity, ExecutionResult } from "./types";

// ============================================================
// Bot State
// ============================================================

interface BotStats {
  totalScans: number;
  opportunitiesFound: number;
  executionsAttempted: number;
  executionsSucceeded: number;
  executionsFailed: number;
  totalProfitSUI: bigint;
  startTime: number;
  lastScanTime: number;
}

const stats: BotStats = {
  totalScans: 0,
  opportunitiesFound: 0,
  executionsAttempted: 0,
  executionsSucceeded: 0,
  executionsFailed: 0,
  totalProfitSUI: 0n,
  startTime: Date.now(),
  lastScanTime: 0,
};

let isRunning = false;
let isExecuting = false; // Prevents concurrent executions

// ============================================================
// Initialization
// ============================================================

async function initializeClients(): Promise<{
  suiClient: SuiClient;
  deepbookClient: DeepBookClient;
  keypair: Ed25519Keypair;
  walletAddress: string;
}> {
  logger.info("[Init] Initializing clients...");

  // Initialize Sui RPC client
  const suiClient = new SuiClient({ url: CONFIG.rpcUrl });

  // Initialize keypair from private key (hex string)
  let keypair: Ed25519Keypair;
  try {
    // Support both raw hex and Bech32 private key formats
    if (CONFIG.privateKey.startsWith("suiprivkey")) {
      keypair = Ed25519Keypair.fromSecretKey(CONFIG.privateKey);
    } else {
      const secretKeyBytes = Buffer.from(CONFIG.privateKey, "hex");
      keypair = Ed25519Keypair.fromSecretKey(secretKeyBytes);
    }
  } catch (err) {
    throw new Error(`[Init] Failed to parse private key: ${err}`);
  }

  const walletAddress = keypair.getPublicKey().toSuiAddress();
  logger.info(`[Init] Wallet address: ${walletAddress}`);

  // Check SUI balance
  const balanceResult = await suiClient.getBalance({
    owner: walletAddress,
    coinType: "0x2::sui::SUI",
  });
  const suiBalanceMist = BigInt(balanceResult.totalBalance);
  const suiBalanceHuman = toHumanDecimal(suiBalanceMist, 9).toFixed(4);
  logger.info(`[Init] Wallet SUI balance: ${suiBalanceHuman} SUI`);

  if (suiBalanceMist < CONFIG.maxGasBudget * 5n) {
    logger.warn("[Init] ⚠️  Low SUI balance for gas! Consider topping up.");
  }

  // Initialize DeepBook V3 client
  const deepbookClient = new DeepBookClient({
    client: suiClient,
    address: walletAddress,
    env: "mainnet",
  });

  logger.info("[Init] ✅ All clients initialized successfully");

  return { suiClient, deepbookClient, keypair, walletAddress };
}

// ============================================================
// Core Scan & Execute Loop
// ============================================================

async function scanAndExecute(
  suiClient: SuiClient,
  deepbookClient: DeepBookClient,
  keypair: Ed25519Keypair,
  walletAddress: string
): Promise<void> {
  stats.totalScans++;
  stats.lastScanTime = Date.now();

  try {
    // ── SCAN: Fetch prices from both DEXes ─────────────────
    const scanResult = await scanPrices(
      deepbookClient,
      suiClient,
      CONFIG.deepbookPoolId,
      CONFIG.cetusPoolId
    );

    logger.debug(`[Main] Scan #${stats.totalScans} | Spread: ${scanResult.spreadBps.toFixed(2)} bps`);

    // Quick pre-filter: if spread is too small, skip full calculation
    // Minimum viable spread ≈ DeepBook fee (5bps) + Cetus fee (~25bps) + buffer
    const MIN_SPREAD_BPS = 40;
    if (scanResult.spreadBps < MIN_SPREAD_BPS) {
      return; // Not worth calculating — no opportunity
    }

    // ── CALCULATE: Full profitability analysis ─────────────
    const cetusFeeRateBps = BigInt(Math.round(scanResult.cetus.feeRate * 10_000));

    // Estimate gas cost (use a conservative fixed estimate; can be improved with dry-run)
    const estimatedGasMist = 5_000_000n; // ~0.005 SUI

    const opportunity = calculateArbitrageProfit(
      CONFIG.flashLoanAmountMist,
      scanResult.deepbook,
      scanResult.cetus,
      cetusFeeRateBps,
      BigInt(CONFIG.slippageBps),
      estimatedGasMist
    );

    if (!meetsMinProfitThreshold(opportunity, CONFIG.minProfitUsd)) {
      logger.debug("[Main] Opportunity below min profit threshold", {
        profitUSD: opportunity.expectedProfitUSD.toFixed(4),
        minUSD: CONFIG.minProfitUsd,
      });
      return;
    }

    stats.opportunitiesFound++;
    logger.info("🎯 [Main] ARBITRAGE OPPORTUNITY FOUND!", {
      direction: opportunity.direction,
      profitUSD: `$${opportunity.expectedProfitUSD.toFixed(4)}`,
      profitSUI: toHumanDecimal(opportunity.expectedProfitBase, 9).toFixed(6),
      flashLoanSUI: toHumanDecimal(opportunity.flashLoanAmountBase, 9).toFixed(2),
      spreadBps: scanResult.spreadBps.toFixed(2),
      priceImpactBps: opportunity.priceImpactBps.toFixed(0),
    });

    // ── EXECUTE: Build and submit the PTB ─────────────────
    if (isExecuting) {
      logger.warn("[Main] Skipping execution — previous transaction still pending");
      return;
    }

    isExecuting = true;
    stats.executionsAttempted++;

    try {
      const result = await executeArbitrage(
        suiClient,
        keypair,
        walletAddress,
        opportunity
      );

      if (result.success) {
        stats.executionsSucceeded++;
        if (opportunity.expectedProfitBase > 0n) {
          stats.totalProfitSUI += opportunity.expectedProfitBase;
        }
        logger.info("💰 [Main] ARBITRAGE EXECUTED SUCCESSFULLY", {
          digest: result.digest,
          gasUsed: result.gasUsed?.toString(),
        });
      } else {
        stats.executionsFailed++;
        logger.error("❌ [Main] Arbitrage execution failed", { error: result.error });
      }
    } finally {
      isExecuting = false;
    }

  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logger.error("[Main] Error in scan-and-execute cycle", { error: errMsg });
  }
}

async function executeArbitrage(
  suiClient: SuiClient,
  keypair: Ed25519Keypair,
  walletAddress: string,
  opportunity: ArbOpportunity
): Promise<ExecutionResult> {
  const tx = new Transaction();
  tx.setSender(walletAddress);

  await buildArbTransaction(tx, opportunity, CONFIG, walletAddress);

  return executeTransaction(suiClient, keypair, tx, CONFIG);
}

// ============================================================
// Stats Reporter
// ============================================================

function printStats(): void {
  const uptimeSeconds = Math.floor((Date.now() - stats.startTime) / 1000);
  const uptimeStr = `${Math.floor(uptimeSeconds / 3600)}h ${Math.floor((uptimeSeconds % 3600) / 60)}m ${uptimeSeconds % 60}s`;

  logger.info("📊 [Stats] Bot Statistics", {
    uptime: uptimeStr,
    totalScans: stats.totalScans,
    opportunitiesFound: stats.opportunitiesFound,
    executionsAttempted: stats.executionsAttempted,
    executionsSucceeded: stats.executionsSucceeded,
    executionsFailed: stats.executionsFailed,
    totalProfitSUI: toHumanDecimal(stats.totalProfitSUI, 9).toFixed(6),
    scansPerMinute: stats.totalScans / Math.max(uptimeSeconds / 60, 1),
  });
}

// ============================================================
// Main Loop
// ============================================================

async function main(): Promise<void> {
  logger.info("🤖 ================================");
  logger.info("🤖  Sui Arbitrage Bot - Starting  ");
  logger.info("🤖 ================================");

  logConfig();

  let suiClient: SuiClient;
  let deepbookClient: DeepBookClient;
  let keypair: Ed25519Keypair;
  let walletAddress: string;

  try {
    const clients = await initializeClients();
    suiClient = clients.suiClient;
    deepbookClient = clients.deepbookClient;
    keypair = clients.keypair;
    walletAddress = clients.walletAddress;
  } catch (err) {
    logger.error("[Main] Fatal initialization error", { error: err });
    process.exit(1);
  }

  isRunning = true;
  logger.info(`[Main] 🚀 Bot started! Scanning every ${CONFIG.scanIntervalMs}ms`);

  // Stats reporter every 5 minutes
  const statsInterval = setInterval(printStats, 5 * 60 * 1000);

  // Graceful shutdown handler
  const shutdown = async (signal: string) => {
    logger.info(`[Main] Received ${signal}, shutting down gracefully...`);
    isRunning = false;
    clearInterval(statsInterval);
    printStats(); // Final stats
    logger.info("[Main] Bot stopped.");
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("uncaughtException", (err) => {
    logger.error("[Main] Uncaught exception", { error: err.message, stack: err.stack });
    // Don't exit — let PM2 handle restarts if needed
  });
  process.on("unhandledRejection", (reason) => {
    logger.error("[Main] Unhandled promise rejection", { reason: String(reason) });
  });

  // ── Main Loop ──────────────────────────────────────────────
  while (isRunning) {
    const cycleStart = Date.now();

    await scanAndExecute(suiClient, deepbookClient, keypair, walletAddress);

    // Wait for the remainder of the scan interval
    const elapsed = Date.now() - cycleStart;
    const waitTime = Math.max(0, CONFIG.scanIntervalMs - elapsed);

    if (waitTime > 0) {
      await sleep(waitTime);
    }
  }
}

// Start the bot
main().catch((err) => {
  console.error("Fatal error in main:", err);
  process.exit(1);
});
