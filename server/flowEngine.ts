import type {
  AnomalyEventItem,
  BinanceTradeEvent,
  IndicatorPoint,
  NormalizationMeta,
  NormalizedSwapEvent,
  NormalizedTransferEvent,
  PoolInfo,
  SupportedChainId,
  TimeframeKey,
  TokenInfo,
  WalletMetricRow,
} from '../src/types/wfi.ts';
import { getChainConfigs, getTimeframeSeconds, normalizeAddress } from './config.ts';
import type { OhlcvCandle } from './external.ts';

function bucketTimestamp(tsMs: number, bucketMs: number): number {
  return Math.floor(tsMs / bucketMs) * bucketMs;
}

function computeZScoreSeries(values: Array<number | null>): Array<number | null> {
  const valid = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (valid.length < 3) {
    return values.map(() => null);
  }
  const mean = valid.reduce((a, b) => a + b, 0) / valid.length;
  const variance = valid.reduce((acc, v) => acc + (v - mean) ** 2, 0) / valid.length;
  const std = Math.sqrt(variance);
  if (std === 0) {
    return values.map((v) => (v === null ? null : 0));
  }
  return values.map((v) => (v === null ? null : (v - mean) / std));
}

export function buildIndicatorSeries(params: {
  chainId: SupportedChainId;
  token: TokenInfo;
  timeframe: TimeframeKey;
  ohlcv: OhlcvCandle[];
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  binanceTrades: BinanceTradeEvent[];
  wallets: WalletMetricRow[];
  pools: PoolInfo[];
  anomalies: AnomalyEventItem[];
  whaleThresholdTokens: number | null;
}): { series: IndicatorPoint[]; normalization: NormalizationMeta } {
  const {
    chainId,
    token,
    timeframe,
    ohlcv,
    swaps,
    transfers,
    binanceTrades,
    wallets,
    pools,
    anomalies,
    whaleThresholdTokens,
  } = params;
  const bucketMs = getTimeframeSeconds(timeframe) * 1000;
  const cfg = getChainConfigs()[chainId];
  const poolSet = new Set(pools.map((p) => normalizeAddress(p.address)));

  const whaleSet = new Set(
    wallets.filter((w) => w.categories.includes('WHALE')).map((w) => w.address),
  );
  const smartMoneySet = new Set(
    wallets.filter((w) => w.categories.includes('SMART_MONEY_CANDIDATE')).map((w) => w.address),
  );
  const newWalletSet = new Set(
    wallets.filter((w) => w.categories.includes('NEW_WALLET')).map((w) => w.address),
  );

  // Collect all real timestamps from OHLCV, on-chain events, and Binance trades
  const bucketSet = new Set<number>();
  const candleMap = new Map<number, OhlcvCandle>();
  for (const c of ohlcv) {
    const b = bucketTimestamp(c.timestamp, bucketMs);
    bucketSet.add(b);
    candleMap.set(b, c);
  }
  for (const s of swaps) {
    bucketSet.add(bucketTimestamp(s.timestamp, bucketMs));
  }
  for (const t of transfers) {
    bucketSet.add(bucketTimestamp(t.timestamp, bucketMs));
  }
  for (const bt of binanceTrades) {
    bucketSet.add(bucketTimestamp(bt.timestamp, bucketMs));
  }

  const sortedBuckets = Array.from(bucketSet).sort((a, b) => a - b);
  // Keep latest 120 buckets for crisp Canvas performance
  const activeBuckets = sortedBuckets.slice(-120);

  // Group events by bucket
  const swapsByBucket = new Map<number, NormalizedSwapEvent[]>();
  for (const s of swaps) {
    const b = bucketTimestamp(s.timestamp, bucketMs);
    const list = swapsByBucket.get(b) ?? [];
    list.push(s);
    swapsByBucket.set(b, list);
  }

  const transfersByBucket = new Map<number, NormalizedTransferEvent[]>();
  for (const t of transfers) {
    if (t.isSwapRelated) {
      continue;
    }
    const b = bucketTimestamp(t.timestamp, bucketMs);
    const list = transfersByBucket.get(b) ?? [];
    list.push(t);
    transfersByBucket.set(b, list);
  }

  const binanceByBucket = new Map<number, BinanceTradeEvent[]>();
  for (const bt of binanceTrades) {
    const b = bucketTimestamp(bt.timestamp, bucketMs);
    const list = binanceByBucket.get(b) ?? [];
    list.push(bt);
    binanceByBucket.set(b, list);
  }

  const anomaliesByBucket = new Map<number, number>();
  for (const a of anomalies) {
    const b = bucketTimestamp(a.timestamp, bucketMs);
    anomaliesByBucket.set(b, (anomaliesByBucket.get(b) ?? 0) + 1);
  }

  const currentTotalLiquidityUsd =
    pools.length > 0 ? pools.reduce((acc, p) => acc + (p.liquidityUsd ?? 0), 0) : token.liquidityUsd;
  let cumulativeLargeDelta = 0;

  const points: IndicatorPoint[] = [];
  for (const b of activeBuckets) {
    const candle = candleMap.get(b) ?? null;
    const bSwaps = swapsByBucket.get(b) ?? [];
    const bTransfers = transfersByBucket.get(b) ?? [];
    const bTrades = binanceByBucket.get(b) ?? [];

    const hasOnChainData = bSwaps.length > 0 || bTransfers.length > 0;
    const hasBinanceData = bTrades.length > 0;
    const hasPriceData = candle !== null;

    let whaleNetFlow = 0;
    let hasWhaleEvent = false;
    let smartMoneyNetFlow = 0;
    let hasSmartEvent = false;
    // A7 — walletAccumulation/Distribution cüzdan başına NET swap akışından
    // hesaplanır (brüt DEX alım/satım hacminin kopyası değildir).
    const walletNetSwap = new Map<string, number>();
    let walletAccumulation = 0;
    let walletDistribution = 0;
    let newWalletInflow = 0;
    let dexBuyVolume = 0;
    let dexSellVolume = 0;
    let exchangeInflow = 0;
    let exchangeOutflow = 0;
    let largeTxCount = 0;
    const activeWallets = new Set<string>();
    const txHashes = new Set<string>();

    for (const s of bSwaps) {
      txHashes.add(s.txHash);
      const amt = s.tokenAmount ?? 0;
      if (!poolSet.has(s.walletAddress) && !cfg.knownRouters[s.walletAddress]) {
        activeWallets.add(s.walletAddress);
      }

      if (whaleThresholdTokens !== null && amt >= whaleThresholdTokens) {
        largeTxCount += 1;
      }

      // A7 — cüzdan bazlı net akış (yön cüzdanın perspektifinden).
      if (amt > 0 && !poolSet.has(s.walletAddress) && !cfg.knownRouters[s.walletAddress]) {
        const prev = walletNetSwap.get(s.walletAddress) ?? 0;
        walletNetSwap.set(s.walletAddress, prev + (s.side === 'BUY' ? amt : -amt));
      }

      if (s.side === 'BUY') {
        dexBuyVolume += amt;
        if (whaleSet.has(s.walletAddress)) {
          whaleNetFlow += amt;
          hasWhaleEvent = true;
        }
        if (smartMoneySet.has(s.walletAddress)) {
          smartMoneyNetFlow += amt;
          hasSmartEvent = true;
        }
        if (newWalletSet.has(s.walletAddress)) {
          newWalletInflow += amt;
        }
      } else if (s.side === 'SELL') {
        dexSellVolume += amt;
        if (whaleSet.has(s.walletAddress)) {
          whaleNetFlow -= amt;
          hasWhaleEvent = true;
        }
        if (smartMoneySet.has(s.walletAddress)) {
          smartMoneyNetFlow -= amt;
          hasSmartEvent = true;
        }
      }
    }
    for (const net of walletNetSwap.values()) {
      if (net > 0) {
        walletAccumulation += net;
      } else if (net < 0) {
        walletDistribution += -net;
      }
    }

    for (const t of bTransfers) {
      txHashes.add(t.txHash);
      const amt = t.amount ?? 0;
      if (amt <= 0) {
        continue;
      }
      if (!poolSet.has(t.fromAddress)) {
        activeWallets.add(t.fromAddress);
      }
      if (!poolSet.has(t.toAddress)) {
        activeWallets.add(t.toAddress);
      }
      if (whaleThresholdTokens !== null && amt >= whaleThresholdTokens) {
        largeTxCount += 1;
      }
      if (cfg.knownExchanges[t.toAddress]) {
        exchangeInflow += amt;
      }
      if (cfg.knownExchanges[t.fromAddress]) {
        exchangeOutflow += amt;
      }
      if (newWalletSet.has(t.toAddress) && !poolSet.has(t.toAddress)) {
        newWalletInflow += amt;
      }
      // A5 — whaleNetFlow yalnızca DEX swap'lerinden hesaplanır; düz transferler
      // (exchangeInflow/Outflow, newWalletInflow metriklerinde ayrı tutulur)
      // whale akışına eklenmez.
    }

    if (hasWhaleEvent) {
      cumulativeLargeDelta += whaleNetFlow;
    }

    let binanceBuyVolume = 0;
    let binanceSellVolume = 0;
    for (const bt of bTrades) {
      if (bt.aggressorSide === 'BUY') {
        binanceBuyVolume += bt.quantity;
      } else {
        binanceSellVolume += bt.quantity;
      }
    }

    const isLatestBucket = b === activeBuckets[activeBuckets.length - 1];
    const priceForUsd = candle?.close ?? (isLatestBucket ? token.priceUsd : null);

    points.push({
      timestamp: b,
      open: candle?.open ?? null,
      high: candle?.high ?? null,
      low: candle?.low ?? null,
      close: candle?.close ?? null,
      priceSource: candle?.source ?? null,
      whaleNetFlow: hasWhaleEvent ? whaleNetFlow : null,
      whaleNetFlowUsd: hasWhaleEvent && priceForUsd !== null ? whaleNetFlow * priceForUsd : null,
      smartMoneyNetFlow: hasSmartEvent ? smartMoneyNetFlow : null,
      smartMoneyNetFlowUsd: hasSmartEvent && priceForUsd !== null ? smartMoneyNetFlow * priceForUsd : null,
      walletAccumulation: bSwaps.length > 0 ? walletAccumulation : null,
      walletDistribution: bSwaps.length > 0 ? walletDistribution : null,
      largeWalletBalanceDelta: hasWhaleEvent ? cumulativeLargeDelta : null,
      newWalletInflow: hasOnChainData ? newWalletInflow : null,
      activeWalletCount: hasOnChainData ? activeWallets.size : null,
      dexBuyVolume: bSwaps.length > 0 ? dexBuyVolume : null,
      dexSellVolume: bSwaps.length > 0 ? dexSellVolume : null,
      dexDelta: bSwaps.length > 0 ? dexBuyVolume - dexSellVolume : null,
      binanceBuyVolume: hasBinanceData ? binanceBuyVolume : null,
      binanceSellVolume: hasBinanceData ? binanceSellVolume : null,
      binanceDelta: hasBinanceData ? binanceBuyVolume - binanceSellVolume : null,
      exchangeInflow: bTransfers.length > 0 ? exchangeInflow : null,
      exchangeOutflow: bTransfers.length > 0 ? exchangeOutflow : null,
      liquidityUsd: isLatestBucket ? currentTotalLiquidityUsd : null,
      liquidityChange: null,
      txFrequency: hasOnChainData ? txHashes.size / (bucketMs / 60_000) : null,
      anomalyCount: anomaliesByBucket.get(b) ?? null,
      largeTxCount: hasOnChainData ? largeTxCount : null,
      normalizedWhaleFlow: null,
      normalizedDexDelta: null,
      normalizedBinanceDelta: null,
      hasOnChainData,
      hasBinanceData,
      hasPriceData,
    });
  }

  // Transparent Z-Score normalization (missing values remain null!)
  const normWhale = computeZScoreSeries(points.map((p) => p.whaleNetFlow));
  const normDex = computeZScoreSeries(points.map((p) => p.dexDelta));
  const normBinance = computeZScoreSeries(points.map((p) => p.binanceDelta));
  let validSamples = 0;
  for (let i = 0; i < points.length; i++) {
    points[i].normalizedWhaleFlow = normWhale[i];
    points[i].normalizedDexDelta = normDex[i];
    points[i].normalizedBinanceDelta = normBinance[i];
    if (points[i].hasOnChainData || points[i].hasBinanceData) {
      validSamples += 1;
    }
  }

  return {
    series: points,
    normalization: {
      method: 'Z-Score Standardizasyonu',
      formula: 'z = (x - μ) / σ (yalnızca geçerli gözlemler üzerinden; eksik veriler null kalır)',
      sampleCount: validSamples,
      note: 'Ham token/USD değerleri ile normalize edilmiş z-score değerleri birbirinden ayrı saklanır. Keyfi ağırlıklı puanlama kullanılmaz.',
    },
  };
}
