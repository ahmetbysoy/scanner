import type {
  BinanceTradeEvent,
  NormalizedSwapEvent,
  NormalizedTransferEvent,
  SupportedChainId,
  TestResultItem,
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
import { detectAnomalies } from './signals.ts';
import { runConfirmationSweep } from './confirmations.ts';
import { resolveResumeFromBlock } from './resume.ts';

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
