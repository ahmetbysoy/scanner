import type { DataSourceHealth, SupportedChainId } from '../src/types/wfi.ts';
import { getChainConfigs } from './config.ts';
import {
  decodeAddressFromWord,
  decodeReservesResult,
  decodeStringResult,
  decodeUintResult,
  encodeAddressCall,
  getSelectors,
  scaleTokenAmount,
} from './abi.ts';

export interface RawRpcLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  transactionIndex: string;
  logIndex: string;
  blockHash?: string;
  removed?: boolean;
}

export interface RawRpcBlock {
  number: string;
  hash: string;
  parentHash: string;
  timestamp: string;
}

export interface RawRpcTransaction {
  hash: string;
  from: string;
  to: string | null;
  blockNumber: string | null;
  transactionIndex: string | null;
}

const rpcHealthMap = new Map<SupportedChainId, DataSourceHealth>();
const blockTimestampCache = new Map<string, number>();

function ensureHealth(chainId: SupportedChainId): DataSourceHealth {
  const existing = rpcHealthMap.get(chainId);
  if (existing) {
    return existing;
  }
  const cfg = getChainConfigs()[chainId];
  const created: DataSourceHealth = {
    sourceKey: `rpc_http_${chainId}`,
    name: `${cfg.shortName} JSON-RPC (HTTP)`,
    kind: 'RPC_HTTP',
    status: 'DISCONNECTED',
    endpoint: cfg.rpcUrls[0] ?? '',
    lastSuccessAt: null,
    lastBlockNumber: null,
    lastTxHash: null,
    latencyMs: null,
    errorCount: 0,
    missingBlockCount: 0,
    rateLimitNote: 'Public RPC; geniş eth_getLogs aralıkları otomatik bölünür.',
    lastError: null,
    verificationNote: 'Henüz doğrulanmadı.',
  };
  rpcHealthMap.set(chainId, created);
  return created;
}

export function getRpcHealthList(): DataSourceHealth[] {
  return [ensureHealth(56), ensureHealth(1)];
}

export function getRpcHealth(chainId: SupportedChainId): DataSourceHealth {
  return ensureHealth(chainId);
}

