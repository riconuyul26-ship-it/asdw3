// ============================================================
// src/config/index.ts
// Loads and validates all environment variables at startup.
// Fails fast if any required variable is missing.
// ============================================================

import dotenv from "dotenv";
import { BotConfig } from "../types";

dotenv.config();

function requireEnv(key: string): string {
  const val = process.env[key];
  if (!val || val.trim() === "") {
    throw new Error(`[Config] Missing required environment variable: ${key}`);
  }
  return val.trim();
}

function optionalEnv(key: string, defaultVal: string): string {
  return process.env[key]?.trim() || defaultVal;
}

function requireBigIntEnv(key: string): bigint {
  const val = requireEnv(key);
  try {
    return BigInt(val);
  } catch {
    throw new Error(`[Config] Environment variable ${key}="${val}" is not a valid BigInt`);
  }
}

function requireNumberEnv(key: string): number {
  const val = requireEnv(key);
  const num = parseFloat(val);
  if (isNaN(num)) {
    throw new Error(`[Config] Environment variable ${key}="${val}" is not a valid number`);
  }
  return num;
}

// Load and export the validated config singleton
export const CONFIG: BotConfig = {
  rpcUrl:                    optionalEnv("SUI_RPC_URL", "https://fullnode.mainnet.sui.io:443"),
  wsUrl:                     optionalEnv("SUI_WEBSOCKET_URL", "wss://fullnode.mainnet.sui.io:443"),
  privateKey:                requireEnv("PRIVATE_KEY"),
  deepbookPoolId:            requireEnv("DEEPBOOK_POOL_ID"),
  deepbookBalanceManagerId:  requireEnv("DEEPBOOK_BALANCE_MANAGER_ID"),
  cetusPoolId:               requireEnv("CETUS_POOL_ID"),
  cetusGlobalConfigId:       requireEnv("CETUS_GLOBAL_CONFIG_ID"),
  cetusPartnerObjectId:      optionalEnv("CETUS_PARTNER_OBJECT_ID", "0x0000000000000000000000000000000000000000000000000000000000000000"),
  minProfitUsd:              requireNumberEnv("MIN_PROFIT_USD"),
  slippageBps:               requireNumberEnv("SLIPPAGE_BPS"),
  flashLoanAmountMist:       requireBigIntEnv("FLASH_LOAN_AMOUNT_MIST"),
  scanIntervalMs:            parseInt(optionalEnv("SCAN_INTERVAL_MS", "3000"), 10),
  maxGasBudget:              requireBigIntEnv("MAX_GAS_BUDGET"),
};

// Log config at startup (redacting private key)
export function logConfig(): void {
  const redacted = { ...CONFIG, privateKey: "***REDACTED***" };
  console.log("[Config] Loaded configuration:", JSON.stringify(redacted, (_, v) =>
    typeof v === "bigint" ? v.toString() : v, 2
  ));
}
