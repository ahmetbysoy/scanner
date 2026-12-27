import type { ProviderComparisonItem } from '../types/wfi.ts';

interface ProvidersPanelProps {
  providers: ProviderComparisonItem[];
  etherscanKeyConfigured: boolean;
}

export function ProvidersPanel({ providers, etherscanKeyConfigured }: ProvidersPanelProps) {
  return (
    <div className="h-full overflow-y-auto bg-[#0b0f17] px-5 py-4">
      <div className="mx-auto max-w-7xl">
        <div className="border-b border-slate-800 pb-3">
          <h2 className="text-[15px] font-semibold text-slate-100">
            Veri Sağlayıcı Karşılaştırması ve Limit Doğrulama Matrisi
          </h2>
          <p className="mt-0.5 text-[12px] text-slate-400">
            Doğrulanmamış hiçbir kaynak ücretsiz veya sınırsız kabul edilmez. Etherscan API V2 anahtar durumu:{' '}
            <strong className={etherscanKeyConfigured ? 'text-emerald-400' : 'text-amber-300'}>
              {etherscanKeyConfigured ? 'Sunucu ortam değişkeninde tanımlı' : 'Tanımlı değil (isteğe bağlı ETHERSCAN_API_KEY)'}
            </strong>
          </p>
        </div>

        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[1080px] border-collapse text-left text-[12px]">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] font-medium text-slate-400">
                <th className="py-2 pr-3">Sağlayıcı</th>
                <th className="py-2 pr-3">Ücretsiz Katman</th>
                <th className="py-2 pr-3">API Limitleri</th>
                <th className="py-2 pr-3">WebSocket</th>
                <th className="py-2 pr-3">Geçmiş Veri</th>
                <th className="py-2 pr-3">Gecikme</th>
                <th className="py-2 pr-3">Fiyatlandırma</th>
                <th className="py-2">Kullanım Notu & Durum</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => (
                <tr key={p.name} className="border-b border-slate-800/50 align-top">
                  <td className="py-3 pr-3">
                    <div className="font-medium text-slate-100">{p.name}</div>
                    <div className="text-[11px] text-slate-500">
                      {p.category} · {p.integratedInWfi ? 'WFI Entegre' : 'Araştırıldı'}
                    </div>
                  </td>
                  <td className="py-3 pr-3 text-slate-300">{p.freeTier}</td>
                  <td className="py-3 pr-3 text-slate-300">{p.rateLimits}</td>
                  <td className="py-3 pr-3 text-slate-300">{p.websocketSupport}</td>
                  <td className="py-3 pr-3 text-slate-300">{p.historicalData}</td>
                  <td className="py-3 pr-3 text-slate-300">{p.latency}</td>
                  <td className="py-3 pr-3 text-slate-300">{p.pricing}</td>
                  <td className="py-3 text-[11px] text-slate-400">
                    <div>{p.termsNote}</div>
                    <div className="mt-1 text-slate-500">Doğrulama tarihi: {p.verificationDate}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
