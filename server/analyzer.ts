import type {
  AddressEntityType,
  NormalizedSwapEvent,
  NormalizedTransferEvent,
  PoolInfo,
  SupportedChainId,
  TokenInfo,
  WalletCategory,
  WalletMetricRow,
  WalletRelationshipEdge,
} from '../src/types/wfi.ts';
import { getChainConfigs, normalizeAddress } from './config.ts';
import { queryEntityType, queryWalletBalanceCache } from './db.ts';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export function computeDynamicWhaleThreshold(
  token: TokenInfo,
  swaps: NormalizedSwapEvent[],
  transfers: NormalizedTransferEvent[],
  knownPoolSet: Set<string>,
): { thresholdTokens: number | null; basis: string } {
  const volumes: number[] = [];
  for (const s of swaps) {
    if (s.tokenAmount !== null && s.tokenAmount > 0 && !knownPoolSet.has(s.walletAddress)) {
      volumes.push(s.tokenAmount);
    }
  }
  for (const t of transfers) {
    if (!t.isSwapRelated && t.amount !== null && t.amount > 0 && !knownPoolSet.has(t.fromAddress) && !knownPoolSet.has(t.toAddress)) {
      volumes.push(t.amount);
    }
  }

  // Option 1: combine distribution 90th percentile with real liquidity/supply reference if available
  const candidates: string[] = [];
  let thresholdFromDist: number | null = null;
  if (volumes.length >= 10) {
    const sorted = [...volumes].sort((a, b) => a - b);
    const p90Index = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9));
    thresholdFromDist = sorted[p90Index];
    candidates.push(`gözlemlenen P90=${thresholdFromDist.toFixed(2)} (${volumes.length} olay)`);
  }

  let thresholdFromLiquidity: number | null = null;
  if (token.liquidityUsd && token.liquidityUsd > 0 && token.priceUsd && token.priceUsd > 0) {
    // 0.25% of observed DEX pool liquidity expressed in tokens
    thresholdFromLiquidity = (token.liquidityUsd * 0.0025) / token.priceUsd;
    candidates.push(`likidite %0.25=${thresholdFromLiquidity.toFixed(2)}`);
  }

  let thresholdFromSupply: number | null = null;
  if (token.totalSupplyFormatted && token.totalSupplyFormatted > 0) {
    // 0.01% of total supply expressed in tokens
    thresholdFromSupply = token.totalSupplyFormatted * 0.0001;
    candidates.push(`toplam arz %0.01=${thresholdFromSupply.toFixed(2)}`);
  }

  if (thresholdFromDist !== null && thresholdFromLiquidity !== null) {
    const val = Math.max(thresholdFromDist, thresholdFromLiquidity * 0.5);
    return {
      thresholdTokens: val,
      basis: `Dinamik eşik (${candidates.join(' · ')}) — sabit/rastgele miktar kullanılmadı.`,
    };
  }
  if (thresholdFromDist !== null) {
    return {
      thresholdTokens: thresholdFromDist,
      basis: `Dinamik dağılım eşiği (${candidates.join(' · ')}).`,
    };
  }
  if (thresholdFromLiquidity !== null) {
    return {
      thresholdTokens: thresholdFromLiquidity,
      basis: `Likidite tabanlı eşik (${candidates.join(' · ')}).`,
    };
  }
  if (thresholdFromSupply !== null) {
    return {
      thresholdTokens: thresholdFromSupply,
      basis: `Arz tabanlı eşik (${candidates.join(' · ')}).`,
    };
  }
  return {
    thresholdTokens: null,
    basis: 'Yeterli likidite, arz veya işlem dağılımı verisi olmadığından dinamik balina eşiği hesaplanamadı.',
  };
}

interface WalletAccumulator {
  address: string;
  firstSeenAt: number;
  lastSeenAt: number;
  totalInflow: number;
  totalOutflow: number;
  buyCount: number;
  sellCount: number;
  buyVolume: number;
  sellVolume: number;
  buyVolumeUsdSum: number;
  sellVolumeUsdSum: number;
  hasBuyUsd: boolean;
  hasSellUsd: boolean;
  txHashes: Set<string>;
  txSizes: number[];
  dexInteractionCount: number;
  exchangeInteractionCount: number;
  firstBuyPriceUsd: number | null;
  firstBuyTs: number;
  fifoLots: Array<{ amount: number; priceUsd: number }>;
  realizedPnlUsd: number;
  hasRealizedPnl: boolean;
  hasCostBasis: boolean;
  unpricedBuyCount: number;
  unpricedSellCount: number;
  hasTransferOnlyEvents: boolean;
}

