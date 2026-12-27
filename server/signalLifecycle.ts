import type { SignalEventItem, TimeframeKey } from '../src/types/wfi.ts';
import { getTimeframeSeconds } from './config.ts';

export interface SignalEmissionEntry {
  windowKey: string;
  lastEmitMs: number;
}

export type SignalEmissionState = Map<string, SignalEmissionEntry>;

export interface SignalLifecycleResult {
  /**expiresAt'i geçmemiş, güncel aktif sinyal listesi (öncekiler + yeni emisyonlar). */
  active: SignalEventItem[];
  /** bu turda yeni yayına giren sinyaller (alarm/geçmiş için). */
  emitted: SignalEventItem[];
}

/**
 * A9 — Sinyal penceresi yalnızca KAPANMIŞ mumlardan hesaplanır.
 * Şu anda oluşmakta olan mum (now ile bucket sınırı arasında kalan) pencereye
 * alınmaz; böylece kayan pencere sürekli yeniden hesaplanıp aynı sinyali
 * tekrar üretmez. Kayıtlı/geçmiş veride tüm mumlar kapalı olduğundan davranış
 * değişmez.
 */
export function closedWindowEndMs(nowMs: number, bucketMs: number): number {
  return Math.floor(nowMs / bucketMs) * bucketMs;
}

/**
 * A9 — Sinyal yaşam döngüsü: pencere kapanışı + cooldown + gerçek sona erme.
 *
 * - `windowKey`: sinyalin üretildiği kapanmış pencere kimliği. Aynı sinyal
 *   (id) aynı pencerede yalnız bir kez yayına girer (pencere kapanışı koşulu).
 * - `cooldownMs`: aynı sinyalin art arda iki emisyonu arasında geçmesi gereken
 *   minimum süre.
 * - `expiresAt`: sinyalin gerçek sona erme zamanı — koşul ortadan kalksa bile
 *   sinyal sona ermesine kadar aktif kalır, sonra düşer.
 */
export function applySignalLifecycle(params: {
  candidates: SignalEventItem[];
  previousActive: SignalEventItem[];
  state: SignalEmissionState;
  nowMs: number;
  cooldownMs: number;
  /** pencere başına emisyon üst sınırı yoktur; aynı pencere+yeni koşulserbest. */
}): SignalLifecycleResult {
  const { candidates, previousActive, state, nowMs, cooldownMs } = params;
  const emitted: SignalEventItem[] = [];
  for (const cand of candidates) {
    if (cand.expiresAt === undefined || cand.windowKey === undefined) {
      continue; // pencere kimliği/sona erme bilgisi olmayan aday geçersizdir
    }
    if (cand.expiresAt <= nowMs) {
      continue; // çok geç: pencere kapandıktan sonra süresi geçmiş
    }
    const key = cand.id;
    const prev = state.get(key);
    const windowKey: string = cand.windowKey;
    const passesWindowClose = !prev || prev.windowKey !== windowKey;
    const passesCooldown = !prev || nowMs - prev.lastEmitMs >= cooldownMs;
    if (passesWindowClose && passesCooldown) {
      state.set(key, { windowKey, lastEmitMs: nowMs });
      emitted.push(cand);
    }
  }
  // Aktif liste: süresi dolmamış öncekiler (aynı id'de yeni emisyonla değiştirilir).
  const emittedById = new Map(emitted.map((s) => [s.id, s]));
  const active: SignalEventItem[] = [];
  const seen = new Set<string>();
  for (const s of [...emitted, ...previousActive]) {
    if (seen.has(s.id) || s.expiresAt === undefined || s.expiresAt <= nowMs) {
      continue;
    }
    seen.add(s.id);
    active.push(emittedById.get(s.id) ?? s);
  }
  active.sort((a, b) => b.startedAt - a.startedAt);
  return { active, emitted };
}

/**
 * Aday sinyallere windowKey + expiresAt atar (generateSignals çıktısına uygulanır).
 * expiryMs = bucketMs × expiryMultiplier (varsayılan 3 mum).
 */
export function assignSignalWindowMetadata(
  signals: SignalEventItem[],
  params: {
    timeframe: TimeframeKey;
    windowEndMs: number;
    expiryMultiplier?: number;
  },
): SignalEventItem[] {
  const { timeframe, windowEndMs, expiryMultiplier = 3 } = params;
  const bucketMs = getTimeframeSeconds(timeframe) * 1000;
  const windowKey = `${timeframe}-${Math.floor(windowEndMs / bucketMs)}`;
  const expiresAt = windowEndMs + bucketMs * expiryMultiplier;
  return signals.map((s) => ({
    ...s,
    windowKey,
    expiresAt: Math.max(s.expiresAt ?? 0, expiresAt),
  }));
}
