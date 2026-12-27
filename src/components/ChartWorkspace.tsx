import { useEffect, useRef, useState } from 'react';
import {
  ZoomIn,
  ZoomOut,
  RotateCcw,
  History,
  ExternalLink,
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import type { TimeframeKey, TrackerSnapshot } from '../types/wfi.ts';
import {
  WfiCanvasChartEngine,
  buildTooltipLines,
  formatCompactSource,
  type ChartSeriesVisibility,
  type ChartTooltipState,
  type SubPanelKey,
} from '../canvas/chartEngine.ts';
import {
  formatNumberHonest,
  formatPriceHonest,
  formatShortTime,
  formatSignedNumberHonest,
  formatTimestamp,
  formatUsdHonest,
  getExplorerTxUrl,
  shortenAddress,
} from '../utils/format.ts';

interface ChartWorkspaceProps {
  snapshot: TrackerSnapshot;
  wsConnected: boolean;
  onChangeTimeframe: (tf: TimeframeKey) => void;
  onScanEarlier: () => void;
}

const TIMEFRAMES: Array<{ key: TimeframeKey; label: string }> = [
  { key: '1m', label: '1dk' },
  { key: '5m', label: '5dk' },
  { key: '15m', label: '15dk' },
  { key: '1h', label: '1sa' },
  { key: '4h', label: '4sa' },
  { key: '1d', label: '1g' },
];

const OVERLAY_TOGGLES: Array<{ key: keyof ChartSeriesVisibility; label: string; colorClass: string }> = [
  { key: 'price', label: 'Fiyat', colorClass: 'bg-emerald-400' },
  { key: 'whaleNetFlow', label: 'Whale Net', colorClass: 'bg-amber-400' },
  { key: 'smartMoneyNetFlow', label: 'Smart Money', colorClass: 'bg-sky-400' },
  { key: 'largeWalletBalanceDelta', label: 'Büyük Cüzdan', colorClass: 'bg-violet-400' },
  { key: 'dexDelta', label: 'DEX Δ', colorClass: 'bg-green-500' },
  { key: 'binanceDelta', label: 'Binance Δ', colorClass: 'bg-rose-400' },
];

const SUB_PANEL_OPTIONS: Array<{ key: SubPanelKey; label: string }> = [
  { key: 'activeWallets', label: 'Aktif Cüzdan' },
  { key: 'newWallets', label: 'Yeni Cüzdan' },
  { key: 'largeTxs', label: 'Büyük İşlem' },
  { key: 'liquidity', label: 'Likidite' },
  { key: 'volume', label: 'Hacim' },
  { key: 'anomalies', label: 'Anomali' },
];

export function ChartWorkspace({
  snapshot,
  wsConnected,
  onChangeTimeframe,
  onScanEarlier,
}: ChartWorkspaceProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<WfiCanvasChartEngine | null>(null);

  const [visibility, setVisibility] = useState<ChartSeriesVisibility>({
    price: true,
    whaleNetFlow: true,
    smartMoneyNetFlow: true,
    largeWalletBalanceDelta: false,
    dexDelta: true,
    binanceDelta: true,
  });
  const [subPanels, setSubPanels] = useState<SubPanelKey[]>(() =>
    typeof window !== 'undefined' && window.innerWidth < 768
      ? ['volume', 'anomalies']
      : ['activeWallets', 'volume', 'anomalies'],
  );
  const [normalizedMode, setNormalizedMode] = useState(false);
  const [mobileLayersOpen, setMobileLayersOpen] = useState(false);
  const [tapeTab, setTapeTab] = useState<'dex' | 'transfers' | 'binance'>('dex');
  const [tooltip, setTooltip] = useState<ChartTooltipState>({ visible: false, x: 0, y: 0, point: null });
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1024 : false,
  );

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1023px)');
    const onChange = (e: MediaQueryListEvent) => setIsCompactViewport(e.matches);
    setIsCompactViewport(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const token = snapshot.activeToken;

  useEffect(() => {
    if (!canvasRef.current) {
      return;
    }
    const engine = new WfiCanvasChartEngine(canvasRef.current, {
      tokenSymbol: token?.symbol ?? '—',
      priceSource: token?.priceSource ?? null,
      visibility,
      subPanels,
      normalizedMode,
      onHover: setTooltip,
    });
    engineRef.current = engine;
    engine.setData(snapshot.series);
    return () => {
      engine.destroy();
      engineRef.current = null;
    };
    // Intentionally initialize once per mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    engineRef.current?.setData(snapshot.series);
  }, [snapshot.series]);

  useEffect(() => {
    engineRef.current?.setOptions({
      tokenSymbol: token?.symbol ?? '—',
      priceSource: token?.priceSource ?? null,
      visibility,
      subPanels,
      normalizedMode,
    });
  }, [token?.symbol, token?.priceSource, visibility, subPanels, normalizedMode]);

  function toggleOverlay(key: keyof ChartSeriesVisibility): void {
    setVisibility((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function toggleSubPanel(key: SubPanelKey): void {
    setSubPanels((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  }

  const m = snapshot.latestMetrics;
  const primarySignal = snapshot.signals[0] ?? null;
  const inspectedPoint =
    tooltip.visible && tooltip.point
      ? tooltip.point
      : snapshot.series.length > 0
        ? snapshot.series[snapshot.series.length - 1]
        : null;
  const tooltipLines = inspectedPoint
    ? buildTooltipLines(inspectedPoint, token?.symbol ?? '', normalizedMode)
    : [];
  const activeOverlayCount = Object.values(visibility).filter(Boolean).length;

  // Dynamic mobile canvas height so sub-panels stay crisp and never squish
  const mobileCanvasHeight = Math.max(320, 260 + subPanels.length * 68);

  // Desktop floating tooltip edge-aware positioning
  const wrapWidth = canvasWrapRef.current?.clientWidth ?? 800;
  const desktopTooltipOnRight = tooltip.x < wrapWidth * 0.55;

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto pb-20 md:pb-0 lg:overflow-hidden">
      {/* Compact verified token strip */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-slate-800/80 bg-[#0d121d] px-3.5 py-2 md:px-5 md:py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[13px]">
          <span className="font-semibold text-slate-100">
            {token ? token.symbol : 'Token Seçilmedi'}
          </span>
          {token && (
            <>
              <span className="font-mono-num text-[11px] text-slate-400">
                {token.chainId === 56 ? 'BSC' : 'ETH'} · {shortenAddress(token.address)}
              </span>
              <span className="text-slate-700" aria-hidden="true">|</span>
              <span className="font-mono-num text-[14px] font-semibold text-slate-100">
                {formatPriceHonest(token.priceUsd)}
              </span>
              <span className="hidden text-[11px] text-slate-500 sm:inline">
                {formatCompactSource(token.priceSource)}
              </span>
              <span className="hidden text-slate-700 lg:inline" aria-hidden="true">·</span>
              <span className="hidden text-[12px] text-slate-400 lg:inline">
                Lik: <strong className="font-mono-num font-medium text-slate-200">{formatUsdHonest(token.liquidityUsd)}</strong>
              </span>
              <span className="hidden text-[12px] text-slate-400 lg:inline">
                24s: <strong className="font-mono-num font-medium text-slate-200">{formatUsdHonest(token.volume24hUsd)}</strong>
              </span>
              <span className="hidden text-slate-700 lg:inline" aria-hidden="true">·</span>
              <span className="text-[11px] text-slate-400">
                Binance:{' '}
                <strong className={token.binanceVerified ? 'font-mono-num font-medium text-emerald-400' : 'text-slate-500'}>
                  {token.binanceVerified && token.binanceSymbol ? token.binanceSymbol : 'Yok'}
                </strong>
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2.5 text-[11px] text-slate-400">
          {primarySignal && (
            <span className="font-medium text-sky-300">{primarySignal.state}</span>
          )}
          <span className="hidden font-mono-num sm:inline">
            #{snapshot.ingestion.lastProcessedBlock ?? '—'}
          </span>
          <span className="flex items-center gap-1 whitespace-nowrap">
            <span className={`inline-block h-1.5 w-1.5 rounded-full ${wsConnected ? 'bg-emerald-400' : 'bg-rose-400'}`} />
            {wsConnected ? 'Canlı' : 'Kapalı'}
          </span>
        </div>
      </div>

      {/* Compact flow metrics strip (horizontal swipe on mobile, 7-col grid on desktop) */}
      <div className="flex items-center gap-5 overflow-x-auto border-b border-slate-800/80 bg-[#090d14] px-3.5 py-2 text-[11px] md:px-5 lg:grid lg:grid-cols-7 lg:gap-4 lg:overflow-visible">
        <div className="shrink-0">
          <div className="text-[10px] text-slate-500">Whale Net</div>
          <div className="font-mono-num text-[12px] text-slate-200">{formatSignedNumberHonest(m?.whaleNetFlow, 2)}</div>
        </div>
        <div className="shrink-0">
          <div className="text-[10px] text-slate-500">Smart Money</div>
          <div className="font-mono-num text-[12px] text-slate-200">{formatSignedNumberHonest(m?.smartMoneyNetFlow, 2)}</div>
        </div>
        <div className="shrink-0">
          <div className="text-[10px] text-slate-500">DEX Alım / Satım</div>
          <div className="font-mono-num text-[12px] whitespace-nowrap">
            <span className="text-emerald-400">{formatNumberHonest(m?.dexBuyVolume, 1)}</span>
            <span className="text-slate-600"> / </span>
            <span className="text-rose-400">{formatNumberHonest(m?.dexSellVolume, 1)}</span>
          </div>
        </div>
        <div className="shrink-0">
          <div className="text-[10px] text-slate-500">Binance Alım / Satım</div>
          <div className="font-mono-num text-[12px] whitespace-nowrap">
            <span className="text-emerald-400">{formatNumberHonest(m?.binanceBuyVolume, 1)}</span>
            <span className="text-slate-600"> / </span>
            <span className="text-rose-400">{formatNumberHonest(m?.binanceSellVolume, 1)}</span>
          </div>
        </div>
        <div className="shrink-0">
          <div className="text-[10px] text-slate-500">Borsa Giriş / Çıkış</div>
          <div className="font-mono-num text-[12px] text-slate-200 whitespace-nowrap">
            {formatNumberHonest(m?.exchangeInflow, 1)} / {formatNumberHonest(m?.exchangeOutflow, 1)}
          </div>
        </div>
        <div className="shrink-0">
          <div className="text-[10px] text-slate-500">Aktif / Yeni Cüzdan</div>
          <div className="font-mono-num text-[12px] text-slate-200 whitespace-nowrap">
            {m?.activeWalletCount ?? 'Veri yok'} / {formatNumberHonest(m?.newWalletInflow, 1)}
          </div>
        </div>
        <div className="shrink-0">
          <div className="text-[10px] text-slate-500">Güncelleme</div>
          <div className="font-mono-num text-[12px] text-slate-300">{formatShortTime(snapshot.updatedAt)}</div>
        </div>
      </div>

      {/* Main split: Chart + Live separated Event Tape */}
      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="flex min-w-0 flex-1 flex-col border-b border-slate-800/80 lg:min-h-0 lg:border-r lg:border-b-0">
          {/* Primary Chart Toolbar: Timeframes + Zoom/Actions (clean single row, no clipping) */}
          <div className="flex items-center justify-between gap-2 border-b border-slate-800/70 bg-[#0d121d] px-2.5 py-1.5 md:px-4">
            <div className="flex items-center gap-0.5 overflow-x-auto">
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf.key}
                  type="button"
                  onClick={() => onChangeTimeframe(tf.key)}
                  className={`min-h-[32px] cursor-pointer rounded px-2 py-1 text-[12px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                    snapshot.timeframe === tf.key
                      ? 'bg-sky-500/20 text-sky-300'
                      : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                  }`}
                >
                  {tf.label}
                </button>
              ))}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <button
                type="button"
                onClick={() => setNormalizedMode((v) => !v)}
                className={`min-h-[32px] cursor-pointer rounded px-2 py-1 text-[11px] font-medium whitespace-nowrap ${
                  normalizedMode ? 'bg-amber-500/20 text-amber-300' : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                }`}
                title="Ham değerler / Z-Score normalize değerler"
              >
                {normalizedMode ? 'Z-Score' : 'Ham'}
              </button>
              <button
                type="button"
                onClick={() => engineRef.current?.zoomIn()}
                className="flex min-h-[32px] min-w-[32px] cursor-pointer items-center justify-center rounded text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                aria-label="Yakınlaştır"
              >
                <ZoomIn className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => engineRef.current?.zoomOut()}
                className="flex min-h-[32px] min-w-[32px] cursor-pointer items-center justify-center rounded text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                aria-label="Uzaklaştır"
              >
                <ZoomOut className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => engineRef.current?.resetView()}
                className="flex min-h-[32px] min-w-[32px] cursor-pointer items-center justify-center rounded text-slate-400 hover:bg-slate-800 hover:text-slate-200"
                aria-label="Görünümü sıfırla"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={onScanEarlier}
                disabled={snapshot.ingestion.isScanning}
                className="flex min-h-[32px] cursor-pointer items-center gap-1 rounded px-2 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap"
                title="Daha eski blokları tara"
              >
                <History className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Eski Blok</span>
              </button>
            </div>
          </div>

          {/* Mobile collapsible Katmanlar & Paneller trigger */}
          <div className="border-b border-slate-800/60 bg-[#090d14] px-3 py-1.5 md:hidden">
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setMobileLayersOpen((v) => !v)}
                className="flex min-h-[30px] cursor-pointer items-center gap-1.5 rounded bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-300"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-sky-400" />
                <span>Katmanlar ({activeOverlayCount}) · Paneller ({subPanels.length})</span>
                {mobileLayersOpen ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
              <span className="truncate text-[10px] text-slate-500">
                {formatCompactSource(token?.priceSource)}
              </span>
            </div>

            {mobileLayersOpen && (
              <div className="mt-2.5 space-y-2.5 border-t border-slate-800/70 pt-2.5">
                <div>
                  <div className="mb-1.5 text-[10px] font-medium text-slate-500">Ana Grafik Serileri</div>
                  <div className="flex flex-wrap gap-1.5">
                    {OVERLAY_TOGGLES.map((ov) => (
                      <button
                        key={ov.key}
                        type="button"
                        onClick={() => toggleOverlay(ov.key)}
                        className={`flex min-h-[34px] cursor-pointer items-center gap-1.5 rounded-md border px-2.5 text-[11px] transition-colors ${
                          visibility[ov.key]
                            ? 'border-slate-600 bg-slate-800 text-slate-100'
                            : 'border-slate-800 bg-slate-950 text-slate-500'
                        }`}
                      >
                        <span className={`h-2 w-2 rounded-full ${visibility[ov.key] ? ov.colorClass : 'bg-slate-700'}`} />
                        {ov.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="mb-1.5 text-[10px] font-medium text-slate-500">Alt Paneller</div>
                  <div className="flex flex-wrap gap-1.5">
                    {SUB_PANEL_OPTIONS.map((sp) => (
                      <button
                        key={sp.key}
                        type="button"
                        onClick={() => toggleSubPanel(sp.key)}
                        className={`min-h-[34px] cursor-pointer rounded-md border px-2.5 text-[11px] transition-colors ${
                          subPanels.includes(sp.key)
                            ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                            : 'border-slate-800 bg-slate-950 text-slate-500'
                        }`}
                      >
                        {sp.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Desktop inline overlays + sub-panels bar */}
          <div className="hidden items-center justify-between gap-3 border-b border-slate-800/60 bg-[#090d14] px-4 py-1.5 text-[11px] md:flex">
            <div className="flex flex-wrap items-center gap-1">
              {OVERLAY_TOGGLES.map((ov) => (
                <button
                  key={ov.key}
                  type="button"
                  onClick={() => toggleOverlay(ov.key)}
                  className={`flex cursor-pointer items-center gap-1.5 rounded px-2 py-0.5 whitespace-nowrap transition-colors ${
                    visibility[ov.key] ? 'bg-slate-800/90 text-slate-100' : 'text-slate-500 hover:text-slate-300'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${visibility[ov.key] ? ov.colorClass : 'bg-slate-700'}`} />
                  {ov.label}
                </button>
              ))}
              <span className="mx-1.5 h-3.5 w-px bg-slate-800" />
              {SUB_PANEL_OPTIONS.map((sp) => (
                <button
                  key={sp.key}
                  type="button"
                  onClick={() => toggleSubPanel(sp.key)}
                  className={`cursor-pointer rounded px-1.5 py-0.5 whitespace-nowrap ${
                    subPanels.includes(sp.key) ? 'bg-sky-500/15 text-sky-300' : 'text-slate-500 hover:text-slate-300'
                  }`}
                >
                  {sp.label}
                </button>
              ))}
            </div>
            <span className="shrink-0 truncate text-[10px] text-slate-500">
              {formatCompactSource(token?.priceSource)}
            </span>
          </div>

          {/* TradingView-style inline readout bar (replaces blocking mobile overlay tooltip!) */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 border-b border-slate-800/50 bg-[#090d14] px-3 py-1.5 text-[10px] md:px-4 md:text-[11px]">
            {inspectedPoint ? (
              <>
                <span className="font-mono-num font-medium text-slate-400">
                  {formatShortTime(inspectedPoint.timestamp)}
                </span>
                <span className="font-mono-num text-slate-200">
                  F:{' '}
                  <strong>
                    {inspectedPoint.close !== null ? formatPriceHonest(inspectedPoint.close) : '—'}
                  </strong>
                </span>
                <span className="font-mono-num text-amber-400">
                  W: {inspectedPoint.whaleNetFlow !== null ? formatSignedNumberHonest(inspectedPoint.whaleNetFlow, 1) : '—'}
                </span>
                <span className="font-mono-num text-emerald-400">
                  DEX: {inspectedPoint.dexDelta !== null ? formatSignedNumberHonest(inspectedPoint.dexDelta, 1) : '—'}
                </span>
                <span className="font-mono-num text-rose-400">
                  BN: {inspectedPoint.binanceDelta !== null ? formatSignedNumberHonest(inspectedPoint.binanceDelta, 1) : '—'}
                </span>
                <span className="font-mono-num text-slate-400">
                  Cüz: {inspectedPoint.activeWalletCount ?? '—'}
                </span>
              </>
            ) : (
              <span className="text-slate-500">Mum seçmek için grafiğe dokunun veya kaydırın</span>
            )}
          </div>

          {/* Canvas viewport (never blocked on mobile!) */}
          <div
            ref={canvasWrapRef}
            className="relative w-full overflow-hidden bg-[#090d14] lg:min-h-[380px] lg:flex-1"
            style={isCompactViewport ? { height: mobileCanvasHeight } : undefined}
          >
            <canvas ref={canvasRef} className="block h-full w-full cursor-crosshair select-none" />

            {/* Desktop-only smart floating tooltip positioned opposite the crosshair */}
            {tooltip.visible && tooltip.point && (
              <div
                className={`pointer-events-none absolute top-3 z-20 hidden w-56 rounded-md border border-slate-700/80 bg-[#0d1320]/95 p-2.5 text-[11px] shadow-xl backdrop-blur-sm md:block ${
                  desktopTooltipOnRight ? 'right-[84px]' : 'left-3'
                }`}
              >
                <div className="font-mono-num mb-1.5 border-b border-slate-800 pb-1 text-slate-300">
                  {formatTimestamp(tooltip.point.timestamp)}
                </div>
                <div className="space-y-1">
                  {tooltipLines.map((line) => (
                    <div key={line.label} className="flex items-center justify-between gap-2">
                      <span className="text-slate-400">{line.label}</span>
                      <span className="font-mono-num text-right text-slate-100">{line.value}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Subtle mobile gesture hint + scan status */}
          <div className="flex items-center justify-between gap-2 border-t border-slate-800/60 bg-[#0b0f17] px-3 py-1.5 text-[10px] text-slate-500 md:px-4">
            <span className="truncate">{snapshot.ingestion.scanStatus}</span>
            <span className="shrink-0 md:hidden">Kaydır / kıstır / dokun</span>
          </div>
        </div>

        {/* Right live event tape (strictly separates DEX Swap / Transfer / Binance Spot) */}
        <aside className="flex min-h-[260px] w-full shrink-0 flex-col bg-[#0d121d] lg:min-h-0 lg:w-[340px]">
          <div className="flex items-center justify-between border-b border-slate-800/80 px-3 py-2">
            <div className="flex items-center gap-1 overflow-x-auto">
              <button
                type="button"
                onClick={() => setTapeTab('dex')}
                className={`cursor-pointer rounded px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shrink-0 ${
                  tapeTab === 'dex' ? 'bg-slate-800 text-sky-400' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                DEX Swap ({snapshot.recentSwaps.length})
              </button>
              <button
                type="button"
                onClick={() => setTapeTab('transfers')}
                className={`cursor-pointer rounded px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shrink-0 ${
                  tapeTab === 'transfers' ? 'bg-slate-800 text-sky-400' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Transfer ({snapshot.recentTransfers.length})
              </button>
              <button
                type="button"
                onClick={() => setTapeTab('binance')}
                className={`cursor-pointer rounded px-2.5 py-1 text-[12px] font-medium whitespace-nowrap shrink-0 ${
                  tapeTab === 'binance' ? 'bg-slate-800 text-sky-400' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Binance ({snapshot.recentBinanceTrades.length})
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
            {tapeTab === 'dex' && (
              <div className="space-y-1">
                {snapshot.recentSwaps.length === 0 ? (
                  <p className="py-8 text-center text-[12px] text-slate-500">
                    Bu blok aralığında çözümlenmiş DEX swap bulunamadı.
                  </p>
                ) : (
                  snapshot.recentSwaps.map((s) => (
                    <div
                      key={`${s.txHash}-${s.logIndex}`}
                      className="flex items-center justify-between border-b border-slate-800/50 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className={s.side === 'BUY' ? 'font-medium text-emerald-400' : s.side === 'SELL' ? 'font-medium text-rose-400' : 'text-amber-400'}>
                            {s.side}
                          </span>
                          <span className="font-mono-num text-slate-200">
                            {formatNumberHonest(s.tokenAmount, 2)} {token?.symbol}
                          </span>
                        </div>
                        <div className="font-mono-num mt-0.5 truncate text-[10px] text-slate-500">
                          {shortenAddress(s.walletAddress)} · #{s.blockNumber}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-0.5">
                        <span className="font-mono-num text-slate-300">{formatUsdHonest(s.usdValue)}</span>
                        <a
                          href={getExplorerTxUrl(s.chainId, s.txHash)}
                          target="_blank"
                          rel="noreferrer"
                          className="flex items-center gap-0.5 text-[10px] text-sky-400 hover:underline"
                        >
                          {formatShortTime(s.timestamp)}
                          <ExternalLink className="h-2.5 w-2.5" />
                        </a>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}

            {tapeTab === 'transfers' && (
              <div className="space-y-1">
                <p className="mb-2 text-[11px] text-slate-500">
                  Transferler otomatik olarak alım veya satım kabul edilmez.
                </p>
                {snapshot.recentTransfers.length === 0 ? (
                  <p className="py-6 text-center text-[12px] text-slate-500">Swap dışı transfer bulunamadı.</p>
                ) : (
                  snapshot.recentTransfers.map((t) => (
                    <div
                      key={`${t.txHash}-${t.logIndex}`}
                      className="flex items-center justify-between border-b border-slate-800/50 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0">
                        <div className="font-mono-num text-slate-200">
                          {formatNumberHonest(t.amount, 2)} {token?.symbol}
                        </div>
                        <div className="font-mono-num mt-0.5 truncate text-[10px] text-slate-500">
                          {shortenAddress(t.fromAddress)} → {shortenAddress(t.toAddress)}
                        </div>
                      </div>
                      <a
                        href={getExplorerTxUrl(t.chainId, t.txHash)}
                        target="_blank"
                        rel="noreferrer"
                        className="flex shrink-0 items-center gap-1 font-mono-num text-[10px] text-sky-400 hover:underline"
                      >
                        {formatShortTime(t.timestamp)}
                        <ExternalLink className="h-2.5 w-2.5" />
                      </a>
                    </div>
                  ))
                )}
              </div>
            )}

            {tapeTab === 'binance' && (
              <div className="space-y-1">
                <p className="mb-2 text-[11px] text-slate-500">
                  Binance Spot kamu aggTrade akışı — cüzdan kimliği içermez.
                </p>
                {snapshot.recentBinanceTrades.length === 0 ? (
                  <p className="py-6 text-center text-[12px] text-slate-500">
                    {token?.binanceVerified ? 'Binance işlemi bekleniyor...' : 'Doğrulanmış Binance Spot çifti bağlı değil.'}
                  </p>
                ) : (
                  snapshot.recentBinanceTrades.map((bt) => (
                    <div
                      key={bt.aggTradeId}
                      className="flex items-center justify-between border-b border-slate-800/50 py-1.5 text-[11px]"
                    >
                      <div className="flex items-center gap-2">
                        <span className={bt.aggressorSide === 'BUY' ? 'font-medium text-emerald-400' : 'font-medium text-rose-400'}>
                          {bt.aggressorSide === 'BUY' ? 'ALIM' : 'SATIM'}
                        </span>
                        <span className="font-mono-num text-slate-200">{bt.price}</span>
                      </div>
                      <div className="font-mono-num text-right text-slate-300">
                        {formatNumberHonest(bt.quantity, 3)}
                        <span className="ml-2 text-[10px] text-slate-500">{formatShortTime(bt.timestamp)}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
