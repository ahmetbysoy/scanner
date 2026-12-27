import { useEffect, useMemo, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { SupportedChainId, WalletRelationshipEdge } from '../types/wfi.ts';
import { fetchRelationships } from '../services/api.ts';
import { getExplorerTxUrl, shortenAddress } from '../utils/format.ts';

interface RelationshipPanelProps {
  chainId: SupportedChainId;
  refreshKey: number;
}

export function RelationshipPanel({ chainId, refreshKey }: RelationshipPanelProps) {
  const [edges, setEdges] = useState<WalletRelationshipEdge[]>([]);
  const [selectedEdge, setSelectedEdge] = useState<WalletRelationshipEdge | null>(null);

  useEffect(() => {
    fetchRelationships()
      .then((res) => setEdges(res.edges))
      .catch(() => setEdges([]));
  }, [refreshKey]);

  const graphLayout = useMemo(() => {
    const nodeSet = new Set<string>();
    for (const e of edges.slice(0, 24)) {
      nodeSet.add(e.fromAddress);
      nodeSet.add(e.toAddress);
    }
    const nodes = Array.from(nodeSet);
    const cx = 360;
    const cy = 220;
    const r = Math.min(180, Math.max(90, nodes.length * 14));
    const coords = new Map<string, { x: number; y: number }>();
    nodes.forEach((n, idx) => {
      const angle = (idx / Math.max(1, nodes.length)) * Math.PI * 2 - Math.PI / 2;
      coords.set(n, { x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r });
    });
    return { nodes, coords, visibleEdges: edges.slice(0, 24) };
  }, [edges]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#0b0f17] lg:flex-row">
      <div className="flex min-h-[380px] flex-1 flex-col border-b border-slate-800/80 lg:border-r lg:border-b-0">
        <div className="border-b border-slate-800/80 bg-[#0e1420] px-5 py-3">
          <h2 className="text-[15px] font-semibold text-slate-100">
            Cüzdan İlişki Kanıt Grafiği ({edges.length} bağlantı)
          </h2>
          <p className="mt-0.5 text-[12px] text-slate-400">
            Yalnızca gözlemlenen doğrudan transferler ve aynı zaman penceresindeki eş hareketler çizilir. Ortak router/DEX kullanımı sahiplik bağı sayılmaz.
          </p>
        </div>

        <div className="flex flex-1 items-center justify-center overflow-auto p-4">
          {graphLayout.nodes.length === 0 ? (
            <p className="max-w-md text-center text-[13px] text-slate-500">
              İzlenen blok penceresinde doğrudan transfer veya tekrarlı eş zamanlı swap ilişkisi tespit edilmedi. Daha geniş veri için grafik ekranından eski blokları tarayın.
            </p>
          ) : (
            <svg viewBox="0 0 720 440" className="h-full max-h-[460px] w-full max-w-[760px]">
              {graphLayout.visibleEdges.map((edge, idx) => {
                const a = graphLayout.coords.get(edge.fromAddress);
                const b = graphLayout.coords.get(edge.toAddress);
                if (!a || !b) return null;
                const isSelected = selectedEdge === edge;
                const strokeColor =
                  edge.relationType === 'DIRECT_TRANSFER' ? '#38bdf8' : '#f59e0b';
                return (
                  <line
                    key={idx}
                    x1={a.x}
                    y1={a.y}
                    x2={b.x}
                    y2={b.y}
                    stroke={strokeColor}
                    strokeWidth={isSelected ? 3 : 1 + edge.strength * 1.6}
                    strokeOpacity={isSelected ? 1 : 0.55}
                    className="cursor-pointer"
                    onClick={() => setSelectedEdge(edge)}
                  />
                );
              })}

              {graphLayout.nodes.map((node) => {
                const pos = graphLayout.coords.get(node);
                if (!pos) return null;
                return (
                  <g key={node}>
                    <circle cx={pos.x} cy={pos.y} r={8} fill="#1e293b" stroke="#64748b" strokeWidth={1.5} />
                    <text
                      x={pos.x}
                      y={pos.y + 20}
                      textAnchor="middle"
                      fill="#cbd5e1"
                      fontSize="10"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {shortenAddress(node)}
                    </text>
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      </div>

      <aside className="flex w-full shrink-0 flex-col bg-[#0d121d] lg:w-[380px]">
        <div className="border-b border-slate-800/80 px-4 py-3 text-[13px] font-semibold text-slate-200">
          Gözlemlenen Bağlantı Kanıtları
        </div>
        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-4 text-[12px]">
          {edges.length === 0 ? (
            <p className="text-slate-500">Kayıtlı ilişki yok.</p>
          ) : (
            edges.map((e, idx) => (
              <div
                key={idx}
                onClick={() => setSelectedEdge(e)}
                className={`cursor-pointer border-b border-slate-800/70 pb-3 transition-colors ${
                  selectedEdge === e ? 'bg-slate-800/40 px-2 py-2 rounded' : 'px-1 py-1 hover:bg-slate-800/20'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className={e.relationType === 'DIRECT_TRANSFER' ? 'font-medium text-sky-400' : 'font-medium text-amber-400'}>
                    {e.relationType === 'DIRECT_TRANSFER' ? 'Doğrudan Transfer' : 'Eş Zamanlı Hareket'}
                  </span>
                  <span className="font-mono-num text-[11px] text-slate-400">{e.eventCount} olay</span>
                </div>
                <div className="font-mono-num mt-1 text-[11px] text-slate-300">
                  {shortenAddress(e.fromAddress)} ↔ {shortenAddress(e.toAddress)}
                </div>
                <p className="mt-1 text-[11px] text-slate-400">{e.evidence}</p>
                <p className="mt-1 text-[10px] text-slate-500">{e.caveat}</p>
                {e.sampleTxHashes.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {e.sampleTxHashes.map((h) => (
                      <a
                        key={h}
                        href={getExplorerTxUrl(chainId, h)}
                        target="_blank"
                        rel="noreferrer"
                        className="font-mono-num flex items-center gap-0.5 text-[10px] text-sky-400 hover:underline"
                      >
                        {shortenAddress(h)} <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      </aside>
    </div>
  );
}
