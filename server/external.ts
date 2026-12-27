import type { DataSourceHealth, PoolInfo, SupportedChainId, TimeframeKey } from '../src/types/wfi.ts';
import { getChainConfigs, isValidAddress, normalizeAddress } from './config.ts';

export interface OhlcvCandle {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string;
}

const dexScreenerHealth: DataSourceHealth = {
  sourceKey: 'dexscreener_api',
  name: 'DEX Screener REST API',
  kind: 'DEX_API',
  status: 'DISCONNECTED',
  endpoint: 'https://api.dexscreener.com/latest/dex/tokens',
  lastSuccessAt: null,
  lastBlockNumber: null,
  lastTxHash: null,
  latencyMs: null,
  errorCount: 0,
  missingBlockCount: 0,
  rateLimitNote: 'Ücretsiz anahtarsız; 300 istek/dk pair/arama limiti.',
  lastError: null,
  verificationNote: 'Henüz doğrulanmadı.',
};

const geckoHealth: DataSourceHealth = {
  sourceKey: 'geckoterminal_api',
  name: 'GeckoTerminal REST API',
  kind: 'DEX_API',
  status: 'DISCONNECTED',
  endpoint: 'https://api.geckoterminal.com/api/v2',
  lastSuccessAt: null,
  lastBlockNumber: null,
  lastTxHash: null,
  latencyMs: null,
  errorCount: 0,
  missingBlockCount: 0,
  rateLimitNote: 'Ücretsiz beta; ~30 istek/dk, ~1 dk önbellekli.',
  lastError: null,
  verificationNote: 'Henüz doğrulanmadı.',
};

const etherscanV2Health: DataSourceHealth = {
  sourceKey: 'etherscan_v2_api',
  name: 'Etherscan API V2 (Unified)',
  kind: 'EXPLORER_API',
  status: process.env.ETHERSCAN_API_KEY ? 'DISCONNECTED' : 'OPTIONAL_KEY_MISSING',
  endpoint: 'https://api.etherscan.io/v2/api',
  lastSuccessAt: null,
  lastBlockNumber: null,
  lastTxHash: null,
  latencyMs: null,
  errorCount: 0,
  missingBlockCount: 0,
  rateLimitNote: 'Ücretsiz 5 çağrı/sn; BSC geçmiş/log uç noktaları ücretli plan gerektirebilir.',
  lastError: null,
  verificationNote: process.env.ETHERSCAN_API_KEY
    ? 'ETHERSCAN_API_KEY ortam değişkeni tanımlı; bağlantı test edilmeyi bekliyor.'
    : 'ETHERSCAN_API_KEY tanımlı değil (isteğe bağlı). WFI doğrudan RPC + DEX Screener + GeckoTerminal kullanıyor.',
};

const ohlcvCache = new Map<string, { data: OhlcvCandle[]; fetchedAt: number }>();

export function getExternalHealthList(): DataSourceHealth[] {
  const hasKey = Boolean((process.env.ETHERSCAN_API_KEY ?? '').trim());
  if (!hasKey && etherscanV2Health.status !== 'OPTIONAL_KEY_MISSING') {
    etherscanV2Health.status = 'OPTIONAL_KEY_MISSING';
  }
  return [dexScreenerHealth, geckoHealth, etherscanV2Health];
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 8000): Promise<{ data: T; latencyMs: number }> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as T;
    return { data, latencyMs };
  } finally {
    clearTimeout(timer);
  }
}

interface DexScreenerPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  labels?: string[];
  baseToken?: { address?: string; symbol?: string; name?: string };
  quoteToken?: { address?: string; symbol?: string; name?: string };
  priceUsd?: string;
  volume?: { h24?: number };
  liquidity?: { usd?: number; base?: number; quote?: number };
}

