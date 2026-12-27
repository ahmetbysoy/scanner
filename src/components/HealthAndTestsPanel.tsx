import { useState } from 'react';
import { Loader2, Play } from 'lucide-react';
import type { DataSourceHealth, NormalizationMeta, TestResultItem, TrackerSnapshot } from '../types/wfi.ts';
import { formatTimestamp } from '../utils/format.ts';

interface HealthAndTestsPanelProps {
  sources: DataSourceHealth[];
  ingestion: TrackerSnapshot['ingestion'];
  normalization: NormalizationMeta;
  tests: TestResultItem[];
  onRunTests: () => Promise<void>;
}

export function HealthAndTestsPanel({
  sources,
  ingestion,
  normalization,
  tests,
  onRunTests,
}: HealthAndTestsPanelProps) {
  const [running, setRunning] = useState(false);

  async function handleRun(): Promise<void> {
    setRunning(true);
    try {
      await onRunTests();
    } finally {
      setRunning(false);
    }
  }

  function statusClass(status: DataSourceHealth['status']): string {
    switch (status) {
      case 'CONNECTED':
        return 'text-emerald-400';
      case 'DEGRADED':
        return 'text-amber-400';
      case 'OPTIONAL_KEY_MISSING':
        return 'text-slate-400';
      default:
        return 'text-rose-400';
    }
  }

  function testClass(status: TestResultItem['status']): string {
    switch (status) {
      case 'PASS':
        return 'text-emerald-400';
      case 'FAIL':
        return 'text-rose-400';
      case 'LIMITED':
        return 'text-amber-400';
      default:
        return 'text-slate-500';
    }
  }

  return (
    <div className="h-full overflow-y-auto bg-[#0b0f17] px-5 py-4">
      <div className="mx-auto max-w-7xl space-y-8">
        <section>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div>
              <h2 className="text-[15px] font-semibold text-slate-100">
                Veri Kaynakları Sağlık ve Bağlantı Durumu
              </h2>
              <p className="mt-0.5 text-[12px] text-slate-400">
                Son blok: {ingestion.lastProcessedBlock ?? '—'} · Taranan aralık: {ingestion.scannedRangeStart ?? '—'}–{ingestion.scannedRangeEnd ?? '—'} · Reorg: {ingestion.reorgEvents} · Engellenen mükerrer: {ingestion.duplicatesPrevented} · Tamamlanan eksik blok: {ingestion.backfilledBlocks}
              </p>
            </div>
          </div>

          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[920px] border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] font-medium text-slate-400">
                  <th className="py-2 pr-3">Kaynak</th>
                  <th className="py-2 pr-3">Durum</th>
                  <th className="py-2 pr-3">Son Veri</th>
                  <th className="py-2 pr-3 text-right">Son Blok</th>
                  <th className="py-2 pr-3 text-right">Gecikme</th>
                  <th className="py-2 pr-3 text-right">Hata / Eksik Blok</th>
                  <th className="py-2">Doğrulama ve Limit Notu</th>
                </tr>
              </thead>
              <tbody>
                {sources.map((s) => (
                  <tr key={s.sourceKey} className="border-b border-slate-800/50">
                    <td className="py-2.5 pr-3">
                      <div className="font-medium text-slate-200">{s.name}</div>
                      <div className="font-mono-num max-w-[240px] truncate text-[10px] text-slate-500">
                        {s.endpoint || '—'}
                      </div>
                    </td>
                    <td className={`py-2.5 pr-3 font-medium ${statusClass(s.status)}`}>{s.status}</td>
                    <td className="font-mono-num py-2.5 pr-3 text-slate-400">
                      {formatTimestamp(s.lastSuccessAt)}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-right text-slate-300">
                      {s.lastBlockNumber ?? '—'}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-right text-slate-300">
                      {s.latencyMs !== null ? `${Math.round(s.latencyMs)} ms` : '—'}
                    </td>
                    <td className="font-mono-num py-2.5 pr-3 text-right text-slate-300">
                      {s.errorCount} / {s.missingBlockCount}
                    </td>
                    <td className="py-2.5 text-[11px] text-slate-400">
                      <div>{s.verificationNote}</div>
                      {s.lastError && <div className="mt-0.5 text-rose-400">Son hata: {s.lastError}</div>}
                      <div className="mt-0.5 text-slate-500">{s.rateLimitNote}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section>
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div>
              <h2 className="text-[15px] font-semibold text-slate-100">
                Gerçek Veri Doğrulama Testleri (T1–T18)
              </h2>
              <p className="mt-0.5 text-[12px] text-slate-400">
                Testler canlı ağ ve veritabanı üzerinde çalıştırılır; çalıştırılmamış veya kısıtlı testler PASS olarak işaretlenmez.
              </p>
            </div>
            <button
              type="button"
              onClick={handleRun}
              disabled={running}
              className="flex cursor-pointer items-center gap-2 rounded bg-sky-500 px-4 py-1.5 text-[13px] font-medium text-slate-950 transition-colors hover:bg-sky-400 disabled:opacity-60"
            >
              {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              {running ? 'Çalıştırılıyor...' : 'Testleri Gerçek Veri ile Çalıştır'}
            </button>
          </div>

          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[900px] border-collapse text-left text-[12px]">
              <thead>
                <tr className="border-b border-slate-800 text-[11px] font-medium text-slate-400">
                  <th className="py-2 pr-3">Kod</th>
                  <th className="py-2 pr-3">Test</th>
                  <th className="py-2 pr-3">Sonuç</th>
                  <th className="py-2 pr-3">Veri Kaynağı</th>
                  <th className="py-2 pr-3 text-right">Süre</th>
                  <th className="py-2">Doğrulama Kanıtı</th>
                </tr>
              </thead>
              <tbody>
                {tests.map((t) => (
                  <tr key={t.id} className="border-b border-slate-800/50">
                    <td className="font-mono-num py-2 pr-3 font-medium text-slate-300">{t.code}</td>
                    <td className="py-2 pr-3 text-slate-200">{t.name}</td>
                    <td className={`py-2 pr-3 font-medium ${testClass(t.status)}`}>
                      {t.status === 'NOT_RUN' ? 'ÇALIŞTIRILMADI' : t.status}
                    </td>
                    <td className="py-2 pr-3 text-[11px] text-slate-400">{t.source}</td>
                    <td className="font-mono-num py-2 pr-3 text-right text-slate-400">
                      {t.durationMs !== null ? `${t.durationMs} ms` : '—'}
                    </td>
                    <td className="py-2 text-[11px] text-slate-400">{t.evidence}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="border-t border-slate-800 pt-4 text-[12px] text-slate-400">
          <h3 className="text-[13px] font-semibold text-slate-200">Metodoloji ve Bilinen Kısıtlamalar</h3>
          <div className="mt-2 grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <div className="font-medium text-slate-300">Normalizasyon</div>
              <p className="mt-1">
                {normalization.method}: <span className="font-mono-num text-slate-200">{normalization.formula}</span>. Örnek sayısı: {normalization.sampleCount}. {normalization.note}
              </p>
            </div>
            <div>
              <div className="font-medium text-slate-300">Önemli Kısıtlamalar</div>
              <p className="mt-1">
                Anahtarsız public RPC düğümleri geniş arşiv taramalarını sınırlar; genesis bazlı tam cüzdan geçmişi ve güvenilir K/Z hesabı için özel arşiv RPC veya ücretli Etherscan API V2 anahtarı gerekir. Binance Spot akışı cüzdan kimliği içermez.
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
