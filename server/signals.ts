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

export function detectAnomalies(params: {
  token: TokenInfo;
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  binanceTrades: BinanceTradeEvent[];
  wallets: WalletMetricRow[];
  whaleThresholdTokens: number | null;
}): AnomalyEventItem[] {
  const { token, swaps, transfers, binanceTrades, wallets, whaleThresholdTokens } = params;
  const anomalies: AnomalyEventItem[] = [];
  const now = Date.now();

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
        comparisonPeriod: 'Dinamik token likidite/dağılım eşiği',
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
        comparisonPeriod: '2× dinamik büyük cüzdan eşiği',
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
        comparisonPeriod: '20 saniyelik kayan pencere (≥3 adres eşiği)',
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

  // 3. Unusual Binance Spot trade volume spike (compare top trade vs median)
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
        description: `Tekil aggTrade (${largest.aggressorSide} agresör) son ${binanceTrades.length} işlemin medyanının ${(largest.quantity / median).toFixed(1)} katı.`,
        rawEvidence: `Miktar: ${largest.quantity.toFixed(4)} | Fiyat: ${largest.price} | aggTradeId: ${largest.aggTradeId} | Cüzdan kimliği yok`,
        comparisonPeriod: `Son ${binanceTrades.length} Binance Spot işlemi medyanı`,
        observedValue: largest.quantity,
        baselineValue: median,
        unit: token.symbol,
        timestamp: largest.timestamp,
        relatedWallets: [],
        relatedTxHashes: [],
      });
    }
  }

  // 4. New wallet surge
  const newWallets = wallets.filter((w) => w.categories.includes('NEW_WALLET'));
  if (newWallets.length >= 5) {
    anomalies.push({
      id: `anom-newwallet-${Math.floor(now / 600_000)}`,
      type: 'NEW_WALLET_SURGE',
      severity: 'INFO',
      title: 'Yeni cüzdan girişinde artış',
      description: `Son tarama penceresinde ${newWallets.length} yeni adres ilk kez görüldü.`,
      rawEvidence: `${newWallets.length} adres düşük işlem geçmişiyle pencereye girdi.`,
      comparisonPeriod: 'Aktif tarama penceresi',
      observedValue: newWallets.length,
      baselineValue: 5,
      unit: 'cüzdan',
      timestamp: now,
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
  binanceTrades: BinanceTradeEvent[];
  anomalies: AnomalyEventItem[];
}): SignalEventItem[] {
  const { token, timeframe, series, swaps, binanceTrades, anomalies } = params;
  const signals: SignalEventItem[] = [];
  const now = Date.now();

  const onChainBuckets = series.filter((p) => p.hasOnChainData);
  const binanceBuckets = series.filter((p) => p.hasBinanceData);
  const priceBuckets = series.filter((p) => p.hasPriceData);

  const totalDexBuy = swaps.filter((s) => s.side === 'BUY').reduce((a, s) => a + (s.tokenAmount ?? 0), 0);
  const totalDexSell = swaps.filter((s) => s.side === 'SELL').reduce((a, s) => a + (s.tokenAmount ?? 0), 0);
  const totalDexVol = totalDexBuy + totalDexSell;

  const totalBnBuy = binanceTrades.filter((t) => t.aggressorSide === 'BUY').reduce((a, t) => a + t.quantity, 0);
  const totalBnSell = binanceTrades.filter((t) => t.aggressorSide === 'SELL').reduce((a, t) => a + t.quantity, 0);
  const totalBnVol = totalBnBuy + totalBnSell;

  const recentPriceChangePct =
    priceBuckets.length >= 6 && priceBuckets[priceBuckets.length - 6].close
      ? (((priceBuckets[priceBuckets.length - 1].close ?? 0) - (priceBuckets[priceBuckets.length - 6].close ?? 0)) /
          (priceBuckets[priceBuckets.length - 6].close ?? 1)) *
        100
      : null;

  const coverageNote = `DEX swap: ${swaps.length} · Binance aggTrade: ${binanceTrades.length} · OHLCV mum: ${priceBuckets.length}`;

  if (totalDexVol === 0 && totalBnVol === 0) {
    signals.push({
      id: `sig-uncertain-${timeframe}`,
      state: 'BELİRSİZ',
      title: 'Yetersiz doğrulanmış akış verisi',
      triggerCondition: 'DEX swap ve Binance Spot örnek hacmi sıfır.',
      evidenceSummary: 'Gerçek işlem akışı olmadan yönlü sinyal üretilmez.',
      metricsUsed: { dexSwapCount: swaps.length, binanceTradeCount: binanceTrades.length },
      startedAt: now,
      expiryCondition: 'En az 3 doğrulanmış swap veya 20 Binance aggTrade alındığında yeniden değerlendirilir.',
      reliability: 'DÜŞÜK',
      dataCoverageNote: coverageNote,
      relatedWallets: [],
      relatedTxHashes: [],
      timeframe,
    });
    return signals;
  }

  // Buyer / Seller Pressure
  const dexImbalance = totalDexVol > 0 ? (totalDexBuy - totalDexSell) / totalDexVol : null;
  const bnImbalance = totalBnVol > 0 ? (totalBnBuy - totalBnSell) / totalBnVol : null;
  const primaryImbalance =
    dexImbalance !== null && bnImbalance !== null
      ? (dexImbalance + bnImbalance) / 2
      : (dexImbalance ?? bnImbalance ?? 0);

  if (primaryImbalance >= 0.22) {
    const relatedSwaps = swaps.filter((s) => s.side === 'BUY').slice(0, 4);
    signals.push({
      id: `sig-buy-pressure-${timeframe}`,
      state: 'ALICI BASKISI',
      title: 'Alıcı agresörlüğünde belirgin üstünlük',
      triggerCondition: 'DEX ve/veya Binance Spot alım-satım dengesizliği ≥ +%22.',
      evidenceSummary: `DEX alım: ${totalDexBuy.toFixed(2)} vs satım: ${totalDexSell.toFixed(2)} ${token.symbol} | Binance alım: ${totalBnBuy.toFixed(2)} vs satım: ${totalBnSell.toFixed(2)}.`,
      metricsUsed: {
        dexImbalancePct: dexImbalance !== null ? Number((dexImbalance * 100).toFixed(1)) : null,
        binanceImbalancePct: bnImbalance !== null ? Number((bnImbalance * 100).toFixed(1)) : null,
        priceChangePct: recentPriceChangePct !== null ? Number(recentPriceChangePct.toFixed(2)) : null,
      },
      startedAt: onChainBuckets[onChainBuckets.length - 1]?.timestamp ?? binanceBuckets[binanceBuckets.length - 1]?.timestamp ?? now,
      expiryCondition: 'Dengesizlik +%10 altına indiğinde veya satım hacmi alımı geçtiğinde sona erer.',
      reliability: swaps.length >= 10 && binanceTrades.length >= 40 ? 'YÜKSEK' : 'ORTA',
      dataCoverageNote: coverageNote,
      relatedWallets: relatedSwaps.map((s) => s.walletAddress),
      relatedTxHashes: relatedSwaps.map((s) => s.txHash),
      timeframe,
    });
  } else if (primaryImbalance <= -0.22) {
    const relatedSwaps = swaps.filter((s) => s.side === 'SELL').slice(0, 4);
    signals.push({
      id: `sig-sell-pressure-${timeframe}`,
      state: 'SATICI BASKISI',
      title: 'Satıcı agresörlüğünde belirgin üstünlük',
      triggerCondition: 'DEX ve/veya Binance Spot alım-satım dengesizliği ≤ -%22.',
      evidenceSummary: `DEX alım: ${totalDexBuy.toFixed(2)} vs satım: ${totalDexSell.toFixed(2)} ${token.symbol} | Binance alım: ${totalBnBuy.toFixed(2)} vs satım: ${totalBnSell.toFixed(2)}.`,
      metricsUsed: {
        dexImbalancePct: dexImbalance !== null ? Number((dexImbalance * 100).toFixed(1)) : null,
        binanceImbalancePct: bnImbalance !== null ? Number((bnImbalance * 100).toFixed(1)) : null,
        priceChangePct: recentPriceChangePct !== null ? Number(recentPriceChangePct.toFixed(2)) : null,
      },
      startedAt: onChainBuckets[onChainBuckets.length - 1]?.timestamp ?? binanceBuckets[binanceBuckets.length - 1]?.timestamp ?? now,
      expiryCondition: 'Dengesizlik -%10 üzerine çıktığında veya alım hacmi baskınlaştığında sona erer.',
      reliability: swaps.length >= 10 && binanceTrades.length >= 40 ? 'YÜKSEK' : 'ORTA',
      dataCoverageNote: coverageNote,
      relatedWallets: relatedSwaps.map((s) => s.walletAddress),
      relatedTxHashes: relatedSwaps.map((s) => s.txHash),
      timeframe,
    });
  } else {
    signals.push({
      id: `sig-squeeze-${timeframe}`,
      state: 'SIKIŞMA',
      title: 'Dengeli alım-satım akışı / kararsız bant',
      triggerCondition: 'Dengesizlik -%22 ile +%22 arasında; net yön oluşmadı.',
      evidenceSummary: `DEX delta: ${(totalDexBuy - totalDexSell).toFixed(2)} ${token.symbol} · Binance delta: ${(totalBnBuy - totalBnSell).toFixed(2)}.`,
      metricsUsed: {
        dexImbalancePct: dexImbalance !== null ? Number((dexImbalance * 100).toFixed(1)) : null,
        binanceImbalancePct: bnImbalance !== null ? Number((bnImbalance * 100).toFixed(1)) : null,
      },
      startedAt: now,
      expiryCondition: 'Alım veya satım dengesizliği ±%22 eşiğinin dışına çıktığında sona erer.',
      reliability: 'ORTA',
      dataCoverageNote: coverageNote,
      relatedWallets: [],
      relatedTxHashes: [],
      timeframe,
    });
  }

  // Absorption / Exhaustion check (price-flow divergence)
  if (recentPriceChangePct !== null && dexImbalance !== null) {
    if (recentPriceChangePct <= -0.5 && dexImbalance >= 0.15) {
      signals.push({
        id: `sig-absorption-${timeframe}`,
        state: 'SOĞURMA',
        title: 'Fiyat düşerken zincir üstü alım artışı',
        triggerCondition: 'Son 6 mum fiyat değişimi ≤ -%0.5 iken DEX alım dengesizliği ≥ +%15.',
        evidenceSummary: `Fiyat ${recentPriceChangePct.toFixed(2)}% değişirken DEX alımları %${(dexImbalance * 100).toFixed(1)} önde.`,
        metricsUsed: { priceChangePct: Number(recentPriceChangePct.toFixed(2)), dexImbalancePct: Number((dexImbalance * 100).toFixed(1)) },
        startedAt: priceBuckets[priceBuckets.length - 1]?.timestamp ?? now,
        expiryCondition: 'Fiyat toparlandığında veya DEX alım baskısı kaybolduğunda sona erer.',
        reliability: swaps.length >= 10 ? 'ORTA' : 'DÜŞÜK',
        dataCoverageNote: coverageNote,
        relatedWallets: swaps.filter((s) => s.side === 'BUY').slice(0, 3).map((s) => s.walletAddress),
        relatedTxHashes: swaps.filter((s) => s.side === 'BUY').slice(0, 3).map((s) => s.txHash),
        timeframe,
      });
    } else if (recentPriceChangePct >= 0.5 && dexImbalance <= -0.15) {
      signals.push({
        id: `sig-exhaustion-${timeframe}`,
        state: 'TÜKENME',
        title: 'Fiyat yükselirken zincir üstü satış artışı',
        triggerCondition: 'Son 6 mum fiyat değişimi ≥ +%0.5 iken DEX satım dengesizliği ≤ -%15.',
        evidenceSummary: `Fiyat +${recentPriceChangePct.toFixed(2)}% değişirken DEX satışları önde (%${(dexImbalance * 100).toFixed(1)}).`,
        metricsUsed: { priceChangePct: Number(recentPriceChangePct.toFixed(2)), dexImbalancePct: Number((dexImbalance * 100).toFixed(1)) },
        startedAt: priceBuckets[priceBuckets.length - 1]?.timestamp ?? now,
        expiryCondition: 'Fiyat geri çekildiğinde veya alım hacmi satışları karşıladığında sona erer.',
        reliability: swaps.length >= 10 ? 'ORTA' : 'DÜŞÜK',
        dataCoverageNote: coverageNote,
        relatedWallets: swaps.filter((s) => s.side === 'SELL').slice(0, 3).map((s) => s.walletAddress),
        relatedTxHashes: swaps.filter((s) => s.side === 'SELL').slice(0, 3).map((s) => s.txHash),
        timeframe,
      });
    }
  }

  // Whale Accumulation / Distribution
  const whaleNetSum = series.reduce((acc, p) => acc + (p.whaleNetFlow ?? 0), 0);
  const whaleSampleCount = series.filter((p) => p.whaleNetFlow !== null).length;
  if (whaleSampleCount >= 1 && whaleNetSum > 0) {
    signals.push({
      id: `sig-accum-${timeframe}`,
      state: 'BİRİKİM',
      title: 'Büyük cüzdan adaylarında net giriş',
      triggerCondition: 'Dinamik eşiği aşan cüzdanların toplam net akışı pozitif.',
      evidenceSummary: `Toplam net akış: +${whaleNetSum.toFixed(2)} ${token.symbol} (${whaleSampleCount} zaman diliminde gözlemlendi).`,
      metricsUsed: { whaleNetSum: Number(whaleNetSum.toFixed(2)), whaleActiveBuckets: whaleSampleCount },
      startedAt: now,
      expiryCondition: 'Kümülatif büyük cüzdan net akışı negatife döndüğünde sona erer.',
      reliability: whaleSampleCount >= 3 ? 'ORTA' : 'DÜŞÜK',
      dataCoverageNote: 'Büyük cüzdan etiketi dinamik eşikle atanır; kişi/fon kimliği doğrulanmamıştır.',
      relatedWallets: [],
      relatedTxHashes: [],
      timeframe,
    });
  } else if (whaleSampleCount >= 1 && whaleNetSum < 0) {
    signals.push({
      id: `sig-distrib-${timeframe}`,
      state: 'DAĞITIM',
      title: 'Büyük cüzdan adaylarında net çıkış',
      triggerCondition: 'Dinamik eşiği aşan cüzdanların toplam net akışı negatif.',
      evidenceSummary: `Toplam net akış: ${whaleNetSum.toFixed(2)} ${token.symbol} (${whaleSampleCount} zaman diliminde gözlemlendi).`,
      metricsUsed: { whaleNetSum: Number(whaleNetSum.toFixed(2)), whaleActiveBuckets: whaleSampleCount },
      startedAt: now,
      expiryCondition: 'Kümülatif büyük cüzdan net akışı pozitife döndüğünde sona erer.',
      reliability: whaleSampleCount >= 3 ? 'ORTA' : 'DÜŞÜK',
      dataCoverageNote: 'Büyük cüzdan çıkışı transfer veya swap olabilir; satım kanıtı için işlem detayını inceleyin.',
      relatedWallets: [],
      relatedTxHashes: [],
      timeframe,
    });
  }

  // Anomaly signal
  const highAnomalies = anomalies.filter((a) => a.severity === 'HIGH');
  if (highAnomalies.length > 0) {
    signals.push({
      id: `sig-anomaly-${timeframe}`,
      state: 'ANOMALİ',
      title: `${highAnomalies.length} yüksek öncelikli anomali tespit edildi`,
      triggerCondition: 'En az 1 HIGH seviyeli hacim/satış anomalisi.',
      evidenceSummary: highAnomalies[0].description,
      metricsUsed: { highAnomalyCount: highAnomalies.length, totalAnomalies: anomalies.length },
      startedAt: highAnomalies[0].timestamp,
      expiryCondition: 'Anomali olayları aktif pencereden çıktığında sona erer.',
      reliability: 'YÜKSEK',
      dataCoverageNote: highAnomalies[0].rawEvidence,
      relatedWallets: highAnomalies[0].relatedWallets,
      relatedTxHashes: highAnomalies[0].relatedTxHashes,
      timeframe,
    });
  }

  return signals;
}
