import { useEffect, useState } from 'react';
import { ExternalLink, Search, X } from 'lucide-react';
import type { WalletHistoryResponse, WalletMetricRow } from '../types/wfi.ts';
import { fetchWalletHistory, fetchWalletsPage } from '../services/api.ts';
import {
  formatNumberHonest,
  formatSignedNumberHonest,
  formatTimestamp,
  formatUsdHonest,
  getCategoryLabel,
  getEntityTypeLabel,
  getExplorerAddressUrl,
  getExplorerTxUrl,
  shortenAddress,
} from '../utils/format.ts';

interface WalletTablePanelProps {
  tokenSymbol: string;
  whaleThresholdTokens: number | null;
  whaleThresholdBasis: string;
  refreshKey: number;
}

const FILTERS: Array<{ key: string; label: string }> = [
  { key: 'ALL', label: 'Tümü' },
  { key: 'WHALE', label: 'Whale' },
  { key: 'SMART_MONEY_CANDIDATE', label: 'Smart Money Candidates' },
  { key: 'ACCUMULATION', label: 'Accumulation' },
  { key: 'DISTRIBUTION', label: 'Distribution' },
  { key: 'NEW_WALLET', label: 'New Wallets' },
  { key: 'ACTIVE_TRADER', label: 'Active Traders' },
];

