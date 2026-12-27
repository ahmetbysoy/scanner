import type {
  AnomalyEventItem,
  BinanceTradeEvent,
  IndicatorPoint,
  NormalizedSwapEvent,
  NormalizedTransferEvent,
  SignalEventItem,
  TimeframeKey,
  TokenInfo,
  WalletMetricRow,
} from '../src/types/wfi.ts';
import { getTimeframeSeconds } from './config.ts';

export interface SignalWindowConfig {
  timeframe: TimeframeKey;
  bucketMs: number;
  bucketCount: number;
  windowMs: number;
  windowLabel: string;
  minDexSwaps: number;
  minBinanceTrades: number;
  minWhaleBuckets: number;
  whaleMinThresholdRatio: number; // |net| >= dynamicThreshold * ratio
  whaleMinImbalanceRatio: number; // |net| / gross >= ratio
}

export interface SignalWindowBounds {
  config: SignalWindowConfig;
  windowStartMs: number;
  windowEndMs: number;
  anchoredToLatestEvent: boolean;
}

export function getSignalWindowConfig(timeframe: TimeframeKey): SignalWindowConfig {
  const bucketMs = getTimeframeSeconds(timeframe) * 1000;
  switch (timeframe) {
    case '1m':
      return {
        timeframe,
        bucketMs,
        bucketCount: 15,
        windowMs: 15 * bucketMs,
        windowLabel: '15 dk (15×1dk)',
        minDexSwaps: 5,
        minBinanceTrades: 30,
        minWhaleBuckets: 2,
        whaleMinThresholdRatio: 0.5,
        whaleMinImbalanceRatio: 0.3,
      };
    case '5m':
      return {
        timeframe,
        bucketMs,
        bucketCount: 12,
        windowMs: 12 * bucketMs,
        windowLabel: '60 dk (12×5dk)',
        minDexSwaps: 6,
        minBinanceTrades: 30,
        minWhaleBuckets: 2,
        whaleMinThresholdRatio: 0.5,
        whaleMinImbalanceRatio: 0.3,
      };
    case '15m':
      return {
        timeframe,
        bucketMs,
        bucketCount: 12,
        windowMs: 12 * bucketMs,
        windowLabel: '3 sa (12×15dk)',
        minDexSwaps: 8,
        minBinanceTrades: 40,
        minWhaleBuckets: 2,
        whaleMinThresholdRatio: 0.5,
        whaleMinImbalanceRatio: 0.3,
      };
    case '1h':
      return {
        timeframe,
        bucketMs,
        bucketCount: 12,
        windowMs: 12 * bucketMs,
        windowLabel: '12 sa (12×1sa)',
        minDexSwaps: 10,
        minBinanceTrades: 50,
        minWhaleBuckets: 3,
        whaleMinThresholdRatio: 0.5,
        whaleMinImbalanceRatio: 0.3,
      };
    case '4h':
      return {
        timeframe,
        bucketMs,
        bucketCount: 12,
        windowMs: 12 * bucketMs,
        windowLabel: '48 sa (12×4sa)',
        minDexSwaps: 10,
        minBinanceTrades: 50,
        minWhaleBuckets: 3,
        whaleMinThresholdRatio: 0.5,
        whaleMinImbalanceRatio: 0.3,
      };
    case '1d':
    default:
      return {
        timeframe,
        bucketMs,
        bucketCount: 7,
        windowMs: 7 * bucketMs,
        windowLabel: '7 gün (7×1g)',
        minDexSwaps: 10,
        minBinanceTrades: 50,
        minWhaleBuckets: 3,
        whaleMinThresholdRatio: 0.5,
        whaleMinImbalanceRatio: 0.3,
      };
  }
}

export function resolveSignalWindowBounds(params: {
  timeframe: TimeframeKey;
  swaps: NormalizedSwapEvent[];
  transfers?: NormalizedTransferEvent[];
  binanceTrades: BinanceTradeEvent[];
  series?: IndicatorPoint[];
  nowMs?: number;
}): SignalWindowBounds {
  const { timeframe, swaps, transfers = [], binanceTrades, series = [], nowMs = Date.now() } = params;
  const config = getSignalWindowConfig(timeframe);

  let latestEventTs = 0;
  for (const s of swaps) {
    if (s.timestamp > latestEventTs) latestEventTs = s.timestamp;
  }
  for (const t of transfers) {
    if (t.timestamp > latestEventTs) latestEventTs = t.timestamp;
  }
  for (const bt of binanceTrades) {
    if (bt.timestamp > latestEventTs) latestEventTs = bt.timestamp;
  }
  if (latestEventTs === 0) {
    for (const p of series) {
      if ((p.hasOnChainData || p.hasBinanceData) && p.timestamp > latestEventTs) {
        latestEventTs = p.timestamp + config.bucketMs;
      }
    }
  }

  // In live mode end at nowMs. For stale/historical snapshots older than the window,
  // anchor to the latest observed event timestamp so replay/audit inspects that real window.
  const anchoredToLatestEvent = latestEventTs > 0 && nowMs - latestEventTs > config.windowMs;
  const windowEndMs = anchoredToLatestEvent ? latestEventTs : Math.max(nowMs, latestEventTs);
  const windowStartMs = windowEndMs - config.windowMs;

  return {
    config,
    windowStartMs,
    windowEndMs,
    anchoredToLatestEvent,
  };
}

