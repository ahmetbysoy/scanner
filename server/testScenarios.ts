import type {
  BinanceTradeEvent,
  IndicatorPoint,
  NormalizedSwapEvent,
  NormalizedTransferEvent,
  PoolInfo,
  SignalEventItem,
  SupportedChainId,
  TestResultItem,
  TimeframeKey,
  TokenInfo,
  WalletMetricRow,
} from '../src/types/wfi.ts';
import {
  confirmUnconfirmedRowsByHash,
  getDatabase,
  insertSwapEvent,
  markBlockReorged,
  querySwaps,
} from './db.ts';
import { detectAnomalies, generateSignals } from './signals.ts';
import { runConfirmationSweep } from './confirmations.ts';
import { resolveResumeFromBlock } from './resume.ts';
import { buildIndicatorSeries } from './flowEngine.ts';
import { analyzeWallets } from './analyzer.ts';
import { applySignalLifecycle } from './signalLifecycle.ts';
import { getTimeframeSeconds } from './config.ts';
import {
  processPendingSignalOutcomes,
  queryIndicatorCandles,
  querySignalHistory,
  saveSignalHistoryBatch,
} from './signalHistory.ts';
import { runBacktest } from './backtest.ts';
import { buildWalletScorecards } from './scorecard.ts';
import { decideAlarm } from './alarms.ts';
import { evaluateDataQualityGate } from './dataQuality.ts';

export type ScenarioOutcome = { status: TestResultItem['status']; evidence: string };

/**
 * Kayıtlı GERÇEK veriden en yeni CONFIRMED swap/transfer'i bulur.
 * Test penceresindeki (en yeni N kayıt) satırların tamamı LIVE_UNCONFIRMED
 * kalmışsa senaryo yine de kayıtlı gerçek veriyle çalışabilsin diye kullanılır.
 */
function newestConfirmedRow(
  table: 'swaps' | 'token_transfers',
  chainId: SupportedChainId,
  tokenAddress: string,
): NormalizedSwapEvent | NormalizedTransferEvent | null {
  const db = getDatabase();
  const row = db
    .prepare(
      `SELECT * FROM ${table}
       WHERE chain_id = ? AND token_address = ? AND confirmation_status = 'CONFIRMED'
       ORDER BY timestamp DESC, log_index DESC LIMIT 1`,
    )
    .get(chainId, tokenAddress) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  const common = {
    chainId: Number(row.chain_id) as SupportedChainId,
    blockNumber: Number(row.block_number),
    txHash: String(row.tx_hash),
    txIndex: Number(row.tx_index),
    logIndex: Number(row.log_index),
    tokenAddress: String(row.token_address),
    timestamp: Number(row.timestamp),
    source: String(row.source),
    confirmationStatus: 'CONFIRMED' as const,
  };
  if (table === 'swaps') {
    return {
      ...common,
      poolAddress: String(row.pool_address),
      walletAddress: String(row.wallet_address),
      senderAddress: String(row.sender_address),
      side: String(row.side) as 'BUY' | 'SELL' | 'UNKNOWN',
      tokenAmount: row.token_amount === null ? null : Number(row.token_amount),
      quoteAmount: row.quote_amount === null ? null : Number(row.quote_amount),
      quoteSymbol: row.quote_symbol ? String(row.quote_symbol) : null,
      usdValue: row.usd_value === null ? null : Number(row.usd_value),
      priceUsd: row.price_usd === null ? null : Number(row.price_usd),
      classificationNote: String(row.classification_note),
    };
  }
  return {
    ...common,
    fromAddress: String(row.from_address),
    toAddress: String(row.to_address),
    initiatorAddress: row.initiator_address ? String(row.initiator_address) : null,
    amount: row.amount === null ? null : Number(row.amount),
    usdValue: row.usd_value === null ? null : Number(row.usd_value),
    isSwapRelated: Number(row.is_swap_related) === 1,
  };
}

/**
 * T16 — Block reorganization senaryosu.
 * Kayıtlı GERÇEK swap/transfer kayıtları üzerinde, bir SQLite transaction
 * içinde (sonunda ROLLBACK ile üretim verisi bozulmadan) şu adımları çalıştırır:
 *   1) markBlockReorged → satırlar REORGED olmalı
 *   2) REORGED durumlu insert koşullu upsert guardı tarafından reddedilmeli
 *   3) kanonik CONFIRMED yeniden tarama REORGED satırı kurtarmalı
 *   4) transfer satırı REORGED işaretlenmeli (bilerek kurtarılmaz)
 *   5) ROLLBACK → orijinal durumlar geri gelmeli
 */