export async function fetchDexScreenerPools(
  chainId: SupportedChainId,
  tokenAddress: string,
): Promise<{
  pools: PoolInfo[];
  bestPriceUsd: number | null;
  totalLiquidityUsd: number | null;
  totalVolume24hUsd: number | null;
}> {
  const cfg = getChainConfigs()[chainId];
  const url = `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(tokenAddress)}`;
  try {
    const { data, latencyMs } = await fetchJsonWithTimeout<{ pairs?: DexScreenerPair[] }>(url);
    dexScreenerHealth.status = 'CONNECTED';
    dexScreenerHealth.lastSuccessAt = Date.now();
    dexScreenerHealth.latencyMs = latencyMs;
    dexScreenerHealth.lastError = null;
    dexScreenerHealth.verificationNote = 'DEX Screener canlı havuz yanıtı alındı.';

    const targetAddr = normalizeAddress(tokenAddress);
    const matching = (data.pairs ?? []).filter((p) => {
      if (p.chainId !== cfg.dexScreenerChain || !p.pairAddress || !isValidAddress(p.pairAddress)) {
        return false;
      }
      const b = p.baseToken?.address ? normalizeAddress(p.baseToken.address) : '';
      const q = p.quoteToken?.address ? normalizeAddress(p.quoteToken.address) : '';
      return b === targetAddr || q === targetAddr;
    });

    const now = Date.now();
    const pools: PoolInfo[] = matching
      .map((p): PoolInfo => {
        const isBase = p.baseToken?.address ? normalizeAddress(p.baseToken.address) === targetAddr : true;
        const labels = (p.labels ?? []).map((l) => l.toLowerCase());
        const version: PoolInfo['version'] = labels.some((l) => l.includes('v3'))
          ? 'V3'
          : labels.some((l) => l.includes('v2'))
            ? 'V2'
            : 'UNKNOWN';

        const priceUsd = p.priceUsd && isBase ? Number(p.priceUsd) : null;
        return {
          chainId,
          address: normalizeAddress(p.pairAddress ?? ''),
          dexId: p.dexId ?? 'unknown',
          version,
          token0Address: p.baseToken?.address ? normalizeAddress(p.baseToken.address) : null,
          token1Address: p.quoteToken?.address ? normalizeAddress(p.quoteToken.address) : null,
          token0Symbol: p.baseToken?.symbol ?? null,
          token1Symbol: p.quoteToken?.symbol ?? null,
          quoteSymbol: isBase ? (p.quoteToken?.symbol ?? null) : (p.baseToken?.symbol ?? null),
          quoteAddress: isBase
            ? p.quoteToken?.address
              ? normalizeAddress(p.quoteToken.address)
              : null
            : p.baseToken?.address
              ? normalizeAddress(p.baseToken.address)
              : null,
          reserveToken: isBase ? (p.liquidity?.base ?? null) : (p.liquidity?.quote ?? null),
          reserveQuote: isBase ? (p.liquidity?.quote ?? null) : (p.liquidity?.base ?? null),
          liquidityUsd: p.liquidity?.usd ?? null,
          volume24hUsd: p.volume?.h24 ?? null,
          priceUsd: priceUsd !== null && Number.isFinite(priceUsd) ? priceUsd : null,
          source: 'DEX Screener',
          updatedAt: now,
        };
      })
      .sort((a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0))
      .slice(0, 12);

    const bestPool = pools.find((p) => p.priceUsd !== null && (p.liquidityUsd ?? 0) > 1000) ?? pools[0];
    const totalLiquidityUsd = pools.length > 0 ? pools.reduce((acc, p) => acc + (p.liquidityUsd ?? 0), 0) : null;
    const totalVolume24hUsd = pools.length > 0 ? pools.reduce((acc, p) => acc + (p.volume24hUsd ?? 0), 0) : null;

    return {
      pools,
      bestPriceUsd: bestPool?.priceUsd ?? null,
      totalLiquidityUsd,
      totalVolume24hUsd,
    };
  } catch (err) {
    dexScreenerHealth.errorCount += 1;
    dexScreenerHealth.status = dexScreenerHealth.lastSuccessAt ? 'DEGRADED' : 'DISCONNECTED';
    dexScreenerHealth.lastError = err instanceof Error ? err.message : String(err);
    return { pools: [], bestPriceUsd: null, totalLiquidityUsd: null, totalVolume24hUsd: null };
  }
}

function mapTimeframeToGecko(tf: TimeframeKey): { endpoint: string; aggregate: number } {
  switch (tf) {
    case '1m':
      return { endpoint: 'minute', aggregate: 1 };
    case '5m':
      return { endpoint: 'minute', aggregate: 5 };
    case '15m':
      return { endpoint: 'minute', aggregate: 15 };
    case '1h':
      return { endpoint: 'hour', aggregate: 1 };
    case '4h':
      return { endpoint: 'hour', aggregate: 4 };
    case '1d':
      return { endpoint: 'day', aggregate: 1 };
  }
}

interface GeckoPoolResponse {
  data?: Array<{
    attributes?: {
      address?: string;
      name?: string;
      base_token_price_usd?: string;
      reserve_in_usd?: string;
      volume_usd?: { h24?: string };
    };
    relationships?: {
      dex?: { data?: { id?: string } };
    };
  }>;
}

