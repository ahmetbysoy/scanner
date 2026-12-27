import type { SignalEventItem, SupportedChainId, TimeframeKey } from '../src/types/wfi.ts';
import { getDatabase } from './db.ts';
import { getTimeframeSeconds } from './config.ts';

/** Sinyal yönü — sonuç hesabı için (B1/B2). */
export function signalDirection(state: SignalEventItem['state']): 'LONG' | 'SHORT' | 'NEUTRAL' {
  const buyStates: SignalEventItem['state'][] = [
    'ALICI BASKISI',
    'DEX ALICI BASKISI',
    'BINANCE ALICI BASKISI',
    'SOĞURMA',
    'BİRİKİM',
  ];
  const sellStates: SignalEventItem['state'][] = [
    'SATICI BASKISI',
    'DEX SATICI BASKISI',
    'BINANCE SATICI BASKISI',
    'TÜKENME',
    'DAĞITIM',
  ];
  if (buyStates.includes(state)) {
    return 'LONG';
  }
  if (sellStates.includes(state)) {
    return 'SHORT';
  }
  return 'NEUTRAL';
}

export interface TradingCostsPct {
  commissionPct: number;
  slippagePct: number;
  gasPct: number;
}

/** Komisyon + slippage + gas (yüzde olarak); env ile ayarlanabilir. */
export function getTradingCostsPct(): TradingCostsPct {
  const num = (v: string | undefined, dflt: number): number => {
    const s = (v ?? '').trim();
    if (s === '') {
      return dflt;
    }
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : dflt;
  };
  return {
    commissionPct: num(process.env.WFI_COMMISSION_PCT, 0.1),
    slippagePct: num(process.env.WFI_SLIPPAGE_PCT, 0.05),
    gasPct: num(process.env.WFI_GAS_PCT, 0.03),
  };
}

export function totalCostsPct(costs: TradingCostsPct): number {
  return costs.commissionPct + costs.slippagePct + costs.gasPct;
}

export interface SignalHistoryRow {
  id: number;
  baseId: string;
  windowKey: string;
  chainId: number;
  tokenAddress: string;
  timeframe: string;
  state: string;
  direction: string;
  title: string;
  startedAt: number;
  emittedAt: number;
  expiresAt: number;
  outcomeStatus: string;
  outcomeHorizonMinutes: number | null;
  outcomeEntryPrice: number | null;
  outcomeExitPrice: number | null;
  outcomeNetReturnPct: number | null;
  outcomeEvaluatedAt: number | null;
  inputsJson: string;
}

export interface CandlePoint {
  timestamp: number;
  close: number;
}

/**
 * B2 — Her sinyal EMİSYON anında o anki girdileriyle (payload + metricsUsed)
 * signal_history'ye yazılır. Aynı (base_id, window_key) yalnız bir kez kaydedilir.
 */
export function saveSignalHistoryBatch(
  chainId: SupportedChainId,
  tokenAddress: string,
  signals: SignalEventItem[],
  emittedAt: number,
): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    INSERT INTO signal_history (
      base_id, window_key, chain_id, token_address, timeframe, state, direction, title,
      payload_json, inputs_json, started_at, emitted_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(base_id, window_key) DO UPDATE SET
      payload_json = excluded.payload_json,
      inputs_json = excluded.inputs_json,
      expires_at = excluded.expires_at
  `);
  for (const s of signals) {
    stmt.run(
      s.id,
      s.windowKey ?? `${s.timeframe}-unknown`,
      chainId,
      tokenAddress,
      s.timeframe,
      s.state,
      signalDirection(s.state),
      s.title,
      JSON.stringify(s),
      JSON.stringify(s.metricsUsed ?? {}),
      s.startedAt,
      emittedAt,
      s.expiresAt ?? emittedAt,
    );
  }
}

export function querySignalHistory(
  chainId: SupportedChainId,
  tokenAddress: string,
  limit = 500,
): SignalHistoryRow[] {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT * FROM signal_history WHERE chain_id = ? AND token_address = ? ORDER BY emitted_at DESC LIMIT ?`,
    )
    .all(chainId, tokenAddress, limit) as Array<Record<string, unknown>>;
  return rows.map(mapHistoryRow);
}

function mapHistoryRow(r: Record<string, unknown>): SignalHistoryRow {
  return {
    id: Number(r.id),
    baseId: String(r.base_id),
    windowKey: String(r.window_key),
    chainId: Number(r.chain_id),
    tokenAddress: String(r.token_address),
    timeframe: String(r.timeframe),
    state: String(r.state),
    direction: String(r.direction),
    title: String(r.title),
    startedAt: Number(r.started_at),
    emittedAt: Number(r.emitted_at),
    expiresAt: Number(r.expires_at),
    outcomeStatus: String(r.outcome_status),
    outcomeHorizonMinutes: r.outcome_horizon_minutes === null ? null : Number(r.outcome_horizon_minutes),
    outcomeEntryPrice: r.outcome_entry_price === null ? null : Number(r.outcome_entry_price),
    outcomeExitPrice: r.outcome_exit_price === null ? null : Number(r.outcome_exit_price),
    outcomeNetReturnPct: r.outcome_net_return_pct === null ? null : Number(r.outcome_net_return_pct),
    outcomeEvaluatedAt: r.outcome_evaluated_at === null ? null : Number(r.outcome_evaluated_at),
    inputsJson: String(r.inputs_json ?? '{}'),
  };
}