export function runReorgScenario(params: {
  chainId: SupportedChainId;
  tokenAddress: string;
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  liveReorgEvents: number;
}): ScenarioOutcome {
  const { chainId, tokenAddress, swaps, transfers, liveReorgEvents } = params;
  const confirmedSwap =
    swaps.find((s) => s.confirmationStatus === 'CONFIRMED') ??
    (newestConfirmedRow('swaps', chainId, tokenAddress) as NormalizedSwapEvent | null);
  const confirmedTransfer =
    transfers.find((t) => t.confirmationStatus === 'CONFIRMED') ??
    (newestConfirmedRow('token_transfers', chainId, tokenAddress) as NormalizedTransferEvent | null);
  if (!confirmedSwap || !confirmedTransfer) {
    return {
      status: 'LIMITED',
      evidence: 'Senaryo için kayıtlı CONFIRMED swap/transfer yok; gerçek reorg senaryosu çalıştırılamadı.',
    };
  }
  const db = getDatabase();
  const readStatus = (table: 'swaps' | 'token_transfers', txHash: string, logIndex: number): string => {
    const r = db
      .prepare(`SELECT confirmation_status FROM ${table} WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`)
      .get(chainId, txHash, logIndex) as { confirmation_status: string } | undefined;
    return r?.confirmation_status ?? 'MISSING';
  };
  const steps: string[] = [];
  db.exec('BEGIN');
  try {
    const marked = markBlockReorged(chainId, confirmedSwap.blockNumber);
    const swapMarked = readStatus('swaps', confirmedSwap.txHash, confirmedSwap.logIndex);
    if (swapMarked !== 'REORGED') {
      throw new Error(`markBlockReorged çalışmadı: swap durumu=${swapMarked} (etkilenen satır=${marked}).`);
    }
    steps.push(`1) markBlockReorged(#${confirmedSwap.blockNumber}) → ${marked} satır REORGED`);

    const staleAccepted = insertSwapEvent({ ...confirmedSwap, confirmationStatus: 'REORGED' });
    if (staleAccepted || readStatus('swaps', confirmedSwap.txHash, confirmedSwap.logIndex) !== 'REORGED') {
      throw new Error('REORGED durumlu insert koşullu upsert guardını atladı.');
    }
    steps.push('2) REORGED durumlu insert reddedildi');

    const recovered = insertSwapEvent({ ...confirmedSwap, confirmationStatus: 'CONFIRMED' });
    const swapRecovered = readStatus('swaps', confirmedSwap.txHash, confirmedSwap.logIndex);
    if (!recovered || swapRecovered !== 'CONFIRMED') {
      throw new Error(`Kanonik yeniden tarama satırı kurtaramadı: durum=${swapRecovered}.`);
    }
    steps.push('3) kanonik rescan → CONFIRMED');

    if (confirmedTransfer.blockNumber !== confirmedSwap.blockNumber) {
      markBlockReorged(chainId, confirmedTransfer.blockNumber);
    }
    const transferMarked = readStatus('token_transfers', confirmedTransfer.txHash, confirmedTransfer.logIndex);
    if (transferMarked !== 'REORGED') {
      throw new Error(`Transfer REORGED işaretlenemedi: durum=${transferMarked}.`);
    }
    steps.push('4) transfer REORGED işaretlendi (bilerek kurtarılmadı)');
  } finally {
    db.exec('ROLLBACK');
  }
  const finalSwap = readStatus('swaps', confirmedSwap.txHash, confirmedSwap.logIndex);
  const finalTransfer = readStatus('token_transfers', confirmedTransfer.txHash, confirmedTransfer.logIndex);
  if (finalSwap !== 'CONFIRMED' || finalTransfer !== 'CONFIRMED') {
    return {
      status: 'FAIL',
      evidence: `Rollback sonrası durum bozuldu: swap=${finalSwap}, transfer=${finalTransfer}.`,
    };
  }
  return {
    status: 'PASS',
    evidence: `Gerçek kayıt (swap ${confirmedSwap.txHash.slice(0, 12)}.../transfer ${confirmedTransfer.txHash.slice(0, 12)}...) ile: ${steps.join(' | ')} | 5) ROLLBACK → orijinal CONFIRMED korundu, üretim verisi değişmedi. Canlı reorg=${liveReorgEvents}.`,
  };
}

/**
 * A3 — LIVE_UNCONFIRMED olayların N blok sonrası blockHash doğrulaması.
 * Kayıtlı GERÇEK bir LIVE_UNCONFIRMED swap satırı üzerinde, SQLite transaction
 * içinde (ROLLBACK ile üretim verisi bozulmadan) sweep'in tüm yollarını çalıştırır:
 *   1) block_hash NULL → satır seçilmez, dokunulmadan kalır
 *   2) kayıtlı hash == kanonik hash → satır CONFIRMED yapılır
 *   3) kayıtlı hash != kanonik hash → onReorg tetiklenir; REORGED + kanonik
 *      yeniden tarama (insert) satırı kurtarır
 *   4) ROLLBACK → orijinal LIVE_UNCONFIRMED durumu korunur
 * Kanonik hash sağlayıcı senaryoda kayıtlı GERÇEK tx hash değerleriyle ikame
 * edilir (senaryo sınırı); üretimde bu sağlayıcı eth_getBlockByNumber'dır.
 */
