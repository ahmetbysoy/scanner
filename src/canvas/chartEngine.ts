import type { IndicatorPoint } from '../types/wfi.ts';
import {
  formatNumberHonest,
  formatPriceHonest,
  formatSignedNumberHonest,
  formatUsdHonest,
  MISSING_LABEL,
} from '../utils/format.ts';

export interface ChartSeriesVisibility {
  price: boolean;
  whaleNetFlow: boolean;
  smartMoneyNetFlow: boolean;
  largeWalletBalanceDelta: boolean;
  dexDelta: boolean;
  binanceDelta: boolean;
}

export type SubPanelKey =
  | 'activeWallets'
  | 'newWallets'
  | 'largeTxs'
  | 'liquidity'
  | 'volume'
  | 'anomalies';

export interface ChartTooltipState {
  visible: boolean;
  x: number;
  y: number;
  point: IndicatorPoint | null;
}

export interface WfiChartOptions {
  tokenSymbol: string;
  priceSource: string | null;
  visibility: ChartSeriesVisibility;
  subPanels: SubPanelKey[];
  normalizedMode: boolean;
  onHover: (tooltip: ChartTooltipState) => void;
}

interface PanelRect {
  key: string;
  title: string;
  top: number;
  height: number;
}

function snap(v: number): number {
  return Math.floor(v) + 0.5;
}

export function formatCompactSource(src: string | null | undefined): string {
  if (!src) return '—';
  const lower = src.toLowerCase();
  if (lower.includes('geckoterminal')) return 'GeckoTerminal';
  if (lower.includes('dex screener')) return 'DEX Screener';
  if (lower.includes('binance')) {
    const symMatch = src.match(/\b([A-Z0-9]{2,14}USDT)\b/);
    return symMatch ? `Binance ${symMatch[1]}` : 'Binance Spot';
  }
  return src.length > 22 ? `${src.slice(0, 20)}…` : src;
}

export class WfiCanvasChartEngine {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private resizeObserver: ResizeObserver;
  private series: IndicatorPoint[] = [];
  private options: WfiChartOptions;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private viewCount = 60;
  private panOffset = 0; // bars back from end
  private hoverIndex: number | null = null;
  private hoverX = 0;
  private hoverY = 0;

  private isDragging = false;
  private dragStartX = 0;
  private dragStartOffset = 0;

  // Touch state for smooth mobile pan, tap-inspect, and pinch zoom
  private touchActive = false;
  private touchMode: 'undecided' | 'pan' | 'scroll' | 'pinch' = 'undecided';
  private touchStartX = 0;
  private touchStartY = 0;
  private touchStartOffset = 0;
  private pinchStartDist = 0;
  private pinchStartViewCount = 60;

  private dirty = true;
  private rafId: number | null = null;
  private destroyed = false;

  private readonly padTop = 6;
  private readonly padBottom = 24;

