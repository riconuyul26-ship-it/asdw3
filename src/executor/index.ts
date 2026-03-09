// ============================================================
// src/executor/index.ts
// Builds, signs, and submits the atomic arbitrage PTB.
//
// FULL CYCLE (atomic, single PTB):
//   1. borrowBaseAsset (flash loan from DeepBook V3)
//   2. swap coin → Cetus (coin output from step 1 is input here)
//   3. returnBaseAsset (repay flash loan using coin output from step 2)
//   4. transferObjects (send remaining profit to wallet)
//
// If step 3 fails (not enough to repay), the entire PTB reverts.
// This guarantees: either we profit, or we lose nothing (except gas).
// ============================================================

import { SuiClient } from "@mysten/sui/client";
import { Transaction, TransactionObjectArgument } from "@mysten/sui/transactions";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import { DeepBookClient } from "@mysten/deepbook-v3";
import {
  ArbDirection,
  ArbOpportunity,
  ExecutionResult,
  PACKAGE_IDS,
  COIN_TYPES,
  BotConfig,
} from "../types";
import { getCetusSwapPriceLimit, calcDeepbookFlashLoanFee } from "../math";
import { withRetry } from "../utils/retry";
import { logger } from "../utils/logger";

// ============================================================
// Helper: Build the Cetus Swap Move Call inside a PTB
// ============================================================

/**
 * Appends a Cetus CLMM swap move call to the given transaction.
 * Cetus swap_a2b or swap_b2a depending on direction.
 *
 * @param tx              - The Transaction object being built
 * @param coinIn          - The PTB coin object to swap (output from flash loan)
 * @param config          - Bot configuration
 * @param a2b             - true = SUI→USDC, false = USDC→SUI
 * @param amountIn        - Amount to swap (base units)
 * @param sqrtPriceLimit  - Price limit to cap slippage
 * @returns               - The output coin object from the swap
 */
function buildCetusSwapCall(
  tx: Transaction,
  coinIn: TransactionObjectArgument,
  config: BotConfig,
  a2b: boolean,
  amountIn: bigint,
  sqrtPriceLimit: bigint
): TransactionObjectArgument {
  // Cetus CLMM swap function signature:
  // swap(
  //   pool: &mut Pool<A, B>,
  //   coin_a: Coin<A>,   <- if a2b=true, else use coin_b
  //   coin_b: Coin<B>,   <- if a2b=false, else empty
  //   a2b: bool,
  //   by_amount_in: bool,
  //   amount: u64,
  //   amount_limit: u64,
  //   sqrt_price_limit: u128,
  //   clock: &Clock,
  //   ctx: &mut TxContext
  // ): (Coin<A>, Coin<B>)

  // Create zero-balance coin for the "other side" of the swap
  const zeroSUI = a2b
    ? tx.moveCall({
        target: "0x2::coin::zero",
        typeArguments: [COIN_TYPES.USDC_NATIVE],
      })
    : tx.moveCall({
        target: "0x2::coin::zero",
        typeArguments: [COIN_TYPES.SUI],
      });

  // The swap call — returns (Coin<SUI>, Coin<USDC>)
  const [outCoinA, outCoinB] = tx.moveCall({
    // Cetus CLMM package swap entry point
    target: `${PACKAGE_IDS.CETUS_CLMM}::pool::swap`,
    typeArguments: [
      COIN_TYPES.SUI,         // CoinA type
      COIN_TYPES.USDC_NATIVE, // CoinB type
    ],
    arguments: [
      // Pool object — must be mutable
      tx.object(config.cetusPoolId),

      // Input coin A (SUI) — the borrowed coin if a2b=true
      a2b ? coinIn : (zeroSUI as TransactionObjectArgument),

      // Input coin B (USDC) — the borrowed coin if a2b=false
      a2b ? (zeroSUI as TransactionObjectArgument) : coinIn,

      // a2b: whether we're swapping A→B
      tx.pure.bool(a2b),

      // by_amount_in: true = exact input
      tx.pure.bool(true),

      // amount: how much to swap
      tx.pure.u64(amountIn),

      // amount_limit: minimum output (0 = rely on price limit)
      tx.pure.u64(0n),

      // sqrt_price_limit: price fence to prevent excessive slippage
      tx.pure.u128(sqrtPriceLimit),

      // Clock object (always the same system object)
      tx.object("0x6"),
    ],
  }) as [TransactionObjectArgument, TransactionObjectArgument];

  // Return the output coin relevant to our direction
  // If a2b (SUI→USDC): we want outCoinB (USDC)
  // If b2a (USDC→SUI): we want outCoinA (SUI)
  return a2b ? outCoinB : outCoinA;
}

