export interface DataQualityLimits {
  /** İzin verilen maksimum eksik blok sayısı (0 = hiç eksik yok). */
  maxMissingBlocks: number;
  /** Swap yönü UNKNOWN oranı üst sınırı (0–1). */
  maxUnknownSwapRatio: number;
  /** Fiyatın bayat sayılabileceği maksimum yaş (ms). */
  maxPriceAgeMs: number;
}

export interface DataQualityGateInput {
  missingBlockCount: number;
  windowSwapCount: number;
  unknownSwapCount: number;
  priceUpdatedAt: number | null;
  nowMs: number;
}

export interface DataQualityGateResult {
  blocked: boolean;
  reasons: string[];
  evaluatedAt: number;
  /** Kullanılan sınırlar (şeffaflık için snapshot'a yazılır). */
  limits: DataQualityLimits;
}

export function getDataQualityLimits(): DataQualityLimits {
  const num = (v: string | undefined, dflt: number): number => {
    const s = (v ?? '').trim();
    if (s === '') {
      return dflt;
    }
    const n = Number(s);
    return Number.isFinite(n) && n >= 0 ? n : dflt;
  };
  return {
    maxMissingBlocks: num(process.env.WFI_MAX_MISSING_BLOCKS, 0),
    maxUnknownSwapRatio: Math.min(1, num(process.env.WFI_MAX_UNKNOWN_RATIO, 0.4)),
    maxPriceAgeMs: num(process.env.WFI_MAX_PRICE_AGE_MS, 300_000),
  };
}

/**
 * B6 — Veri kalite kapısı (saf fonksiyon, kayıtlı gerçek veriyle test edilir).
 * Eksik blok, UNKNOWN oranı veya bayat fiyat sınırı aşılırsa sinyal üretimi
 * engellenir ve gerekçe döner. Fiyat hiç yoksa ayrıca gerekçe eklenir.
 */
export function evaluateDataQualityGate(
  input: DataQualityGateInput,
  limits: DataQualityLimits = getDataQualityLimits(),
): DataQualityGateResult {
  const reasons: string[] = [];
  if (input.missingBlockCount > limits.maxMissingBlocks) {
    reasons.push(
      `Eksik blok sayısı ${input.missingBlockCount} > sınır ${limits.maxMissingBlocks} (eksik bloklar tamamlanmadan sinyal üretilmez).`,
    );
  }
  if (input.windowSwapCount > 0) {
    const unknownRatio = input.unknownSwapCount / input.windowSwapCount;
    if (unknownRatio > limits.maxUnknownSwapRatio) {
      reasons.push(
        `Swap yönü UNKNOWN oranı %${(unknownRatio * 100).toFixed(1)} > sınır %${(limits.maxUnknownSwapRatio * 100).toFixed(0)}.`,
      );
    }
  }
  if (input.priceUpdatedAt === null) {
    reasons.push('Doğrulanmış fiyat verisi yok (priceUpdatedAt=null).');
  } else {
    const ageMs = input.nowMs - input.priceUpdatedAt;
    if (ageMs > limits.maxPriceAgeMs) {
      reasons.push(
        `Fiyat verisi bayat: yaş ${Math.round(ageMs / 1000)} sn > sınır ${Math.round(limits.maxPriceAgeMs / 1000)} sn.`,
      );
    }
  }
  return { blocked: reasons.length > 0, reasons, evaluatedAt: input.nowMs, limits };
}