export function analyzeWallets(
  chainId: SupportedChainId,
  token: TokenInfo,
  swaps: NormalizedSwapEvent[],
  transfers: NormalizedTransferEvent[],
  pools: PoolInfo[],
  whaleThresholdTokens: number | null,
): WalletMetricRow[] {
  const cfg = getChainConfigs()[chainId];
  const poolSet = new Set(pools.map((p) => normalizeAddress(p.address)));
  const accMap = new Map<string, WalletAccumulator>();

  function getAcc(address: string, ts: number): WalletAccumulator {
    const clean = normalizeAddress(address);
    let acc = accMap.get(clean);
    if (!acc) {
      acc = {
        address: clean,
        firstSeenAt: ts,
        lastSeenAt: ts,
        totalInflow: 0,
        totalOutflow: 0,
        buyCount: 0,
        sellCount: 0,
        buyVolume: 0,
        sellVolume: 0,
        buyVolumeUsdSum: 0,
        sellVolumeUsdSum: 0,
        hasBuyUsd: false,
        hasSellUsd: false,
        txHashes: new Set<string>(),
        txSizes: [],
        dexInteractionCount: 0,
        exchangeInteractionCount: 0,
        firstBuyPriceUsd: null,
        firstBuyTs: Number.MAX_SAFE_INTEGER,
        fifoLots: [],
        realizedPnlUsd: 0,
        hasRealizedPnl: false,
        hasCostBasis: false,
        unpricedBuyCount: 0,
        unpricedSellCount: 0,
        hasTransferOnlyEvents: false,
      };
      accMap.set(clean, acc);
    } else {
      acc.firstSeenAt = Math.min(acc.firstSeenAt, ts);
      acc.lastSeenAt = Math.max(acc.lastSeenAt, ts);
    }
    return acc;
  }

  // Process chronologically for FIFO accounting
  const chronoSwaps = [...swaps].sort((a, b) => a.timestamp - b.timestamp || a.logIndex - b.logIndex);
  const swapTxHashes = new Set<string>();
  const globalFirstTs = chronoSwaps[0]?.timestamp ?? transfers[transfers.length - 1]?.timestamp ?? Date.now();
  const globalLastTs = chronoSwaps[chronoSwaps.length - 1]?.timestamp ?? transfers[0]?.timestamp ?? Date.now();
  const earlyCutoffTs = globalFirstTs + (globalLastTs - globalFirstTs) * 0.2;

  for (const s of chronoSwaps) {
    swapTxHashes.add(s.txHash);
    if (s.walletAddress === ZERO_ADDRESS) {
      continue;
    }
    const acc = getAcc(s.walletAddress, s.timestamp);
    acc.txHashes.add(s.txHash);
    acc.dexInteractionCount += 1;

    const amt = s.tokenAmount ?? 0;
    if (amt > 0) {
      acc.txSizes.push(amt);
    }

    if (s.side === 'BUY') {
      acc.buyCount += 1;
      acc.buyVolume += amt;
      acc.totalInflow += amt;
      if (s.usdValue !== null) {
        acc.buyVolumeUsdSum += s.usdValue;
        acc.hasBuyUsd = true;
      }
      if (s.priceUsd !== null && Number.isFinite(s.priceUsd) && s.priceUsd > 0 && amt > 0) {
        acc.fifoLots.push({ amount: amt, priceUsd: s.priceUsd });
        acc.hasCostBasis = true;
        if (s.timestamp < acc.firstBuyTs) {
          acc.firstBuyTs = s.timestamp;
          acc.firstBuyPriceUsd = s.priceUsd;
        }
      } else if (amt > 0) {
        acc.unpricedBuyCount += 1;
      }
    } else if (s.side === 'SELL') {
      acc.sellCount += 1;
      acc.sellVolume += amt;
      acc.totalOutflow += amt;
      if (s.usdValue !== null) {
        acc.sellVolumeUsdSum += s.usdValue;
        acc.hasSellUsd = true;
      }
      if (s.priceUsd !== null && Number.isFinite(s.priceUsd) && s.priceUsd > 0 && amt > 0) {
        if (acc.fifoLots.length > 0) {
          let remaining = amt;
          while (remaining > 0 && acc.fifoLots.length > 0) {
            const lot = acc.fifoLots[0];
            const matched = Math.min(remaining, lot.amount);
            acc.realizedPnlUsd += matched * (s.priceUsd - lot.priceUsd);
            acc.hasRealizedPnl = true;
            lot.amount -= matched;
            remaining -= matched;
            if (lot.amount <= 1e-12) {
              acc.fifoLots.shift();
            }
          }
        }
      } else if (amt > 0) {
        acc.unpricedSellCount += 1;
      }
    }
  }

  // Non-swap transfers (kept strictly distinct from DEX buy/sell counts!)
  for (const t of transfers) {
    if (t.isSwapRelated || swapTxHashes.has(t.txHash)) {
      continue;
    }
    const amt = t.amount ?? 0;
    if (amt <= 0) {
      continue;
    }
    if (t.fromAddress !== ZERO_ADDRESS) {
      const fromAcc = getAcc(t.fromAddress, t.timestamp);
      fromAcc.txHashes.add(t.txHash);
      fromAcc.totalOutflow += amt;
      fromAcc.txSizes.push(amt);
      fromAcc.hasTransferOnlyEvents = true;
      if (cfg.knownExchanges[t.toAddress]) {
        fromAcc.exchangeInteractionCount += 1;
      }
    }
    if (t.toAddress !== ZERO_ADDRESS) {
      const toAcc = getAcc(t.toAddress, t.timestamp);
      toAcc.txHashes.add(t.txHash);
      toAcc.totalInflow += amt;
      toAcc.txSizes.push(amt);
      toAcc.hasTransferOnlyEvents = true;
      if (cfg.knownExchanges[t.fromAddress]) {
        toAcc.exchangeInteractionCount += 1;
      }
    }
  }

  const now = Date.now();
  const rows: WalletMetricRow[] = [];

  for (const acc of accMap.values()) {
    const netFlow = acc.totalInflow - acc.totalOutflow;
    const netFlowUsd = token.priceUsd !== null ? netFlow * token.priceUsd : null;

    let entityType: AddressEntityType = 'UNKNOWN';
    let label: string | null = null;
    let labelVerified = false;

    if (cfg.knownRouters[acc.address]) {
      entityType = 'DEX_ROUTER';
      label = cfg.knownRouters[acc.address];
      labelVerified = true;
    } else if (poolSet.has(acc.address)) {
      entityType = 'LIQUIDITY_POOL';
      label = 'Likidite Havuzu';
      labelVerified = true;
    } else if (cfg.knownBridges[acc.address]) {
      entityType = 'BRIDGE';
      label = cfg.knownBridges[acc.address];
      labelVerified = true;
    } else if (cfg.knownExchanges[acc.address]) {
      entityType = 'EXCHANGE';
      label = cfg.knownExchanges[acc.address];
      labelVerified = false;
    } else {
      const cached = queryEntityType(chainId, acc.address);
      if (cached) {
        entityType = cached.entityType;
      }
    }

    const balCache = queryWalletBalanceCache(chainId, normalizeAddress(token.address), acc.address);
    const currentBalance = balCache?.balanceFormatted ?? null;
    const balanceVerified = balCache?.verified ?? false;

    const txCount = acc.txHashes.size;
    const avgTxSize = acc.txSizes.length > 0 ? acc.txSizes.reduce((a, b) => a + b, 0) / acc.txSizes.length : null;
    const maxTxSize = acc.txSizes.length > 0 ? Math.max(...acc.txSizes) : null;
    const spanHours = Math.max(0.25, (acc.lastSeenAt - acc.firstSeenAt) / 3_600_000);
    const txFrequencyPerHour = txCount > 0 ? txCount / spanHours : null;

    // FIFO remaining cost basis & unrealized PnL — strictly marked unreliable when full history isn't indexed
    let remainingTokens = 0;
    let remainingCostUsd = 0;
    for (const lot of acc.fifoLots) {
      remainingTokens += lot.amount;
      remainingCostUsd += lot.amount * lot.priceUsd;
    }
    const costBasisUsd = acc.hasCostBasis && remainingTokens > 0 ? remainingCostUsd / remainingTokens : null;
    const unrealizedPnlUsd =
      costBasisUsd !== null && token.priceUsd !== null && remainingTokens > 0
        ? remainingTokens * (token.priceUsd - costBasisUsd)
        : null;

    const unpricedTotal = acc.unpricedBuyCount + acc.unpricedSellCount;
    const pnlReliable = false; // Short-window RPC scan cannot guarantee genesis-to-now cost basis
    const pnlNote = acc.hasCostBasis
      ? `FIFO maliyet yalnızca doğrulanmış gerçekleşme fiyatlı alımlardan hesaplandı${unpricedTotal > 0 ? ` (${unpricedTotal} fiyatsız swap hariç tutuldu)` : ''}; önceki geçmiş eksik olduğu için K/Z kesin kabul edilmez.`
      : 'İzlenen pencerede doğrulanmış fiyatlı DEX alım kaydı bulunmadığından maliyet temeli ve K/Z hesaplanamadı.';

    // Transparent behavior classification
    const categories: WalletCategory[] = [];
    const reasons: string[] = [];

    if (entityType === 'EXCHANGE') {
      categories.push('EXCHANGE');
      reasons.push(`Kamuya açık borsa etiketi eşleşti (${label}).`);
    }

    const isInfra =
      entityType === 'DEX_ROUTER' ||
      entityType === 'LIQUIDITY_POOL' ||
      entityType === 'BRIDGE' ||
      entityType === 'EXCHANGE' ||
      entityType === 'SMART_CONTRACT';
    if (!isInfra) {
      const totalActivity = acc.buyVolume + acc.sellVolume + acc.totalInflow + acc.totalOutflow;
      // A6 — WHALE etiketi tek büyük işlemle VERİLMEZ; pencere başı bakiyesine
      // göre en yüksek %10 dilimi fonksiyonun sonunda atanır (bkz. aşağı).

      if (acc.buyCount >= 1 && acc.sellCount === 0 && acc.firstSeenAt <= earlyCutoffTs && globalLastTs > globalFirstTs) {
        categories.push('EARLY_BUYER');
        reasons.push('İzlenen zaman penceresinin ilk %20 diliminde alım gerçekleştirdi.');
      }

      if (netFlow > 0 && (acc.buyVolume >= acc.sellVolume * 1.5 || (acc.totalInflow > 0 && acc.totalOutflow === 0))) {
        categories.push('ACCUMULATION');
        reasons.push(`Net giriş pozitif (+${netFlow.toFixed(2)} ${token.symbol}) ve çıkış baskısı düşük.`);
      } else if (netFlow < 0 && (acc.sellVolume >= acc.buyVolume * 1.5 || (acc.totalOutflow > 0 && acc.totalInflow === 0))) {
        categories.push('DISTRIBUTION');
        reasons.push(`Net çıkış pozitif (${netFlow.toFixed(2)} ${token.symbol}) ve satış/çıkış baskın.`);
      }

      if (txCount >= 3 && (acc.buyCount + acc.sellCount) >= 2) {
        categories.push('ACTIVE_TRADER');
        reasons.push(`İzlenen pencerede ${txCount} işlem ve ${acc.buyCount + acc.sellCount} DEX swap kaydı.`);
      }

      if (txCount >= 5 && txFrequencyPerHour !== null && txFrequencyPerHour >= 4) {
        categories.push('HIGH_FREQUENCY');
        reasons.push(`Yüksek frekans: saatte ${txFrequencyPerHour.toFixed(1)} işlem.`);
      }

      if (now - acc.firstSeenAt <= 2 * 3_600_000 && txCount <= 2) {
        categories.push('NEW_WALLET');
        reasons.push('Bu pencere içinde ilk kez görüldü ve düşük işlem geçmişine sahip.');
      }

      if (acc.buyCount >= 1 && acc.sellCount === 0 && now - acc.firstSeenAt > 3_600_000 && netFlow > 0) {
        categories.push('LONG_TERM_HOLDER');
        reasons.push('İzlenen süre boyunca satış yapmadan net pozisyon koruyor (uzun vade yalnızca pencere kapsamıdır).');
      }

      // Smart Money Candidate — strictly transparent criteria, never definitive identity
      if (
        acc.dexInteractionCount >= 2 &&
        acc.buyCount >= 1 &&
        acc.buyVolume > acc.sellVolume &&
        totalActivity > 0 &&
        ((whaleThresholdTokens !== null && acc.buyVolume >= whaleThresholdTokens * 0.5) || acc.hasRealizedPnl) &&
        entityType === 'EOA_CANDIDATE'
      ) {
        categories.push('SMART_MONEY_CANDIDATE');
        reasons.push(
          'Aday kriteri: EOA adayı, ≥2 DEX etkileşimi, net birikim ve anlamlı hacim. Kesin kimlik/Smart Money garantisi değildir.',
        );
      }

      if (categories.length === 0) {
        categories.push('UNKNOWN');
        reasons.push('Davranış eşiklerini karşılayan yeterli doğrulanmış veri yok.');
      }
    } else {
      reasons.push(`Altyapı kontratı (${entityType}) — kullanıcı cüzdanı olarak değerlendirilmedi.`);
    }

    const dataReliability: WalletMetricRow['dataReliability'] =
      balanceVerified && acc.dexInteractionCount > 0 && entityType !== 'UNKNOWN'
        ? 'YÜKSEK'
        : acc.dexInteractionCount > 0 || balanceVerified
          ? 'ORTA'
          : 'DÜŞÜK';

    rows.push({
      chainId,
      tokenAddress: normalizeAddress(token.address),
      address: acc.address,
      entityType,
      categories,
      classificationReasons: reasons,
      label,
      labelVerified,
      firstSeenAt: acc.firstSeenAt,
      lastSeenAt: acc.lastSeenAt,
      totalInflow: acc.totalInflow,
      totalOutflow: acc.totalOutflow,
      netFlow,
      netFlowUsd,
      currentBalance,
      balanceVerified,
      txCount,
      buyCount: acc.buyCount,
      sellCount: acc.sellCount,
      buyVolume: acc.buyVolume,
      sellVolume: acc.sellVolume,
      buyVolumeUsd: acc.hasBuyUsd ? acc.buyVolumeUsdSum : null,
      sellVolumeUsd: acc.hasSellUsd ? acc.sellVolumeUsdSum : null,
      avgTxSize,
      maxTxSize,
      txFrequencyPerHour,
      dexInteractionCount: acc.dexInteractionCount,
      exchangeInteractionCount: acc.exchangeInteractionCount,
      firstBuyPriceUsd: acc.firstBuyPriceUsd,
      costBasisUsd,
      realizedPnlUsd: acc.hasRealizedPnl ? acc.realizedPnlUsd : null,
      unrealizedPnlUsd,
      pnlReliable,
      pnlNote,
      dataReliability,
      updatedAt: now,
    });
  }

  // A6 — WHALE: pencere başı bakiyesine göre en yüksek %10.
  // Pencere başı bakiye = doğrulanmış güncel bakiye − izlenen penceredeki net akış
  // (kayıtlı gerçek veriden geri çıkarım). Borsa (EXCHANGE), kontrat (SMART_CONTRACT)
  // ve altyapı adresleri (router/havuz/köprü) elenir.
  const whaleCandidates = rows
    .map((r) => ({ row: r, windowStartBalance: r.currentBalance !== null ? r.currentBalance - r.netFlow : null }))
    .filter(
      (c) =>
        c.windowStartBalance !== null &&
        c.windowStartBalance > 0 &&
        c.row.entityType !== 'EXCHANGE' &&
        c.row.entityType !== 'SMART_CONTRACT' &&
        c.row.entityType !== 'DEX_ROUTER' &&
        c.row.entityType !== 'LIQUIDITY_POOL' &&
        c.row.entityType !== 'BRIDGE',
    )
    .sort((a, b) => (b.windowStartBalance ?? 0) - (a.windowStartBalance ?? 0));
  const whaleCount = Math.ceil(whaleCandidates.length * 0.1);
  for (let i = 0; i < whaleCount; i++) {
    const c = whaleCandidates[i];
    c.row.categories.push('WHALE');
    c.row.classificationReasons.push(
      `Pencere başı bakiyesi (${(c.windowStartBalance ?? 0).toFixed(2)} ${token.symbol}) gözlemlenen ${whaleCandidates.length} kullanıcı cüzdanı arasında en yüksek %10 içinde (#${i + 1}/${whaleCandidates.length}); borsa/kontrat/altyapı adresleri elendi (kimlik doğrulaması yapılmamıştır).`,
    );
  }

  return rows.sort((a, b) => (b.buyVolume + b.sellVolume + Math.abs(b.netFlow)) - (a.buyVolume + a.sellVolume + Math.abs(a.netFlow)));
}

