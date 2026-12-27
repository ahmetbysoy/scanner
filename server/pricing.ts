import type { PoolInfo, SupportedChainId, TokenInfo } from '../src/types/wfi.ts';
import { getChainConfigs, normalizeAddress } from './config.ts';
import type { OhlcvCandle } from './external.ts';

const STABLE_SYMBOLS = new Set([
  'USDT',
  'USDC',
  'BUSD',
  'DAI',
  'FDUSD',
  'USDD',
  'TUSD',
  'USDE',
  'PYUSD',
]);

const KNOWN_QUOTE_BINANCE_BY_ADDR: Record<string, string> = {
  // BSC
  '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c': 'BNBUSDT', // WBNB
  '0x2170ed0880ac9a755fd29b2688956bd959f933f8': 'ETHUSDT', // ETH (BEP20)
  '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c': 'BTCUSDT', // BTCB
  '0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82': 'CAKEUSDT', // CAKE
  // Ethereum
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 'ETHUSDT', // WETH
  '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': 'BTCUSDT', // WBTC
};

const KNOWN_QUOTE_BINANCE_BY_SYMBOL: Record<string, string> = {
  WBNB: 'BNBUSDT',
  BNB: 'BNBUSDT',
  WETH: 'ETHUSDT',
  ETH: 'ETHUSDT',
  WBTC: 'BTCUSDT',
  BTCB: 'BTCUSDT',
  BTC: 'BTCUSDT',
  CAKE: 'CAKEUSDT',
};

// Map key: `${SYMBOL}:${minuteBucketMs}` -> close price in USD (USDT)
const minutePriceCache = new Map<string, number>();
const failedSpanCache = new Map<string, number>(); // key -> expiresAtMs

function minuteBucket(tsMs: number): number {
  return Math.floor(tsMs / 60_000) * 60_000;
}

export function isStablecoinQuote(
  chainId: SupportedChainId,
  quoteAddress: string | null | undefined,
  quoteSymbol: string | null | undefined,
): boolean {
  const cfg = getChainConfigs()[chainId];
  if (quoteAddress) {
    const norm = normalizeAddress(quoteAddress);
    return cfg.stablecoinAddresses.includes(norm);
  }
  if (quoteSymbol) {
    const sym = quoteSymbol.trim().toUpperCase();
    if (STABLE_SYMBOLS.has(sym)) {
      return true;
    }
  }
  return false;
}

export function resolveQuoteBinanceSymbol(
  quoteAddress: string | null | undefined,
  quoteSymbol: string | null | undefined,
): string | null {
  if (quoteAddress) {
    return KNOWN_QUOTE_BINANCE_BY_ADDR[normalizeAddress(quoteAddress)] ?? null;
  }
  if (quoteSymbol) {
    return KNOWN_QUOTE_BINANCE_BY_SYMBOL[quoteSymbol.trim().toUpperCase()] ?? null;
  }
  return null;
}

export function derivePoolQuoteInfo(
  pool: PoolInfo | undefined,
  targetTokenAddress: string,
): { quoteAddress: string | null; quoteSymbol: string | null } {
  if (!pool) {
    return { quoteAddress: null, quoteSymbol: null };
  }
  const target = normalizeAddress(targetTokenAddress);
  const t0 = pool.token0Address ? normalizeAddress(pool.token0Address) : null;
  const t1 = pool.token1Address ? normalizeAddress(pool.token1Address) : null;

  // Always derive the true counterparty relative to targetTokenAddress first.
  // Pool metadata quote_symbol/quote_address can point to the target token itself
  // (e.g. SKYAI/WBNB or BTCB/WBNB when the active target token is WBNB).
  if (t0 && t1) {
    if (t0 === target && t1 !== target) {
      return {
        quoteAddress: t1,
        quoteSymbol: pool.token1Symbol ? pool.token1Symbol.trim() : null,
      };
    }
    if (t1 === target && t0 !== target) {
      return {
        quoteAddress: t0,
        quoteSymbol: pool.token0Symbol ? pool.token0Symbol.trim() : null,
      };
    }
  }

  const metaAddr = pool.quoteAddress ? normalizeAddress(pool.quoteAddress) : null;
  const metaSym = pool.quoteSymbol ? pool.quoteSymbol.trim() : null;
  if (metaAddr && metaAddr !== target) {
    return { quoteAddress: metaAddr, quoteSymbol: metaSym };
  }
  return { quoteAddress: null, quoteSymbol: metaAddr === target ? null : metaSym };
}