function formatClock(tsMs: number): string {
  const d = new Date(tsMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mo = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${dd}/${mo} ${hh}:${mm} UTC`;
}

function computeSpanCoveragePct(timestamps: number[], windowStartMs: number, windowEndMs: number, bucketMs: number): number {
  const windowMs = windowEndMs - windowStartMs;
  if (timestamps.length === 0 || windowMs <= 0) {
    return 0;
  }
  if (timestamps.length === 1) {
    return Math.min(100, Math.round((bucketMs / windowMs) * 100));
  }
  let minTs = timestamps[0];
  let maxTs = timestamps[0];
  for (let i = 1; i < timestamps.length; i += 1) {
    if (timestamps[i] < minTs) minTs = timestamps[i];
    if (timestamps[i] > maxTs) maxTs = timestamps[i];
  }
  const covered = Math.min(windowMs, Math.max(bucketMs, maxTs - minTs));
  return Math.min(100, Math.round((covered / windowMs) * 100));
}

export function detectAnomalies(params: {
  token: TokenInfo;
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  binanceTrades: BinanceTradeEvent[];
  wallets: WalletMetricRow[];
  whaleThresholdTokens: number | null;
  timeframe?: TimeframeKey;
}): AnomalyEventItem[] {
  const {
    token,
    swaps: allSwaps,
    transfers: allTransfers,
    binanceTrades: allBinanceTrades,
    wallets,
    whaleThresholdTokens,
    timeframe,
  } = params;
  const anomalies: AnomalyEventItem[] = [];
  const now = Date.now();

  let swaps = allSwaps;
  let transfers = allTransfers;
  let binanceTrades = allBinanceTrades;
  let windowLabel = 'Aktif tarama penceresi';
  let windowBounds: SignalWindowBounds | null = null;

  if (timeframe) {
    windowBounds = resolveSignalWindowBounds({
      timeframe,
      swaps: allSwaps,
      transfers: allTransfers,
      binanceTrades: allBinanceTrades,
      nowMs: now,
    });
    swaps = allSwaps.filter(
      (s) => s.timestamp >= windowBounds!.windowStartMs && s.timestamp <= windowBounds!.windowEndMs,
    );
    transfers = allTransfers.filter(
      (t) => t.timestamp >= windowBounds!.windowStartMs && t.timestamp <= windowBounds!.windowEndMs,
    );
    binanceTrades = allBinanceTrades.filter(
      (bt) => bt.timestamp >= windowBounds!.windowStartMs && bt.timestamp <= windowBounds!.windowEndMs,
    );
    windowLabel = `${timeframe} penceresi (${windowBounds.config.windowLabel})`;
  }

  // 1. Large DEX sells / Whale moves
  if (whaleThresholdTokens !== null) {
    const largeSwaps = swaps
      .filter((s) => s.tokenAmount !== null && s.tokenAmount >= whaleThresholdTokens)
      .slice(0, 8);
    for (const s of largeSwaps) {
      const isSell = s.side === 'SELL';
      anomalies.push({
        id: `anom-swap-${s.txHash}-${s.logIndex}`,
        type: isSell ? 'LARGE_SELL' : 'WHALE_MOVE',
        severity: isSell ? 'HIGH' : 'MEDIUM',
        title: isSell ? `Büyük DEX satışı (${token.symbol})` : `Büyük DEX ${s.side === 'BUY' ? 'alımı' : 'swap'} (${token.symbol})`,
        description: `${s.tokenAmount?.toFixed(2)} ${token.symbol} büyüklüğünde işlem, dinamik eşik (${whaleThresholdTokens.toFixed(2)}) üzerinde.`,
        rawEvidence: `Miktar: ${s.tokenAmount?.toFixed(4)} ${token.symbol} | Yön: ${s.side} | Blok: ${s.blockNumber} | Havuz: ${s.poolAddress.slice(0, 10)}...`,
        comparisonPeriod: `Dinamik token eşiği · ${windowLabel}`,
        observedValue: s.tokenAmount,
        baselineValue: whaleThresholdTokens,
        unit: token.symbol,
        timestamp: s.timestamp,
        relatedWallets: [s.walletAddress],
        relatedTxHashes: [s.txHash],
      });
    }

    const largeTransfers = transfers
      .filter((t) => !t.isSwapRelated && t.amount !== null && t.amount >= whaleThresholdTokens * 2)
      .slice(0, 5);
    for (const t of largeTransfers) {
      anomalies.push({
        id: `anom-xfer-${t.txHash}-${t.logIndex}`,
        type: 'WHALE_MOVE',
        severity: 'INFO',
        title: `Büyük token transferi (satış değildir)`,
        description: `${t.amount?.toFixed(2)} ${token.symbol} doğrudan transfer edildi. Swap değildir; gerçekleşmiş satış kabul edilmez.`,
        rawEvidence: `From: ${t.fromAddress.slice(0, 10)}... → To: ${t.toAddress.slice(0, 10)}... | Blok: ${t.blockNumber}`,
        comparisonPeriod: `2× dinamik büyük cüzdan eşiği · ${windowLabel}`,
        observedValue: t.amount,
        baselineValue: whaleThresholdTokens * 2,
        unit: token.symbol,
        timestamp: t.timestamp,
        relatedWallets: [t.fromAddress, t.toAddress],
        relatedTxHashes: [t.txHash],
      });
    }
  }

  // 2. Coordinated wallet movement suspicion (≥3 wallets swapping same direction within 20s)
  const dirSwaps = swaps
    .filter((s) => s.side === 'BUY' || s.side === 'SELL')
    .sort((a, b) => a.timestamp - b.timestamp);
  for (let i = 0; i < dirSwaps.length; i++) {
    const windowEnd = dirSwaps[i].timestamp + 20_000;
    const sameSide = new Map<string, string>();
    for (let j = i; j < dirSwaps.length && dirSwaps[j].timestamp <= windowEnd; j++) {
      if (dirSwaps[j].side === dirSwaps[i].side) {
        sameSide.set(dirSwaps[j].walletAddress, dirSwaps[j].txHash);
      }
    }
    if (sameSide.size >= 3) {
      const walletsArr = Array.from(sameSide.keys());
      const hashesArr = Array.from(sameSide.values());
      anomalies.push({
        id: `anom-coord-${dirSwaps[i].side}-${Math.floor(dirSwaps[i].timestamp / 20_000)}`,
        type: 'COORDINATED_MOVEMENT',
        severity: 'MEDIUM',
        title: `Eş zamanlı ${dirSwaps[i].side === 'BUY' ? 'alım' : 'satış'} yoğunlaşması`,
        description: `20 saniye içinde ${sameSide.size} farklı adres aynı yönlü (${dirSwaps[i].side}) swap gerçekleştirdi.`,
        rawEvidence: `${sameSide.size} benzersiz adres aynı zaman penceresinde ${dirSwaps[i].side} yönünde işlem yaptı.`,
        comparisonPeriod: `20 sn kayan pencere · ${windowLabel}`,
        observedValue: sameSide.size,
        baselineValue: 3,
        unit: 'adres',
        timestamp: dirSwaps[i].timestamp,
        relatedWallets: walletsArr.slice(0, 6),
        relatedTxHashes: hashesArr.slice(0, 6),
      });
      i += sameSide.size;
    }
  }

  // 3. Unusual Binance Spot trade volume spike (compare top trade vs median inside window)
  if (binanceTrades.length >= 20) {
    const sizes = binanceTrades.map((t) => t.quantity).sort((a, b) => a - b);
    const median = sizes[Math.floor(sizes.length / 2)];
    const largest = binanceTrades.reduce((best, t) => (t.quantity > best.quantity ? t : best), binanceTrades[0]);
    if (median > 0 && largest.quantity >= median * 15) {
      anomalies.push({
        id: `anom-bn-${largest.aggTradeId}`,
        type: 'VOLUME_SPIKE',
        severity: largest.aggressorSide === 'SELL' ? 'HIGH' : 'MEDIUM',
        title: `Binance Spot olağan dışı işlem büyüklüğü`,
        description: `Tekil aggTrade (${largest.aggressorSide} agresör) penceredeki ${binanceTrades.length} işlemin medyanının ${(largest.quantity / median).toFixed(1)} katı.`,
        rawEvidence: `Miktar: ${largest.quantity.toFixed(4)} | Fiyat: ${largest.price} | aggTradeId: ${largest.aggTradeId} | Cüzdan kimliği yok`,
        comparisonPeriod: `${windowLabel} (${binanceTrades.length} aggTrade medyanı)`,
        observedValue: largest.quantity,
        baselineValue: median,
        unit: token.symbol,
        timestamp: largest.timestamp,
        relatedWallets: [],
        relatedTxHashes: [],
      });
    }
  }

  // 4. New wallet surge (scoped to window when timeframe is provided)
  const newWallets = wallets.filter((w) => {
    if (!w.categories.includes('NEW_WALLET')) {
      return false;
    }
    if (windowBounds) {
      return w.firstSeenAt >= windowBounds.windowStartMs && w.firstSeenAt <= windowBounds.windowEndMs;
    }
    return true;
  });
  if (newWallets.length >= 5) {
    anomalies.push({
      id: `anom-newwallet-${timeframe ?? 'all'}-${Math.floor((windowBounds?.windowEndMs ?? now) / 600_000)}`,
      type: 'NEW_WALLET_SURGE',
      severity: 'INFO',
      title: 'Yeni cüzdan girişinde artış',
      description: `${windowLabel} içinde ${newWallets.length} yeni adres ilk kez görüldü.`,
      rawEvidence: `${newWallets.length} adres düşük işlem geçmişiyle pencereye girdi.`,
      comparisonPeriod: windowLabel,
      observedValue: newWallets.length,
      baselineValue: 5,
      unit: 'cüzdan',
      timestamp: windowBounds?.windowEndMs ?? now,
      relatedWallets: newWallets.slice(0, 6).map((w) => w.address),
      relatedTxHashes: [],
    });
  }

  return anomalies
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 30);
}

export function generateSignals(params: {
  token: TokenInfo;
  timeframe: TimeframeKey;
  series: IndicatorPoint[];
  swaps: NormalizedSwapEvent[];
  transfers?: NormalizedTransferEvent[];
  binanceTrades: BinanceTradeEvent[];
  anomalies: AnomalyEventItem[];
  wallets?: WalletMetricRow[];
  whaleThresholdTokens?: number | null;
}): SignalEventItem[] {
  const {
    token,
    timeframe,
    series: allSeries,
    swaps: allSwaps,
    transfers: allTransfers = [],
    binanceTrades: allBinanceTrades,
    anomalies: allAnomalies,
    wallets = [],
    whaleThresholdTokens = null,
  } = params;
  const signals: SignalEventItem[] = [];
  const now = Date.now();

  const bounds = resolveSignalWindowBounds({
    timeframe,
    swaps: allSwaps,
    transfers: allTransfers,
    binanceTrades: allBinanceTrades,
    series: allSeries,
    nowMs: now,
  });
  const { config, windowStartMs, windowEndMs, anchoredToLatestEvent } = bounds;
  const { bucketMs } = config;

  // Strictly slice EVERY input to the active timeframe window
  const windowSeries = allSeries.filter(
    (p) => p.timestamp + bucketMs > windowStartMs && p.timestamp <= windowEndMs,
  );
  const windowSwaps = allSwaps.filter(
    (s) => s.timestamp >= windowStartMs && s.timestamp <= windowEndMs,
  );
  const windowTransfers = allTransfers.filter(
    (t) => !t.isSwapRelated && t.timestamp >= windowStartMs && t.timestamp <= windowEndMs,
  );
  const windowBinanceTrades = allBinanceTrades.filter(
    (bt) => bt.timestamp >= windowStartMs && bt.timestamp <= windowEndMs,
  );
  const windowAnomalies = allAnomalies.filter(
    (a) => a.timestamp >= windowStartMs && a.timestamp <= windowEndMs,
  );

  const onChainBuckets = windowSeries.filter((p) => p.hasOnChainData);
  const binanceBuckets = windowSeries.filter((p) => p.hasBinanceData);
  const overlapBuckets = windowSeries.filter((p) => p.hasOnChainData && p.hasBinanceData);
  const priceBuckets = windowSeries.filter((p) => p.hasPriceData && p.close !== null);

  const dexSpanPct = computeSpanCoveragePct(
    windowSwaps.map((s) => s.timestamp),
    windowStartMs,
    windowEndMs,
    bucketMs,
  );
  const bnSpanPct = computeSpanCoveragePct(
    windowBinanceTrades.map((t) => t.timestamp),
    windowStartMs,
    windowEndMs,
    bucketMs,
  );

  const windowNote = `Pencere: ${config.windowLabel} [${formatClock(windowStartMs)} – ${formatClock(windowEndMs)}${anchoredToLatestEvent ? ', son veri zamanına sabit' : ''}]`;
  const coverageNote = `${windowNote} · DEX: ${windowSwaps.length} swap (kapsam %${dexSpanPct}) · Binance: ${windowBinanceTrades.length} aggTrade (kapsam %${bnSpanPct}) · Ortak mum: ${overlapBuckets.length} · OHLCV: ${priceBuckets.length} mum.`;

  const totalDexBuy = windowSwaps.filter((s) => s.side === 'BUY').reduce((a, s) => a + (s.tokenAmount ?? 0), 0);
  const totalDexSell = windowSwaps.filter((s) => s.side === 'SELL').reduce((a, s) => a + (s.tokenAmount ?? 0), 0);
  const totalDexVol = totalDexBuy + totalDexSell;

  const totalBnBuy = windowBinanceTrades.filter((t) => t.aggressorSide === 'BUY').reduce((a, t) => a + t.quantity, 0);
  const totalBnSell = windowBinanceTrades.filter((t) => t.aggressorSide === 'SELL').reduce((a, t) => a + t.quantity, 0);
  const totalBnVol = totalBnBuy + totalBnSell;

  const dexSufficient = windowSwaps.length >= config.minDexSwaps && totalDexVol > 0;
  const bnSufficient = windowBinanceTrades.length >= config.minBinanceTrades && totalBnVol > 0;

  // Price change computed strictly within the active timeframe window
  const priceSpanMs =
    priceBuckets.length >= 2 ? priceBuckets[priceBuckets.length - 1].timestamp - priceBuckets[0].timestamp : 0;
  const recentPriceChangePct =
    priceBuckets.length >= 2 &&
    priceSpanMs >= config.windowMs * 0.2 &&
    priceBuckets[0].close &&
    priceBuckets[0].close > 0 &&
    priceBuckets[priceBuckets.length - 1].close !== null
      ? (((priceBuckets[priceBuckets.length - 1].close ?? 0) - priceBuckets[0].close) / priceBuckets[0].close) * 100
      : null;

  if (!dexSufficient && !bnSufficient) {
    signals.push({
      id: `sig-uncertain-${timeframe}`,
      state: 'BELİRSİZ',
      title: `${config.windowLabel} penceresinde yetersiz doğrulanmış akış`,
      triggerCondition: `Yönlü baskı sinyali için pencere içinde en az ${config.minDexSwaps} DEX swap veya ${config.minBinanceTrades} Binance aggTrade gerekir.`,
      evidenceSummary: `Pencere içinde gözlemlenen: ${windowSwaps.length} DEX swap (${totalDexVol.toFixed(2)} ${token.symbol}) ve ${windowBinanceTrades.length} Binance aggTrade (${totalBnVol.toFixed(2)} ${token.symbol}).`,
      metricsUsed: {
        windowLabel: config.windowLabel,
        dexSwapCount: windowSwaps.length,
        minDexSwaps: config.minDexSwaps,
        binanceTradeCount: windowBinanceTrades.length,
        minBinanceTrades: config.minBinanceTrades,
        dexCoveragePct: dexSpanPct,
        binanceCoveragePct: bnSpanPct,
      },
      startedAt: windowStartMs,
      expiryCondition: 'Aktif zaman dilimi penceresinde yeterli işlem örneği toplandığında yeniden değerlendirilir.',
      reliability: 'DÜŞÜK',
      dataCoverageNote: coverageNote,
      relatedWallets: [],
      relatedTxHashes: [],
      timeframe,
    });
  } else {
    // Buyer / Seller Pressure — only blend DEX & Binance when BOTH are sufficient AND temporally overlap in this window
    const dexImbalance = dexSufficient ? (totalDexBuy - totalDexSell) / totalDexVol : null;
    const bnImbalance = bnSufficient ? (totalBnBuy - totalBnSell) / totalBnVol : null;
    const sourcesOverlap = dexSufficient && bnSufficient && overlapBuckets.length >= 1;

    let primaryImbalance: number;
    let sourceBasis: string;
    if (sourcesOverlap && dexImbalance !== null && bnImbalance !== null) {
      primaryImbalance = (dexImbalance + bnImbalance) / 2;
      sourceBasis = `DEX + Binance ortak (${overlapBuckets.length} kesişen mum)`;
    } else if (dexImbalance !== null && bnImbalance !== null) {
      // Both exist but do NOT overlap in time — prefer the one covering more of the window instead of mixing disjoint windows
      if (dexSpanPct >= bnSpanPct) {
        primaryImbalance = dexImbalance;
        sourceBasis = `Yalnızca DEX (Binance ile zaman kesişimi yok)`;
      } else {
        primaryImbalance = bnImbalance;
        sourceBasis = `Yalnızca Binance Spot (DEX ile zaman kesişimi yok)`;
      }
    } else if (dexImbalance !== null) {
      primaryImbalance = dexImbalance;
      sourceBasis = `Yalnızca DEX (Binance pencere verisi yetersiz: ${windowBinanceTrades.length}/${config.minBinanceTrades})`;
    } else {
      primaryImbalance = bnImbalance ?? 0;
      sourceBasis = `Yalnızca Binance Spot (DEX pencere verisi yetersiz: ${windowSwaps.length}/${config.minDexSwaps})`;
    }

    const bestCoverage = sourcesOverlap
      ? Math.min(dexSpanPct, bnSpanPct)
      : sourceBasis.startsWith('Yalnızca DEX')
        ? dexSpanPct
        : bnSpanPct;
    const pressureReliability: SignalEventItem['reliability'] =
      sourcesOverlap && bestCoverage >= 60 && windowSwaps.length >= config.minDexSwaps * 2 && windowBinanceTrades.length >= config.minBinanceTrades * 2
        ? 'YÜKSEK'
        : bestCoverage >= 35
          ? 'ORTA'
          : 'DÜŞÜK';

    const pressureMetrics: Record<string, number | string | null> = {
      windowLabel: config.windowLabel,
      sourceBasis,
      dexSwapCount: windowSwaps.length,
      binanceTradeCount: windowBinanceTrades.length,
      overlapBuckets: overlapBuckets.length,
      dexCoveragePct: dexSpanPct,
      binanceCoveragePct: bnSpanPct,
      dexImbalancePct: dexImbalance !== null ? Number((dexImbalance * 100).toFixed(1)) : null,
      binanceImbalancePct: bnImbalance !== null ? Number((bnImbalance * 100).toFixed(1)) : null,
      combinedImbalancePct: Number((primaryImbalance * 100).toFixed(1)),
      priceChangePct: recentPriceChangePct !== null ? Number(recentPriceChangePct.toFixed(2)) : null,
    };

    const pressureStart =
      onChainBuckets[0]?.timestamp ?? binanceBuckets[0]?.timestamp ?? windowStartMs;

    if (primaryImbalance >= 0.22) {
      const relatedSwaps = windowSwaps.filter((s) => s.side === 'BUY').slice(0, 4);
      signals.push({
        id: `sig-buy-pressure-${timeframe}`,
        state: 'ALICI BASKISI',
        title: `Alıcı agresörlüğünde belirgin üstünlük (${config.windowLabel})`,
        triggerCondition: `${config.windowLabel} penceresinde dengesizlik ≥ +%22 (${sourceBasis}).`,
        evidenceSummary: `DEX alım: ${totalDexBuy.toFixed(2)} vs satım: ${totalDexSell.toFixed(2)} ${token.symbol} (${windowSwaps.length} swap) · Binance alım: ${totalBnBuy.toFixed(2)} vs satım: ${totalBnSell.toFixed(2)} (${windowBinanceTrades.length} aggTrade).`,
        metricsUsed: pressureMetrics,
        startedAt: pressureStart,
        expiryCondition: 'Pencere dengesizliği +%10 altına indiğinde veya satım hacmi alımı geçtiğinde sona erer.',
        reliability: pressureReliability,
        dataCoverageNote: coverageNote,
        relatedWallets: relatedSwaps.map((s) => s.walletAddress),
        relatedTxHashes: relatedSwaps.map((s) => s.txHash),
        timeframe,
      });
    } else if (primaryImbalance <= -0.22) {
      const relatedSwaps = windowSwaps.filter((s) => s.side === 'SELL').slice(0, 4);
      signals.push({
        id: `sig-sell-pressure-${timeframe}`,
        state: 'SATICI BASKISI',
        title: `Satıcı agresörlüğünde belirgin üstünlük (${config.windowLabel})`,
        triggerCondition: `${config.windowLabel} penceresinde dengesizlik ≤ -%22 (${sourceBasis}).`,
        evidenceSummary: `DEX alım: ${totalDexBuy.toFixed(2)} vs satım: ${totalDexSell.toFixed(2)} ${token.symbol} (${windowSwaps.length} swap) · Binance alım: ${totalBnBuy.toFixed(2)} vs satım: ${totalBnSell.toFixed(2)} (${windowBinanceTrades.length} aggTrade).`,
        metricsUsed: pressureMetrics,
        startedAt: pressureStart,
        expiryCondition: 'Pencere dengesizliği -%10 üzerine çıktığında veya alım hacmi baskınlaştığında sona erer.',
        reliability: pressureReliability,
        dataCoverageNote: coverageNote,
        relatedWallets: relatedSwaps.map((s) => s.walletAddress),
        relatedTxHashes: relatedSwaps.map((s) => s.txHash),
        timeframe,
      });
    } else {
      signals.push({
        id: `sig-squeeze-${timeframe}`,
        state: 'SIKIŞMA',
        title: `Dengeli akış / kararsız bant (${config.windowLabel})`,
        triggerCondition: `${config.windowLabel} penceresinde dengesizlik -%22 ile +%22 arasında (${sourceBasis}).`,
        evidenceSummary: `DEX delta: ${(totalDexBuy - totalDexSell).toFixed(2)} ${token.symbol} (${dexImbalance !== null ? `${(dexImbalance * 100).toFixed(1)}%` : 'yetersiz'}) · Binance delta: ${(totalBnBuy - totalBnSell).toFixed(2)} (${bnImbalance !== null ? `${(bnImbalance * 100).toFixed(1)}%` : 'yetersiz'}).`,
        metricsUsed: pressureMetrics,
        startedAt: pressureStart,
        expiryCondition: 'Alım veya satım dengesizliği ±%22 eşiğinin dışına çıktığında sona erer.',
        reliability: pressureReliability,
        dataCoverageNote: coverageNote,
        relatedWallets: [],
        relatedTxHashes: [],
        timeframe,
      });
    }

    // Absorption / Exhaustion check (price-flow divergence strictly inside window)
    if (recentPriceChangePct !== null && dexImbalance !== null) {
      if (recentPriceChangePct <= -0.5 && dexImbalance >= 0.15) {
        const buySwaps = windowSwaps.filter((s) => s.side === 'BUY').slice(0, 3);
        signals.push({
          id: `sig-absorption-${timeframe}`,
          state: 'SOĞURMA',
          title: `Fiyat düşerken zincir üstü alım artışı (${config.windowLabel})`,
          triggerCondition: `${config.windowLabel} fiyat değişimi ≤ -%0.5 iken DEX alım dengesizliği ≥ +%15 (min ${config.minDexSwaps} swap).`,
          evidenceSummary: `Pencere fiyatı ${recentPriceChangePct.toFixed(2)}% değişirken DEX alımları +%${(dexImbalance * 100).toFixed(1)} önde (${windowSwaps.length} swap).`,
          metricsUsed: {
            windowLabel: config.windowLabel,
            priceChangePct: Number(recentPriceChangePct.toFixed(2)),
            dexImbalancePct: Number((dexImbalance * 100).toFixed(1)),
            dexSwapCount: windowSwaps.length,
          },
          startedAt: priceBuckets[0]?.timestamp ?? windowStartMs,
          expiryCondition: 'Fiyat toparlandığında veya DEX alım baskısı kaybolduğunda sona erer.',
          reliability: dexSpanPct >= 50 && windowSwaps.length >= config.minDexSwaps * 2 ? 'ORTA' : 'DÜŞÜK',
          dataCoverageNote: coverageNote,
          relatedWallets: buySwaps.map((s) => s.walletAddress),
          relatedTxHashes: buySwaps.map((s) => s.txHash),
          timeframe,
        });
      } else if (recentPriceChangePct >= 0.5 && dexImbalance <= -0.15) {
        const sellSwaps = windowSwaps.filter((s) => s.side === 'SELL').slice(0, 3);
        signals.push({
          id: `sig-exhaustion-${timeframe}`,
          state: 'TÜKENME',
          title: `Fiyat yükselirken zincir üstü satış artışı (${config.windowLabel})`,
          triggerCondition: `${config.windowLabel} fiyat değişimi ≥ +%0.5 iken DEX satım dengesizliği ≤ -%15 (min ${config.minDexSwaps} swap).`,
          evidenceSummary: `Pencere fiyatı +${recentPriceChangePct.toFixed(2)}% değişirken DEX satışları %${(dexImbalance * 100).toFixed(1)} önde (${windowSwaps.length} swap).`,
          metricsUsed: {
            windowLabel: config.windowLabel,
            priceChangePct: Number(recentPriceChangePct.toFixed(2)),
            dexImbalancePct: Number((dexImbalance * 100).toFixed(1)),
            dexSwapCount: windowSwaps.length,
          },
          startedAt: priceBuckets[0]?.timestamp ?? windowStartMs,
          expiryCondition: 'Fiyat geri çekildiğinde veya alım hacmi satışları karşıladığında sona erer.',
          reliability: dexSpanPct >= 50 && windowSwaps.length >= config.minDexSwaps * 2 ? 'ORTA' : 'DÜŞÜK',
          dataCoverageNote: coverageNote,
          relatedWallets: sellSwaps.map((s) => s.walletAddress),
          relatedTxHashes: sellSwaps.map((s) => s.txHash),
          timeframe,
        });
      }
    }
  }

  // Whale Accumulation / Distribution — strict multi-factor rule (swap-only directional flow, materiality, imbalance, persistence)
  const whaleSet = new Set(wallets.filter((w) => w.categories.includes('WHALE')).map((w) => w.address));
  let whaleBuySwap = 0;
  let whaleSellSwap = 0;
  const whaleSwapBuckets = new Set<number>();
  const whaleUniqueWallets = new Set<string>();
  const whaleDirectionalSwaps: NormalizedSwapEvent[] = [];

  if (whaleSet.size > 0) {
    for (const s of windowSwaps) {
      if (!whaleSet.has(s.walletAddress)) continue;
      const amt = s.tokenAmount ?? 0;
      if (amt <= 0) continue;
      if (s.side === 'BUY') {
        whaleBuySwap += amt;
        whaleSwapBuckets.add(Math.floor(s.timestamp / bucketMs) * bucketMs);
        whaleUniqueWallets.add(s.walletAddress);
        whaleDirectionalSwaps.push(s);
      } else if (s.side === 'SELL') {
        whaleSellSwap += amt;
        whaleSwapBuckets.add(Math.floor(s.timestamp / bucketMs) * bucketMs);
        whaleUniqueWallets.add(s.walletAddress);
        whaleDirectionalSwaps.push(s);
      }
    }
  }

  let whaleTransferIn = 0;
  let whaleTransferOut = 0;
  let whaleTransferCount = 0;
  if (whaleSet.size > 0) {
    for (const t of windowTransfers) {
      const amt = t.amount ?? 0;
      if (amt <= 0) continue;
      const toWhale = whaleSet.has(t.toAddress);
      const fromWhale = whaleSet.has(t.fromAddress);
      if (toWhale && !fromWhale) {
        whaleTransferIn += amt;
        whaleTransferCount += 1;
      } else if (fromWhale && !toWhale) {
        whaleTransferOut += amt;
        whaleTransferCount += 1;
      }
    }
  }

  const whaleWindowBuckets = windowSeries.filter((p) => p.whaleNetFlow !== null);
  const usesWalletSwaps = whaleSet.size > 0;
  const whaleNetSwap = usesWalletSwaps
    ? whaleBuySwap - whaleSellSwap
    : whaleWindowBuckets.reduce((acc, p) => acc + (p.whaleNetFlow ?? 0), 0);
  const whaleGrossSwap = usesWalletSwaps
    ? whaleBuySwap + whaleSellSwap
    : whaleWindowBuckets.reduce((acc, p) => acc + Math.abs(p.whaleNetFlow ?? 0), 0);
  const whaleActiveBucketCount = usesWalletSwaps ? whaleSwapBuckets.size : whaleWindowBuckets.length;
  const whaleImbalanceRatio = whaleGrossSwap > 0 ? whaleNetSwap / whaleGrossSwap : 0;

  const hasWhaleThreshold = whaleThresholdTokens !== null && whaleThresholdTokens > 0;
  const minRequiredNet = hasWhaleThreshold ? whaleThresholdTokens * config.whaleMinThresholdRatio : null;
  const passesMateriality = minRequiredNet !== null && Math.abs(whaleNetSwap) >= minRequiredNet;
  const passesImbalance = Math.abs(whaleImbalanceRatio) >= config.whaleMinImbalanceRatio;
  const passesPersistence =
    whaleActiveBucketCount >= config.minWhaleBuckets ||
    (whaleUniqueWallets.size >= 2 && hasWhaleThreshold && Math.abs(whaleNetSwap) >= whaleThresholdTokens);

  const whaleTransferNote =
    whaleTransferCount > 0
      ? ` (Swap dışı transferler ayrı tutuldu: ${whaleTransferCount} adet, net ${(whaleTransferIn - whaleTransferOut).toFixed(2)} ${token.symbol} — alım/satım sayılmaz.)`
      : '';

  if (whaleActiveBucketCount >= 1 || whaleTransferCount > 0) {
    if (passesMateriality && passesImbalance && passesPersistence && whaleNetSwap > 0) {
      const topBuys = whaleDirectionalSwaps
        .filter((s) => s.side === 'BUY')
        .sort((a, b) => (b.tokenAmount ?? 0) - (a.tokenAmount ?? 0))
        .slice(0, 4);
      const isHigh =
        hasWhaleThreshold &&
        whaleNetSwap >= whaleThresholdTokens * 2 &&
        whaleImbalanceRatio >= 0.5 &&
        whaleActiveBucketCount >= config.minWhaleBuckets + 1 &&
        whaleUniqueWallets.size >= 2 &&
        dexSpanPct >= 50;
      signals.push({
        id: `sig-accum-${timeframe}`,
        state: 'BİRİKİM',
        title: `Büyük cüzdan adaylarında anlamlı net alım (${config.windowLabel})`,
        triggerCondition: `|Net DEX swap| ≥ ${(minRequiredNet ?? 0).toFixed(2)} ${token.symbol} (%${config.whaleMinThresholdRatio * 100} eşik), dengesizlik ≥ +%${config.whaleMinImbalanceRatio * 100}, süreklilik (≥${config.minWhaleBuckets} mum veya ≥2 cüzdan & ≥1× eşik).`,
        evidenceSummary: `Net alım: +${whaleNetSwap.toFixed(2)} ${token.symbol} (brüt ${whaleGrossSwap.toFixed(2)}, dengesizlik +%${(whaleImbalanceRatio * 100).toFixed(1)}, ${whaleActiveBucketCount} mum, ${whaleUniqueWallets.size} büyük cüzdan adayı).${whaleTransferNote}`,
        metricsUsed: {
          windowLabel: config.windowLabel,
          whaleNetSwap: Number(whaleNetSwap.toFixed(2)),
          whaleGrossSwap: Number(whaleGrossSwap.toFixed(2)),
          whaleImbalancePct: Number((whaleImbalanceRatio * 100).toFixed(1)),
          minRequiredNet: minRequiredNet !== null ? Number(minRequiredNet.toFixed(2)) : null,
          whaleActiveBuckets: whaleActiveBucketCount,
          whaleUniqueWallets: whaleUniqueWallets.size,
          whaleNonSwapTransfers: whaleTransferCount,
          dexCoveragePct: dexSpanPct,
        },
        startedAt: topBuys[topBuys.length - 1]?.timestamp ?? windowStartMs,
        expiryCondition: 'Pencere içi büyük cüzdan net alımı eşiğin altına indiğinde veya dengesizlik %15 altına düştüğünde sona erer.',
        reliability: dexSpanPct < 35 ? 'DÜŞÜK' : isHigh ? 'YÜKSEK' : 'ORTA',
        dataCoverageNote: `${coverageNote} Büyük cüzdan etiketi dinamik eşikle atanır; kişi/fon kimliği doğrulanmamıştır.`,
        relatedWallets: Array.from(new Set(topBuys.map((s) => s.walletAddress))),
        relatedTxHashes: topBuys.map((s) => s.txHash),
        timeframe,
      });
    } else if (passesMateriality && passesImbalance && passesPersistence && whaleNetSwap < 0) {
      const topSells = whaleDirectionalSwaps
        .filter((s) => s.side === 'SELL')
        .sort((a, b) => (b.tokenAmount ?? 0) - (a.tokenAmount ?? 0))
        .slice(0, 4);
      const isHigh =
        hasWhaleThreshold &&
        Math.abs(whaleNetSwap) >= whaleThresholdTokens * 2 &&
        Math.abs(whaleImbalanceRatio) >= 0.5 &&
        whaleActiveBucketCount >= config.minWhaleBuckets + 1 &&
        whaleUniqueWallets.size >= 2 &&
        dexSpanPct >= 50;
      signals.push({
        id: `sig-distrib-${timeframe}`,
        state: 'DAĞITIM',
        title: `Büyük cüzdan adaylarında anlamlı net satış (${config.windowLabel})`,
        triggerCondition: `|Net DEX swap| ≥ ${(minRequiredNet ?? 0).toFixed(2)} ${token.symbol} (%${config.whaleMinThresholdRatio * 100} eşik), dengesizlik ≤ -%${config.whaleMinImbalanceRatio * 100}, süreklilik (≥${config.minWhaleBuckets} mum veya ≥2 cüzdan & ≥1× eşik).`,
        evidenceSummary: `Net satış: ${whaleNetSwap.toFixed(2)} ${token.symbol} (brüt ${whaleGrossSwap.toFixed(2)}, dengesizlik %${(whaleImbalanceRatio * 100).toFixed(1)}, ${whaleActiveBucketCount} mum, ${whaleUniqueWallets.size} büyük cüzdan adayı).${whaleTransferNote}`,
        metricsUsed: {
          windowLabel: config.windowLabel,
          whaleNetSwap: Number(whaleNetSwap.toFixed(2)),
          whaleGrossSwap: Number(whaleGrossSwap.toFixed(2)),
          whaleImbalancePct: Number((whaleImbalanceRatio * 100).toFixed(1)),
          minRequiredNet: minRequiredNet !== null ? Number(minRequiredNet.toFixed(2)) : null,
          whaleActiveBuckets: whaleActiveBucketCount,
          whaleUniqueWallets: whaleUniqueWallets.size,
          whaleNonSwapTransfers: whaleTransferCount,
          dexCoveragePct: dexSpanPct,
        },
        startedAt: topSells[topSells.length - 1]?.timestamp ?? windowStartMs,
        expiryCondition: 'Pencere içi büyük cüzdan net satışı eşiğin altına indiğinde veya dengesizlik -%15 üzerine çıktığında sona erer.',
        reliability: dexSpanPct < 35 ? 'DÜŞÜK' : isHigh ? 'YÜKSEK' : 'ORTA',
        dataCoverageNote: `${coverageNote} Büyük cüzdan etiketi dinamik eşikle atanır; kişi/fon kimliği doğrulanmamıştır.`,
        relatedWallets: Array.from(new Set(topSells.map((s) => s.walletAddress))),
        relatedTxHashes: topSells.map((s) => s.txHash),
        timeframe,
      });
    } else {
      const reasons: string[] = [];
      if (!hasWhaleThreshold) {
        reasons.push('dinamik büyük cüzdan eşiği hesaplanamadı');
      } else if (!passesMateriality) {
        reasons.push(
          `|net|=${Math.abs(whaleNetSwap).toFixed(2)} < eşik=${minRequiredNet?.toFixed(2)} ${token.symbol} (%${((Math.abs(whaleNetSwap) / whaleThresholdTokens) * 100).toFixed(2)})`,
        );
      }
      if (!passesImbalance) {
        reasons.push(
          `dengesizlik=%${(Math.abs(whaleImbalanceRatio) * 100).toFixed(1)} < %${(config.whaleMinImbalanceRatio * 100).toFixed(0)}`,
        );
      }
      if (!passesPersistence) {
        reasons.push(`süreklilik yetersiz (${whaleActiveBucketCount}/${config.minWhaleBuckets} mum, ${whaleUniqueWallets.size} cüzdan)`);
      }
      signals.push({
        id: `sig-whale-neutral-${timeframe}`,
        state: 'BELİRSİZ',
        title: `Büyük cüzdan akışı eşik altı / yönsüz (${config.windowLabel})`,
        triggerCondition: `Birikim/Dağıtım için ≥0.5× dinamik eşik, ≥%30 net dengesizlik ve ≥${config.minWhaleBuckets} mum süreklilik gerekir.`,
        evidenceSummary: `Gözlenen DEX swap net: ${whaleNetSwap >= 0 ? '+' : ''}${whaleNetSwap.toFixed(2)} ${token.symbol} (brüt ${whaleGrossSwap.toFixed(2)}). Birikim/Dağıtım sayılmadı: ${reasons.join(' · ')}.${whaleTransferNote}`,
        metricsUsed: {
          windowLabel: config.windowLabel,
          whaleNetSwap: Number(whaleNetSwap.toFixed(2)),
          whaleGrossSwap: Number(whaleGrossSwap.toFixed(2)),
          whaleImbalancePct: Number((whaleImbalanceRatio * 100).toFixed(1)),
          minRequiredNet: minRequiredNet !== null ? Number(minRequiredNet.toFixed(2)) : null,
          whaleActiveBuckets: whaleActiveBucketCount,
          whaleUniqueWallets: whaleUniqueWallets.size,
          whaleNonSwapTransfers: whaleTransferCount,
          dexCoveragePct: dexSpanPct,
        },
        startedAt: whaleDirectionalSwaps[0]?.timestamp ?? windowStartMs,
        expiryCondition: 'Büyük cüzdan DEX swap hacmi eşik, dengesizlik ve süreklilik şartlarını birlikte sağladığında güncellenir.',
        reliability: 'DÜŞÜK',
        dataCoverageNote: `${coverageNote} Küçük/dengeli balina işlemleri tek başına BİRİKİM veya DAĞITIM olarak etiketlenmez.`,
        relatedWallets: [],
        relatedTxHashes: [],
        timeframe,
      });
    }
  }

  // Anomaly signal (strictly inside window)
  const highAnomalies = windowAnomalies.filter((a) => a.severity === 'HIGH');
  if (highAnomalies.length > 0) {
    signals.push({
      id: `sig-anomaly-${timeframe}`,
      state: 'ANOMALİ',
      title: `${highAnomalies.length} yüksek öncelikli anomali (${config.windowLabel})`,
      triggerCondition: `${config.windowLabel} penceresinde en az 1 HIGH seviyeli hacim/satış anomalisi.`,
      evidenceSummary: highAnomalies[0].description,
      metricsUsed: {
        windowLabel: config.windowLabel,
        highAnomalyCount: highAnomalies.length,
        totalWindowAnomalies: windowAnomalies.length,
      },
      startedAt: highAnomalies[0].timestamp,
      expiryCondition: 'Anomali olayları aktif zaman dilimi penceresinden çıktığında sona erer.',
      reliability: 'YÜKSEK',
      dataCoverageNote: highAnomalies[0].rawEvidence,
      relatedWallets: highAnomalies[0].relatedWallets,
      relatedTxHashes: highAnomalies[0].relatedTxHashes,
      timeframe,
    });
  }

  return signals;
}