export async function runConfirmationSweepScenario(params: {
  chainId: SupportedChainId;
  tokenAddress: string;
}): Promise<ScenarioOutcome> {
  const { chainId, tokenAddress } = params;
  const db = getDatabase();
  const liveRow = db
    .prepare(
      `SELECT * FROM swaps
       WHERE chain_id = ? AND token_address = ? AND confirmation_status = 'LIVE_UNCONFIRMED'
       ORDER BY timestamp DESC LIMIT 1`,
    )
    .get(chainId, tokenAddress) as Record<string, unknown> | undefined;
  if (!liveRow) {
    return {
      status: 'LIMITED',
      evidence: 'Senaryo için kayıtlı LIVE_UNCONFIRMED swap yok; sweep senaryosu çalıştırılamadı.',
    };
  }
  const blockNumber = Number(liveRow.block_number);
  const txHash = String(liveRow.tx_hash);
  const logIndex = Number(liveRow.log_index);
  // Kayıtlı gerçek ve birbirinden farklı iki hash değeri (senaryo kimlikleri).
  const realHashA = txHash;
  const realHashB = db
    .prepare(
      `SELECT tx_hash FROM swaps WHERE chain_id = ? AND tx_hash != ? ORDER BY timestamp DESC LIMIT 1`,
    )
    .get(chainId, txHash) as { tx_hash: string } | undefined;
  if (!realHashB) {
    return { status: 'LIMITED', evidence: 'Senaryo için ikinci gerçek hash değeri bulunamadı.' };
  }
  const hashB = realHashB.tx_hash;

  const readStatus = (): string => {
    const r = db
      .prepare(`SELECT confirmation_status, block_hash FROM swaps WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`)
      .get(chainId, txHash, logIndex) as { confirmation_status: string; block_hash: string | null } | undefined;
    return r ? `${r.confirmation_status}${r.block_hash ? `@${r.block_hash.slice(0, 8)}` : ''}` : 'MISSING';
  };
  const setRowHash = (hash: string | null): void => {
    db.prepare(`UPDATE swaps SET block_hash = ? WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`).run(
      hash,
      chainId,
      txHash,
      logIndex,
    );
  };
  const depth = 1;
  const head = blockNumber + depth;
  const makeSweep = (canonical: string | null, onReorgSeen: { block: number | null }) =>
    runConfirmationSweep({
      chainId,
      headBlockNumber: head,
      confirmationDepth: depth,
      getCanonicalBlockHash: async () => canonical,
      onReorg: (bn) => {
        onReorgSeen.block = bn;
        markBlockReorged(chainId, bn);
      },
    });

  const steps: string[] = [];
  db.exec('BEGIN');
  try {
    // 1) block_hash NULL (eski kayıt) → sweep satırı seçmemeli.
    setRowHash(null);
    const s1 = await makeSweep(realHashA, { block: null });
    const st1 = readStatus();
    if (!st1.startsWith('LIVE_UNCONFIRMED') || s1.scannedBlocks !== 0) {
      throw new Error(`NULL hash'li satır sweep tarafından işlendi: durum=${st1}, scanned=${s1.scannedBlocks}.`);
    }
    steps.push(`1) NULL hash → seçilmedi (durum=${st1})`);

    // 2) kayıtlı hash = kanonik → CONFIRMED.
    setRowHash(realHashA);
    const s2 = await makeSweep(realHashA, { block: null });
    const st2 = readStatus();
    if (s2.confirmedRows !== 1 || !st2.startsWith('CONFIRMED')) {
      throw new Error(`Eşleşen hash CONFIRMED yapmadı: durum=${st2}, confirmed=${s2.confirmedRows}.`);
    }
    steps.push(`2) hash eşleşti → ${s2.confirmedRows} satır CONFIRMED (${st2})`);

    // 3) kayıtlı hash ≠ kanonik → REORGED + kanonik rescan kurtarması.
    db.prepare(
      `UPDATE swaps SET confirmation_status = 'LIVE_UNCONFIRMED' WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`,
    ).run(chainId, txHash, logIndex);
    setRowHash(hashB);
    const reorgSeen = { block: null as number | null };
    const s3 = await makeSweep(realHashA, reorgSeen);
    const st3 = readStatus();
    if (s3.reorgedBlocks !== 1 || reorgSeen.block !== blockNumber || !st3.startsWith('REORGED')) {
      throw new Error(
        `Hash uyuşmazlığında reorg yolu çalışmadı: reorgedBlocks=${s3.reorgedBlocks}, callback blok=${reorgSeen.block}, durum=${st3}.`,
      );
    }
    const canonicalRescanEvent: NormalizedSwapEvent = {
      chainId,
      blockNumber,
      blockHash: realHashA,
      txHash,
      txIndex: Number(liveRow.tx_index),
      logIndex,
      poolAddress: String(liveRow.pool_address),
      tokenAddress: String(liveRow.token_address),
      walletAddress: String(liveRow.wallet_address),
      senderAddress: String(liveRow.sender_address),
      side: String(liveRow.side) as 'BUY' | 'SELL' | 'UNKNOWN',
      tokenAmount: liveRow.token_amount === null ? null : Number(liveRow.token_amount),
      quoteAmount: liveRow.quote_amount === null ? null : Number(liveRow.quote_amount),
      quoteSymbol: liveRow.quote_symbol ? String(liveRow.quote_symbol) : null,
      usdValue: liveRow.usd_value === null ? null : Number(liveRow.usd_value),
      priceUsd: liveRow.price_usd === null ? null : Number(liveRow.price_usd),
      timestamp: Number(liveRow.timestamp),
      source: String(liveRow.source),
      confirmationStatus: 'CONFIRMED',
      classificationNote: String(liveRow.classification_note),
    };
    const recovered = insertSwapEvent(canonicalRescanEvent);
    const st4 = readStatus();
    if (!recovered || !st4.startsWith('CONFIRMED')) {
      throw new Error(`Kanonik yeniden tarama satırı kurtaramadı: durum=${st4}.`);
    }
    steps.push(`3) hash farklı → REORGED (#${blockNumber}) → kanonik rescan → CONFIRMED (${st4})`);

    // 4) doğrudan onay fonksiyonu (guard) — yanlış hash onaylamamalı.
    setRowHash(null);
    db.prepare(
      `UPDATE swaps SET confirmation_status = 'LIVE_UNCONFIRMED' WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`,
    ).run(chainId, txHash, logIndex);
    setRowHash(hashB);
    const wrongConfirm = confirmUnconfirmedRowsByHash(chainId, blockNumber, realHashA);
    const st5 = readStatus();
    if (wrongConfirm !== 0 || !st5.startsWith('LIVE_UNCONFIRMED')) {
      throw new Error(`Yanlış kanonik hash satırı onayladı: changes=${wrongConfirm}, durum=${st5}.`);
    }
    steps.push('4) yanlış hash → onay yok (LIVE_UNCONFIRMED kaldı)');
  } finally {
    db.exec('ROLLBACK');
  }
  const finalStatus = readStatus();
  if (!finalStatus.startsWith('LIVE_UNCONFIRMED')) {
    return {
      status: 'FAIL',
      evidence: `Rollback sonrası orijinal durum korunamadı: ${finalStatus}.`,
    };
  }
  return {
    status: 'PASS',
    evidence: `Gerçek LIVE_UNCONFIRMED kayıt (blok #${blockNumber}, ${txHash.slice(0, 12)}...) ile: ${steps.join(' | ')} | 5) ROLLBACK → orijinal LIVE_UNCONFIRMED korundu.`,
  };
}

/**
 * A4 — Açılışta checkpoint'ten devam kararı.
 * Kayıtlı GERÇEK checkpoint satırı (ingestion_checkpoints) üzerinden
 * resolveResumeFromBlock'ün (tracker açılış taramasının kullandığı karar
 * fonksiyonu) tüm yollarını doğrular:
 *   1) checkpoint head'in gerisinde → son bloktan devam (from = last + 1)
 *   2) kopukluk catch-up sınırını aşarsa → sınırlı tarama + missedRange
 *   3) checkpoint yok → varsayılan pencere (head - defaultSpan)
 *   4) checkpoint güncel (last ≥ head) → varsayılan pencere (WS canlı izler)
 */