export async function fetchGeckoTerminalPools(chainId: SupportedChainId, tokenAddress: string): Promise<PoolInfo[]> {
  const cfg = getChainConfigs()[chainId];
  const url = `https://api.geckoterminal.com/api/v2/networks/${cfg.geckoNetwork}/tokens/${encodeURIComponent(tokenAddress)}/pools?page=1`;
  try {
    const { data, latencyMs } = await fetchJsonWithTimeout<GeckoPoolResponse>(url);
    geckoHealth.status = 'CONNECTED';
    geckoHealth.lastSuccessAt = Date.now();
    geckoHealth.latencyMs = latencyMs;
    geckoHealth.lastError = null;
    geckoHealth.verificationNote = 'GeckoTerminal havuz listesi doğrulandı.';

    const now = Date.now();
    return (data.data ?? [])
      .filter((item) => Boolean(item.attributes?.address) && isValidAddress(String(item.attributes?.address ?? '')))
      .slice(0, 8)
      .map((item): PoolInfo => {
        const dexId = item.relationships?.dex?.data?.id ?? 'unknown';
        const lowerDex = dexId.toLowerCase();
        const version: PoolInfo['version'] = lowerDex.includes('v3')
          ? 'V3'
          : lowerDex.includes('v2')
            ? 'V2'
            : 'UNKNOWN';
        const pairName = item.attributes?.name ?? '';
        const [sym0, sym1] = pairName.split('/').map((s) => s.trim().split(' ')[0]);
        const liq = item.attributes?.reserve_in_usd ? Number(item.attributes.reserve_in_usd) : null;
        const vol = item.attributes?.volume_usd?.h24 ? Number(item.attributes.volume_usd.h24) : null;
        const price = item.attributes?.base_token_price_usd ? Number(item.attributes.base_token_price_usd) : null;
        return {
          chainId,
          address: normalizeAddress(item.attributes?.address ?? ''),
          dexId,
          version,
          token0Address: null,
          token1Address: null,
          token0Symbol: sym0 || null,
          token1Symbol: sym1 || null,
          quoteSymbol: sym1 || null,
          quoteAddress: null,
          reserveToken: null,
          reserveQuote: null,
          liquidityUsd: liq !== null && Number.isFinite(liq) ? liq : null,
          volume24hUsd: vol !== null && Number.isFinite(vol) ? vol : null,
          priceUsd: price !== null && Number.isFinite(price) ? price : null,
          source: 'GeckoTerminal',
          updatedAt: now,
        };
      });
  } catch (err) {
    geckoHealth.errorCount += 1;
    geckoHealth.status = geckoHealth.lastSuccessAt ? 'DEGRADED' : 'DISCONNECTED';
    geckoHealth.lastError = err instanceof Error ? err.message : String(err);
    return [];
  }
}

interface GeckoOhlcvResponse {
  data?: {
    attributes?: {
      ohlcv_list?: Array<[number, number, number, number, number, number]>;
    };
  };
}

export async function fetchGeckoOhlcv(
  chainId: SupportedChainId,
  poolAddress: string,
  timeframe: TimeframeKey,
  limit = 120,
): Promise<OhlcvCandle[]> {
  const cacheKey = `${chainId}:${poolAddress}:${timeframe}`;
  const cached = ohlcvCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < 55_000) {
    return cached.data;
  }

  const cfg = getChainConfigs()[chainId];
  const { endpoint, aggregate } = mapTimeframeToGecko(timeframe);
  const url = `https://api.geckoterminal.com/api/v2/networks/${cfg.geckoNetwork}/pools/${encodeURIComponent(poolAddress)}/ohlcv/${endpoint}?aggregate=${aggregate}&limit=${limit}`;

  try {
    const { data, latencyMs } = await fetchJsonWithTimeout<GeckoOhlcvResponse>(url, 9000);
    geckoHealth.status = 'CONNECTED';
    geckoHealth.lastSuccessAt = Date.now();
    geckoHealth.latencyMs = latencyMs;
    geckoHealth.lastError = null;
    geckoHealth.verificationNote = `GeckoTerminal ${timeframe} OHLCV verisi doğrulandı.`;

    const list = data.data?.attributes?.ohlcv_list ?? [];
    const candles: OhlcvCandle[] = list
      .map((row) => ({
        timestamp: Number(row[0]) * 1000,
        open: Number(row[1]),
        high: Number(row[2]),
        low: Number(row[3]),
        close: Number(row[4]),
        volume: Number(row[5]),
        source: 'GeckoTerminal OHLCV',
      }))
      .filter((c) => Number.isFinite(c.timestamp) && Number.isFinite(c.close))
      .sort((a, b) => a.timestamp - b.timestamp);

    ohlcvCache.set(cacheKey, { data: candles, fetchedAt: Date.now() });
    return candles;
  } catch (err) {
    geckoHealth.errorCount += 1;
    geckoHealth.lastError = err instanceof Error ? err.message : String(err);
    geckoHealth.status = geckoHealth.lastSuccessAt ? 'DEGRADED' : 'DISCONNECTED';
    return cached?.data ?? [];
  }
}

