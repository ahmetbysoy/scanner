import type { TimeframeKey } from '../src/types/wfi.ts';
import { getTradingCostsPct, resolveEntryExit, totalCostsPct, type CandlePoint, type SignalHistoryRow } from './signalHistory.ts';

export type BacktestHorizonMinutes = 5 | 15 | 60;

export interface BacktestTradeResult {
  baseId: string;
  direction: 'LONG' | 'SHORT';
  startedAt: number;
  entryPrice: number;
  exitPrice: number;
  netReturnPct: number;
}

export interface BacktestHorizonStats {
  horizonMinutes: BacktestHorizonMinutes;
  tradeCount: number;
  avgNetReturnPct: number | null;
  winRatePct: number | null;
  /** Aynı sayıda RASTGELE giriş (deterministik tohum) ile kontrol grubu. */
  randomAvgNetReturnPct: number | null;
  /** Sinyalin rastgele girişe karşı üstünlüğü (yüzde puan). */
  edgeOverRandomPct: number | null;
}

export interface BacktestReport {
  timeframe: TimeframeKey;
  generatedAt: number;
  sampleSignalCount: number;
  horizons: BacktestHorizonStats[];
  note: string;
}

const HORIZONS: BacktestHorizonMinutes[] = [5, 15, 60];

/** Deterministik tohumlu rastgelelik (LCG) — tekrarlanabilir kontrol girişleri. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * B1 — Net getiri: giriş = emisyon sonrası KAPANAN ilk mumun kapanışı
 * (geleceğe bakma yok), çıkış = giriş + horizon sonraki ilk mum kapanışı;
 * komisyon + slippage + gas maliyeti düşülür. Rastgele giriş kontrolü aynı
 * sayıda deterministik rastgele giriş ile aynı maliyetlerle hesaplanır.
 */
export function runBacktest(params: {
  timeframe: TimeframeKey;
  bucketMs: number;
  candles: CandlePoint[];
  signals: SignalHistoryRow[];
  seed?: number;
}): BacktestReport {
  const { timeframe, bucketMs, candles, signals, seed = 42 } = params;
  const costs = getTradingCostsPct();
  const costPct = totalCostsPct(costs);
  const directional = signals.filter((s) => s.direction === 'LONG' || s.direction === 'SHORT');
  const horizons: BacktestHorizonStats[] = [];

  for (const horizonMinutes of HORIZONS) {
    const horizonMs = horizonMinutes * 60_000;
    const results: BacktestTradeResult[] = [];
    for (const sig of directional) {
      const ee = resolveEntryExit(candles, sig.emittedAt, horizonMs, bucketMs);
      if (!ee) {
        continue;
      }
      const grossPct =
        sig.direction === 'LONG'
          ? ((ee.exitPrice - ee.entryPrice) / ee.entryPrice) * 100
          : ((ee.entryPrice - ee.exitPrice) / ee.entryPrice) * 100;
      results.push({
        baseId: sig.baseId,
        direction: sig.direction as 'LONG' | 'SHORT',
        startedAt: sig.startedAt,
        entryPrice: ee.entryPrice,
        exitPrice: ee.exitPrice,
        netReturnPct: grossPct - costPct,
      });
    }
    const avg = (arr: number[]): number | null => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
    const signalAvg = avg(results.map((r) => r.netReturnPct));

    // Rastgele giriş kontrolü: aynı sayıda, mum aralığına dağılmış deterministik giriş.
    let randomAvg: number | null = null;
    if (results.length > 0 && candles.length > 2) {
      const rnd = mulberry32(seed + horizonMinutes);
      const minTs = candles[0].timestamp;
      const maxTs = candles[candles.length - 1].timestamp;
      const randomReturns: number[] = [];
      for (let i = 0; i < results.length; i++) {
        const randomTs = minTs + Math.floor(rnd() * Math.max(1, maxTs - minTs));
        const long = rnd() >= 0.5;
        const ee = resolveEntryExit(candles, randomTs, horizonMs, bucketMs);
        if (!ee) {
          continue;
        }
        const grossPct = long
          ? ((ee.exitPrice - ee.entryPrice) / ee.entryPrice) * 100
          : ((ee.entryPrice - ee.exitPrice) / ee.entryPrice) * 100;
        randomReturns.push(grossPct - costPct);
      }
      randomAvg = avg(randomReturns);
    }

    horizons.push({
      horizonMinutes,
      tradeCount: results.length,
      avgNetReturnPct: signalAvg !== null ? Number(signalAvg.toFixed(4)) : null,
      winRatePct:
        results.length > 0 ? Number(((results.filter((r) => r.netReturnPct > 0).length / results.length) * 100).toFixed(1)) : null,
      randomAvgNetReturnPct: randomAvg !== null ? Number(randomAvg.toFixed(4)) : null,
      edgeOverRandomPct:
        signalAvg !== null && randomAvg !== null ? Number((signalAvg - randomAvg).toFixed(4)) : null,
    });
  }

  return {
    timeframe,
    generatedAt: Date.now(),
    sampleSignalCount: directional.length,
    horizons,
    note: `Giriş: emisyon sonrası kapanan ilk mum kapanışı (geleceğe bakma yok); çıkış: ${HORIZONS.join('/')} dk sonraki ilk mum. Maliyetler: komisyon %${costs.commissionPct} + slippage %${costs.slippagePct} + gas %${costs.gasPct} (env: WFI_COMMISSION_PCT/WFI_SLIPPAGE_PCT/WFI_GAS_PCT). Rastgele giriş kontrolü aynı işlem sayısıyla deterministik tohumdan üretilir.`,
  };
}