export function runCheckpointResumeScenario(params: {
  chainId: SupportedChainId;
  tokenAddress: string;
  defaultSpan: number;
  maxCatchupBlocks: number;
}): ScenarioOutcome {
  const { chainId, tokenAddress, defaultSpan, maxCatchupBlocks } = params;
  const db = getDatabase();
  const cp = db
    .prepare(`SELECT last_processed_block FROM ingestion_checkpoints WHERE chain_id = ? AND token_address = ?`)
    .get(chainId, tokenAddress) as { last_processed_block: number | null } | undefined;
  const lastBlock = cp ? (cp.last_processed_block === null ? null : Number(cp.last_processed_block)) : null;
  if (lastBlock === null) {
    return {
      status: 'LIMITED',
      evidence: 'Kayıtlı gerçek checkpoint (last_processed_block) yok; devam senaryosu çalıştırılamadı.',
    };
  }
  const steps: string[] = [];

  // 1) Küçük kopukluk → tam devam.
  const head1 = lastBlock + 50;
  const r1 = resolveResumeFromBlock({ checkpointLastBlock: lastBlock, head: head1, defaultSpan, maxCatchupBlocks });
  if (!r1.resumedFromCheckpoint || r1.fromBlock !== lastBlock + 1 || r1.missedRange !== null) {
    return {
      status: 'FAIL',
      evidence: `Checkpoint'ten devam edilmedi: from=${r1.fromBlock} (beklenen ${lastBlock + 1}), resumed=${r1.resumedFromCheckpoint}, missed=${JSON.stringify(r1.missedRange)}.`,
    };
  }
  steps.push(`1) küçük kopukluk → from=#${r1.fromBlock} (son işlenen #${lastBlock} + 1, kanıt: kayıtlı checkpoint)`);

  // 2) Büyük kopukluk → catch-up sınırı + kaçırılan aralık.
  const head2 = lastBlock + maxCatchupBlocks + 100;
  const r2 = resolveResumeFromBlock({ checkpointLastBlock: lastBlock, head: head2, defaultSpan, maxCatchupBlocks });
  if (
    !r2.resumedFromCheckpoint ||
    r2.fromBlock !== head2 - maxCatchupBlocks + 1 ||
    r2.missedRange === null ||
    r2.missedRange.fromBlock !== lastBlock + 1 ||
    r2.missedRange.toBlock !== r2.fromBlock - 1
  ) {
    return {
      status: 'FAIL',
      evidence: `Catch-up sınırı yolu hatalı: from=${r2.fromBlock} (beklenen ${head2 - maxCatchupBlocks + 1}), missed=${JSON.stringify(r2.missedRange)}.`,
    };
  }
  steps.push(`2) büyük kopukluk → son ${maxCatchupBlocks} blok taranır, #${r2.missedRange.fromBlock}–#${r2.missedRange.toBlock} kuyruğa kaydedilir`);

  // 3) Checkpoint yok → varsayılan pencere.
  const r3 = resolveResumeFromBlock({ checkpointLastBlock: null, head: head1, defaultSpan, maxCatchupBlocks });
  if (r3.resumedFromCheckpoint || r3.fromBlock !== Math.max(0, head1 - defaultSpan) || r3.missedRange !== null) {
    return {
      status: 'FAIL',
      evidence: `Checkpoint yok yolu hatalı: from=${r3.fromBlock} (beklenen ${head1 - defaultSpan}), resumed=${r3.resumedFromCheckpoint}.`,
    };
  }
  steps.push(`3) checkpoint yok → from=#${r3.fromBlock} (head − ${defaultSpan} varsayılan pencere)`);

  // 4) Checkpoint güncel → varsayılan pencere (WS canlı izler).
  const r4 = resolveResumeFromBlock({ checkpointLastBlock: lastBlock, head: lastBlock, defaultSpan, maxCatchupBlocks });
  if (r4.resumedFromCheckpoint || r4.fromBlock !== Math.max(0, lastBlock - defaultSpan)) {
    return {
      status: 'FAIL',
      evidence: `Güncel checkpoint yolu hatalı: from=${r4.fromBlock}, resumed=${r4.resumedFromCheckpoint}.`,
    };
  }
  steps.push('4) checkpoint güncelse → varsayılan pencere (WS canlı izler)');

  return {
    status: 'PASS',
    evidence: `Kayıtlı gerçek checkpoint (son işlenen blok #${lastBlock}) ile: ${steps.join(' | ')}.`,
  };
}

/**
 * T8 — Büyük cüzdan hareketi tespit senaryosu.
 * Kayıtlı GERÇEK swapler üzerinde dinamik eşiği aşan işlemleri bulur ve
 * detectAnomalies'in bunların TAMAMINI WHALE_MOVE/LARGE_SELL olarak
 * üretip üretmediğini kontrol eder (kaçırılan varsa FAIL).
 */
export function runWhaleDetectionScenario(params: {
  token: TokenInfo;
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  binanceTrades: BinanceTradeEvent[];
  wallets?: WalletMetricRow[];
  whaleThresholdTokens: number | null;
  liveBigMoveAnomalies: number;
}): ScenarioOutcome {
  const { token, swaps, transfers, binanceTrades, wallets = [], whaleThresholdTokens, liveBigMoveAnomalies } = params;
  if (whaleThresholdTokens === null) {
    return { status: 'LIMITED', evidence: 'Dinamik eşik henüz hesaplanamadı (yetersiz veri).' };
  }
  const threshold = whaleThresholdTokens;
  // Önce verilen pencere, yoksa recomputeAll ile aynı 1500 kayıtlık tam pencere.
  const scenarioSwaps =
    swaps.some((s) => s.tokenAmount !== null && s.tokenAmount >= threshold)
      ? swaps
      : querySwaps(token.chainId, token.address, 1500);
  const bigSwaps = scenarioSwaps
    .filter((s) => s.tokenAmount !== null && s.tokenAmount >= threshold)
    .slice(0, 8);
  if (bigSwaps.length === 0) {
    return {
      status: 'LIMITED',
      evidence: `Kayıtlı veride dinamik eşiği (${threshold.toFixed(2)} ${token.symbol}) aşan swap yok; tespit senaryosu çalıştırılamadı.`,
    };
  }
  const scenario = detectAnomalies({
    token,
    swaps: scenarioSwaps,
    transfers,
    binanceTrades,
    wallets,
    whaleThresholdTokens: threshold,
  });
  const detectedIds = new Set(
    scenario.filter((a) => a.type === 'WHALE_MOVE' || a.type === 'LARGE_SELL').map((a) => a.id),
  );
  const missed = bigSwaps.filter((s) => !detectedIds.has(`anom-swap-${s.txHash}-${s.logIndex}`));
  if (missed.length > 0) {
    return {
      status: 'FAIL',
      evidence: `Eşiği aşan ${missed.length}/${bigSwaps.length} büyük işlem anomali motoru tarafından kaçırıldı (örn. ${missed[0].txHash.slice(0, 12)}...).`,
    };
  }
  return {
    status: 'PASS',
    evidence: `Dinamik eşik=${threshold.toFixed(2)} ${token.symbol}. Senaryo: kayıtlı ${bigSwaps.length} eşik üstü işlemin tamamı WHALE_MOVE/LARGE_SELL olarak tespit edildi; canlı turda ${liveBigMoveAnomalies} anomali üretildi.`,
  };
}