export interface EtherscanTokenTransfer {
  blockNumber: number;
  timestamp: number;
  hash: string;
  from: string;
  to: string;
  value: string;
  tokenDecimal: number;
  transactionIndex: number;
}

export async function fetchEtherscanV2TokenTransfers(
  chainId: SupportedChainId,
  tokenAddress: string,
  page = 1,
  offset = 50,
): Promise<{ transfers: EtherscanTokenTransfer[]; note: string; available: boolean }> {
  const apiKey = (process.env.ETHERSCAN_API_KEY ?? '').trim();
  if (!apiKey) {
    etherscanV2Health.status = 'OPTIONAL_KEY_MISSING';
    return {
      transfers: [],
      available: false,
      note: 'ETHERSCAN_API_KEY tanımlanmamış; geçmiş transferler doğrudan RPC eth_getLogs üzerinden alınıyor.',
    };
  }
  const url = `https://api.etherscan.io/v2/api?chainid=${chainId}&module=account&action=tokentx&contractaddress=${encodeURIComponent(tokenAddress)}&page=${page}&offset=${offset}&sort=desc&apikey=${encodeURIComponent(apiKey)}`;
  try {
    const { data, latencyMs } = await fetchJsonWithTimeout<{ status?: string; message?: string; result?: unknown }>(url, 9000);
    etherscanV2Health.latencyMs = latencyMs;
    if (data.status === '1' && Array.isArray(data.result)) {
      etherscanV2Health.status = 'CONNECTED';
      etherscanV2Health.lastSuccessAt = Date.now();
      etherscanV2Health.lastError = null;
      etherscanV2Health.verificationNote = `Etherscan API V2 (chainid=${chainId}) ${data.result.length} transfer döndürdü.`;
      const transfers: EtherscanTokenTransfer[] = data.result.map((item: Record<string, unknown>) => ({
        blockNumber: Number(item.blockNumber ?? 0),
        timestamp: Number(item.timeStamp ?? 0) * 1000,
        hash: String(item.hash ?? '').toLowerCase(),
        from: normalizeAddress(String(item.from ?? '')),
        to: normalizeAddress(String(item.to ?? '')),
        value: String(item.value ?? '0'),
        tokenDecimal: Number(item.tokenDecimal ?? 18),
        transactionIndex: Number(item.transactionIndex ?? 0),
      }));
      return { transfers, available: true, note: 'Etherscan API V2 üzerinden alındı.' };
    }
    const errText = typeof data.result === 'string' ? data.result : (data.message ?? 'Bilinmeyen yanıt');
    etherscanV2Health.status = 'DEGRADED';
    etherscanV2Health.lastError = errText;
    etherscanV2Health.errorCount += 1;
    return { transfers: [], available: false, note: `Etherscan V2 kısıtlı/hata: ${errText}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    etherscanV2Health.status = 'DISCONNECTED';
    etherscanV2Health.lastError = msg;
    etherscanV2Health.errorCount += 1;
    return { transfers: [], available: false, note: `Etherscan V2 erişim hatası: ${msg}` };
  }
}

export async function fetchReferenceAssetUsdPrice(chainId: SupportedChainId, assetAddress: string): Promise<number | null> {
  const cfg = getChainConfigs()[chainId];
  const lower = normalizeAddress(assetAddress);
  if (cfg.stablecoinAddresses.includes(lower)) {
    return 1;
  }
  try {
    const symbol = chainId === 56 ? 'BNBUSDT' : 'ETHUSDT';
    if (lower === cfg.wrappedNativeAddress) {
      const { data } = await fetchJsonWithTimeout<{ price?: string }>(
        `https://api.binance.com/api/v3/ticker/price?symbol=${symbol}`,
        5000,
      );
      const val = data.price ? Number(data.price) : NaN;
      return Number.isFinite(val) ? val : null;
    }
    const res = await fetchDexScreenerPools(chainId, assetAddress);
    return res.bestPriceUsd;
  } catch {
    return null;
  }
}