  constructor(canvas: HTMLCanvasElement, options: WfiChartOptions) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Canvas 2D context oluşturulamadı.');
    }
    this.ctx = context;
    this.options = options;

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(canvas.parentElement ?? canvas);
    this.bindEvents();
    this.handleResize();
    this.scheduleRender();
  }

  private get padLeft(): number {
    return this.width < 480 ? 8 : 12;
  }

  private get padRight(): number {
    return this.width < 480 ? 64 : 76;
  }

  public setData(series: IndicatorPoint[]): void {
    const prevLen = this.series.length;
    this.series = series;
    if (prevLen === 0 && series.length > 0 && this.width < 480) {
      // Show ~38 candles by default on narrow phones so wicks/bodies read crisply
      this.viewCount = Math.min(38, Math.max(18, series.length));
    }
    this.clampPan();
    this.markDirty();
  }

  public setOptions(options: Partial<WfiChartOptions>): void {
    this.options = { ...this.options, ...options };
    this.markDirty();
  }

  public zoomIn(): void {
    this.viewCount = Math.max(16, Math.floor(this.viewCount * 0.78));
    this.clampPan();
    this.markDirty();
  }

  public zoomOut(): void {
    this.viewCount = Math.min(Math.max(this.series.length, 24), Math.ceil(this.viewCount * 1.28));
    this.clampPan();
    this.markDirty();
  }

  public resetView(): void {
    const defaultCount = this.width < 480 ? 38 : 68;
    this.viewCount = Math.min(defaultCount, Math.max(20, this.series.length || defaultCount));
    this.panOffset = 0;
    this.hoverIndex = null;
    this.options.onHover({ visible: false, x: 0, y: 0, point: null });
    this.markDirty();
  }

  public clearHover(): void {
    if (this.hoverIndex !== null) {
      this.hoverIndex = null;
      this.options.onHover({ visible: false, x: 0, y: 0, point: null });
      this.markDirty();
    }
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
    }
    this.resizeObserver.disconnect();
    this.unbindEvents();
  }

  private markDirty(): void {
    this.dirty = true;
    this.scheduleRender();
  }

  private scheduleRender(): void {
    if (this.destroyed || this.rafId !== null) {
      return;
    }
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.dirty) {
        this.dirty = false;
        this.render();
      }
    });
  }

  private handleResize(): void {
    const parent = this.canvas.parentElement;
    if (!parent) {
      return;
    }
    const rect = parent.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(240, Math.floor(rect.width));
    this.height = Math.max(260, Math.floor(rect.height));
    this.canvas.width = Math.floor(this.width * this.dpr);
    this.canvas.height = Math.floor(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    this.markDirty();
  }

  private clampPan(): void {
    const maxOffset = Math.max(0, this.series.length - Math.min(this.viewCount, this.series.length));
    this.panOffset = Math.max(0, Math.min(maxOffset, Math.round(this.panOffset)));
  }

  private getVisibleSlice(): { start: number; end: number; data: IndicatorPoint[] } {
    const total = this.series.length;
    if (total === 0) {
      return { start: 0, end: 0, data: [] };
    }
    const count = Math.min(this.viewCount, total);
    const end = Math.max(count, total - this.panOffset);
    const start = Math.max(0, end - count);
    return { start, end, data: this.series.slice(start, end) };
  }

  private updateHoverFromPoint(x: number, y: number): void {
    const plotLeft = this.padLeft;
    const plotW = this.width - this.padLeft - this.padRight;
    this.hoverX = x;
    this.hoverY = y;
    const { data } = this.getVisibleSlice();
    if (data.length > 0 && plotW > 0 && x >= plotLeft && x <= plotLeft + plotW) {
      const ratio = (x - plotLeft) / plotW;
      const idx = Math.max(0, Math.min(data.length - 1, Math.floor(ratio * data.length)));
      this.hoverIndex = idx;
      this.options.onHover({
        visible: true,
        x,
        y,
        point: data[idx],
      });
    } else {
      this.hoverIndex = null;
      this.options.onHover({ visible: false, x: 0, y: 0, point: null });
    }
    this.markDirty();
  }

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    if (e.deltaY < 0) {
      this.zoomIn();
    } else {
      this.zoomOut();
    }
  };

  private onMouseDown = (e: MouseEvent): void => {
    this.isDragging = true;
    this.dragStartX = e.clientX;
    this.dragStartOffset = this.panOffset;
    this.canvas.style.cursor = 'grabbing';
  };

  private onMouseMove = (e: MouseEvent): void => {
    const rect = this.canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const plotW = this.width - this.padLeft - this.padRight;

    if (this.isDragging && plotW > 0) {
      const dx = e.clientX - this.dragStartX;
      const barWidth = plotW / Math.max(1, Math.min(this.viewCount, this.series.length));
      this.panOffset = this.dragStartOffset + Math.round(dx / Math.max(4, barWidth));
      this.clampPan();
      this.markDirty();
      return;
    }

    if (y < 0 || y > this.height || x < 0 || x > this.width) {
      if (this.hoverIndex !== null) {
        this.clearHover();
      }
      return;
    }
    this.updateHoverFromPoint(x, y);
  };

  private onMouseUp = (): void => {
    this.isDragging = false;
    this.canvas.style.cursor = 'crosshair';
  };

  private onMouseLeave = (): void => {
    this.isDragging = false;
    this.canvas.style.cursor = 'crosshair';
    this.clearHover();
  };

  private getTouchDistance(t1: Touch, t2: Touch): number {
    const dx = t1.clientX - t2.clientX;
    const dy = t1.clientY - t2.clientY;
    return Math.hypot(dx, dy);
  }

  private onTouchStart = (e: TouchEvent): void => {
    if (e.touches.length === 2) {
      this.touchActive = true;
      this.touchMode = 'pinch';
      this.pinchStartDist = this.getTouchDistance(e.touches[0], e.touches[1]);
      this.pinchStartViewCount = this.viewCount;
      return;
    }
    if (e.touches.length === 1) {
      this.touchActive = true;
      this.touchMode = 'undecided';
      this.touchStartX = e.touches[0].clientX;
      this.touchStartY = e.touches[0].clientY;
      this.touchStartOffset = this.panOffset;
    }
  };

  private onTouchMove = (e: TouchEvent): void => {
    if (!this.touchActive) return;

    if (this.touchMode === 'pinch' && e.touches.length === 2) {
      e.preventDefault();
      const dist = this.getTouchDistance(e.touches[0], e.touches[1]);
      if (this.pinchStartDist > 0 && dist > 0) {
        const scale = this.pinchStartDist / dist;
        this.viewCount = Math.max(
          16,
          Math.min(Math.max(this.series.length, 24), Math.round(this.pinchStartViewCount * scale)),
        );
        this.clampPan();
        this.markDirty();
      }
      return;
    }

    if (e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - this.touchStartX;
    const dy = e.touches[0].clientY - this.touchStartY;

    if (this.touchMode === 'undecided') {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.15) {
        this.touchMode = 'pan';
      } else {
        this.touchMode = 'scroll';
      }
    }

    if (this.touchMode === 'pan') {
      e.preventDefault();
      const plotW = this.width - this.padLeft - this.padRight;
      if (plotW > 0) {
        const barWidth = plotW / Math.max(1, Math.min(this.viewCount, this.series.length));
        this.panOffset = this.touchStartOffset + Math.round(dx / Math.max(4, barWidth));
        this.clampPan();
      }
      const rect = this.canvas.getBoundingClientRect();
      this.updateHoverFromPoint(e.touches[0].clientX - rect.left, e.touches[0].clientY - rect.top);
    }
  };

  private onTouchEnd = (e: TouchEvent): void => {
    if (!this.touchActive) return;
    if (this.touchMode === 'undecided' && e.changedTouches.length === 1) {
      // Single tap inspects a candle without blocking vertical scroll
      const rect = this.canvas.getBoundingClientRect();
      const x = e.changedTouches[0].clientX - rect.left;
      const y = e.changedTouches[0].clientY - rect.top;
      this.updateHoverFromPoint(x, y);
    }
    if (e.touches.length === 0) {
      this.touchActive = false;
      this.touchMode = 'undecided';
    }
  };

  private bindEvents(): void {
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('mousedown', this.onMouseDown);
    window.addEventListener('mousemove', this.onMouseMove);
    window.addEventListener('mouseup', this.onMouseUp);
    this.canvas.addEventListener('mouseleave', this.onMouseLeave);
    this.canvas.addEventListener('touchstart', this.onTouchStart, { passive: true });
    this.canvas.addEventListener('touchmove', this.onTouchMove, { passive: false });
    this.canvas.addEventListener('touchend', this.onTouchEnd, { passive: true });
    this.canvas.addEventListener('touchcancel', this.onTouchEnd, { passive: true });
  }

  private unbindEvents(): void {
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('mousedown', this.onMouseDown);
    window.removeEventListener('mousemove', this.onMouseMove);
    window.removeEventListener('mouseup', this.onMouseUp);
    this.canvas.removeEventListener('mouseleave', this.onMouseLeave);
    this.canvas.removeEventListener('touchstart', this.onTouchStart);
    this.canvas.removeEventListener('touchmove', this.onTouchMove);
    this.canvas.removeEventListener('touchend', this.onTouchEnd);
    this.canvas.removeEventListener('touchcancel', this.onTouchEnd);
  }

  private computePanels(): PanelRect[] {
    const usableH = this.height - this.padTop - this.padBottom;
    const activeSubs = this.options.subPanels;
    if (activeSubs.length === 0) {
      return [{ key: 'main', title: `Fiyat & Akış`, top: this.padTop, height: usableH }];
    }

    const minSubH = this.width < 480 ? 58 : 64;
    const maxSubTotal = Math.floor(usableH * 0.46);
    const desiredSubTotal = Math.min(maxSubTotal, activeSubs.length * Math.max(minSubH, Math.floor(usableH * 0.16)));
    const singleSubH = Math.max(44, Math.floor(desiredSubTotal / activeSubs.length));
    const mainH = Math.max(120, usableH - singleSubH * activeSubs.length);

    const panels: PanelRect[] = [
      { key: 'main', title: `Fiyat & Akış`, top: this.padTop, height: mainH },
    ];
    let curTop = this.padTop + mainH;
    const titleMap: Record<SubPanelKey, string> = {
      activeWallets: 'Aktif Cüzdan',
      newWallets: 'Yeni Cüzdan',
      largeTxs: 'Büyük İşlem',
      liquidity: 'Likidite (USD)',
      volume: 'Hacim (DEX + CEX)',
      anomalies: 'Anomali',
    };
    for (const sub of activeSubs) {
      panels.push({ key: sub, title: titleMap[sub], top: curTop, height: singleSubH });
      curTop += singleSubH;
    }
    return panels;
  }

  private getPriceBounds(data: IndicatorPoint[]): { minP: number; maxP: number } | null {
    const prices: number[] = [];
    for (const p of data) {
      if (p.low !== null && Number.isFinite(p.low)) prices.push(p.low);
      if (p.high !== null && Number.isFinite(p.high)) prices.push(p.high);
      if (p.close !== null && Number.isFinite(p.close)) prices.push(p.close);
    }
    if (prices.length === 0) return null;
    let minP = Math.min(...prices);
    let maxP = Math.max(...prices);
    if (minP === maxP) {
      const delta = minP === 0 ? 1 : Math.abs(minP) * 0.01;
      minP -= delta;
      maxP += delta;
    } else {
      const pad = (maxP - minP) * 0.1;
      minP -= pad;
      maxP += pad;
    }
    return { minP, maxP };
  }

  private render(): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // Deep slate terminal surface
    ctx.fillStyle = '#090d14';
    ctx.fillRect(0, 0, this.width, this.height);

    const plotLeft = this.padLeft;
    const plotRight = this.width - this.padRight;
    const plotW = plotRight - plotLeft;

    const { data } = this.getVisibleSlice();
    if (data.length === 0) {
      ctx.fillStyle = '#64748b';
      ctx.font = '13px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Henüz gerçek zaman serisi verisi yüklenmedi.', this.width / 2, this.height / 2);
      return;
    }

    const panels = this.computePanels();
    const stepX = plotW / data.length;
    const timeStride = this.computeTimeStride(data.length, plotW);

    // Faint vertical gridlines aligned with X-axis ticks
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.055)';
    ctx.lineWidth = 1;
    for (let i = 0; i < data.length; i += timeStride) {
      const gx = snap(plotLeft + (i + 0.5) * stepX);
      ctx.beginPath();
      ctx.moveTo(gx, this.padTop);
      ctx.lineTo(gx, this.height - this.padBottom);
      ctx.stroke();
    }

    let priceToY: ((v: number) => number) | null = null;
    let yToPrice: ((y: number) => number) | null = null;
    let mainPriceTop = 0;
    let mainPriceBottom = 0;

    // Render each panel
    for (const panel of panels) {
      // Bottom panel separator
      const divY = snap(panel.top + panel.height);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, divY);
      ctx.lineTo(this.width, divY);
      ctx.stroke();

      // Panel label (clean left-only, never colliding)
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 10px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText(panel.title, plotLeft + 4, panel.top + 13);

      if (panel.key === 'main') {
        const mapped = this.drawMainPanel(ctx, panel, data, plotLeft, plotW, stepX);
        if (mapped) {
          priceToY = mapped.toY;
          yToPrice = mapped.fromY;
          mainPriceTop = mapped.top;
          mainPriceBottom = mapped.bottom;
        }
      } else {
        this.drawSubPanel(ctx, panel, data, plotLeft, plotW, stepX);
      }
    }

    // Right price/axis separator
    const sepX = snap(plotRight);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(sepX, this.padTop);
    ctx.lineTo(sepX, this.height - this.padBottom);
    ctx.stroke();

    // Time axis
    this.drawTimeAxis(ctx, data, plotLeft, stepX, timeStride);

    // Crosshair + crisp axis pills
    if (this.hoverIndex !== null && this.hoverIndex >= 0 && this.hoverIndex < data.length) {
      const cx = snap(plotLeft + (this.hoverIndex + 0.5) * stepX);
      ctx.save();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.5)';
      ctx.setLineDash([3, 3]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, this.padTop);
      ctx.lineTo(cx, this.height - this.padBottom);
      ctx.stroke();
      if (this.hoverY >= this.padTop && this.hoverY <= this.height - this.padBottom) {
        const cy = snap(this.hoverY);
        ctx.beginPath();
        ctx.moveTo(plotLeft, cy);
        ctx.lineTo(plotRight, cy);
        ctx.stroke();
      }
      ctx.restore();

      // Highlighted Y-axis cursor price pill
      if (yToPrice && priceToY && this.hoverY >= mainPriceTop && this.hoverY <= mainPriceBottom) {
        const hoverPrice = yToPrice(this.hoverY);
        this.drawAxisPill(ctx, plotRight + 2, this.hoverY, this.padRight - 4, this.formatAxisPrice(hoverPrice), '#1e293b', '#e2e8f0');
      }

      // Highlighted X-axis time pill
      const pt = data[this.hoverIndex];
      const d = new Date(pt.timestamp);
      const timeLabel = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const pillW = 46;
      const pillX = Math.max(2, Math.min(plotRight - pillW, cx - pillW / 2));
      ctx.fillStyle = '#1e293b';
      this.roundRect(ctx, pillX, this.height - this.padBottom + 3, pillW, 17, 3);
      ctx.fill();
      ctx.fillStyle = '#f8fafc';
      ctx.font = '600 10px "JetBrains Mono", monospace';
      ctx.textAlign = 'center';
      ctx.fillText(timeLabel, pillX + pillW / 2, this.height - this.padBottom + 15);
    }
  }

  private drawMainPanel(
    ctx: CanvasRenderingContext2D,
    panel: PanelRect,
    data: IndicatorPoint[],
    plotLeft: number,
    plotW: number,
    stepX: number,
  ): { toY: (v: number) => number; fromY: (y: number) => number; top: number; bottom: number } | null {
    const contentTop = panel.top + 18;
    const contentH = Math.max(60, panel.height - 24);

    // Check which flow overlays have actual data
    const overlays = this.getActiveOverlays();
    const overlayValues: number[] = [];
    for (const ov of overlays) {
      if (!this.options.visibility[ov.key]) continue;
      for (const p of data) {
        const v = ov.getter(p);
        if (v !== null && Number.isFinite(v)) overlayValues.push(v);
      }
    }
    const hasFlowBand = overlayValues.length > 0;
    const bounds = this.options.visibility.price ? this.getPriceBounds(data) : null;

    // Split main panel cleanly: price zone on top, flow oscillator band below (NEVER overlapping candles!)
    let priceTop = contentTop;
    let priceH = contentH;
    let flowTop = 0;
    let flowH = 0;

    if (bounds && hasFlowBand) {
      flowH = Math.max(46, Math.floor(contentH * 0.28));
      priceH = Math.max(70, contentH - flowH - 12);
      flowTop = priceTop + priceH + 12;
    } else if (!bounds && hasFlowBand) {
      flowTop = contentTop;
      flowH = contentH;
    }

    let priceMap: { toY: (v: number) => number; fromY: (y: number) => number; top: number; bottom: number } | null = null;

    // 1. Price Zone (Candlesticks + grid + last price pill)
    if (bounds) {
      const { minP, maxP } = bounds;
      const toY = (v: number) => priceTop + priceH - ((v - minP) / (maxP - minP)) * priceH;
      const fromY = (y: number) => minP + ((priceTop + priceH - y) / priceH) * (maxP - minP);
      priceMap = { toY, fromY, top: priceTop, bottom: priceTop + priceH };

      // Subtle horizontal price grid & axis labels
      const gridSteps = priceH < 120 ? 3 : 4;
      ctx.font = '10px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      for (let g = 0; g <= gridSteps; g++) {
        const val = minP + ((maxP - minP) * g) / gridSteps;
        const y = snap(toY(val));
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.07)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(plotLeft, y);
        ctx.lineTo(plotLeft + plotW, y);
        ctx.stroke();

        ctx.fillStyle = '#64748b';
        ctx.fillText(this.formatAxisPrice(val), plotLeft + plotW + 6, y + 3);
      }

      // Draw crisp candlesticks (with subtle line fallback if only sparse single points exist)
      const bodyW = Math.max(2.5, Math.min(11, stepX * 0.62));
      let candleCount = 0;
      let lastClose: number | null = null;
      let lastUp = true;

      for (let i = 0; i < data.length; i++) {
        const p = data[i];
        if (p.open === null || p.high === null || p.low === null || p.close === null) {
          continue;
        }
        candleCount += 1;
        const cx = snap(plotLeft + (i + 0.5) * stepX);
        const up = p.close >= p.open;
        const color = up ? '#10b981' : '#f43f5e';
        lastClose = p.close;
        lastUp = up;

        ctx.strokeStyle = color;
        ctx.fillStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(cx, toY(p.high));
        ctx.lineTo(cx, toY(p.low));
        ctx.stroke();

        const yOpen = toY(p.open);
        const yClose = toY(p.close);
        const topY = Math.min(yOpen, yClose);
        const h = Math.max(1.5, Math.abs(yClose - yOpen));
        ctx.fillRect(cx - bodyW / 2, topY, bodyW, h);
      }

      // Last price horizontal dashed guide + right-axis pill
      if (candleCount > 0 && lastClose !== null) {
        const ly = snap(toY(lastClose));
        const pillColor = lastUp ? '#059669' : '#e11d48';
        ctx.save();
        ctx.strokeStyle = lastUp ? 'rgba(16, 185, 129, 0.5)' : 'rgba(244, 63, 94, 0.5)';
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(plotLeft, ly);
        ctx.lineTo(plotLeft + plotW, ly);
        ctx.stroke();
        ctx.restore();

        this.drawAxisPill(ctx, plotLeft + plotW + 2, ly, this.padRight - 4, this.formatAxisPrice(lastClose), pillColor, '#f8fafc');
      }
    } else if (this.options.visibility.price) {
      // Price toggled on, but no OHLCV candles available yet
      ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.font = '11px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('OHLCV fiyat mumu bekleniyor', plotLeft + plotW / 2, contentTop + Math.min(48, contentH / 2));
    }

    // 2. Separate Flow Oscillator Band (zero overlap with candlesticks!)
    if (hasFlowBand && flowH > 0) {
      if (bounds) {
        const sepY = snap(flowTop - 6);
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(plotLeft, sepY);
        ctx.lineTo(plotLeft + plotW, sepY);
        ctx.stroke();

        ctx.fillStyle = '#64748b';
        ctx.font = '600 9px "Plus Jakarta Sans", sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(
          this.options.normalizedMode ? 'Akış Δ (Z-Score)' : 'Akış Δ (DEX / Binance / Whale)',
          plotLeft + 4,
          flowTop + 6,
        );
      }

      const drawTop = bounds ? flowTop + 10 : flowTop + 4;
      const drawH = Math.max(24, flowH - (bounds ? 12 : 8));

      // Subtle flow-only gap shading (never muddies price candles)
      ctx.fillStyle = 'rgba(148, 163, 184, 0.05)';
      for (let i = 0; i < data.length; i++) {
        if (!data[i].hasOnChainData && !data[i].hasBinanceData) {
          ctx.fillRect(plotLeft + i * stepX, drawTop, Math.max(1, stepX), drawH);
        }
      }

      const maxAbs = Math.max(...overlayValues.map((v) => Math.abs(v)), 1e-6);
      const midY = snap(drawTop + drawH / 2);
      const amp = drawH * 0.44;
      const toFlowY = (v: number) => midY - (v / maxAbs) * amp;

      // Zero baseline
      ctx.save();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(plotLeft, midY);
      ctx.lineTo(plotLeft + plotW, midY);
      ctx.stroke();
      ctx.restore();

      // Right axis ±max labels for flow band
      ctx.fillStyle = '#64748b';
      ctx.font = '9px "JetBrains Mono", monospace';
      ctx.textAlign = 'left';
      const maxLbl = this.options.normalizedMode
        ? `±${maxAbs.toFixed(1)}σ`
        : formatNumberHonest(maxAbs, 0);
      ctx.fillText(maxLbl, plotLeft + plotW + 6, drawTop + 8);
      ctx.fillText('0', plotLeft + plotW + 6, midY + 3);

      for (const ov of overlays) {
        if (!this.options.visibility[ov.key]) continue;
        if (ov.isHistogram) {
          const barW = Math.max(2, Math.min(7, stepX * 0.3));
          const xOffset = ov.key === 'dexDelta' ? -barW * 0.56 : barW * 0.56;
          ctx.fillStyle = ov.color;
          ctx.globalAlpha = 0.78;
          for (let i = 0; i < data.length; i++) {
            const v = ov.getter(data[i]);
            if (v === null || !Number.isFinite(v)) continue;
            const x = plotLeft + (i + 0.5) * stepX + xOffset;
            const y = toFlowY(v);
            const h = Math.max(1.5, Math.abs(y - midY));
            ctx.fillRect(x - barW / 2, Math.min(y, midY), barW, h);
          }
          ctx.globalAlpha = 1;
        } else {
          ctx.strokeStyle = ov.color;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          let penDown = false;
          for (let i = 0; i < data.length; i++) {
            const v = ov.getter(data[i]);
            if (v === null || !Number.isFinite(v)) {
              penDown = false;
              continue;
            }
            const x = plotLeft + (i + 0.5) * stepX;
            const y = toFlowY(v);
            if (!penDown) {
              ctx.moveTo(x, y);
              penDown = true;
            } else {
              ctx.lineTo(x, y);
            }
          }
          ctx.stroke();

          ctx.fillStyle = ov.color;
          for (let i = 0; i < data.length; i++) {
            const v = ov.getter(data[i]);
            if (v === null || !Number.isFinite(v)) continue;
            const x = plotLeft + (i + 0.5) * stepX;
            const y = toFlowY(v);
            ctx.beginPath();
            ctx.arc(x, y, 2, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    }

    return priceMap;
  }

  private getActiveOverlays(): Array<{
    key: keyof ChartSeriesVisibility;
    color: string;
    getter: (p: IndicatorPoint) => number | null;
    isHistogram?: boolean;
  }> {
    return [
      {
        key: 'whaleNetFlow',
        color: '#f59e0b',
        getter: (p) => (this.options.normalizedMode ? p.normalizedWhaleFlow : p.whaleNetFlow),
      },
      {
        key: 'smartMoneyNetFlow',
        color: '#38bdf8',
        getter: (p) => p.smartMoneyNetFlow,
      },
      {
        key: 'largeWalletBalanceDelta',
        color: '#a78bfa',
        getter: (p) => p.largeWalletBalanceDelta,
      },
      {
        key: 'dexDelta',
        color: '#22c55e',
        getter: (p) => (this.options.normalizedMode ? p.normalizedDexDelta : p.dexDelta),
        isHistogram: true,
      },
      {
        key: 'binanceDelta',
        color: '#fb7185',
        getter: (p) => (this.options.normalizedMode ? p.normalizedBinanceDelta : p.binanceDelta),
        isHistogram: true,
      },
    ];
  }

  private drawSubPanel(
    ctx: CanvasRenderingContext2D,
    panel: PanelRect,
    data: IndicatorPoint[],
    plotLeft: number,
    plotW: number,
    stepX: number,
  ): void {
    const innerTop = panel.top + 18;
    const innerH = Math.max(20, panel.height - 23);
    const barW = Math.max(2, Math.min(12, stepX * 0.58));

    const getVal = (p: IndicatorPoint): number | null => {
      switch (panel.key as SubPanelKey) {
        case 'activeWallets':
          return p.activeWalletCount;
        case 'newWallets':
          return p.newWalletInflow;
        case 'largeTxs':
          return p.largeTxCount;
        case 'liquidity':
          return p.liquidityUsd;
        case 'volume': {
          const dex = (p.dexBuyVolume ?? 0) + (p.dexSellVolume ?? 0);
          const bn = (p.binanceBuyVolume ?? 0) + (p.binanceSellVolume ?? 0);
          return p.hasOnChainData || p.hasBinanceData ? dex + bn : null;
        }
        case 'anomalies':
          return p.anomalyCount;
      }
    };

    const vals = data.map(getVal).filter((v): v is number => v !== null && Number.isFinite(v));
    if (vals.length === 0) {
      ctx.fillStyle = 'rgba(100, 116, 139, 0.7)';
      ctx.font = '10px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Veri yok', plotLeft + plotW / 2, innerTop + innerH / 2 + 3);
      return;
    }

    const maxV = Math.max(...vals, 1e-6);

    if (panel.key === 'volume') {
      // Stacked dual-color volume: DEX (emerald) + Binance Spot (sky-blue)
      for (let i = 0; i < data.length; i++) {
        const p = data[i];
        if (!p.hasOnChainData && !p.hasBinanceData) continue;
        const dex = (p.dexBuyVolume ?? 0) + (p.dexSellVolume ?? 0);
        const bn = (p.binanceBuyVolume ?? 0) + (p.binanceSellVolume ?? 0);
        const total = dex + bn;
        if (total <= 0) continue;

        const cx = plotLeft + (i + 0.5) * stepX;
        const totalH = Math.max(2, (total / maxV) * innerH);
        const dexH = (dex / total) * totalH;
        const bnH = totalH - dexH;

        if (dexH > 0.5) {
          ctx.fillStyle = 'rgba(16, 185, 129, 0.85)';
          ctx.fillRect(cx - barW / 2, innerTop + innerH - dexH, barW, dexH);
        }
        if (bnH > 0.5) {
          ctx.fillStyle = 'rgba(56, 189, 248, 0.75)';
          ctx.fillRect(cx - barW / 2, innerTop + innerH - totalH, barW, bnH);
        }
      }
    } else {
      const colorMap: Record<string, string> = {
        activeWallets: 'rgba(56, 189, 248, 0.82)',
        newWallets: 'rgba(34, 211, 238, 0.82)',
        largeTxs: 'rgba(245, 158, 11, 0.85)',
        liquidity: 'rgba(167, 139, 250, 0.8)',
        anomalies: 'rgba(244, 63, 94, 0.88)',
      };
      ctx.fillStyle = colorMap[panel.key] ?? '#38bdf8';

      for (let i = 0; i < data.length; i++) {
        const v = getVal(data[i]);
        if (v === null || !Number.isFinite(v) || v <= 0) continue;
        const h = Math.max(2, (v / maxV) * innerH);
        const cx = plotLeft + (i + 0.5) * stepX;
        const y = innerTop + innerH - h;
        this.roundRectTop(ctx, cx - barW / 2, y, barW, h, Math.min(2, barW / 2));
        ctx.fill();
      }
    }

    // Right axis max + 0 labels
    ctx.fillStyle = '#64748b';
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    const label = panel.key === 'liquidity' ? formatUsdHonest(maxV) : formatNumberHonest(maxV, 1);
    ctx.fillText(label, plotLeft + plotW + 6, innerTop + 8);
    ctx.fillText('0', plotLeft + plotW + 6, innerTop + innerH);
  }

  private computeTimeStride(len: number, plotW: number): number {
    const maxLabels = Math.max(3, Math.floor(plotW / 66));
    return Math.max(1, Math.ceil(len / maxLabels));
  }

  private drawTimeAxis(
    ctx: CanvasRenderingContext2D,
    data: IndicatorPoint[],
    plotLeft: number,
    stepX: number,
    stride: number,
  ): void {
    const y = this.height - 7;
    ctx.fillStyle = '#64748b';
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    const maxX = this.width - this.padRight - 18;
    for (let i = 0; i < data.length; i += stride) {
      const x = plotLeft + (i + 0.5) * stepX;
      if (x < plotLeft + 18 || x > maxX) continue;
      const d = new Date(data[i].timestamp);
      const lbl = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      ctx.fillText(lbl, x, y);
    }
  }

  private formatAxisPrice(v: number): string {
    if (!Number.isFinite(v)) return '—';
    if (v >= 1000) return v.toFixed(1);
    if (v >= 100) return v.toFixed(2);
    if (v >= 1) return v.toFixed(4);
    if (v >= 0.01) return v.toFixed(5);
    return v.toExponential(2);
  }

  private drawAxisPill(
    ctx: CanvasRenderingContext2D,
    x: number,
    centerY: number,
    w: number,
    text: string,
    bg: string,
    fg: string,
  ): void {
    const h = 16;
    const y = centerY - h / 2;
    ctx.fillStyle = bg;
    this.roundRect(ctx, x, y, w, h, 3);
    ctx.fill();
    ctx.fillStyle = fg;
    ctx.font = '600 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'left';
    ctx.fillText(text, x + 4, y + 11.5);
  }

  private roundRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ): void {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  private roundRectTop(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ): void {
    const rr = Math.min(r, h / 2, w / 2);
    ctx.beginPath();
    ctx.moveTo(x, y + h);
    ctx.lineTo(x, y + rr);
    ctx.quadraticCurveTo(x, y, x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rr);
    ctx.lineTo(x + w, y + h);
    ctx.closePath();
  }
}

