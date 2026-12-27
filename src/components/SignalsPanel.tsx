import { ExternalLink } from 'lucide-react';
import type { AnomalyEventItem, SignalEventItem, SupportedChainId } from '../types/wfi.ts';
import { formatTimestamp, getExplorerTxUrl, shortenAddress } from '../utils/format.ts';

interface SignalsPanelProps {
  chainId: SupportedChainId;
  signals: SignalEventItem[];
  anomalies: AnomalyEventItem[];
  dataQualityGate?: { blocked: boolean; reasons: string[]; evaluatedAt: number };
}

export function SignalsPanel({ chainId, signals, anomalies, dataQualityGate }: SignalsPanelProps) {
  function signalTone(state: SignalEventItem['state']): string {
    switch (state) {
      case 'ALICI BASKISI':
      case 'BİRİKİM':
      case 'SOĞURMA':
        return 'text-emerald-400';
      case 'SATICI BASKISI':
      case 'DAĞITIM':
      case 'TÜKENME':
      case 'ANOMALİ':
        return 'text-rose-400';
      case 'SIKIŞMA':
        return 'text-amber-400';
      default:
        return 'text-slate-400';
    }
  }

  return (
    <div className="h-full overflow-y-auto bg-[#0b0f17] px-5 py-4">
      <div className="mx-auto grid max-w-7xl grid-cols-1 gap-8 lg:grid-cols-2">
        {dataQualityGate?.blocked && (
          <div className="lg:col-span-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-[12px] text-amber-200">
            <div className="font-semibold">Veri kalite kapısı aktif — yeni sinyal üretilmiyor</div>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {dataQualityGate.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </div>
        )}
        <section>
          <div className="border-b border-slate-800 pb-3">
            <h2 className="text-[15px] font-semibold text-slate-100">
              Piyasa Davranış Sinyalleri ({signals.length})
            </h2>
            <p className="mt-0.5 text-[12px] text-slate-400">
              Her sinyal gözlemlenen gerçek verilere dayanır; gelecek fiyat tahmini iddiası içermez.
            </p>
          </div>

          <div className="mt-3 divide-y divide-slate-800/70">
            {signals.length === 0 ? (
              <p className="py-8 text-[13px] text-slate-500">
                Henüz yeterli doğrulanmış veri toplanmadı.
              </p>
            ) : (
              signals.map((s) => (
                <article key={s.id} className="py-4 text-[12px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className={`text-[13px] font-semibold ${signalTone(s.state)}`}>{s.state}</span>
                    <span className="font-mono-num text-[11px] text-slate-500">
                      {s.timeframe} · Güvenilirlik: {s.reliability} · {formatTimestamp(s.startedAt)}
                    </span>
                  </div>
                  <h3 className="mt-1 text-[13px] font-medium text-slate-200">{s.title}</h3>
                  <p className="mt-1.5 text-slate-300">{s.evidenceSummary}</p>

                  <dl className="mt-2.5 grid grid-cols-1 gap-1.5 text-[11px] text-slate-400">
                    <div>
                      <dt className="inline font-medium text-slate-300">Tetiklenme koşulu: </dt>
                      <dd className="inline">{s.triggerCondition}</dd>
                    </div>
                    <div>
                      <dt className="inline font-medium text-slate-300">Sona erme koşulu: </dt>
                      <dd className="inline">{s.expiryCondition}</dd>
                    </div>
                    <div>
                      <dt className="inline font-medium text-slate-300">Veri kapsamı: </dt>
                      <dd className="inline">{s.dataCoverageNote}</dd>
                    </div>
                  </dl>

                  {s.relatedTxHashes.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px]">
                      <span className="text-slate-500">İlgili işlemler:</span>
                      {s.relatedTxHashes.map((h) => (
                        <a
                          key={h}
                          href={getExplorerTxUrl(chainId, h)}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono-num flex items-center gap-1 text-sky-400 hover:underline"
                        >
                          {shortenAddress(h)}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      ))}
                    </div>
                  )}
                </article>
              ))
            )}
          </div>
        </section>

        <section>
          <div className="border-b border-slate-800 pb-3">
            <h2 className="text-[15px] font-semibold text-slate-100">
              Tespit Edilen Anomaliler ({anomalies.length})
            </h2>
            <p className="mt-0.5 text-[12px] text-slate-400">
              Her anomali ham kanıt, baz eşik ve karşılaştırma dönemiyle raporlanır.
            </p>
          </div>

          <div className="mt-3 divide-y divide-slate-800/70">
            {anomalies.length === 0 ? (
              <p className="py-8 text-[13px] text-slate-500">
                Aktif tarama penceresinde eşik üstü anomali tespit edilmedi.
              </p>
            ) : (
              anomalies.map((a) => (
                <article key={a.id} className="py-4 text-[12px]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={`font-semibold ${
                        a.severity === 'HIGH'
                          ? 'text-rose-400'
                          : a.severity === 'MEDIUM'
                            ? 'text-amber-400'
                            : 'text-sky-400'
                      }`}
                    >
                      {a.severity} · {a.title}
                    </span>
                    <span className="font-mono-num text-[11px] text-slate-500">
                      {formatTimestamp(a.timestamp)}
                    </span>
                  </div>
                  <p className="mt-1 text-slate-300">{a.description}</p>
                  <p className="font-mono-num mt-1 text-[11px] text-slate-400">{a.rawEvidence}</p>
                  <div className="mt-1 text-[11px] text-slate-500">
                    Karşılaştırma dönemi: {a.comparisonPeriod}
                  </div>
                  {a.relatedTxHashes.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-3 text-[11px]">
                      {a.relatedTxHashes.map((h) => (
                        <a
                          key={h}
                          href={getExplorerTxUrl(chainId, h)}
                          target="_blank"
                          rel="noreferrer"
                          className="font-mono-num flex items-center gap-1 text-sky-400 hover:underline"
                        >
                          {shortenAddress(h)}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      ))}
                    </div>
                  )}
                </article>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