export interface RawPublicTokenCandidate {
  chainId: SupportedChainId | null;
  chainSlug: string;
  chainLabel: string;
  canTrackLive: boolean;
  address: string;
  symbol: string;
  name: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  dexId: string;
  pairAddress: string | null;
  source: string;
}

function formatChainLabel(chainSlug: string): { chainId: SupportedChainId | null; chainLabel: string; canTrackLive: boolean } {
  const lower = chainSlug.toLowerCase();
  if (lower === 'bsc') return { chainId: 56, chainLabel: 'BSC', canTrackLive: true };
  if (lower === 'ethereum') return { chainId: 1, chainLabel: 'ETH', canTrackLive: true };
  return { chainId: null, chainLabel: lower.toUpperCase(), canTrackLive: false };
}

const trendingCache: { data: RawPublicTokenCandidate[]; fetchedAt: number } = {
  data: [],
  fetchedAt: 0,
};

const searchCache = new Map<string, { data: RawPublicTokenCandidate[]; fetchedAt: number }>();
let geckoRateLimitedUntil = 0;

interface GeckoSearchPoolItem {
  attributes?: {
    address?: string;
    name?: string;
    base_token_price_usd?: string;
    reserve_in_usd?: string;
    volume_usd?: { h24?: string };
  };
  relationships?: {
    base_token?: { data?: { id?: string } };
    dex?: { data?: { id?: string } };
  };
}

interface GeckoSearchResponse {
  data?: GeckoSearchPoolItem[];
  included?: Array<{
    id?: string;
    type?: string;
    attributes?: {
      address?: string;
      symbol?: string;
      name?: string;
    };
  }>;
}

function computeRelevanceScore(
  queryLower: string,
  symbol: string,
  name: string,
  address: string,
): number {
  const sym = symbol.trim().toLowerCase();
  const nm = name.trim().toLowerCase();
  const addr = address.trim().toLowerCase();
  if (addr === queryLower) return 5;
  // Ignore keyword-stuffed spam symbols/names that concatenate hundreds of unrelated tickers
  if (sym.length <= 40) {
    if (sym === queryLower) return 4;
    if (sym.startsWith(queryLower)) return 3;
    if (sym.includes(queryLower)) return 2;
  }
  if (nm.length <= 100) {
    if (nm.startsWith(queryLower)) return 2;
    if (nm.includes(queryLower)) return 1;
  }
  if (addr.includes(queryLower)) return 1;
  return 0;
}

function sanitizeDisplayName(name: string | undefined, symbol: string): string {
  const trimmed = (name ?? '').trim();
  if (!trimmed) return symbol.slice(0, 40);
  return trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
}

function parseGeckoTokenId(rawId: string | undefined, expectedNetwork: string): string | null {
  if (!rawId) return null;
  const prefix = `${expectedNetwork}_`;
  const addr = rawId.startsWith(prefix) ? rawId.slice(prefix.length) : rawId;
  return isValidAddress(addr) ? normalizeAddress(addr) : null;
}