export async function callRpc<T>(
  chainId: SupportedChainId,
  method: string,
  params: unknown[],
  timeoutMs = 8000,
): Promise<{ result: T; endpoint: string; latencyMs: number }> {
  const cfg = getChainConfigs()[chainId];
  const health = ensureHealth(chainId);
  let lastErr: Error | null = null;

  for (const url of cfg.rpcUrls) {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
      });
      const latencyMs = Date.now() - start;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} (${url})`);
      }
      const json = (await response.json()) as { result?: T; error?: { code?: number; message?: string } };
      if (json.error) {
        throw new Error(json.error.message ?? `RPC error ${json.error.code ?? ''}`);
      }
      if (json.result === undefined) {
        throw new Error('RPC yanıtında result alanı bulunamadı.');
      }
      health.status = 'CONNECTED';
      health.endpoint = url;
      health.lastSuccessAt = Date.now();
      health.latencyMs = latencyMs;
      health.lastError = null;
      health.verificationNote = `${method} gerçek yanıt doğrulandı.`;
      return { result: json.result, endpoint: url, latencyMs };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  health.errorCount += 1;
  health.status = health.lastSuccessAt ? 'DEGRADED' : 'DISCONNECTED';
  health.lastError = lastErr?.message ?? 'Bilinmeyen RPC hatası';
  throw lastErr ?? new Error('Tüm RPC uç noktaları başarısız oldu.');
}

export async function getLatestBlockNumber(chainId: SupportedChainId): Promise<number> {
  const res = await callRpc<string>(chainId, 'eth_blockNumber', []);
  const num = Number(BigInt(res.result));
  const health = ensureHealth(chainId);
  health.lastBlockNumber = num;
  return num;
}

export async function getBlockByNumber(chainId: SupportedChainId, blockNumber: number): Promise<RawRpcBlock | null> {
  const hex = `0x${blockNumber.toString(16)}`;
  const res = await callRpc<RawRpcBlock | null>(chainId, 'eth_getBlockByNumber', [hex, false]);
  if (res.result) {
    const ts = Number(BigInt(res.result.timestamp)) * 1000;
    blockTimestampCache.set(`${chainId}:${blockNumber}`, ts);
  }
  return res.result;
}

export async function getBlockTimestampMs(chainId: SupportedChainId, blockNumber: number): Promise<number> {
  const key = `${chainId}:${blockNumber}`;
  const cached = blockTimestampCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const blk = await getBlockByNumber(chainId, blockNumber);
    if (blk?.timestamp) {
      const ts = Number(BigInt(blk.timestamp)) * 1000;
      if (blockTimestampCache.size > 4000) {
        const firstKey = blockTimestampCache.keys().next().value;
        if (firstKey) {
          blockTimestampCache.delete(firstKey);
        }
      }
      blockTimestampCache.set(key, ts);
      return ts;
    }
  } catch {
    // caller handles fallback timestamp transparently
  }
  return Date.now();
}

export async function getContractCode(chainId: SupportedChainId, address: string): Promise<string> {
  const res = await callRpc<string>(chainId, 'eth_getCode', [address, 'latest']);
  return res.result;
}

export async function isSmartContract(chainId: SupportedChainId, address: string): Promise<boolean | null> {
  try {
    const code = await getContractCode(chainId, address);
    return typeof code === 'string' && code !== '0x' && code !== '0x0' && code.length > 2;
  } catch {
    return null;
  }
}

export async function getTransactionByHash(chainId: SupportedChainId, txHash: string): Promise<RawRpcTransaction | null> {
  try {
    const res = await callRpc<RawRpcTransaction | null>(chainId, 'eth_getTransactionByHash', [txHash], 6000);
    if (res.result) {
      ensureHealth(chainId).lastTxHash = txHash;
    }
    return res.result;
  } catch {
    return null;
  }
}

async function fetchTransactionBatch(
  chainId: SupportedChainId,
  txHashes: string[],
  timeoutMs = 12000,
): Promise<{ found: Map<string, RawRpcTransaction>; missing: string[] }> {
  const found = new Map<string, RawRpcTransaction>();
  if (txHashes.length === 0) {
    return { found, missing: [] };
  }
  const cfg = getChainConfigs()[chainId];
  const health = ensureHealth(chainId);
  const body = JSON.stringify(
    txHashes.map((h, i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'eth_getTransactionByHash',
      params: [h],
    })),
  );

  for (const url of cfg.rpcUrls) {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
      if (!response.ok) {
        continue;
      }
      const json = (await response.json()) as unknown;
      if (!Array.isArray(json)) {
        continue;
      }
      const latencyMs = Date.now() - start;
      let anySuccess = false;
      for (const item of json) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as { id?: number; result?: RawRpcTransaction | null; error?: unknown };
        if (rec.error || !rec.result || !rec.result.from) continue;
        const idx = typeof rec.id === 'number' ? rec.id - 1 : -1;
        const key = (rec.result.hash || (idx >= 0 ? txHashes[idx] : '')).toLowerCase();
        if (key) {
          found.set(key, rec.result);
          anySuccess = true;
        }
      }
      if (anySuccess) {
        health.status = 'CONNECTED';
        health.endpoint = url;
        health.lastSuccessAt = Date.now();
        health.latencyMs = latencyMs;
        health.lastError = null;
        health.lastTxHash = Array.from(found.keys())[0] ?? health.lastTxHash;
      }
      const missing = txHashes.filter((h) => !found.has(h.toLowerCase()));
      if (missing.length === 0 || anySuccess) {
        return { found, missing };
      }
    } catch {
      // try next RPC endpoint or fall back to single calls
    } finally {
      clearTimeout(timer);
    }
  }
  return { found, missing: txHashes.filter((h) => !found.has(h.toLowerCase())) };
}

export async function prefetchTransactionsByHash(
  chainId: SupportedChainId,
  txHashes: string[],
  existingCache?: Map<string, { from: string; to: string | null }>,
  batchSize = 20,
  singleConcurrency = 6,
): Promise<{
  resolved: number;
  failed: string[];
}> {
  const uniqueMissing: string[] = [];
  const seen = new Set<string>();
  for (const raw of txHashes) {
    const h = raw.trim().toLowerCase();
    if (!h || seen.has(h)) continue;
    seen.add(h);
    if (existingCache?.has(h)) continue;
    uniqueMissing.push(h);
  }
  if (uniqueMissing.length === 0) {
    return { resolved: 0, failed: [] };
  }

  let resolved = 0;
  const unresolvedAfterBatch: string[] = [];

  for (let i = 0; i < uniqueMissing.length; i += batchSize) {
    const slice = uniqueMissing.slice(i, i + batchSize);
    const { found, missing } = await fetchTransactionBatch(chainId, slice);
    for (const [hashKey, tx] of found.entries()) {
      const from = tx.from.toLowerCase();
      const to = tx.to ? tx.to.toLowerCase() : null;
      existingCache?.set(hashKey, { from, to });
      resolved += 1;
    }
    unresolvedAfterBatch.push(...missing);
  }

  const failed: string[] = [];
  if (unresolvedAfterBatch.length > 0) {
    for (let i = 0; i < unresolvedAfterBatch.length; i += singleConcurrency) {
      const slice = unresolvedAfterBatch.slice(i, i + singleConcurrency);
      const settled = await Promise.allSettled(
        slice.map((h) => getTransactionByHash(chainId, h)),
      );
      for (let j = 0; j < slice.length; j += 1) {
        const h = slice[j];
        const s = settled[j];
        if (s.status === 'fulfilled' && s.value?.from) {
          existingCache?.set(h, {
            from: s.value.from.toLowerCase(),
            to: s.value.to ? s.value.to.toLowerCase() : null,
          });
          resolved += 1;
        } else {
          failed.push(h);
        }
      }
    }
  }

  return { resolved, failed };
}

export async function readTokenMetadataOnChain(
  chainId: SupportedChainId,
  tokenAddress: string,
): Promise<{
  isContract: boolean;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  totalSupplyRaw: string | null;
  totalSupplyFormatted: number | null;
}> {
  const code = await getContractCode(chainId, tokenAddress);
  const contractFlag = typeof code === 'string' && code !== '0x' && code !== '0x0' && code.length > 2;
  if (!contractFlag) {
    return {
      isContract: false,
      name: null,
      symbol: null,
      decimals: null,
      totalSupplyRaw: null,
      totalSupplyFormatted: null,
    };
  }
  const selectors = getSelectors();
  const [nameRes, symbolRes, decRes, supplyRes] = await Promise.allSettled([
    callRpc<string>(chainId, 'eth_call', [{ to: tokenAddress, data: selectors.NAME }, 'latest']),
    callRpc<string>(chainId, 'eth_call', [{ to: tokenAddress, data: selectors.SYMBOL }, 'latest']),
    callRpc<string>(chainId, 'eth_call', [{ to: tokenAddress, data: selectors.DECIMALS }, 'latest']),
    callRpc<string>(chainId, 'eth_call', [{ to: tokenAddress, data: selectors.TOTAL_SUPPLY }, 'latest']),
  ]);

  const name = nameRes.status === 'fulfilled' ? decodeStringResult(nameRes.value.result) : null;
  const symbol = symbolRes.status === 'fulfilled' ? decodeStringResult(symbolRes.value.result) : null;
  const decBig = decRes.status === 'fulfilled' ? decodeUintResult(decRes.value.result) : null;
  const decimals = decBig !== null && decBig >= 0n && decBig <= 36n ? Number(decBig) : null;
  const supplyBig = supplyRes.status === 'fulfilled' ? decodeUintResult(supplyRes.value.result) : null;

  return {
    isContract: true,
    name,
    symbol,
    decimals,
    totalSupplyRaw: supplyBig !== null ? supplyBig.toString() : null,
    totalSupplyFormatted: supplyBig !== null && decimals !== null ? scaleTokenAmount(supplyBig, decimals) : null,
  };
}

export async function readTokenBalanceOnChain(
  chainId: SupportedChainId,
  tokenAddress: string,
  walletAddress: string,
  decimals: number,
): Promise<{ raw: string; formatted: number } | null> {
  try {
    const data = encodeAddressCall(getSelectors().BALANCE_OF, walletAddress);
    const res = await callRpc<string>(chainId, 'eth_call', [{ to: tokenAddress, data }, 'latest'], 6000);
    const rawBig = decodeUintResult(res.result);
    if (rawBig === null) {
      return null;
    }
    return { raw: rawBig.toString(), formatted: scaleTokenAmount(rawBig, decimals) };
  } catch {
    return null;
  }
}

export async function readPoolTokensAndReserves(
  chainId: SupportedChainId,
  poolAddress: string,
): Promise<{
  token0: string | null;
  token1: string | null;
  reserve0: bigint | null;
  reserve1: bigint | null;
}> {
  const selectors = getSelectors();
  const [t0, t1, reserves] = await Promise.allSettled([
    callRpc<string>(chainId, 'eth_call', [{ to: poolAddress, data: selectors.TOKEN0 }, 'latest'], 6000),
    callRpc<string>(chainId, 'eth_call', [{ to: poolAddress, data: selectors.TOKEN1 }, 'latest'], 6000),
    callRpc<string>(chainId, 'eth_call', [{ to: poolAddress, data: selectors.GET_RESERVES }, 'latest'], 6000),
  ]);
  const token0 = t0.status === 'fulfilled' ? decodeAddressFromWord(t0.value.result) : null;
  const token1 = t1.status === 'fulfilled' ? decodeAddressFromWord(t1.value.result) : null;
  const decodedRes = reserves.status === 'fulfilled' ? decodeReservesResult(reserves.value.result) : null;
  return {
    token0,
    token1,
    reserve0: decodedRes?.reserve0 ?? null,
    reserve1: decodedRes?.reserve1 ?? null,
  };
}

export interface LogChunkFailure {
  fromBlock: number;
  toBlock: number;
  reason: string;
  attempts: number;
}

export interface PagedLogsResult {
  logs: RawRpcLog[];
  endpoint: string;
  chunksScanned: number;
  failedChunks: number;
  failedRanges: LogChunkFailure[];
  totalBlocksRequested: number;
  missedBlockCount: number;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSplittableLogError(msgLower: string): boolean {
  return (
    msgLower.includes('range') ||
    msgLower.includes('limit') ||
    msgLower.includes('too many') ||
    msgLower.includes('exceed') ||
    msgLower.includes('10000') ||
    msgLower.includes('pruned') ||
    msgLower.includes('more than') ||
    msgLower.includes('response size') ||
    msgLower.includes('query returned') ||
    msgLower.includes('timeout') ||
    msgLower.includes('aborted')
  );
}

function isRetryableRpcError(msgLower: string): boolean {
  return (
    msgLower.includes('429') ||
    msgLower.includes('502') ||
    msgLower.includes('503') ||
    msgLower.includes('504') ||
    msgLower.includes('rate') ||
    msgLower.includes('timeout') ||
    msgLower.includes('aborted') ||
    msgLower.includes('fetch failed') ||
    msgLower.includes('econnreset') ||
    msgLower.includes('network')
  );
}

export async function prefetchBlockTimestamps(
  chainId: SupportedChainId,
  blockNumbers: number[],
  concurrency = 6,
): Promise<void> {
  const uniqueMissing: number[] = [];
  const seen = new Set<number>();
  for (const bn of blockNumbers) {
    if (!Number.isFinite(bn) || bn <= 0 || seen.has(bn)) continue;
    seen.add(bn);
    if (!blockTimestampCache.has(`${chainId}:${bn}`)) {
      uniqueMissing.push(bn);
    }
  }
  if (uniqueMissing.length === 0) {
    return;
  }
  for (let i = 0; i < uniqueMissing.length; i += concurrency) {
    const batch = uniqueMissing.slice(i, i + concurrency);
    await Promise.allSettled(batch.map((bn) => getBlockTimestampMs(chainId, bn)));
  }
}

export async function getLogsPaged(
  chainId: SupportedChainId,
  filter: {
    address?: string | string[];
    topics?: Array<string | string[] | null>;
    fromBlock: number;
    toBlock: number;
  },
  maxChunkSize = 150,
  maxAttemptsPerChunk = 3,
): Promise<PagedLogsResult> {
  const logs: RawRpcLog[] = [];
  const failedRanges: LogChunkFailure[] = [];
  let endpointUsed = '';
  let chunksScanned = 0;
  let failedChunks = 0;
  let missedBlockCount = 0;

  if (filter.toBlock < filter.fromBlock) {
    return {
      logs,
      endpoint: endpointUsed,
      chunksScanned,
      failedChunks,
      failedRanges,
      totalBlocksRequested: 0,
      missedBlockCount,
    };
  }

  const totalBlocksRequested = filter.toBlock - filter.fromBlock + 1;
  const health = ensureHealth(chainId);
  let cursor = filter.fromBlock;
  let chunkSize = Math.max(1, maxChunkSize);
  let attempt = 0;

  while (cursor <= filter.toBlock) {
    const end = Math.min(cursor + chunkSize - 1, filter.toBlock);
    const paramsObj: Record<string, unknown> = {
      fromBlock: `0x${cursor.toString(16)}`,
      toBlock: `0x${end.toString(16)}`,
    };
    if (filter.address) {
      paramsObj.address = filter.address;
    }
    if (filter.topics) {
      paramsObj.topics = filter.topics;
    }

    attempt += 1;
    try {
      const res = await callRpc<RawRpcLog[]>(chainId, 'eth_getLogs', [paramsObj], 12000);
      endpointUsed = res.endpoint;
      logs.push(...res.result);
      chunksScanned += 1;
      cursor = end + 1;
      attempt = 0;
      // Gently step chunk size back up after clean successes
      if (chunkSize < maxChunkSize) {
        chunkSize = Math.min(maxChunkSize, Math.ceil(chunkSize * 1.5));
      }
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const msgLower = rawMsg.toLowerCase();

      // Adaptive split all the way down to 1 block when RPC rejects range/size/timeout
      if (chunkSize > 1 && isSplittableLogError(msgLower)) {
        chunkSize = Math.max(1, Math.floor(chunkSize / 2));
        attempt = 0;
        continue;
      }

      // Exponential backoff retry for transient RPC failures
      if (attempt < maxAttemptsPerChunk && isRetryableRpcError(msgLower)) {
        await sleepMs(300 * 2 ** (attempt - 1));
        continue;
      }

      // Unrecoverable after splitting/retries: record exact gap transparently (NEVER silent)
      const gapCount = end - cursor + 1;
      failedChunks += 1;
      missedBlockCount += gapCount;
      health.missingBlockCount += gapCount;
      failedRanges.push({
        fromBlock: cursor,
        toBlock: end,
        reason: rawMsg,
        attempts: attempt,
      });
      cursor = end + 1;
      attempt = 0;
    }
  }

  return {
    logs,
    endpoint: endpointUsed,
    chunksScanned,
    failedChunks,
    failedRanges,
    totalBlocksRequested,
    missedBlockCount,
  };
}