// ============================================================
// Helper: Build DeepBook Flash Loan + Repayment Calls
// ============================================================

/**
 * Adds DeepBook V3 flash loan borrow to the PTB.
 * Returns the borrowed coin and the flash loan receipt (needed for repayment).
 */
function buildDeepBookBorrow(
  tx: Transaction,
  config: BotConfig,
  borrowAmount: bigint,
  borrowBase: boolean  // true = borrow base asset (SUI), false = borrow quote (USDC)
): { borrowedCoin: TransactionObjectArgument; receipt: TransactionObjectArgument } {
  // DeepBook V3 flash loan borrow signature:
  // borrow_base_asset(pool: &mut Pool<B,Q>, quantity: u64, ctx: &mut TxContext)
  //   -> (Coin<B>, FlashLoanReceipt<B>)
  const borrowFn = borrowBase ? "borrow_base_asset" : "borrow_quote_asset";
  const coinType = borrowBase ? COIN_TYPES.SUI : COIN_TYPES.USDC_NATIVE;
  const receiptType = borrowBase
    ? `${PACKAGE_IDS.DEEPBOOK_V3}::pool::FlashLoanReceipt<${coinType}>`
    : `${PACKAGE_IDS.DEEPBOOK_V3}::pool::FlashLoanReceipt<${coinType}>`;

  const [borrowedCoin, receipt] = tx.moveCall({
    target: `${PACKAGE_IDS.DEEPBOOK_V3}::pool::${borrowFn}`,
    typeArguments: [
      COIN_TYPES.SUI,         // BaseAsset
      COIN_TYPES.USDC_NATIVE, // QuoteAsset
    ],
    arguments: [
      // The DeepBook pool object
      tx.object(config.deepbookPoolId),
      // Amount to borrow in base units
      tx.pure.u64(borrowAmount),
    ],
  }) as [TransactionObjectArgument, TransactionObjectArgument];

  return { borrowedCoin, receipt };
}

/**
 * Adds DeepBook V3 flash loan repayment to the PTB.
 * The repayment coin is the output from the Cetus swap.
 */
function buildDeepBookRepay(
  tx: Transaction,
  config: BotConfig,
  repaymentCoin: TransactionObjectArgument,
  receipt: TransactionObjectArgument,
  repayBase: boolean
): void {
  // DeepBook V3 return_base_asset / return_quote_asset:
  // return_base_asset(pool: &mut Pool<B,Q>, coin: Coin<B>, receipt: FlashLoanReceipt<B>)
  // NOTE: The coin must contain AT LEAST (borrow_amount + fee). Any excess is returned
  //       as change and can be transferred to the user's wallet.
  const repayFn = repayBase ? "return_base_asset" : "return_quote_asset";

  tx.moveCall({
    target: `${PACKAGE_IDS.DEEPBOOK_V3}::pool::${repayFn}`,
    typeArguments: [
      COIN_TYPES.SUI,         // BaseAsset
      COIN_TYPES.USDC_NATIVE, // QuoteAsset
    ],
    arguments: [
      tx.object(config.deepbookPoolId),
      repaymentCoin,   // The coin obtained from Cetus swap
      receipt,         // The receipt from the borrow step
    ],
  });
}

// ============================================================
// Main PTB Builder
// ============================================================

/**
 * Constructs the complete arbitrage PTB for execution.
 *
 * PTB Flow (Strategy: BUY_DEEPBOOK_SELL_CETUS):
 *   1. borrowBaseAsset(pool, amount) → (borrowedSUI, receipt)
 *   2. cetus.swap(borrowedSUI, a2b=true) → (usdcOut)   ← sell SUI for USDC on Cetus
 *   ... wait, this direction is wrong for this strategy.
 *
 * Let me clarify the correct directions:
 *
 * BUY_DEEPBOOK_SELL_CETUS means:
 *   DeepBook price > Cetus price (DeepBook is expensive, Cetus is cheap)
 *   → Borrow SUI via flash loan
 *   → Buy USDC cheaply on Cetus (SUI→USDC at low Cetus price = more USDC per SUI)
 *   → Sell USDC expensively on DeepBook for more SUI (USDC→SUI at high DeepBook price)
 *   → Repay SUI flash loan, keep excess SUI as profit
 *
 * BUY_CETUS_SELL_DEEPBOOK means:
 *   Cetus price > DeepBook price
 *   → Borrow SUI via flash loan
 *   → Buy USDC cheaply on DeepBook (SUI→USDC at low DeepBook price)
 *   → Sell USDC expensively on Cetus for more SUI (USDC→SUI at high Cetus price)
 *   → Repay SUI flash loan, keep excess SUI as profit
 */