async function searchGeckoTerminalByNetwork(
  query: string,
  network: 'bsc' | 'eth',
): Promise<RawPublicTokenCandidate[]> {
  const url = `https://api.geckoterminal.com/api/v2/search/pools?query=${encodeURIComponent(query)}&network=${network}&page=1`;
  const { data, latencyMs } = await fetchJsonWithTimeout<GeckoSearchResponse>(url, 7000);
  geckoHealth.status = 'CONNECTED';
  geckoHealth.lastSuccessAt = Date.now();
  geckoHealth.latencyMs = latencyMs;
  geckoHealth.lastError = null;

  const slug = network === 'bsc' ? 'bsc' : 'ethereum';
  const { chainId, chainLabel, canTrackLive } = formatChainLabel(slug);
  if (!chainId) return [];

  const tokenMeta = new Map<string, { symbol?: string; name?: string }>();
  for (const inc of data.included ?? []) {
    if (inc.id && inc.type === 'token' && inc.attributes) {
      tokenMeta.set(inc.id, { symbol: inc.attributes.symbol, name: inc.attributes.name });
    }
  }

  const results: RawPublicTokenCandidate[] = [];
  for (const item of data.data ?? []) {
    const baseTokenId = item.relationships?.base_token?.data?.id;
    const tokenAddr = parseGeckoTokenId(baseTokenId, network);
    if (!tokenAddr) continue;

    const poolAddrRaw = item.attributes?.address ?? '';
    const poolAddr = isValidAddress(poolAddrRaw) ? normalizeAddress(poolAddrRaw) : null;
    const meta = baseTokenId ? tokenMeta.get(baseTokenId) : undefined;
    const pairName = item.attributes?.name ?? '';
    const fallbackSym = pairName.split('/')[0]?.trim() || 'TOKEN';
    const priceNum = item.attributes?.base_token_price_usd ? Number(item.attributes.base_token_price_usd) : null;
    const liqNum = item.attributes?.reserve_in_usd ? Number(item.attributes.reserve_in_usd) : null;
    const volNum = item.attributes?.volume_usd?.h24 ? Number(item.attributes.volume_usd.h24) : null;

    results.push({
      chainId,
      chainSlug: slug,
      chainLabel,
      canTrackLive,
      address: tokenAddr,
      symbol: meta?.symbol || fallbackSym,
      name: meta?.name || fallbackSym,
      priceUsd: priceNum !== null && Number.isFinite(priceNum) ? priceNum : null,
      liquidityUsd: liqNum !== null && Number.isFinite(liqNum) ? liqNum : null,
      volume24hUsd: volNum !== null && Number.isFinite(volNum) ? volNum : null,
      dexId: item.relationships?.dex?.data?.id ?? 'unknown',
      pairAddress: poolAddr,
      source: 'GeckoTerminal (API Key gerektirmez)',
    });
  }
  return results;
}

export interface PublicSearchResponse {
  results: RawPublicTokenCandidate[];
  warning: string | null;
}