export function buildTooltipLines(
  p: IndicatorPoint,
  tokenSymbol: string,
  normalizedMode: boolean,
): Array<{ label: string; value: string; color: string }> {
  return [
    {
      label: 'Fiyat',
      value: p.close !== null ? formatPriceHonest(p.close) : MISSING_LABEL,
      color: '#e2e8f0',
    },
    {
      label: 'Kaynak',
      value: p.close !== null ? formatCompactSource(p.priceSource) : '—',
      color: '#94a3b8',
    },
    {
      label: 'Whale Net',
      value: normalizedMode
        ? p.normalizedWhaleFlow !== null
          ? `${formatSignedNumberHonest(p.normalizedWhaleFlow, 2)} σ`
          : MISSING_LABEL
        : p.whaleNetFlow !== null
          ? `${formatSignedNumberHonest(p.whaleNetFlow, 2)} ${tokenSymbol}`
          : MISSING_LABEL,
      color: '#f59e0b',
    },
    {
      label: 'Smart Money',
      value:
        p.smartMoneyNetFlow !== null
          ? `${formatSignedNumberHonest(p.smartMoneyNetFlow, 2)} ${tokenSymbol}`
          : MISSING_LABEL,
      color: '#38bdf8',
    },
    {
      label: 'DEX Δ',
      value: normalizedMode
        ? p.normalizedDexDelta !== null
          ? `${formatSignedNumberHonest(p.normalizedDexDelta, 2)} σ`
          : MISSING_LABEL
        : p.dexDelta !== null
          ? `${formatSignedNumberHonest(p.dexDelta, 2)} ${tokenSymbol}`
          : MISSING_LABEL,
      color: '#22c55e',
    },
    {
      label: 'Binance Δ',
      value: normalizedMode
        ? p.normalizedBinanceDelta !== null
          ? `${formatSignedNumberHonest(p.normalizedBinanceDelta, 2)} σ`
          : MISSING_LABEL
        : p.binanceDelta !== null
          ? `${formatSignedNumberHonest(p.binanceDelta, 2)} ${tokenSymbol}`
          : MISSING_LABEL,
      color: '#fb7185',
    },
    {
      label: 'Aktif Cüzdan',
      value: p.activeWalletCount !== null ? String(p.activeWalletCount) : MISSING_LABEL,
      color: '#94a3b8',
    },
  ];
}