export async function prefetchBinanceMinutePrices(
  symbol: string,
  timestampsMs: number[],
): Promise<number> {
  const sym = symbol.trim().toUpperCase();
  const valid = timestampsMs.filter((ts) => Number.isFinite(ts) && ts > 0);
  if (!sym || valid.length === 0) {
    return 0;
  }

  const missingBuckets: number[] = [];
  const seen = new Set<number>();
  for (const ts of valid) {
    const b = minuteBucket(ts);
    if (seen.has(b)) continue;
    seen.add(b);
    if (!minutePriceCache.has(`${sym}:${b}`)) {
      missingBuckets.push(b);
    }
  }
  if (missingBuckets.length === 0) {
    return 0;
  }

  missingBuckets.sort((a, b) => a - b);
  let loaded = 0;

  // Group into contiguous spans of up to 900 minutes (~15 hours) so each REST request stays within limit=1000
  let spanStart = missingBuckets[0];
  let spanEnd = missingBuckets[0];
  const spans: Array<[number, number]> = [];
  for (let i = 1; i < missingBuckets.length; i += 1) {
    const b = missingBuckets[i];
    if (b - spanStart <= 900 * 60_000) {
      spanEnd = b;
    } else {
      spans.push([spanStart, spanEnd]);
      spanStart = b;
      spanEnd = b;
    }
  }
  spans.push([spanStart, spanEnd]);

  const now = Date.now();
  for (const [s, e] of spans) {
    const failKey = `${sym}:${s}:${e}`;
    const exp = failedSpanCache.get(failKey);
    if (exp && exp > now) {
      continue;
    }
    const startTime = Math.max(0, s - 60_000);
    const endTime = e + 60_000;
    const url = `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=1m&startTime=${startTime}&endTime=${endTime}&limit=1000`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) {
          failedSpanCache.set(failKey, now + 60_000);
          continue;
        }
        const rows = (await res.json()) as Array<[number, string, string, string, string]>;
        if (!Array.isArray(rows)) {
          continue;
        }
        for (const r of rows) {
          const openTs = minuteBucket(Number(r[0]));
          const closePrice = Number(r[4]);
          if (Number.isFinite(openTs) && Number.isFinite(closePrice) && closePrice > 0) {
            minutePriceCache.set(`${sym}:${openTs}`, closePrice);
            loaded += 1;
          }
        }
        // Keep cache bounded
        if (minutePriceCache.size > 15_000) {
          const keys = Array.from(minutePriceCache.keys()).slice(0, 3000);
          for (const k of keys) {
            minutePriceCache.delete(k);
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      failedSpanCache.set(failKey, now + 30_000);
    }
  }

  return loaded;
}

export function getCachedBinanceMinutePrice(symbol: string, timestampMs: number): number | null {
  const sym = symbol.trim().toUpperCase();
  const b = minuteBucket(timestampMs);
  // Exact minute, then immediate neighboring minute (max ±1 min drift)
  const exact = minutePriceCache.get(`${sym}:${b}`);
  if (exact !== undefined) return exact;
  const prev = minutePriceCache.get(`${sym}:${b - 60_000}`);
  if (prev !== undefined) return prev;
  const next = minutePriceCache.get(`${sym}:${b + 60_000}`);
  if (next !== undefined) return next;
  return null;
}

export function matchOhlcvPriceAtTimestamp(
  candles: OhlcvCandle[],
  timestampMs: number,
  maxDeltaMs: number,
): { priceUsd: number; source: string } | null {
  if (!candles || candles.length === 0) {
    return null;
  }
  let best: OhlcvCandle | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const c of candles) {
    if (!Number.isFinite(c.close) || c.close <= 0) continue;
    const delta = Math.abs(timestampMs - c.timestamp);
    if (delta <= maxDeltaMs && delta < bestDelta) {
      best = c;
      bestDelta = delta;
    }
  }
  if (!best) {
    return null;
  }
  return { priceUsd: best.close, source: best.source || 'OHLCV' };
}

export interface SwapPriceResolution {
  priceUsd: number | null;
  usdValue: number | null;
  priceSourceNote: string;
}