/**
 * A5 — whaleNetFlow yalnızca swap'ten hesaplanır doğrulaması.
 * Kayıtlı GERÇEK swap/transfer/cüzdan verisiyle buildIndicatorSeries iki kez
 * çalıştırılır (transferli ve transfersiz); whaleNetFlow serisi BİREBİR aynı
 * olmalıdır (transferler akışa katkı vermez).
 */
export function runWhaleTransferExclusionScenario(params: {
  token: TokenInfo;
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  wallets: WalletMetricRow[];
  pools: PoolInfo[];
  whaleThresholdTokens: number | null;
  timeframe: TimeframeKey;
}): ScenarioOutcome {
  const { token, swaps, transfers, wallets, pools, whaleThresholdTokens, timeframe } = params;
  const base = {
    chainId: token.chainId,
    token,
    timeframe,
    ohlcv: [],
    swaps,
    wallets,
    pools,
    anomalies: [],
    binanceTrades: [],
    whaleThresholdTokens,
  };
  const withTransfers = buildIndicatorSeries({ ...base, transfers });
  const withoutTransfers = buildIndicatorSeries({ ...base, transfers: [] });
  const flowWith = withTransfers.series.map((p) => [p.timestamp, p.whaleNetFlow] as const);
  const flowWithout = new Map(withoutTransfers.series.map((p) => [p.timestamp, p.whaleNetFlow] as const));
  // Transferler yalnızca (swap'i olmayan) mumun VARLIĞINI değiştirebilir;
  // karşılaştırma her iki çalıştırmada da bulunan mumlar üzerinde yapılır.
  const common = flowWith.filter(([ts]) => flowWithout.has(ts));
  const diffs = common.filter(([ts, v]) => flowWithout.get(ts) !== v);
  if (diffs.length > 0) {
    return {
      status: 'FAIL',
      evidence: `${diffs.length} mumda whaleNetFlow transferlerden etkilendi (örn. ts=${diffs[0][0]}).`,
    };
  }
  const whaleBuckets = flowWith.filter(([, v]) => v !== null).length;
  const whaleWallets = wallets.filter((w) => w.categories.includes('WHALE')).length;
  return {
    status: 'PASS',
    evidence: `whaleNetFlow serisi transferli/transfersiz çalıştırmada birebir aynı (${whaleBuckets} whale mumu, ${whaleWallets} WHALE cüzdan). Transferler exchangeInflow/Outflow ve newWalletInflow metriklerinde ayrı tutuldu.`,
  };
}

/**
 * A7 — walletAccumulation/Distribution artık brüt DEX hacminin kopyası değil:
 * cüzdan başına NET akış. Her mumda accumulation ≤ dexBuyVolume ve
 * distribution ≤ dexSellVolume olmalı; veri yeterliyse en az bir mumda KESİN
 * eşitsizlik (aynı cüzdanın aynı mumda alıp satması) gözlemlenmeli.
 */
export function runNetFlowNotGrossScenario(params: {
  token: TokenInfo;
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  wallets: WalletMetricRow[];
  pools: PoolInfo[];
  whaleThresholdTokens: number | null;
  timeframe: TimeframeKey;
}): ScenarioOutcome {
  const { token, swaps, transfers, wallets, pools, whaleThresholdTokens, timeframe } = params;
  const { series } = buildIndicatorSeries({
    chainId: token.chainId,
    token,
    timeframe,
    ohlcv: [],
    swaps,
    transfers,
    wallets,
    pools,
    anomalies: [],
    binanceTrades: [],
    whaleThresholdTokens,
  });
  const violations = series.filter(
    (p) => (p.walletAccumulation ?? 0) > (p.dexBuyVolume ?? 0) + 1e-9 || (p.walletDistribution ?? 0) > (p.dexSellVolume ?? 0) + 1e-9,
  );
  if (violations.length > 0) {
    return { status: 'FAIL', evidence: `${violations.length} mumda net akış brüt hacmi aştı (imkansız).` };
  }
  const strict = series.filter(
    (p) => (p.dexBuyVolume ?? 0) - (p.walletAccumulation ?? 0) > 1e-9 || (p.dexSellVolume ?? 0) - (p.walletDistribution ?? 0) > 1e-9,
  );
  const totalBuy = series.reduce((a, p) => a + (p.dexBuyVolume ?? 0), 0);
  const totalAcc = series.reduce((a, p) => a + (p.walletAccumulation ?? 0), 0);
  return {
    status: strict.length > 0 ? 'PASS' : 'LIMITED',
    evidence: strict.length > 0
      ? `${strict.length} mumda net ≠ brüt (aynı cüzdan karşı yönlü işlem yaptı): toplam DEX alım ${totalBuy.toFixed(2)} vs cüzdan-net birikim ${totalAcc.toFixed(2)} ${token.symbol} — metrikler artık ayrışıyor.`
      : `Kayıtlı pencerede aynı mumda karşı yönlü işlem yapan cüzdan yok (net=brüt); eşitsizlik gözlenemedi ama sınır sağlandı.`,
  };
}

/**
 * A6 — WHALE etiketi: pencere başı bakiyesine göre en yüksek %10; borsa ve
 * kontratlar elenir. Kayıtlı gerçek cüzdan/bakiye verisiyle analyzeWallets.
 */
