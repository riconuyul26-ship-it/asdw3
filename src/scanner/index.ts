// ============================================================
// src/scanner/index.ts
// Real-time price monitoring for DeepBook V3 and Cetus Protocol.
// Uses polling with configurable interval. Can be extended to WebSocket.
// ============================================================

import { SuiClient } from "@mysten/sui/client";
import { DeepBookClient } from "@mysten/deepbook-v3";
import { CetusClmmSDK } from "@cetusprotocol/cetus-sui-clmm-sdk";
import { DeepBookPrice, CetusPrice, COIN_TYPES } from "../types";
import { sqrtPriceX64ToPrice } from "../math";
import { withRetry } from "../utils/retry";
import { logger } from "../utils/logger";

// ============================================================
// DeepBook Scanner
// ============================================================

/**
 * Fetches the current best bid/ask from a DeepBook V3 order book pool.
 * Returns prices normalized to micro-USDC per SUI (quote units).
 */
export async function fetchDeepBookPrice(
  deepbookClient: DeepBookClient,
  poolId: string
): Promise<DeepBookPrice> {
  return withRetry(
    async () => {
      // Fetch the level2 order book (top of book only)
      const [bidTicks, askTicks] = await Promise.all([
        deepbookClient.getLevel2BookStatus(poolId, 1, "bid"),
        deepbookClient.getLevel2BookStatus(poolId, 1, "ask"),
      ]);

      if (!bidTicks.length || !askTicks.length) {
        throw new Error(`[DeepBook Scanner] Empty order book for pool ${poolId}`);
      }

      // DeepBook V3 prices are stored as (price * 10^9) in quote units per base unit
      // For SUI/USDC pool: price = USDC micro-units per SUI MIST
      const bestBid = bidTicks[0];
      const bestAsk = askTicks[0];

      const bestBidPrice = BigInt(bestBid.price);
      const bestAskPrice = BigInt(bestAsk.price);
      const midPrice = (bestBidPrice + bestAskPrice) / 2n;

      return {
        poolId,
        bestBidPrice,
        bestAskPrice,
        midPrice,
        bidDepth: BigInt(bestBid.depth ?? 0),
        askDepth: BigInt(bestAsk.depth ?? 0),
        timestamp: Date.now(),
      } satisfies DeepBookPrice;
    },
    "DeepBook.fetchPrice",
    { maxAttempts: 3 }
  );
}

// ============================================================
// Cetus Scanner
// ============================================================

/**
 * Fetches the current pool state from a Cetus CLMM pool.
 * Returns sqrtPrice, liquidity, and the computed human price.
 */
export async function fetchCetusPrice(
  suiClient: SuiClient,
  poolId: string
): Promise<CetusPrice> {
  return withRetry(
    async () => {
      // Fetch the raw pool object from on-chain state
      const poolObj = await suiClient.getObject({
        id: poolId,
        options: {
          showContent: true,
          showType: true,
        },
      });

      if (!poolObj.data?.content || poolObj.data.content.dataType !== "moveObject") {
        throw new Error(`[Cetus Scanner] Could not fetch pool object ${poolId}`);
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const fields = poolObj.data.content.fields as Record<string, any>;

      const sqrtPriceX64 = BigInt(fields.current_sqrt_price);
      const liquidity = BigInt(fields.liquidity);
      const feeRate = parseInt(fields.fee_rate, 10); // e.g., 2500 = 0.25%

      // For SUI/USDC: coin_a = SUI (9 decimals), coin_b = USDC (6 decimals)
      const currentPrice = sqrtPriceX64ToPrice(sqrtPriceX64, 9, 6);

      return {
        poolId,
        currentSqrtPrice: sqrtPriceX64,
        currentPrice,
        liquidity,
        feeRate: feeRate / 1_000_000, // Convert to decimal (e.g., 0.0025)
        tickSpacing: parseInt(fields.tick_spacing, 10),
        timestamp: Date.now(),
      } satisfies CetusPrice;
    },
    "Cetus.fetchPrice",
    { maxAttempts: 3 }
  );
}

// ============================================================
// Combined Price Scanner
// ============================================================

export interface ScanResult {
  deepbook: DeepBookPrice;
  cetus: CetusPrice;
  spreadBps: number;     // Absolute spread between best bid and cetus price in bps
  timestamp: number;
}

/**
 * Fetches prices from both DEXes concurrently and computes the raw spread.
 * A positive spread > 0 indicates a potential arbitrage opportunity.
 */
export async function scanPrices(
  deepbookClient: DeepBookClient,
  suiClient: SuiClient,
  deepbookPoolId: string,
  cetusPoolId: string
): Promise<ScanResult> {
  const [deepbook, cetus] = await Promise.all([
    fetchDeepBookPrice(deepbookClient, deepbookPoolId),
    fetchCetusPrice(suiClient, cetusPoolId),
  ]);

  // Spread = abs(DeepBook mid price - Cetus price) / mid price * 10000 bps
  // Both prices must be in the same unit: USDC per SUI (human scale)
  // DeepBook prices are in raw units — we need to normalize for comparison
  // Note: actual profitability is computed in math/index.ts with full fee accounting
  const deepbookMidHuman = Number(deepbook.midPrice) / 1e9;
  const cetusHuman = cetus.currentPrice;
  const spreadBps = Math.abs((deepbookMidHuman - cetusHuman) / cetusHuman) * 10_000;

  logger.debug("[Scanner] Prices fetched", {
    deepbookBid: deepbook.bestBidPrice.toString(),
    deepbookAsk: deepbook.bestAskPrice.toString(),
    cetusSqrtPrice: cetus.currentSqrtPrice.toString(),
    cetusPrice: cetusHuman.toFixed(6),
    spreadBps: spreadBps.toFixed(2),
  });

  return {
    deepbook,
    cetus,
    spreadBps,
    timestamp: Date.now(),
  };
}
