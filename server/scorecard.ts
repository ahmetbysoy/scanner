import type { NormalizedSwapEvent } from '../src/types/wfi.ts';
import type { CandlePoint } from './signalHistory.ts';

export interface WalletScorecard {
  /** Alım sonrası ortalama fiyat performansı (%) — uzun perspektif. */
  avgReturnAfterBuysPct: number | null;
  /** Satım sonrası ortalama fiyat performansı (%) — satıştan sonra düşüş iyidir. */
  avgReturnAfterSellsPct: number | null;
  /** Örneklem sayıları (güvenilirlik için). */
  buySampleCount: number;
  sellSampleCount: number;
  horizonMinutes: number;
}

/**
 * B4 — Cüzdan karnesi: cüzdanın alım/satımından SONRAKİ fiyat performansı.
 * Giriş fiyatı olarak işlemin gerçekleşme fiyatı (priceUsd), çıkış için
 * işlemden `horizonMs` sonraki ilk kayıtlı mum kapanışı kullanılır —
 * geleceğe bakma yok, tümü kayıtlı gerçek veri.
 */
export function buildWalletScorecards(
  swaps: NormalizedSwapEvent[],
  candles: CandlePoint[],
  horizonMinutes: number,
): Map<string, WalletScorecard> {
  const horizonMs = horizonMinutes * 60_000;
  const byWallet = new Map<string, { buyReturns: number[]; sellReturns: number[] }>();
  if (candles.length === 0) {
    return new Map<string, WalletScorecard>();
  }
  for (const s of swaps) {
    if (s.priceUsd === null || s.priceUsd <= 0 || s.tokenAmount === null || s.tokenAmount <= 0) {
      continue;
    }
    // İşlemden horizonMs sonraki (veya tam üzerindeki) ilk mumun kapanışı.
    let lo = 0;
    let hi = candles.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (candles[mid].timestamp >= s.timestamp + horizonMs) {
        idx = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (idx === -1) {
      continue; // henüz horizon dolmadı ya da mum yok — örnekleme dışı
    }
    const futurePrice = candles[idx].close;
    const changePct = ((futurePrice - s.priceUsd) / s.priceUsd) * 100;
    let entry = byWallet.get(s.walletAddress);
    if (!entry) {
      entry = { buyReturns: [], sellReturns: [] };
      byWallet.set(s.walletAddress, entry);
    }
    if (s.side === 'BUY') {
      entry.buyReturns.push(changePct);
    } else if (s.side === 'SELL') {
      entry.sellReturns.push(changePct);
    }
  }
  const result = new Map<string, WalletScorecard>();
  for (const [address, entry] of byWallet) {
    const avg = (arr: number[]): number | null =>
      arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
    result.set(address, {
      avgReturnAfterBuysPct: avg(entry.buyReturns),
      // Satım sonrası performans: fiyatın satıştan SONRAKİ değişimi (düşüş = iyi satım).
      avgReturnAfterSellsPct: avg(entry.sellReturns),
      buySampleCount: entry.buyReturns.length,
      sellSampleCount: entry.sellReturns.length,
      horizonMinutes,
    });
  }
  return result;
}
