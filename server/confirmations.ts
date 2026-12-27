import type { SupportedChainId } from '../src/types/wfi.ts';
import {
  confirmUnconfirmedRowsByHash,
  getUnconfirmedBlockHashes,
  queryUnconfirmedSweepBlocks,
} from './db.ts';

export interface ConfirmationSweepResult {
  /** incelenen blok sayısı */
  scannedBlocks: number;
  /** blockHash eşleşti → CONFIRMED yapılan satır sayısı */
  confirmedRows: number;
  /** blockHash eşleşmedi → reorg bildirilen blok sayısı */
  reorgedBlocks: number;
  /** kanonik hash alınamayan (RPC hatası) blok sayısı */
  skippedBlocks: number;
  /** sweep'in işlediği en yüksek blok numarası (head - depth) */
  maxVerifiedBlock: number;
}

/**
 * A3 — LIVE_UNCONFIRMED olayların N blok sonrası blockHash doğrulaması.
 *
 * Head bloğundan `confirmationDepth` blok geride kalan, block_hash'i kayıtlı
 * tüm LIVE_UNCONFIRMED satırlar için:
 *   - kanonik blok hash'i (getCanonicalBlockHash — üretimde eth_getBlockByNumber)
 *     kayıtlı hash ile AYNI ise satırlar CONFIRMED yapılır;
 *   - FARKLI ise o blok için onReorg çağrılır (satırlar REORGED işaretlenir ve
 *     kanonik blok yeniden taranır — çağıran tarafın görevi);
 *   - hash alınamazsa blok sonraki sweep'e bırakılır (skipped).
 *
 * block_hash'i NULL olan eski satırlar dokunulmadan kalır; bunlar ancak
 * yeniden tarama (rescan) ile CONFIRMED + hash kazanır.
 */
export async function runConfirmationSweep(params: {
  chainId: SupportedChainId;
  headBlockNumber: number;
  confirmationDepth: number;
  getCanonicalBlockHash: (blockNumber: number) => Promise<string | null>;
  onReorg: (blockNumber: number, storedHash: string, canonicalHash: string) => void;
}): Promise<ConfirmationSweepResult> {
  const { chainId, headBlockNumber, confirmationDepth, getCanonicalBlockHash, onReorg } = params;
  const maxBlockNumber = headBlockNumber - confirmationDepth;
  const result: ConfirmationSweepResult = {
    scannedBlocks: 0,
    confirmedRows: 0,
    reorgedBlocks: 0,
    skippedBlocks: 0,
    maxVerifiedBlock: maxBlockNumber,
  };
  if (maxBlockNumber < 0) {
    return result;
  }
  const blocks = queryUnconfirmedSweepBlocks(chainId, maxBlockNumber);
  for (const { blockNumber } of blocks) {
    const canonical = await getCanonicalBlockHash(blockNumber);
    if (!canonical) {
      result.skippedBlocks += 1;
      continue;
    }
    result.scannedBlocks += 1;
    const storedHashes = getUnconfirmedBlockHashes(chainId, blockNumber);
    const canonicalLower = canonical.toLowerCase();
    const mismatched = storedHashes.find((h) => h !== canonicalLower);
    if (mismatched !== undefined) {
      result.reorgedBlocks += 1;
      onReorg(blockNumber, mismatched, canonicalLower);
      continue;
    }
    result.confirmedRows += confirmUnconfirmedRowsByHash(chainId, blockNumber, canonicalLower);
  }
  return result;
}