export async function searchPublicTokensDexScreener(
  query: string,
  chainFilter: SupportedChainId | null,
): Promise<PublicSearchResponse> {
  const clean = query.trim();
  if (clean.length < 2) {
    return { results: [], warning: null };
  }
  const queryLower = clean.toLowerCase();
  const isAddr = isValidAddress(clean);
  const cacheKey = `${chainFilter ?? 'all'}:${queryLower}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < 60_000) {
    return { results: cached.data, warning: null };
  }

  // DEX Screener caps /search at 30 global pairs, so we also run chain-targeted queries
  // (filtered strictly by relevance to avoid matching the appended chain keyword) and
  // query GeckoTerminal for BSC/ETH pools when searching by symbol/name.
  const dexQueries: string[] = [];
  if (isAddr) {
    dexQueries.push(clean);
  } else if (chainFilter === 56) {
    dexQueries.push(clean, `${clean} bsc`);
  } else if (chainFilter === 1) {
    dexQueries.push(clean, `${clean} ethereum`);
  } else {
    dexQueries.push(clean, `${clean} bsc`, `${clean} ethereum`);
  }

  const geckoNetworks: Array<'bsc' | 'eth'> = [];
  if (!isAddr) {
    if (chainFilter === 56) geckoNetworks.push('bsc');
    else if (chainFilter === 1) geckoNetworks.push('eth');
    else geckoNetworks.push('bsc', 'eth');
  }

  const geckoAllowed = Date.now() >= geckoRateLimitedUntil;
  const activeGeckoNetworks = geckoAllowed ? geckoNetworks : [];

  const start = Date.now();
  const [dexResponses, geckoResponses] = await Promise.all([
    Promise.allSettled(
      dexQueries.map((qTerm) =>
        fetchJsonWithTimeout<{ pairs?: DexScreenerPair[] }>(
          `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(qTerm)}`,
          7000,
        ),
      ),
    ),
    Promise.allSettled(
      activeGeckoNetworks.map((net) => searchGeckoTerminalByNetwork(clean, net)),
    ),
  ]);

  const latencyMs = Date.now() - start;
  const dedup = new Map<string, RawPublicTokenCandidate & { _score: number }>();
  let anyDexSuccess = false;
  let lastDexErr: string | null = null;

  const upsertCandidate = (cand: RawPublicTokenCandidate): void => {
    if (chainFilter !== null && cand.chainId !== chainFilter) return;
    const score = isAddr
      ? cand.address.toLowerCase() === queryLower
        ? 5
        : 0
      : computeRelevanceScore(queryLower, cand.symbol, cand.name, cand.address);
    if (score === 0) return;

    const cleanName = sanitizeDisplayName(cand.name, cand.symbol);
    const key = `${cand.chainSlug}:${cand.address.toLowerCase()}`;
    const liq = cand.liquidityUsd ?? 0;
    const existing = dedup.get(key);
    if (existing) {
      // Keep higher liquidity entry, and prefer DEX Screener name when more descriptive
      if ((existing.liquidityUsd ?? 0) >= liq) {
        if (existing.name === existing.symbol && cleanName !== cand.symbol) {
          existing.name = cleanName;
        }
        existing._score = Math.max(existing._score, score);
        return;
      }
      const betterName =
        cleanName === cand.symbol && existing.name !== existing.symbol ? existing.name : cleanName;
      dedup.set(key, { ...cand, name: betterName, _score: Math.max(existing._score, score) });
      return;
    }
    dedup.set(key, { ...cand, name: cleanName, _score: score });
  };

  for (const res of dexResponses) {
    if (res.status !== 'fulfilled') {
      lastDexErr = res.reason instanceof Error ? res.reason.message : String(res.reason);
      continue;
    }
    anyDexSuccess = true;
    for (const p of res.value.data.pairs ?? []) {
      const slug = (p.chainId ?? '').toLowerCase();
      if (!slug) continue;
      const { chainId, chainLabel, canTrackLive } = formatChainLabel(slug);
      const addrRaw = p.baseToken?.address ?? '';
      if (!addrRaw) continue;
      if (canTrackLive && !isValidAddress(addrRaw)) continue;

      const addr = canTrackLive ? normalizeAddress(addrRaw) : addrRaw;
      const priceNum = p.priceUsd ? Number(p.priceUsd) : null;
      upsertCandidate({
        chainId,
        chainSlug: slug,
        chainLabel,
        canTrackLive,
        address: addr,
        symbol: p.baseToken?.symbol ?? 'UNKNOWN',
        name: p.baseToken?.name ?? p.baseToken?.symbol ?? 'Token',
        priceUsd: priceNum !== null && Number.isFinite(priceNum) ? priceNum : null,
        liquidityUsd: p.liquidity?.usd ?? null,
        volume24hUsd: p.volume?.h24 ?? null,
        dexId: p.dexId ?? 'unknown',
        pairAddress: p.pairAddress
          ? canTrackLive && isValidAddress(p.pairAddress)
            ? normalizeAddress(p.pairAddress)
            : p.pairAddress
          : null,
        source: 'DEX Screener (API Key gerektirmez)',
      });
    }
  }

  let anyGeckoSuccess = false;
  let geckoRateLimited = !geckoAllowed && geckoNetworks.length > 0;
  for (const res of geckoResponses) {
    if (res.status !== 'fulfilled') {
      const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
      geckoHealth.errorCount += 1;
      geckoHealth.lastError = msg;
      if (msg.includes('429')) {
        geckoRateLimited = true;
        geckoRateLimitedUntil = Date.now() + 20_000;
      }
      continue;
    }
    anyGeckoSuccess = true;
    for (const cand of res.value) {
      upsertCandidate(cand);
    }
  }

  if (anyDexSuccess) {
    dexScreenerHealth.status = 'CONNECTED';
    dexScreenerHealth.lastSuccessAt = Date.now();
    dexScreenerHealth.latencyMs = latencyMs;
    dexScreenerHealth.lastError = null;
  } else if (!anyGeckoSuccess) {
    dexScreenerHealth.errorCount += 1;
    dexScreenerHealth.lastError = lastDexErr ?? 'Arama isteği başarısız.';
  }

  // Sort by live-trackable BSC/ETH first for exact/strong matches, then relevance & liquidity
  const finalResults = Array.from(dedup.values())
    .sort((a, b) => {
      const aStrong = a._score >= 3;
      const bStrong = b._score >= 3;
      if (aStrong !== bStrong) return aStrong ? -1 : 1;
      if (a.canTrackLive !== b.canTrackLive) return a.canTrackLive ? -1 : 1;
      if (a._score !== b._score) return b._score - a._score;
      return (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0);
    })
    .slice(0, 24)
    .map(({ _score: _unused, ...rest }) => rest);

  // Only cache complete responses — never pin a partial GeckoTerminal-rate-limited result
  const geckoComplete = geckoNetworks.length === 0 || (anyGeckoSuccess && !geckoRateLimited);
  if (anyDexSuccess && geckoComplete) {
    searchCache.set(cacheKey, { data: finalResults, fetchedAt: Date.now() });
    if (searchCache.size > 100) {
      const oldestKey = searchCache.keys().next().value;
      if (oldestKey) searchCache.delete(oldestKey);
    }
  }

  const warning = geckoRateLimited
    ? 'GeckoTerminal anlık hız limitine (429) takıldı; bazı BSC/ETH havuzları birkaç saniye eksik görünebilir.'
    : null;

  return { results: finalResults, warning };
}

export async function fetchPublicTrendingTokens(): Promise<RawPublicTokenCandidate[]> {
  if (trendingCache.data.length > 0 && Date.now() - trendingCache.fetchedAt < 180_000) {
    return trendingCache.data;
  }
  try {
    const { data } = await fetchJsonWithTimeout<Array<{ chainId?: string; tokenAddress?: string }>>(
      'https://api.dexscreener.com/token-boosts/top/v1',
      7000,
    );
    const rawItems = Array.isArray(data) ? data : [];
    const seen = new Set<string>();
    const evmLive: Array<{ slug: string; addr: string }> = [];
    const otherChains: Array<{ slug: string; addr: string }> = [];

    for (const t of rawItems) {
      const slug = (t.chainId ?? '').toLowerCase();
      const addr = String(t.tokenAddress ?? '').trim();
      if (!slug || !addr) continue;
      const key = `${slug}:${addr.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);

      if ((slug === 'bsc' || slug === 'ethereum') && isValidAddress(addr)) {
        evmLive.push({ slug, addr: normalizeAddress(addr) });
      } else {
        otherChains.push({ slug, addr });
      }
    }

    const picked = [...evmLive.slice(0, 6), ...otherChains.slice(0, Math.max(0, 6 - evmLive.length))];
    const byChain = new Map<string, string[]>();
    for (const item of picked) {
      const list = byChain.get(item.slug) ?? [];
      list.push(item.addr);
      byChain.set(item.slug, list);
    }

    const results: RawPublicTokenCandidate[] = [];
    const batchCalls = Array.from(byChain.entries()).map(([slug, addrs]) =>
      fetchJsonWithTimeout<DexScreenerPair[]>(
        `https://api.dexscreener.com/tokens/v1/${encodeURIComponent(slug)}/${encodeURIComponent(addrs.join(','))}`,
        7000,
      ).then((res) => ({ slug, pairs: Array.isArray(res.data) ? res.data : [] })),
    );

    const settled = await Promise.allSettled(batchCalls);
    const dedup = new Map<string, RawPublicTokenCandidate>();
    for (const res of settled) {
      if (res.status !== 'fulfilled') continue;
      const { slug, pairs } = res.value;
      const { chainId, chainLabel, canTrackLive } = formatChainLabel(slug);
      for (const p of pairs) {
        const addrRaw = p.baseToken?.address ?? '';
        if (!addrRaw) continue;
        const addr = canTrackLive && isValidAddress(addrRaw) ? normalizeAddress(addrRaw) : addrRaw;
        const key = `${slug}:${addr.toLowerCase()}`;
        const liq = p.liquidity?.usd ?? 0;
        const existing = dedup.get(key);
        if (existing && (existing.liquidityUsd ?? 0) >= liq) continue;
        const priceNum = p.priceUsd ? Number(p.priceUsd) : null;
        dedup.set(key, {
          chainId,
          chainSlug: slug,
          chainLabel,
          canTrackLive,
          address: addr,
          symbol: p.baseToken?.symbol ?? 'TOKEN',
          name: p.baseToken?.name ?? p.baseToken?.symbol ?? 'Trend Token',
          priceUsd: priceNum !== null && Number.isFinite(priceNum) ? priceNum : null,
          liquidityUsd: p.liquidity?.usd ?? null,
          volume24hUsd: p.volume?.h24 ?? null,
          dexId: p.dexId ?? 'unknown',
          pairAddress: p.pairAddress
            ? canTrackLive && isValidAddress(p.pairAddress)
              ? normalizeAddress(p.pairAddress)
              : p.pairAddress
            : null,
          source: 'DEX Screener Boosts (Public)',
        });
      }
    }

    for (const item of dedup.values()) {
      results.push(item);
    }
    results.sort((a, b) => {
      if (a.canTrackLive !== b.canTrackLive) return a.canTrackLive ? -1 : 1;
      return (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0);
    });

    trendingCache.data = results.slice(0, 6);
    trendingCache.fetchedAt = Date.now();
    return trendingCache.data;
  } catch {
    return trendingCache.data;
  }
}

