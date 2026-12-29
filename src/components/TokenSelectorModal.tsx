import { useEffect, useState, type FormEvent } from 'react';
import { X, Loader2, Search, ChevronDown, ChevronUp, ArrowRight, RefreshCw } from 'lucide-react';
import type { PublicTokenSearchResult, RecordedTokenSummary, SupportedChainId } from '../types/wfi.ts';
import { fetchRecordedTokensApi, fetchTrendingTokensApi, searchPublicTokensApi } from '../services/api.ts';
import { formatPriceHonest, formatUsdHonest, shortenAddress } from '../utils/format.ts';

interface TokenSelectorModalProps {
  open: boolean;
  isSubmitting: boolean;
  errorText: string | null;
  onClose: () => void;
  onSubmit: (payload: {
    chainId: SupportedChainId;
    contractAddress: string;
    binanceSymbol?: string;
    poolAddress?: string;
  }) => Promise<void>;
}

function formatCleanAddress(addr: string): string {
  // Sui Move coin types look like 0x9f85...::magma::MAGMA — strip type suffix cleanly
  const base = addr.includes('::') ? addr.split('::')[0] : addr;
  return shortenAddress(base);
}

export function TokenSelectorModal({
  open,
  isSubmitting,
  errorText,
  onClose,
  onSubmit,
}: TokenSelectorModalProps) {
  const [query, setQuery] = useState('');
  const [chainFilter, setChainFilter] = useState<SupportedChainId | null>(null);
  const [searchResults, setSearchResults] = useState<PublicTokenSearchResult[]>([]);
  const [searchWarning, setSearchWarning] = useState<string | null>(null);
  const [trending, setTrending] = useState<PublicTokenSearchResult[]>([]);
  const [recorded, setRecorded] = useState<RecordedTokenSummary[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [searchTick, setSearchTick] = useState(0);
  const [trendingLoading, setTrendingLoading] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);

  const [manualChainId, setManualChainId] = useState<SupportedChainId>(56);
  const [contractAddress, setContractAddress] = useState('');
  const [binanceSymbol, setBinanceSymbol] = useState('');
  const [poolAddress, setPoolAddress] = useState('');

  useEffect(() => {
    if (!open) return;
    setTrendingLoading(true);
    fetchTrendingTokensApi()
      .then((res) => setTrending(res))
      .finally(() => setTrendingLoading(false));
    // Bu sunucuda kayıtlı GERÇEK tarama verisi olan tokenlar (offline ortamda tek kaynak)
    fetchRecordedTokensApi()
      .then((res) => setRecorded(res))
      .catch(() => setRecorded([]));
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setSearchResults([]);
      setSearchWarning(null);
      setSearchError(null);
      setLocalNotice(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    setSearchError(null);
    setLocalNotice(null);
    const timer = window.setTimeout(() => {
      searchPublicTokensApi(trimmed, chainFilter)
        .then((res) => {
          setSearchResults(res.results);
          setSearchWarning(res.warning);
        })
        .catch((err) => {
          setSearchResults([]);
          setSearchWarning(null);
          setSearchError(err instanceof Error ? err.message : 'Arama isteği başarısız oldu.');
        })
        .finally(() => setSearching(false));
    }, 450);
    return () => window.clearTimeout(timer);
  }, [query, chainFilter, open, searchTick]);

  if (!open) {
    return null;
  }

  async function handlePickCandidate(c: PublicTokenSearchResult): Promise<void> {
    if (!c.canTrackLive || !c.chainId) {
      setLocalNotice(
        `${c.symbol} (${c.chainLabel}) canlı takip dışı. Yalnızca BSC (56) ve Ethereum (1) desteklenir.`,
      );
      return;
    }
    setLocalNotice(null);
    await onSubmit({
      chainId: c.chainId,
      contractAddress: c.address,
      binanceSymbol: c.binanceSymbolSuggestion ?? undefined,
      poolAddress: c.pairAddress ?? undefined,
    });
  }

  async function handleManualSubmit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    await onSubmit({
      chainId: manualChainId,
      contractAddress: contractAddress.trim(),
      binanceSymbol: binanceSymbol.trim() || undefined,
      poolAddress: poolAddress.trim() || undefined,
    });
  }

  const filteredRecorded =
    chainFilter === null ? recorded : recorded.filter((r) => r.chainId === chainFilter);

  async function handlePickRecorded(r: RecordedTokenSummary): Promise<void> {
    setLocalNotice(null);
    await onSubmit({
      chainId: r.chainId,
      contractAddress: r.address,
      binanceSymbol: r.binanceSymbol ?? undefined,
    });
  }

  const filteredTrending =
    chainFilter === null ? trending : trending.filter((t) => t.chainId === chainFilter);

  const liveResults = searchResults.filter((c) => c.canTrackLive);
  const otherResults = searchResults.filter((c) => !c.canTrackLive);

  function renderResultRow(c: PublicTokenSearchResult) {
    return (
      <button
        key={`${c.chainSlug}-${c.address}`}
        type="button"
        disabled={isSubmitting}
        onClick={() => handlePickCandidate(c)}
        className={`flex min-h-[54px] w-full cursor-pointer items-center justify-between gap-2.5 px-2 py-2 text-left transition-colors disabled:opacity-50 ${
          c.canTrackLive ? 'hover:bg-slate-800/70' : 'opacity-80 hover:bg-slate-800/40'
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="shrink-0 text-[13px] font-semibold text-slate-100">{c.symbol}</span>
            <span className="truncate text-[11px] text-slate-400">{c.name}</span>
          </div>
          <div className="font-mono-num mt-0.5 truncate text-[11px] text-slate-500">
            <span className={c.canTrackLive ? 'font-medium text-sky-400' : 'font-medium text-amber-400'}>
              {c.chainLabel}
            </span>
            {' · '}
            {formatCleanAddress(c.address)}
            {c.canTrackLive && c.binanceSymbolSuggestion && ` · ${c.binanceSymbolSuggestion}`}
            {!c.canTrackLive && ' · sadece fiyat'}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 text-right">
          <div>
            <div className="font-mono-num text-[12px] font-medium text-slate-100">
              {formatPriceHonest(c.priceUsd)}
            </div>
            <div className="font-mono-num text-[10px] text-slate-500">
              Lik. {formatUsdHonest(c.liquidityUsd)}
            </div>
          </div>
          {c.canTrackLive ? (
            <ArrowRight className="h-3.5 w-3.5 shrink-0 text-sky-400" />
          ) : (
            <span className="w-3.5 shrink-0" aria-hidden="true" />
          )}
        </div>
      </button>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 sm:items-center sm:p-4 backdrop-blur-[2px]">
      <div className="flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl border border-slate-700/80 bg-[#101722] shadow-2xl sm:rounded-xl">
        {/* Mobile grab handle */}
        <div className="mx-auto mt-2 h-1 w-9 shrink-0 rounded-full bg-slate-700 sm:hidden" aria-hidden="true" />

        {/* Compact 1-line header */}
        <div className="flex shrink-0 items-center justify-between border-b border-slate-800/80 px-4 py-2.5 sm:px-5 sm:py-3">
          <h2 className="text-[15px] font-semibold text-slate-100">Coin Seç ve İzle</h2>
          <button
            type="button"
            onClick={onClose}
            className="flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-md text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            aria-label="Kapat"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Compact sticky search & chain filter */}
        <div className="shrink-0 space-y-2.5 border-b border-slate-800/80 px-4 py-3 sm:px-5">
          <div className="relative">
            <Search className="pointer-events-none absolute top-3 left-3 h-4 w-4 text-slate-500" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Sembol, isim veya 0x kontrat ara..."
              autoFocus
              className="min-h-[40px] w-full rounded-lg border border-slate-700 bg-slate-950 py-2 pr-9 pl-9 text-[13px] text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
            {searching ? (
              <Loader2 className="absolute top-3 right-3 h-4 w-4 animate-spin text-sky-400" />
            ) : (
              query.length > 0 && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="absolute top-2 right-2 flex h-6 w-6 cursor-pointer items-center justify-center rounded text-slate-500 hover:bg-slate-800 hover:text-slate-200"
                  aria-label="Aramayı temizle"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {(
              [
                { key: null, label: 'Tüm Ağlar' },
                { key: 56, label: 'BSC (56)' },
                { key: 1, label: 'Ethereum (1)' },
              ] as Array<{ key: SupportedChainId | null; label: string }>
            ).map((opt) => (
              <button
                key={String(opt.key)}
                type="button"
                onClick={() => setChainFilter(opt.key)}
                className={`min-h-[32px] cursor-pointer rounded-md px-3 text-[12px] font-medium whitespace-nowrap transition-colors ${
                  chainFilter === opt.key
                    ? 'bg-sky-500 text-slate-950'
                    : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {/* Scrollable body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 pb-[calc(1rem+env(safe-area-inset-bottom))] sm:px-5">
          {isSubmitting && (
            <div className="flex items-center justify-center gap-2 rounded-lg border border-sky-500/30 bg-sky-950/30 px-3 py-2.5 text-[12px] text-sky-300">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              Kontrat zincir üzerinde doğrulanıyor...
            </div>
          )}

          {(errorText || searchError) && (
            <div className="rounded-md border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-[12px] text-rose-200">
              {errorText ?? searchError}
            </div>
          )}

          {localNotice && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-950/30 px-3 py-2 text-[12px] text-amber-200">
              <span className="min-w-0 flex-1">{localNotice}</span>
              <div className="flex shrink-0 items-center gap-1.5">
                {chainFilter !== 56 && query.trim().length >= 2 && (
                  <button
                    type="button"
                    onClick={() => {
                      setLocalNotice(null);
                      setChainFilter(56);
                    }}
                    className="cursor-pointer rounded bg-amber-500/20 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/30 whitespace-nowrap"
                  >
                    BSC&apos;de ara
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLocalNotice(null)}
                  className="cursor-pointer rounded p-0.5 text-amber-300/80 hover:bg-amber-500/20"
                  aria-label="Uyarıyı kapat"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {searchWarning && query.trim().length >= 2 && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-slate-700/70 bg-slate-900/70 px-3 py-2 text-[11px] text-slate-300">
              <span className="min-w-0 flex-1">{searchWarning}</span>
              <button
                type="button"
                onClick={() => setSearchTick((t) => t + 1)}
                className="flex shrink-0 cursor-pointer items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] text-sky-300 hover:bg-slate-700"
              >
                <RefreshCw className="h-3 w-3" />
                Yenile
              </button>
            </div>
          )}

          {/* Live Search Results */}
          {query.trim().length >= 2 && (
            <section className="space-y-3">
              {searching ? (
                <div className="py-6 text-center text-[12px] text-slate-500">
                  DEX Screener ve GeckoTerminal aranıyor...
                </div>
              ) : searchResults.length === 0 ? (
                <div className="py-6 text-center text-[12px] text-slate-500">
                  {searchError
                    ? 'Arama servisine şu an ulaşılamadı.'
                    : 'Sonuç bulunamadı. Kontrat adresini aşağıdan manuel girebilirsiniz.'}
                </div>
              ) : (
                <>
                  {liveResults.length > 0 && (
                    <div>
                      <div className="mb-1 text-[11px] font-medium text-sky-400">
                        Canlı İzlenebilir ({liveResults.length})
                      </div>
                      <div className="divide-y divide-slate-800/70">
                        {liveResults.map(renderResultRow)}
                      </div>
                    </div>
                  )}

                  {otherResults.length > 0 && (
                    <div>
                      <div className="mb-1 text-[11px] font-medium text-slate-400">
                        Diğer Ağlar · sadece fiyat ({otherResults.length})
                      </div>
                      <div className="divide-y divide-slate-800/70">
                        {otherResults.map(renderResultRow)}
                      </div>
                    </div>
                  )}
                </>
              )}
            </section>
          )}

          {/* A12 — sabit preset listesi kaldırıldı; token adresini kullanıcı girer. */}
          {query.trim().length < 2 && (
            <>
          {/* Kayıtlı Coinler — bu sunucuda GERÇEK tarama verisi olan tokenlar */}
          {filteredRecorded.length > 0 && (
            <section className="mb-4">
              <div className="mb-1 text-[11px] font-medium text-emerald-400">
                Kayıtlı Coinler · bu sunucudaki gerçek veri ({filteredRecorded.length})
              </div>
              <div className="divide-y divide-slate-800/60">
                {filteredRecorded.map((r) => (
                  <button
                    key={`${r.chainId}-${r.address}`}
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => void handlePickRecorded(r)}
                    className="flex w-full items-center gap-3 py-2 text-left transition-colors hover:bg-slate-800/40 disabled:opacity-50"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-[10px] font-bold text-emerald-300">
                      {r.symbol.slice(0, 3).toUpperCase()}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium text-slate-100">
                        {r.symbol} <span className="text-slate-500">· {r.name}</span>
                      </span>
                      <span className="block truncate text-[11px] text-slate-500">
                        {r.swapCount} swap · {r.transferCount} transfer · {r.timeframeCount} zaman dilimi
                        {r.binanceSymbol ? ` · ${r.binanceSymbol}` : ''}
                      </span>
                    </span>
                    {r.priceUsd !== null && (
                      <span className="shrink-0 text-[12px] text-slate-300">
                        ${r.priceUsd.toFixed(4)}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* Live Public Trending */}
              <section>
                <div className="mb-1 text-[11px] font-medium text-slate-400">
                  Anlık Hareketli Tokenlar (DEX Screener)
                </div>
                {trendingLoading ? (
                  <div className="py-3 text-[12px] text-slate-500">Yükleniyor...</div>
                ) : filteredTrending.length === 0 ? (
                  <div className="py-2 text-[12px] text-slate-500">Bu ağda öne çıkan token bulunamadı.</div>
                ) : (
                  <div className="divide-y divide-slate-800/60">
                    {filteredTrending.map(renderResultRow)}
                  </div>
                )}
              </section>
            </>
          )}

          {/* Collapsible Manual Contract Form */}
          <section className="border-t border-slate-800/80 pt-2">
            <button
              type="button"
              onClick={() => setManualOpen((v) => !v)}
              className="flex min-h-[38px] w-full cursor-pointer items-center justify-between text-[12px] font-medium text-slate-300 hover:text-slate-100"
            >
              <span>Manuel Kontrat / Havuz Adresi Gir</span>
              {manualOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>

            {manualOpen && (
              <form onSubmit={handleManualSubmit} className="mt-2.5 space-y-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label htmlFor="wfi-chain" className="mb-1 block text-[11px] text-slate-400">
                      Blockchain Ağı
                    </label>
                    <select
                      id="wfi-chain"
                      value={manualChainId}
                      onChange={(e) => setManualChainId(Number(e.target.value) as SupportedChainId)}
                      className="min-h-[38px] w-full rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-[13px] text-slate-100 focus:border-sky-500 focus:outline-none"
                    >
                      <option value={56}>BNB Smart Chain (56)</option>
                      <option value={1}>Ethereum Mainnet (1)</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="wfi-binance" className="mb-1 block text-[11px] text-slate-400">
                      Binance Spot (isteğe bağlı)
                    </label>
                    <input
                      id="wfi-binance"
                      type="text"
                      value={binanceSymbol}
                      onChange={(e) => setBinanceSymbol(e.target.value.toUpperCase())}
                      placeholder="Örn. CAKEUSDT"
                      className="font-mono-num min-h-[38px] w-full rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-[13px] text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="wfi-contract" className="mb-1 block text-[11px] text-slate-400">
                    Token Kontrat Adresi
                  </label>
                  <input
                    id="wfi-contract"
                    type="text"
                    required
                    value={contractAddress}
                    onChange={(e) => setContractAddress(e.target.value)}
                    placeholder="0x..."
                    className="font-mono-num min-h-[38px] w-full rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-[13px] text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
                  />
                </div>

                <div>
                  <label htmlFor="wfi-pool" className="mb-1 block text-[11px] text-slate-400">
                    DEX Havuz Adresi (isteğe bağlı)
                  </label>
                  <input
                    id="wfi-pool"
                    type="text"
                    value={poolAddress}
                    onChange={(e) => setPoolAddress(e.target.value)}
                    placeholder="0x..."
                    className="font-mono-num min-h-[38px] w-full rounded border border-slate-700 bg-slate-950 px-3 py-1.5 text-[13px] text-slate-100 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
                  />
                </div>

                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="flex min-h-[40px] w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-sky-500 px-4 py-2 text-[13px] font-semibold text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-60"
                >
                  {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
                  Doğrula ve İzle
                </button>
              </form>
            )}
          </section>

          <p className="pt-1 text-center text-[10px] text-slate-500">
            API anahtarı gerekmez · Public RPC, DEX Screener, GeckoTerminal ve Binance Spot.
          </p>
        </div>
      </div>
    </div>
  );
}
