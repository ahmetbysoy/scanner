export interface ResumeDecision {
  /** İlk taramanın başlangıç bloğu (dahil). */
  fromBlock: number;
  /** İlk taramanın bitiş bloğu (dahil) — head. */
  toBlock: number;
  /** Checkpoint'teki son işlenen bloktan devam ediliyor mu? */
  resumedFromCheckpoint: boolean;
  /** Catch-up sınırı aşılırsa taranmayan aralık (eksik-blok kuyruğuna kaydedilir). */
  missedRange: { fromBlock: number; toBlock: number } | null;
}

/**
 * A4 — Açılışta ilk tarama başlangıç bloğu kararı.
 *
 * - Checkpoint'te kayıtlı `lastProcessedBlock` varsa ve head'in gerisindeyse:
 *   **son bloktan devam** edilir (from = last + 1).
 * - Kopukluk catch-up sınırını (maxCatchupBlocks) aşarsa yalnızca sınır
 *   kadar blok taranır, atlanan aralık `missedRange` olarak döner (mevcut
 *   backfill/eksik-blok altyapısına kaydedilir).
 * - Checkpoint yoksa (veya head'den ilerideyse) eski davranış korunur:
 *   head'den `defaultSpan` blok geriye tarama.
 */
export function resolveResumeFromBlock(params: {
  checkpointLastBlock: number | null;
  head: number;
  /** checkpoint yoksa taranacak blok sayısı (eski davranış: BSC 360 / ETH 80). */
  defaultSpan: number;
  /** checkpoint'ten devamda en fazla taranacak blok sayısı. */
  maxCatchupBlocks: number;
}): ResumeDecision {
  const { checkpointLastBlock, head, defaultSpan, maxCatchupBlocks } = params;
  if (head < 0) {
    return { fromBlock: 0, toBlock: 0, resumedFromCheckpoint: false, missedRange: null };
  }
  // Checkpoint yok veya head'den ileride (zaten güncel/ileri) → varsayılan pencere.
  if (checkpointLastBlock === null || checkpointLastBlock >= head) {
    const fromBlock = Math.max(0, head - Math.max(1, defaultSpan));
    return { fromBlock, toBlock: head, resumedFromCheckpoint: false, missedRange: null };
  }
  // Checkpoint'ten devam: last + 1'den itibaren.
  const resumeFrom = Math.max(0, checkpointLastBlock + 1);
  const gap = head - resumeFrom + 1;
  if (gap > Math.max(1, maxCatchupBlocks)) {
    const fromBlock = Math.max(resumeFrom, head - Math.max(1, maxCatchupBlocks) + 1);
    return {
      fromBlock,
      toBlock: head,
      resumedFromCheckpoint: true,
      missedRange: { fromBlock: resumeFrom, toBlock: fromBlock - 1 },
    };
  }
  return { fromBlock: resumeFrom, toBlock: head, resumedFromCheckpoint: true, missedRange: null };
}