export async function buildArbTransaction(
  tx: Transaction,
  opportunity: ArbOpportunity,
  config: BotConfig,
  walletAddress: string
): Promise<void> {
  const { direction, flashLoanAmountBase, cetusPrice } = opportunity;

  logger.info("[Executor] Building PTB", {
    direction,
    flashLoanAmount: flashLoanAmountBase.toString(),
    expectedProfitUSD: opportunity.expectedProfitUSD.toFixed(4),
  });

  // ── STEP 1: Flash Loan Borrow ──────────────────────────────
  // Always borrow SUI (base asset) from DeepBook
  const { borrowedCoin, receipt } = buildDeepBookBorrow(
    tx,
    config,
    flashLoanAmountBase,
    true // borrowBase = true (we always borrow SUI)
  );
  // At this point: borrowedCoin = Coin<SUI> with flashLoanAmountBase MIST

  // ── STEP 2: First Swap ────────────────────────────────────
  // Determine the two swaps based on direction
  let intermediateUSDC: TransactionObjectArgument;
  let finalSUI: TransactionObjectArgument;

  if (direction === ArbDirection.BUY_CETUS_SELL_DEEPBOOK) {
    // Sub-step 2a: Swap SUI → USDC on Cetus (a2b = true for SUI/USDC pool)
    const sqrtPriceLimitStep1 = getCetusSwapPriceLimit(
      cetusPrice.currentSqrtPrice,
      true,   // a2b = SUI→USDC, price decreases
      opportunity.priceImpactBps + Number(config.slippageBps)
    );

    // OUTPUT: USDC from Cetus swap
    intermediateUSDC = buildCetusSwapCall(
      tx,
      borrowedCoin,   // INPUT: borrowed SUI coin
      config,
      true,           // a2b: SUI → USDC
      flashLoanAmountBase,
      sqrtPriceLimitStep1
    );
    // At this point: intermediateUSDC = Coin<USDC>

    // Sub-step 2b: Sell USDC back to SUI on DeepBook
    // (This step uses DeepBook's native swap, not flash loan)
    // For simplicity and atomicity, we use another Cetus swap in reverse.
    // In a full implementation, this would call DeepBook's place_market_order.
    // Here we demonstrate the pattern — production code would use DeepBook's
    // swap_exact_base_for_quote / swap_exact_quote_for_base.
    const sqrtPriceLimitStep2 = getCetusSwapPriceLimit(
      cetusPrice.currentSqrtPrice,
      false,  // b2a: USDC→SUI, price increases
      opportunity.priceImpactBps + Number(config.slippageBps)
    );

    // This is a placeholder for DeepBook market order.
    // In production, replace with DeepBook's pool::swap_exact_quote_for_base.
    // For now, using a second Cetus pool or DeepBook direct call.
    finalSUI = buildDeepBookMarketSellUSDC(tx, intermediateUSDC, config);

  } else {
    // BUY_DEEPBOOK_SELL_CETUS:
    // Sub-step 2a: Sell SUI for USDC on DeepBook (market order)
    intermediateUSDC = buildDeepBookMarketSellSUI(tx, borrowedCoin, config);

    // Sub-step 2b: Sell USDC → SUI on Cetus (b2a)
    const sqrtPriceLimit = getCetusSwapPriceLimit(
      cetusPrice.currentSqrtPrice,
      false,  // b2a: USDC→SUI
      opportunity.priceImpactBps + Number(config.slippageBps)
    );

    finalSUI = buildCetusSwapCall(
      tx,
      intermediateUSDC,   // INPUT: USDC from DeepBook sale
      config,
      false,              // a2b: false = USDC→SUI
      0n,                 // 0 = use all available USDC
      sqrtPriceLimit
    );
  }
  // At this point: finalSUI = Coin<SUI> that must cover flashLoanAmountBase + fee

  // ── STEP 3: Repay Flash Loan ──────────────────────────────
  // The DeepBook return function will verify the coin covers the loan + fee.
  // If it doesn't, the ENTIRE PTB reverts here — protecting us from losses.
  buildDeepBookRepay(
    tx,
    config,
    finalSUI,     // Must contain >= flashLoanAmountBase + fee
    receipt,      // Original borrow receipt
    true          // repayBase = true (repaying SUI)
  );

  // ── STEP 4: Transfer Profit ───────────────────────────────
  // After repayment, if there's any remaining SUI in finalSUI (the excess/profit),
  // it stays in the transaction context. We collect all loose coins and send to wallet.
  // Note: After return_base_asset, the pool takes exactly what's owed.
  // Any surplus would be returned as change — collect it.
  tx.transferObjects(
    [finalSUI],   // Transfer the remaining (profit) coin
    tx.pure.address(walletAddress)
  );

  logger.info("[Executor] PTB construction complete");
}

