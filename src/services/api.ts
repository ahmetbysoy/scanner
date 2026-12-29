import type {
  DataSourceHealth,
  ProviderComparisonItem,
  PublicTokenSearchResult,
  SupportedChainId,
  TestResultItem,
  TimeframeKey,
  TrackerSnapshot,
  WalletHistoryResponse,
  WalletMetricRow,
  WalletRelationshipEdge,
  RecordedTokenSummary,
} from '../types/wfi.ts';

export interface MetaResponse {
  chains: Array<{
    chainId: SupportedChainId;
    name: string;
    shortName: string;
    nativeSymbol: string;
    explorerUrl: string;
  }>;
  providers: ProviderComparisonItem[];
  etherscanKeyConfigured: boolean;
}

export async function fetchMeta(): Promise<MetaResponse> {
  const res = await fetch('/api/meta');
  if (!res.ok) {
    throw new Error(`Meta verisi alınamadı (HTTP ${res.status})`);
  }
  return res.json();
}

export async function fetchSnapshot(): Promise<TrackerSnapshot> {
  const res = await fetch('/api/snapshot');
  if (!res.ok) {
    throw new Error(`Snapshot alınamadı (HTTP ${res.status})`);
  }
  return res.json();
}

export async function searchPublicTokensApi(
  query: string,
  chainId: SupportedChainId | null,
): Promise<{ results: PublicTokenSearchResult[]; warning: string | null }> {
  const qs = new URLSearchParams({ q: query });
  if (chainId !== null) {
    qs.set('chainId', String(chainId));
  }
  const res = await fetch(`/api/tokens/search?${qs.toString()}`);
  if (!res.ok) {
    throw new Error('Token araması başarısız.');
  }
  const data = (await res.json()) as { results?: PublicTokenSearchResult[]; warning?: string | null };
  return { results: data.results ?? [], warning: data.warning ?? null };
}

export async function fetchTrendingTokensApi(): Promise<PublicTokenSearchResult[]> {
  const res = await fetch('/api/tokens/trending');
  if (!res.ok) {
    return [];
  }
  const data = (await res.json()) as { results: PublicTokenSearchResult[] };
  return data.results ?? [];
}

export async function fetchRecordedTokensApi(): Promise<RecordedTokenSummary[]> {
  const res = await fetch('/api/tokens/recorded');
  if (!res.ok) {
    return [];
  }
  const data = (await res.json()) as { results: RecordedTokenSummary[] };
  return data.results ?? [];
}

export async function selectTokenApi(payload: {
  chainId: SupportedChainId;
  contractAddress: string;
  binanceSymbol?: string;
  poolAddress?: string;
}): Promise<TrackerSnapshot> {
  const res = await fetch('/api/token/select', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error ?? `Token seçimi başarısız (HTTP ${res.status})`);
  }
  return data;
}

export async function setTimeframeApi(timeframe: TimeframeKey): Promise<TrackerSnapshot> {
  const res = await fetch('/api/timeframe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ timeframe }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error ?? `Zaman dilimi değiştirilemedi (HTTP ${res.status})`);
  }
  return data;
}

export async function scanEarlierHistoryApi(): Promise<TrackerSnapshot> {
  const res = await fetch('/api/scan/earlier', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error ?? 'Geçmiş blok taraması başarısız.');
  }
  return data;
}

export async function retryMissedRangesApi(): Promise<TrackerSnapshot> {
  const res = await fetch('/api/scan/retry-gaps', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error ?? 'Eksik blokları yeniden deneme başarısız.');
  }
  return data;
}

export async function repairSwapInitiatorsApi(): Promise<TrackerSnapshot> {
  const res = await fetch('/api/scan/repair-initiators', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error ?? 'Eksik tx.from adreslerini onarma başarısız.');
  }
  return data;
}

export async function repairSwapPricesApi(): Promise<TrackerSnapshot> {
  const res = await fetch('/api/scan/repair-prices', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error ?? 'Eski swap fiyatlarını onarma başarısız.');
  }
  return data;
}

export async function fetchWalletsPage(params: {
  category: string;
  search: string;
  page: number;
  pageSize: number;
}): Promise<{ rows: WalletMetricRow[]; total: number; page: number; pageSize: number }> {
  const qs = new URLSearchParams({
    category: params.category,
    search: params.search,
    page: String(params.page),
    pageSize: String(params.pageSize),
  });
  const res = await fetch(`/api/wallets?${qs.toString()}`);
  if (!res.ok) {
    throw new Error('Cüzdan listesi alınamadı.');
  }
  return res.json();
}

export async function fetchWalletHistory(address: string): Promise<WalletHistoryResponse> {
  const res = await fetch(`/api/wallet/${encodeURIComponent(address)}/history`);
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error ?? 'Cüzdan geçmişi alınamadı.');
  }
  return data;
}

export async function fetchRelationships(): Promise<{ edges: WalletRelationshipEdge[] }> {
  const res = await fetch('/api/relationships');
  if (!res.ok) {
    throw new Error('İlişki verileri alınamadı.');
  }
  return res.json();
}

export async function fetchHealth(): Promise<{ sources: DataSourceHealth[] }> {
  const res = await fetch('/api/health');
  if (!res.ok) {
    throw new Error('Sağlık verileri alınamadı.');
  }
  return res.json();
}

export async function fetchTests(): Promise<{ tests: TestResultItem[] }> {
  const res = await fetch('/api/tests');
  if (!res.ok) {
    throw new Error('Test listesi alınamadı.');
  }
  return res.json();
}

export async function runVerificationTestsApi(): Promise<{ tests: TestResultItem[] }> {
  const res = await fetch('/api/tests/run', { method: 'POST' });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error ?? 'Testler çalıştırılamadı.');
  }
  return data;
}