/** Kayıtlı gerçek fiyat mumları (indicator_series payload'ından close). */
export function queryIndicatorCandles(
  chainId: SupportedChainId,
  tokenAddress: string,
  timeframe: string,
): CandlePoint[] {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT bucket_ts, payload_json FROM indicator_series
       WHERE chain_id = ? AND token_address = ? AND timeframe = ? ORDER BY bucket_ts ASC`,
    )
    .all(chainId, tokenAddress, timeframe) as Array<{ bucket_ts: number; payload_json: string }>;
  const candles: CandlePoint[] = [];
  for (const r of rows) {
    try {
      const p = JSON.parse(r.payload_json) as { close: number | null };
      if (p.close !== null && Number.isFinite(p.close) && p.close > 0) {
        candles.push({ timestamp: Number(r.bucket_ts), close: p.close });
      }
    } catch {
      // bozuk payload satırını atla
    }
  }
  return candles;
}

export interface EntryExit {
  entryPrice: number;
  exitPrice: number;
  entryTs: number;
  exitTs: number;
}

/**
 * Geleceğe bakma YOK: giriş, emisyon anından SONRA kapanan ilk mumun kapanış
 * fiyatıdır (o kapanış işlemi yapılabilecek bilinen ilk fiyattır); çıkış,
 * girişten `horizonMs` sonraki ilk mumun kapanışıdır.
 */
export function resolveEntryExit(
  candles: CandlePoint[],
  emittedAt: number,
  horizonMs: number,
  bucketMs: number,
): EntryExit | null {
  if (candles.length === 0) {
    return null;
  }
  // Giriş: kapanış zamanı (ts + bucketMs) emittedAt'ten sonra olan ilk mum.
  let entryIdx = candles.findIndex((c) => c.timestamp + bucketMs > emittedAt);
  if (entryIdx === -1) {
    return null;
  }
  const entry = candles[entryIdx];
  // Çıkış: girişten horizonMs sonra (veya tam üzerinde) başlayan ilk mum.
  const targetTs = entry.timestamp + horizonMs;
  let exitIdx = candles.findIndex((c) => c.timestamp >= targetTs);
  if (exitIdx === -1) {
    return null;
  }
  const exit = candles[exitIdx];
  return { entryPrice: entry.close, exitPrice: exit.close, entryTs: entry.timestamp, exitTs: exit.timestamp };
}

/**
 * B2 — PENDING sinyallerin sonucunu sonradan işler: kayıtlı gerçek fiyat
 * mumlarıyla net getiri (maliyetler dahil) hesaplayıp satırı kapatır.
 * Horizon = timeframe bucket × 3 (5m→15dk, 15m→45dk, 60m→180dk).
 */
export async function processPendingSignalOutcomes(
  chainId: SupportedChainId,
  tokenAddress: string,
  timeframe: TimeframeKey,
): Promise<number> {
  const db = getDatabase();
  const bucketMs = getTimeframeSeconds(timeframe) * 1000;
  const horizonMinutes = Math.round((bucketMs * 3) / 60_000);
  const horizonMs = horizonMinutes * 60_000;
  const costs = getTradingCostsPct();
  const costPct = totalCostsPct(costs);
  const candles = queryIndicatorCandles(chainId, tokenAddress, timeframe);
  if (candles.length === 0) {
    return 0;
  }
  const pending = db
    .prepare(
      `SELECT id, emitted_at, direction FROM signal_history
       WHERE chain_id = ? AND token_address = ? AND timeframe = ? AND outcome_status = 'PENDING'`,
    )
    .all(chainId, tokenAddress, timeframe) as Array<{ id: number; emitted_at: number; direction: string }>;
  let processed = 0;
  const update = db.prepare(
    `UPDATE signal_history SET outcome_status = ?, outcome_horizon_minutes = ?, outcome_entry_price = ?,
     outcome_exit_price = ?, outcome_net_return_pct = ?, outcome_evaluated_at = ? WHERE id = ?`,
  );
  for (const row of pending) {
    const ee = resolveEntryExit(candles, Number(row.emitted_at), horizonMs, bucketMs);
    if (!ee) {
      // Yeterince ileri mum yoksa sonraki tura kalır (PENDING); son mum çok
      // eski kaldıysa veri yok olarak kapat.
      const lastCandleEnd = candles[candles.length - 1].timestamp + bucketMs;
      if (lastCandleEnd > Number(row.emitted_at) + horizonMs + 10 * 60_000) {
        update.run('INSUFFICIENT_DATA', horizonMinutes, null, null, null, Date.now(), row.id);
        processed += 1;
      }
      continue;
    }
    const dir = String(row.direction);
    let netReturnPct: number;
    if (dir === 'LONG') {
      netReturnPct = ((ee.exitPrice - ee.entryPrice) / ee.entryPrice) * 100 - costPct;
    } else if (dir === 'SHORT') {
      netReturnPct = ((ee.entryPrice - ee.exitPrice) / ee.entryPrice) * 100 - costPct;
    } else {
      update.run('NEUTRAL', horizonMinutes, ee.entryPrice, ee.exitPrice, null, Date.now(), row.id);
      processed += 1;
      continue;
    }
    update.run(
      netReturnPct > 0 ? 'WIN' : 'LOSS',
      horizonMinutes,
      ee.entryPrice,
      ee.exitPrice,
      Number(netReturnPct.toFixed(4)),
      Date.now(),
      row.id,
    );
    processed += 1;
  }
  return processed;
}