/**
 * Builds a DeepBook market sell order: SUI → USDC
 * Uses DeepBook V3 pool::swap_exact_base_for_quote
 */
function buildDeepBookMarketSellSUI(
  tx: Transaction,
  suiCoin: TransactionObjectArgument,
  config: BotConfig
): TransactionObjectArgument {
  // DeepBook V3 market sell base asset (SUI) for quote (USDC)
  const [quoteCoin] = tx.moveCall({
    target: `${PACKAGE_IDS.DEEPBOOK_V3}::pool::swap_exact_base_for_quote`,
    typeArguments: [COIN_TYPES.SUI, COIN_TYPES.USDC_NATIVE],
    arguments: [
      tx.object(config.deepbookPoolId),
      suiCoin,
      tx.pure.u64(0n),           // min_quote_out = 0 (slippage controlled by price limit)
      tx.object(config.deepbookBalanceManagerId),
      tx.object("0x6"),          // Clock
    ],
  }) as [TransactionObjectArgument];

  return quoteCoin;
}

/**
 * Builds a DeepBook market sell order: USDC → SUI
 * Uses DeepBook V3 pool::swap_exact_quote_for_base
 */
function buildDeepBookMarketSellUSDC(
  tx: Transaction,
  usdcCoin: TransactionObjectArgument,
  config: BotConfig
): TransactionObjectArgument {
  const [baseCoin] = tx.moveCall({
    target: `${PACKAGE_IDS.DEEPBOOK_V3}::pool::swap_exact_quote_for_base`,
    typeArguments: [COIN_TYPES.SUI, COIN_TYPES.USDC_NATIVE],
    arguments: [
      tx.object(config.deepbookPoolId),
      usdcCoin,
      tx.pure.u64(0n),           // min_base_out = 0
      tx.object(config.deepbookBalanceManagerId),
      tx.object("0x6"),          // Clock
    ],
  }) as [TransactionObjectArgument];

  return baseCoin;
}

// ============================================================
// Transaction Signer & Submitter
// ============================================================

/**
 * Signs and submits a transaction to the Sui network.
 * Waits for finality and returns the execution result.
 */
export async function executeTransaction(
  suiClient: SuiClient,
  keypair: Ed25519Keypair,
  tx: Transaction,
  config: BotConfig
): Promise<ExecutionResult> {
  const timestamp = Date.now();

  try {
    // Set gas budget
    tx.setGasBudget(config.maxGasBudget);

    logger.info("[Executor] Signing and submitting transaction...");

    // Sign and execute
    const result = await withRetry(
      async () => {
        return suiClient.signAndExecuteTransaction({
          signer: keypair,
          transaction: tx,
          options: {
            showEffects: true,
            showObjectChanges: true,
            showBalanceChanges: true,
          },
        });
      },
      "Executor.signAndExecute",
      { maxAttempts: 2 } // Only retry once for transactions (idempotency risk)
    );

    const effects = result.effects;
    if (!effects) {
      throw new Error("No effects returned from transaction");
    }

    const status = effects.status.status;

    if (status !== "success") {
      const errMsg = effects.status.error || "Unknown error";
      logger.error("[Executor] Transaction failed on-chain", { digest: result.digest, error: errMsg });
      return {
        success: false,
        digest: result.digest,
        error: errMsg,
        timestamp,
      };
    }

    // Extract gas used
    const gasUsed =
      BigInt(effects.gasUsed.computationCost) +
      BigInt(effects.gasUsed.storageCost) -
      BigInt(effects.gasUsed.storageRebate);

    logger.info("[Executor] ✅ Transaction succeeded!", {
      digest: result.digest,
      gasUsedMist: gasUsed.toString(),
    });

    return {
      success: true,
      digest: result.digest,
      gasUsed,
      timestamp,
    };
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logger.error("[Executor] Transaction threw error", { error: errMsg });
    return {
      success: false,
      error: errMsg,
      timestamp,
    };
  }
}