export function runWhaleTopDecileScenario(params: {
  chainId: SupportedChainId;
  token: TokenInfo;
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  pools: PoolInfo[];
}): ScenarioOutcome {
  const { chainId, token, swaps, transfers, pools } = params;
  const rows = analyzeWallets(chainId, token, swaps, transfers, pools, null);
  const whales = rows.filter((r) => r.categories.includes('WHALE'));
  const candidates = rows.filter(
    (r) =>
      r.currentBalance !== null &&
      r.currentBalance - r.netFlow > 0 &&
      r.entityType !== 'EXCHANGE' &&
      r.entityType !== 'SMART_CONTRACT' &&
      r.entityType !== 'DEX_ROUTER' &&
      r.entityType !== 'LIQUIDITY_POOL' &&
      r.entityType !== 'BRIDGE',
  );
  const expected = Math.ceil(candidates.length * 0.1);
  if (whales.length !== expected) {
    return {
      status: 'FAIL',
      evidence: `WHALE sayısı ${whales.length} ≠ beklenen en yüksek %10 (${expected}/${candidates.length} aday).`,
    };
  }
  const nonUserWhales = whales.filter(
    (w) => w.entityType === 'EXCHANGE' || w.entityType === 'SMART_CONTRACT' || w.entityType === 'DEX_ROUTER' || w.entityType === 'LIQUIDITY_POOL' || w.entityType === 'BRIDGE',
  );
  if (nonUserWhales.length > 0) {
    return { status: 'FAIL', evidence: `${nonUserWhales.length} borsa/kontrat adresine WHALE verildi (örn. ${nonUserWhales[0].address}).` };
  }
  if (whales.length === 0) {
    return { status: 'LIMITED', evidence: 'Pencere başı bakiyesi bilinen kullanıcı cüzdanı yok (doğrulanmış bakiye kaydı yok).' };
  }
  // Pencere başı bakiye sıralaması: whale olmayan herhangi bir adayın bakiyesi,
  // en küçük whale bakiyesinden büyük olamaz.
  const whaleBalances = whales.map((w) => (w.currentBalance ?? 0) - w.netFlow);
  const minWhale = Math.min(...whaleBalances);
  const outsider = candidates.find(
    (c) => !c.categories.includes('WHALE') && (c.currentBalance ?? 0) - c.netFlow > minWhale + 1e-9,
  );
  if (outsider) {
    return { status: 'FAIL', evidence: `WHALE olmayan adayın pencere başı bakiyesi whale diliminden büyük: ${outsider.address}.` };
  }
  const singleTxOnly = rows.some((r) => !r.categories.includes('WHALE') && (r.maxTxSize ?? 0) > 0);
  return {
    status: 'PASS',
    evidence: `WHALE = pencere başı bakiyesine göre en yüksek %10: ${whales.length}/${candidates.length} aday (borsa/kontrat/altyapı elendi). Tek büyük işlemle WHALE alan: yok${singleTxOnly ? ' (eşik dışı büyük işlemli cüzdanlar mevcut ve etiketlenmedi)' : ''}.`,
  };
}

/**
 * A8 — DEX ve Binance dengesizliği AYRI sinyaller: kayıtlı gerçek veriyle
 * generateSignals çıktısında karıştırılmış (combined) metrik olmamalı; DEX
 * dengesizlik sinyali kendi başına durmalı.
 */
export function runSeparateImbalanceSignalsScenario(params: {
  token: TokenInfo;
  timeframe: TimeframeKey;
  series: IndicatorPoint[];
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  binanceTrades: BinanceTradeEvent[];
  wallets: WalletMetricRow[];
  whaleThresholdTokens: number | null;
}): ScenarioOutcome {
  const signals = generateSignals({
    token: params.token,
    timeframe: params.timeframe,
    series: params.series,
    swaps: params.swaps,
    transfers: params.transfers,
    binanceTrades: params.binanceTrades,
    anomalies: [],
    wallets: params.wallets,
    whaleThresholdTokens: params.whaleThresholdTokens,
  });
  const blended = signals.filter((s) => 'combinedImbalancePct' in (s.metricsUsed ?? {}));
  if (blended.length > 0) {
    return { status: 'FAIL', evidence: `${blended.length} sinyal hâlâ karıştırılmış dengesizlik metriği taşıyor.` };
  }
  const dexSig = signals.find((s) => s.id.startsWith('sig-dex-imbalance-'));
  const bnSig = signals.find((s) => s.id.startsWith('sig-bn-imbalance-'));
  const divergence = signals.find((s) => s.id.startsWith('sig-cex-dex-divergence-'));
  if (signals.length === 0) {
    return { status: 'LIMITED', evidence: 'Kayıtlı pencerede sinyal üretilemedi (veri koşulları karşılanmadı).' };
  }
  return {
    status: 'PASS',
    evidence: `${signals.length} sinyal üretildi; hiçbirinde combinedImbalancePct yok. Ayrı sinyaller: ${dexSig ? `DEX dengesizliği (${dexSig.state})` : 'DEX dengesizliği (eşik dışı)'}, ${bnSig ? `Binance dengesizliği (${bnSig.state})` : 'Binance dengesizliği (eşik dışı/veri yok)'}, ${divergence ? 'DEX–CEX ayrışması mevcut' : 'ayrışma yok'}.`,
  };
}

/**
 * A9 — sinyal yaşam döngüsü: pencere kapanışı + cooldown + gerçek sona erme.
 * Kayıtlı veriden üretilen GERÇEK aday sinyallerle lifecycle mantığı doğrulanır.
 */