export function WalletTablePanel({
  tokenSymbol,
  whaleThresholdTokens,
  whaleThresholdBasis,
  refreshKey,
}: WalletTablePanelProps) {
  const [category, setCategory] = useState('ALL');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<WalletMetricRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [selectedHistory, setSelectedHistory] = useState<WalletHistoryResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const pageSize = 20;

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchWalletsPage({ category, search, page, pageSize })
      .then((res) => {
        if (!active) return;
        setRows(res.rows);
        setTotal(res.total);
      })
      .catch(() => {
        if (active) setRows([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [category, search, page, refreshKey]);

  async function handleInspect(addr: string): Promise<void> {
    setHistoryLoading(true);
    try {
      const data = await fetchWalletHistory(addr);
      setSelectedHistory(data);
    } finally {
      setHistoryLoading(false);
    }
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#0b0f17]">
      <div className="border-b border-slate-800/80 bg-[#0e1420] px-4 py-3 md:px-5">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-[15px] font-semibold text-slate-100">
              Canlı Cüzdan Analizi ({total} adres)
            </h2>
            <p className="mt-0.5 text-[11px] text-slate-400 md:text-[12px]">
              Dinamik eşik: {formatNumberHonest(whaleThresholdTokens, 2)} {tokenSymbol} · {whaleThresholdBasis}
            </p>
          </div>
          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 h-3.5 w-3.5 text-slate-500" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Adres veya etiket ara..."
              className="min-h-[38px] w-full rounded border border-slate-700 bg-slate-950 py-1.5 pr-3 pl-8 text-[12px] text-slate-200 placeholder:text-slate-600 focus:border-sky-500 focus:outline-none"
            />
          </div>
        </div>

        <div className="mt-3 flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => {
                setCategory(f.key);
                setPage(1);
              }}
              className={`min-h-[34px] cursor-pointer rounded px-2.5 py-1 text-[12px] whitespace-nowrap shrink-0 transition-colors ${
                category === f.key
                  ? 'bg-sky-500 text-slate-950 font-medium'
                  : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-4 py-3 md:px-5">
        {/* Mobile card list */}
        <div className="space-y-2 md:hidden">
          {loading ? (
            <p className="py-10 text-center text-[13px] text-slate-500">Cüzdan metrikleri yükleniyor...</p>
          ) : rows.length === 0 ? (
            <p className="py-10 text-center text-[13px] text-slate-500">Bu filtreye uyan cüzdan bulunamadı.</p>
          ) : (
            rows.map((w) => (
              <button
                key={w.address}
                type="button"
                onClick={() => handleInspect(w.address)}
                className="w-full cursor-pointer rounded-lg border border-slate-800/80 bg-[#0e1420] p-3 text-left transition-colors active:bg-slate-800/60"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-mono-num text-[13px] font-medium text-slate-100">
                      {shortenAddress(w.address)}
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-slate-400">
                      {w.label ?? getEntityTypeLabel(w.entityType)} · {w.categories.map(getCategoryLabel).join(', ')}
                    </div>
                  </div>
                  <span
                    className={`shrink-0 text-[11px] font-medium ${
                      w.dataReliability === 'YÜKSEK'
                        ? 'text-emerald-400'
                        : w.dataReliability === 'ORTA'
                          ? 'text-amber-400'
                          : 'text-slate-500'
                    }`}
                  >
                    {w.dataReliability}
                  </span>
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-2 border-t border-slate-800/70 pt-2 text-[11px]">
                  <div>
                    <div className="text-slate-500">Net Akış</div>
                    <div className={`font-mono-num font-medium ${w.netFlow > 0 ? 'text-emerald-400' : w.netFlow < 0 ? 'text-rose-400' : 'text-slate-300'}`}>
                      {formatSignedNumberHonest(w.netFlow, 1)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Alım / Satım</div>
                    <div className="font-mono-num text-slate-200">
                      {formatNumberHonest(w.buyVolume, 1)} / {formatNumberHonest(w.sellVolume, 1)}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-slate-500">İşlem</div>
                    <div className="font-mono-num text-slate-200">
                      {w.txCount} ({w.buyCount}A/{w.sellCount}S)
                    </div>
                  </div>
                </div>
              </button>
            ))
          )}
        </div>

        {/* Desktop full 10-column table */}
        <table className="hidden w-full min-w-[1040px] border-collapse text-left text-[12px] md:table">
          <thead>
            <tr className="border-b border-slate-800 text-[11px] font-medium text-slate-400">
              <th className="py-2 pr-3">Wallet</th>
              <th className="py-2 pr-3">Category</th>
              <th className="py-2 pr-3 text-right">Balance</th>
              <th className="py-2 pr-3 text-right">Net Flow</th>
              <th className="py-2 pr-3 text-right">Buy Volume</th>
              <th className="py-2 pr-3 text-right">Sell Volume</th>
              <th className="py-2 pr-3">Last Activity</th>
              <th className="py-2 pr-3 text-right">Transactions</th>
              <th className="py-2 pr-3 text-right">Performance (FIFO)</th>
              <th className="py-2">Data Reliability</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={10} className="py-10 text-center text-slate-500">
                  Cüzdan metrikleri yükleniyor...
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={10} className="py-10 text-center text-slate-500">
                  Bu filtreye uyan doğrulanmış cüzdan kaydı bulunamadı.
                </td>
              </tr>
            ) : (
              rows.map((w) => (
                <tr
                  key={w.address}
                  onClick={() => handleInspect(w.address)}
                  className="cursor-pointer border-b border-slate-800/50 transition-colors hover:bg-slate-800/40"
                >
                  <td className="py-2.5 pr-3">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono-num text-slate-200">{shortenAddress(w.address)}</span>
                      <a
                        href={getExplorerAddressUrl(w.chainId, w.address)}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="text-sky-400 hover:text-sky-300"
                        title="Explorer'da aç"
                      >
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    </div>
                    <div className="text-[11px] text-slate-500">
                      {w.label ?? getEntityTypeLabel(w.entityType)}
                    </div>
                  </td>
                  <td className="py-2.5 pr-3 text-slate-300">
                    {w.categories.map(getCategoryLabel).join(' · ')}
                  </td>
                  <td className="font-mono-num py-2.5 pr-3 text-right text-slate-200">
                    {formatNumberHonest(w.currentBalance, 2)}
                    {!w.balanceVerified && w.currentBalance === null && (
                      <div className="text-[10px] text-slate-500">doğrulanmadı</div>
                    )}
                  </td>
                  <td
                    className={`font-mono-num py-2.5 pr-3 text-right ${
                      w.netFlow > 0 ? 'text-emerald-400' : w.netFlow < 0 ? 'text-rose-400' : 'text-slate-300'
                    }`}
                  >
                    {formatSignedNumberHonest(w.netFlow, 2)}
                  </td>
                  <td className="font-mono-num py-2.5 pr-3 text-right text-emerald-400/90">
                    {formatNumberHonest(w.buyVolume, 2)}
                  </td>
                  <td className="font-mono-num py-2.5 pr-3 text-right text-rose-400/90">
                    {formatNumberHonest(w.sellVolume, 2)}
                  </td>
                  <td className="font-mono-num py-2.5 pr-3 text-slate-400">
                    {formatTimestamp(w.lastSeenAt)}
                  </td>
                  <td className="font-mono-num py-2.5 pr-3 text-right text-slate-200">
                    {w.txCount}
                    <div className="text-[10px] text-slate-500">
                      {w.buyCount}A / {w.sellCount}S
                    </div>
                  </td>
                  <td className="font-mono-num py-2.5 pr-3 text-right text-slate-300">
                    {w.pnlReliable ? formatUsdHonest(w.realizedPnlUsd) : 'Kısmi geçmiş'}
                  </td>
                  <td className="py-2.5">
                    <span
                      className={
                        w.dataReliability === 'YÜKSEK'
                          ? 'text-emerald-400'
                          : w.dataReliability === 'ORTA'
                            ? 'text-amber-400'
                            : 'text-slate-500'
                      }
                    >
                      {w.dataReliability}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      <div className="flex items-center justify-between border-t border-slate-800/80 bg-[#0d121d] px-4 py-2 pb-[calc(4.5rem+env(safe-area-inset-bottom))] text-[12px] text-slate-400 md:px-5 md:pb-2">
        <span className="font-mono-num">
          Sayfa {page} / {totalPages} ({total} kayıt)
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="cursor-pointer rounded border border-slate-700 px-2.5 py-1 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
          >
            Önceki
          </button>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="cursor-pointer rounded border border-slate-700 px-2.5 py-1 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
          >
            Sonraki
          </button>
        </div>
      </div>

      {/* Wallet detail drawer */}
      {(selectedHistory || historyLoading) && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[1px]">
          <div className="flex h-full w-full max-w-2xl flex-col border-l border-slate-700 bg-[#0f1622]">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
              <div>
                <h3 className="text-[14px] font-semibold text-slate-100">
                  Cüzdan İşlem Geçmişi ve Kanıtlar
                </h3>
                {selectedHistory && (
                  <a
                    href={selectedHistory.explorerAddressUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono-num mt-0.5 flex items-center gap-1 text-[12px] text-sky-400 hover:underline"
                  >
                    {selectedHistory.wallet.address}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedHistory(null)}
                className="cursor-pointer rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {historyLoading || !selectedHistory ? (
              <div className="p-8 text-center text-[13px] text-slate-400">Yükleniyor...</div>
            ) : (
              <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 text-[12px]">
                <div className="border-b border-slate-800 pb-4">
                  <div className="mb-2 text-[12px] font-semibold text-slate-200">Sınıflandırma Gerekçeleri</div>
                  <ul className="space-y-1 text-slate-300">
                    {selectedHistory.wallet.classificationReasons.map((r, i) => (
                      <li key={i}>• {r}</li>
                    ))}
                  </ul>
                  <p className="mt-2 text-[11px] text-amber-300/90">
                    Kâr/Zarar Notu: {selectedHistory.wallet.pnlNote}
                  </p>
                </div>

                <div>
                  <h4 className="mb-2 text-[12px] font-semibold text-slate-200">
                    DEX Swap İşlemleri ({selectedHistory.swaps.length})
                  </h4>
                  {selectedHistory.swaps.length === 0 ? (
                    <p className="text-slate-500">Bu pencere içinde swap kaydı yok.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {selectedHistory.swaps.map((s) => (
                        <div key={`${s.txHash}-${s.logIndex}`} className="border-b border-slate-800/60 pb-2">
                          <div className="flex items-center justify-between">
                            <span className={s.side === 'BUY' ? 'font-medium text-emerald-400' : 'font-medium text-rose-400'}>
                              {s.side} · {formatNumberHonest(s.tokenAmount, 4)} {tokenSymbol}
                            </span>
                            <a
                              href={getExplorerTxUrl(s.chainId, s.txHash)}
                              target="_blank"
                              rel="noreferrer"
                              className="font-mono-num flex items-center gap-1 text-[11px] text-sky-400 hover:underline"
                            >
                              {shortenAddress(s.txHash)}
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-500">
                            {formatTimestamp(s.timestamp)} · Blok #{s.blockNumber} · {s.classificationNote}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <h4 className="mb-2 text-[12px] font-semibold text-slate-200">
                    ERC20 Transfer Kayıtları ({selectedHistory.transfers.length})
                  </h4>
                  {selectedHistory.transfers.length === 0 ? (
                    <p className="text-slate-500">Transfer kaydı yok.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {selectedHistory.transfers.map((t) => (
                        <div key={`${t.txHash}-${t.logIndex}`} className="flex items-center justify-between border-b border-slate-800/60 pb-1.5">
                          <div>
                            <div className="font-mono-num text-slate-200">
                              {formatNumberHonest(t.amount, 4)} {tokenSymbol} {t.isSwapRelated ? '(Swap ilişkili)' : '(Doğrudan transfer)'}
                            </div>
                            <div className="font-mono-num text-[10px] text-slate-500">
                              {shortenAddress(t.fromAddress)} → {shortenAddress(t.toAddress)} · {formatTimestamp(t.timestamp)}
                            </div>
                          </div>
                          <a
                            href={getExplorerTxUrl(t.chainId, t.txHash)}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono-num flex items-center gap-1 text-[11px] text-sky-400 hover:underline"
                          >
                            Explorer <ExternalLink className="h-3 w-3" />
                          </a>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