export function buildWalletRelationships(
  swaps: NormalizedSwapEvent[],
  transfers: NormalizedTransferEvent[],
  pools: PoolInfo[],
  chainId: SupportedChainId,
): WalletRelationshipEdge[] {
  const cfg = getChainConfigs()[chainId];
  const poolSet = new Set(pools.map((p) => normalizeAddress(p.address)));
  const isInfra = (addr: string) =>
    addr === ZERO_ADDRESS || poolSet.has(addr) || Boolean(cfg.knownRouters[addr]) || Boolean(cfg.knownBridges[addr]);

  const edgesMap = new Map<string, WalletRelationshipEdge>();

  // 1. Direct token transfers (strongest observable evidence)
  for (const t of transfers) {
    if (t.isSwapRelated || isInfra(t.fromAddress) || isInfra(t.toAddress) || t.fromAddress === t.toAddress) {
      continue;
    }
    const key = `DT:${t.fromAddress}:${t.toAddress}`;
    const existing = edgesMap.get(key);
    if (existing) {
      existing.eventCount += 1;
      existing.strength = Math.min(1, existing.strength + 0.2);
      if (existing.sampleTxHashes.length < 4 && !existing.sampleTxHashes.includes(t.txHash)) {
        existing.sampleTxHashes.push(t.txHash);
      }
      existing.evidence = `${existing.eventCount} doğrudan token transferi gözlendi.`;
    } else {
      edgesMap.set(key, {
        fromAddress: t.fromAddress,
        toAddress: t.toAddress,
        relationType: 'DIRECT_TRANSFER',
        strength: 0.65,
        eventCount: 1,
        evidence: '1 doğrudan token transferi gözlendi.',
        caveat: 'Doğrudan transfer tek başına aynı kişiye ait olmayı kanıtlamaz (ödeme, OTC veya borsa çekimi olabilir).',
        sampleTxHashes: [t.txHash],
      });
    }
  }

  // 2. Same-block / narrow time-window co-activity (same direction swap within 15s)
  const userSwaps = swaps
    .filter((s) => !isInfra(s.walletAddress) && s.side !== 'UNKNOWN')
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(0, 120);

  const coCount = new Map<string, { count: number; hashes: string[]; side: string }>();
  for (let i = 0; i < userSwaps.length; i++) {
    const a = userSwaps[i];
    for (let j = i + 1; j < userSwaps.length; j++) {
      const b = userSwaps[j];
      if (b.timestamp - a.timestamp > 15_000) {
        break;
      }
      if (a.walletAddress === b.walletAddress || a.side !== b.side) {
        continue;
      }
      const [w1, w2] = a.walletAddress < b.walletAddress ? [a.walletAddress, b.walletAddress] : [b.walletAddress, a.walletAddress];
      const key = `TW:${w1}:${w2}`;
      const cur = coCount.get(key) ?? { count: 0, hashes: [], side: a.side };
      cur.count += 1;
      if (cur.hashes.length < 4 && !cur.hashes.includes(a.txHash)) {
        cur.hashes.push(a.txHash);
      }
      coCount.set(key, cur);
    }
  }

  for (const [key, val] of coCount.entries()) {
    if (val.count < 2) {
      continue;
    }
    const [, fromAddress, toAddress] = key.split(':');
    edgesMap.set(key, {
      fromAddress,
      toAddress,
      relationType: 'COMMON_TIME_WINDOW',
      strength: Math.min(0.85, 0.25 + val.count * 0.15),
      eventCount: val.count,
      evidence: `15 saniye içinde ${val.count} kez aynı yönlü (${val.side}) DEX swap gözlendi.`,
      caveat: 'Eş zamanlı işlem ortak piyasa haberine veya bot stratejisine bağlı olabilir; ortak sahiplik kanıtı değildir.',
      sampleTxHashes: val.hashes,
    });
  }

  return Array.from(edgesMap.values())
    .sort((a, b) => b.strength - a.strength)
    .slice(0, 60);
}