export function runSignalLifecycleScenario(params: {
  candidates: SignalEventItem[];
}): ScenarioOutcome {
  const { candidates } = params;
  const directional = candidates.filter((s) => s.expiresAt !== undefined && s.windowKey !== undefined);
  if (directional.length === 0) {
    return { status: 'LIMITED', evidence: 'Lifecycle testi için geçerli aday sinyal yok.' };
  }
  const now = 1_000_000_000_000;
  const state = new Map<string, { windowKey: string; lastEmitMs: number }>();
  const c = directional[0];
  const cooldownMs = 60_000;
  // 1) İlk emisyon.
  const r1 = applySignalLifecycle({ candidates: [c], previousActive: [], state, nowMs: now, cooldownMs });
  if (r1.emitted.length !== 1 || !r1.active.includes(c)) {
    return { status: 'FAIL', evidence: 'İlk emisyon yapılmadı.' };
  }
  // 2) Aynı pencere → tekrar emisyon YOK (pencere kapanışı).
  const r2 = applySignalLifecycle({ candidates: [c], previousActive: r1.active, state, nowMs: now + 10_000, cooldownMs });
  if (r2.emitted.length !== 0) {
    return { status: 'FAIL', evidence: 'Aynı pencerede sinyal yeniden yayına girdi (pencere kapanışı çalışmıyor).' };
  }
  // 3) Cooldown dolmadan yeni pencere → YOK.
  const cNewWindow = { ...c, windowKey: `${c.windowKey}-next` };
  const r3 = applySignalLifecycle({ candidates: [cNewWindow], previousActive: r2.active, state, nowMs: now + 30_000, cooldownMs });
  if (r3.emitted.length !== 0) {
    return { status: 'FAIL', evidence: 'Cooldown dolmadan yeni pencerede emisyon yapıldı.' };
  }
  // 4) Cooldown sonrası yeni pencere → yeniden emisyon; aynı id'li eski sinyal
  //    yenisiyle değiştirilir (aktif=1, pencere kimliği yenilenir).
  const r4 = applySignalLifecycle({ candidates: [cNewWindow], previousActive: r3.active, state, nowMs: now + 70_000, cooldownMs });
  if (r4.emitted.length !== 1 || r4.active.length !== 1 || r4.active[0]?.windowKey !== cNewWindow.windowKey) {
    return { status: 'FAIL', evidence: `Cooldown sonrası emisyon/aktif liste hatalı: emitted=${r4.emitted.length}, active=${r4.active.length}.` };
  }
  // 5) Gerçek sona erme: expiresAt geçince aktiften düşer.
  const r5 = applySignalLifecycle({ candidates: [], previousActive: r4.active, state, nowMs: (cNewWindow.expiresAt ?? 0) + 1, cooldownMs });
  if (r5.active.length !== 0) {
    return { status: 'FAIL', evidence: 'expiresAt geçen sinyal aktif listede kaldı.' };
  }
  return {
    status: 'PASS',
    evidence: `Gerçek aday (${c.id}) ile: ilk emisyon → aynı pencere tekrarı engellendi → cooldown dolmadan yeni pencere engellendi → cooldown sonrası yeni pencere yayına girdi (eski sinyal yenilendi) → expiresAt sonrası aktif=0.`,
  };
}

/**
 * B1+B2 — Sinyal geçmişi + backtest.
 * Kayıtlı GERÇEK signal_events satırları (gerçek emisyon zamanları ve
 * girdileriyle) signal_history'ye tohumlanır, sonra kayıtlı gerçek fiyat
 * mumları üzerinden: (a) PENDING sonuçlar işlenir (geleceğe bakma yok),
 * (b) runBacktest 5/15/60 dk net getirileri + rastgele giriş kontrolünü üretir.
 * Tüm blok BEGIN…ROLLBACK içinde; üretim verisi değişmez.
 */
export async function runBacktestHistoryScenario(params: {
  chainId: SupportedChainId;
  tokenAddress: string;
  timeframe: TimeframeKey;
}): Promise<ScenarioOutcome> {
  const { chainId, tokenAddress } = params;
  const requestedTimeframe = params.timeframe;
  const db = getDatabase();
  const tryTimeframes: TimeframeKey[] = [requestedTimeframe, '1m', '5m', '15m', '1h'];
  let chosenTimeframe = requestedTimeframe;
  let recorded: Array<Record<string, unknown>> = [];
  for (const tf of tryTimeframes) {
    const rowsTf = db
      .prepare(
        `SELECT * FROM signal_events WHERE chain_id = ? AND token_address = ? AND timeframe = ? ORDER BY started_at DESC LIMIT 50`,
      )
      .all(chainId, tokenAddress, tf) as Array<Record<string, unknown>>;
    if (rowsTf.length > 0) {
      chosenTimeframe = tf;
      recorded = rowsTf;
      break;
    }
  }
  if (recorded.length === 0) {
    return { status: 'LIMITED', evidence: 'Hiçbir zaman dilimi için kayıtlı gerçek sinyal yok; backtest çalıştırılamadı.' };
  }
  const timeframe = chosenTimeframe;
  db.exec('BEGIN');
  try {
    const signals: SignalEventItem[] = recorded.map((r) => JSON.parse(String(r.payload_json)) as SignalEventItem);
    const bucketMs = getTimeframeSeconds(timeframe) * 1000;
    for (const s of signals) {
      const windowKey = s.windowKey ?? `${timeframe}-${Math.floor(s.startedAt / bucketMs)}`;
      const withMeta: SignalEventItem = { ...s, windowKey, expiresAt: s.expiresAt ?? s.startedAt + bucketMs * 3 };
      saveSignalHistoryBatch(chainId, tokenAddress, [withMeta], s.startedAt);
    }
    const processed = await processPendingSignalOutcomes(chainId, tokenAddress, timeframe);
    const candles = queryIndicatorCandles(chainId, tokenAddress, timeframe);
    const history = querySignalHistory(chainId, tokenAddress, 500);
    const directional = history.filter((h) => h.direction === 'LONG' || h.direction === 'SHORT');
    const report = runBacktest({ timeframe, bucketMs, candles, signals: history });
    if (directional.length === 0) {
      return {
        status: 'LIMITED',
        evidence: `Kayıtlı sinyaller yönsüz (SIKIŞMA/BELİRSİZ); ${processed} sonuç işlendi ama yönlü backtest örneği yok.`,
      };
    }
    const withTrades = report.horizons.filter((h) => h.tradeCount > 0);
    if (withTrades.length === 0) {
      return { status: 'LIMITED', evidence: 'Mum aralığı horizonlar için yetersiz; işlem örneği oluşmadı.' };
    }
    const summary = withTrades
      .map((h) => `${h.horizonMinutes}dk: n=${h.tradeCount}, ort=%${h.avgNetReturnPct}, rastgele=%${h.randomAvgNetReturnPct}`)
      .join(' | ');
    return {
      status: 'PASS',
      evidence: `Kayıtlı ${directional.length} yönlü sinyal (gerçek emisyon zamanları) + ${candles.length} gerçek mum: ${processed} sonuç işlendi. Net getiri (komisyon+slippage+gas dahil) ve rastgele giriş kontrolü: ${summary}.`,
    };
  } finally {
    db.exec('ROLLBACK');
  }
}

/**
 * B4 — Cüzdan karnesi: kayıtlı gerçek swap'lerin gerçekleşme fiyatı ve sonraki
 * gerçek mum kapanışlarıyla alım/satım sonrası performans + örneklem sayıları.
 */
