// ============================================================
// src/types/index.ts
// Central type definitions for the entire bot
// ============================================================

import { TransactionObjectArgument } from "@mysten/sui/transactions";

// --- Coin Metadata ---
export interface CoinMeta {
  type: string;       // Full coin type string e.g. "0x2::sui::SUI"
  decimals: number;   // e.g. 9 for SUI, 6 for USDC
  symbol: string;     // e.g. "SUI"
}

// --- Price Data ---
export interface DeepBookPrice {
  poolId: string;
  bestBidPrice: bigint;   // In quote asset base units (e.g., USDC micro-units)
  bestAskPrice: bigint;
  midPrice: bigint;
  timestamp: number;
  bidDepth: bigint;       // Available liquidity at best bid
  askDepth: bigint;
}

export interface CetusPrice {
  poolId: string;
  currentSqrtPrice: bigint;    // sqrtPriceX64 format from Cetus CLMM
  currentPrice: number;        // Human-readable price
  liquidity: bigint;
  feeRate: number;             // e.g. 0.0025 for 0.25%
  tickSpacing: number;
  timestamp: number;
}

// --- Arbitrage Opportunity ---
export interface ArbOpportunity {
  direction: ArbDirection;
  flashLoanAmountBase: bigint;       // Amount to borrow (in base asset units)
  expectedProfitBase: bigint;        // Expected profit (in base asset units)
  expectedProfitUSD: number;         // Human-readable USD value
  deepbookFee: bigint;               // Flash loan fee (base units)
  cetusFee: bigint;                  // Swap fee (base units)
  estimatedGasMist: bigint;          // Gas cost in MIST
  priceImpactBps: number;            // Slippage in basis points
  isProfitable: boolean;
  deepbookPrice: DeepBookPrice;
  cetusPrice: CetusPrice;
  timestamp: number;
}

// Direction: which DEX to buy from first
export enum ArbDirection {
  BUY_DEEPBOOK_SELL_CETUS = "BUY_DEEPBOOK_SELL_CETUS",   // Buy on DeepBook, sell on Cetus
  BUY_CETUS_SELL_DEEPBOOK = "BUY_CETUS_SELL_DEEPBOOK",   // Buy on Cetus, sell on DeepBook
}

// --- PTB Execution Result ---
export interface ExecutionResult {
  success: boolean;
  digest?: string;             // Transaction digest if successful
  profitRealized?: bigint;     // Actual profit in base units
  gasUsed?: bigint;
  error?: string;
  timestamp: number;
}

// --- DeepBook Flash Loan Objects (returned from PTB) ---
export interface FlashLoanPtbObjects {
  borrowedCoin: TransactionObjectArgument;     // The borrowed coin object
  flashLoanReceipt: TransactionObjectArgument; // Receipt needed to repay
}

// --- Cetus Swap Parameters ---
export interface CetusSwapParams {
  poolId: string;
  a2b: boolean;               // true = swap coin A for coin B
  byAmountIn: boolean;        // true = exact input, false = exact output
  amount: bigint;
  sqrtPriceLimit: bigint;     // Price limit to prevent excessive slippage
  partner: string;            // Partner object ID (or zero address)
}

// --- Config Types ---
export interface BotConfig {
  rpcUrl: string;
  wsUrl: string;
  privateKey: string;
  deepbookPoolId: string;
  deepbookBalanceManagerId: string;
  cetusPoolId: string;
  cetusGlobalConfigId: string;
  cetusPartnerObjectId: string;
  minProfitUsd: number;
  slippageBps: number;
  flashLoanAmountMist: bigint;
  scanIntervalMs: number;
  maxGasBudget: bigint;
}

// --- Coin Types (mainnet) ---
export const COIN_TYPES = {
  SUI: "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI",
  USDC: "0x5d4b302506645c37ff133b98c4b50a5ae14841659738d6d733d59d0d217a93bf::coin::COIN", // Wormhole USDC
  USDC_NATIVE: "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC", // Native USDC
} as const;

export const COIN_DECIMALS: Record<string, number> = {
  [COIN_TYPES.SUI]: 9,
  [COIN_TYPES.USDC]: 6,
  [COIN_TYPES.USDC_NATIVE]: 6,
};

// --- Package IDs (mainnet) ---
export const PACKAGE_IDS = {
  DEEPBOOK_V3: "0x000000000000000000000000000000000000000000000000000000000000dee3",
  CETUS_CLMM: "0x1eabed72c53feb3805120a081dc15963c204dc8d091542592abaf7a35689b2fb",
} as const;