export function resolveSwapExecutionPrice(params: {
  chainId: SupportedChainId;
  token: TokenInfo;
  pool: PoolInfo | undefined;
  tokenAmount: number | null;
  quoteAmount: number | null;
  quoteSymbol: string | null;
  quoteAddress: string | null;
  timestampMs: number;
  ohlcv?: OhlcvCandle[];
  ohlcvMaxDeltaMs?: number;
  isLiveEvent?: boolean;
}): SwapPriceResolution {
  const {
    chainId,
    token,
    pool,
    tokenAmount,
    quoteAmount,
    timestampMs,
    ohlcv,
    ohlcvMaxDeltaMs = 5 * 60_000,
    isLiveEvent = false,
  } = params;

  const target = normalizeAddress(token.address);
  const derived = derivePoolQuoteInfo(pool, target);
  const rawQuoteAddr = params.quoteAddress ? normalizeAddress(params.quoteAddress) : null;
  const quoteAddress = derived.quoteAddress ?? (rawQuoteAddr && rawQuoteAddr !== target ? rawQuoteAddr : null);
  const quoteSymbol = derived.quoteSymbol ?? params.quoteSymbol ?? null;
  const isSelfQuote =
    (quoteAddress !== null && quoteAddress === target) ||
    (quoteAddress === null &&
      quoteSymbol !== null &&
      token.symbol &&
      quoteSymbol.trim().toUpperCase() === token.symbol.trim().toUpperCase());
  const canComputeRatio =
    !isSelfQuote &&
    tokenAmount !== null &&
    quoteAmount !== null &&
    Number.isFinite(tokenAmount) &&
    Number.isFinite(quoteAmount) &&
    tokenAmount > 1e-12 &&
    quoteAmount > 0;

  // 1. Direct stablecoin quote on-chain: exact execution USD value from Swap log
  if (canComputeRatio && isStablecoinQuote(chainId, quoteAddress, quoteSymbol)) {
    const execPrice = quoteAmount / tokenAmount;
    if (Number.isFinite(execPrice) && execPrice > 0) {
      return {
        priceUsd: execPrice,
        usdValue: quoteAmount,
        priceSourceNote: `Fiyat: havuz stabilquote (${quoteSymbol ?? 'USD'}) üzerinden $${execPrice.toPrecision(6)}.`,
      };
    }
  }

  // 2. Non-stablecoin quote × historical Binance 1m kline at swap timestamp
  if (canComputeRatio) {
    const bnSym = resolveQuoteBinanceSymbol(quoteAddress, quoteSymbol);
    if (bnSym) {
      const qUsd = getCachedBinanceMinutePrice(bnSym, timestampMs);
      if (qUsd !== null && Number.isFinite(qUsd) && qUsd > 0) {
        const usdValue = quoteAmount * qUsd;
        const execPrice = usdValue / tokenAmount;
        if (Number.isFinite(execPrice) && execPrice > 0) {
          return {
            priceUsd: execPrice,
            usdValue,
            priceSourceNote: `Fiyat: ${quoteSymbol ?? bnSym} × Binance 1m (${bnSym}=$${qUsd.toFixed(2)}) → $${execPrice.toPrecision(6)}.`,
          };
        }
      }
    }
  }

  // 3. Timestamp-matched OHLCV candle (must be within maxDeltaMs — never carry over stale spot!)
  if (ohlcv && ohlcv.length > 0 && tokenAmount !== null && Number.isFinite(tokenAmount) && tokenAmount > 0) {
    const matched = matchOhlcvPriceAtTimestamp(ohlcv, timestampMs, ohlcvMaxDeltaMs);
    if (matched) {
      return {
        priceUsd: matched.priceUsd,
        usdValue: tokenAmount * matched.priceUsd,
        priceSourceNote: `Fiyat: zaman eşleşmeli ${matched.source} mumu üzerinden $${matched.priceUsd.toPrecision(6)}.`,
      };
    }
  }

  // 4. Genuine real-time WSS event only (within 2 min of now)
  if (
    isLiveEvent &&
    Math.abs(Date.now() - timestampMs) <= 2 * 60_000 &&
    token.priceUsd !== null &&
    Number.isFinite(token.priceUsd) &&
    token.priceUsd > 0 &&
    tokenAmount !== null &&
    tokenAmount > 0
  ) {
    return {
      priceUsd: token.priceUsd,
      usdValue: tokenAmount * token.priceUsd,
      priceSourceNote: `Fiyat: canlı anlık spot (${token.priceSource ?? 'DEX'}) üzerinden $${token.priceUsd.toPrecision(6)}.`,
    };
  }

  // 5. Honest null: never write current spot price onto historical swaps!
  return {
    priceUsd: null,
    usdValue: null,
    priceSourceNote: 'Fiyat: tarihsel doğrulama verisi bulunamadı (null korundu).',
  };
}