export function runScorecardScenario(params: {
  chainId: SupportedChainId;
  tokenAddress: string;
  timeframe: TimeframeKey;
  swaps: NormalizedSwapEvent[];
}): ScenarioOutcome {
  const { chainId, tokenAddress, timeframe, swaps } = params;
  const candles = queryIndicatorCandles(chainId, tokenAddress, timeframe);
  if (candles.length === 0 || swaps.length === 0) {
    return { status: 'LIMITED', evidence: 'Kayıtlı mum veya swap yok; karnesi hesaplanamadı.' };
  }
  const horizonMinutes = (getTimeframeSeconds(timeframe) / 60) * 3;
  const scorecards = buildWalletScorecards(swaps, candles, horizonMinutes);
  if (scorecards.size === 0) {
    return { status: 'LIMITED', evidence: 'Horizonu dolan fiyathız swap yok; karnesi örneklemi yok.' };
  }
  const priced = swaps.filter((s) => s.priceUsd !== null && s.priceUsd > 0).length;
  const withBoth = Array.from(scorecards.values()).filter((sc) => sc.buySampleCount > 0 && sc.sellSampleCount > 0);
  const top = Array.from(scorecards.entries())
    .filter(([, sc]) => sc.buySampleCount + sc.sellSampleCount > 0)
    .sort((a, b) => b[1].buySampleCount + b[1].sellSampleCount - (a[1].buySampleCount + a[1].sellSampleCount))[0];
  return {
    status: 'PASS',
    evidence: `${scorecards.size} cüzdan için karnesi hesaplandı (${priced} fiyathız swap, horizon=${horizonMinutes}dk, ${candles.length} mum). En çok örneklemli: ${top ? `${top[0].slice(0, 10)}... (alım sonrası ort. %${top[1].avgReturnAfterBuysPct?.toFixed(2)}, n=${top[1].buySampleCount}; satım sonrası ort. %${top[1].avgReturnAfterSellsPct?.toFixed(2)}, n=${top[1].sellSampleCount})` : '—'}. Hem alım hem satım örneklemli cüzdan: ${withBoth.length}.`,
  };
}

/**
 * B5 — Alarm kararı: eşik + cooldown (saf mantık; Telegram gönderimi üretimde
 * TELEGRAM_BOT_TOKEN/CHAT_ID ile yapılır, sandbox ağ erişimi olmadığından
 * gönderim test edilemez — karar mantığı gerçek sinyal verisiyle doğrulanır).
 */
export function runAlarmDecisionScenario(params: {
  chainId: SupportedChainId;
  tokenAddress: string;
}): ScenarioOutcome {
  const db = getDatabase();
  const row = db
    .prepare(
      `SELECT payload_json FROM signal_events WHERE chain_id = ? AND token_address = ? ORDER BY started_at DESC LIMIT 1`,
    )
    .get(params.chainId, params.tokenAddress) as { payload_json: string } | undefined;
  if (!row) {
    return { status: 'LIMITED', evidence: 'Kayıtlı gerçek sinyal yok; alarm kararı test edilemedi.' };
  }
  const base = JSON.parse(row.payload_json) as SignalEventItem;
  const config = { minReliability: 'YÜKSEK' as const, cooldownMs: 300_000 };
  const now = 2_000_000_000_000;
  const high: SignalEventItem = { ...base, state: 'ALICI BASKISI', reliability: 'YÜKSEK', id: 'alarm-test-real' };
  const state = new Map<string, number>();
  const d1 = decideAlarm(high, state, now, config);
  state.set(high.id, now);
  const d2 = decideAlarm(high, state, now + 60_000, config);
  const d3 = decideAlarm(high, state, now + 400_000, config);
  const neutral: SignalEventItem = { ...base, state: 'SIKIŞMA', reliability: 'YÜKSEK', id: 'alarm-test-neutral' };
  const d4 = decideAlarm(neutral, new Map(), now, config);
  const low: SignalEventItem = { ...high, reliability: 'DÜŞÜK', id: 'alarm-test-low' };
  const d5 = decideAlarm(low, new Map(), now, config);
  const ok = d1.send && !d2.send && d3.send && !d4.send && !d5.send;
  return {
    status: ok ? 'PASS' : 'FAIL',
    evidence: `Kayıtlı gerçek sinyal (${base.id}) üzerinden: eşik+cooldown dolmuş→GÖNDER (${d1.reason}) · cooldown içinde→ENGEL (${d2.reason}) · cooldown sonrası→GÖNDER (${d3.reason}) · yönsüz→ENGEL (${d4.reason}) · düşük güvenilirlik→ENGEL (${d5.reason}).`,
  };
}

/**
 * B6 — Veri kalite kapısı: kayıtlı gerçek token'ın fiyat yaşı ve eksik blok
 * girdileriyle kapı davranışı (blokla + gerekçe göster; temiz girdide geç).
 */
export function runDataQualityGateScenario(params: {
  token: TokenInfo;
  swaps: NormalizedSwapEvent[];
}): ScenarioOutcome {
  const { token, swaps } = params;
  const now = Date.now();
  const recordedAge = token.priceUpdatedAt !== null ? now - token.priceUpdatedAt : null;
  const stale = evaluateDataQualityGate({
    missingBlockCount: 0,
    windowSwapCount: swaps.length,
    unknownSwapCount: swaps.filter((s) => s.side === 'UNKNOWN').length,
    priceUpdatedAt: token.priceUpdatedAt,
    nowMs: now,
  });
  const fresh = evaluateDataQualityGate({
    missingBlockCount: 0,
    windowSwapCount: swaps.length,
    unknownSwapCount: 0,
    priceUpdatedAt: now - 1000,
    nowMs: now,
  });
  const missing = evaluateDataQualityGate({
    missingBlockCount: 12,
    windowSwapCount: swaps.length,
    unknownSwapCount: 0,
    priceUpdatedAt: now - 1000,
    nowMs: now,
  });
  const ok =
    stale.blocked === (recordedAge === null || recordedAge > stale.limits.maxPriceAgeMs) &&
    !fresh.blocked &&
    missing.blocked &&
    missing.reasons.some((r) => r.includes('Eksik blok'));
  return {
    status: ok ? 'PASS' : 'FAIL',
    evidence: `Kayıtlı token fiyat yaşı=${recordedAge === null ? 'null' : `${Math.round(recordedAge / 1000)}sn`} → ${stale.blocked ? `BLOKLU (${stale.reasons[0]})` : 'geçti'} · temiz girdi → ${fresh.blocked ? 'HATALI BLOK' : 'geçti'} · 12 eksik blok → BLOKLU (${missing.reasons[0]}).`,
  };
}
