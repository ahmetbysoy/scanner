import WebSocket from 'ws';
import type {
  BinanceDepthSnapshot,
  BinanceTickerSnapshot,
  BinanceTradeEvent,
  DataSourceHealth,
  TimeframeKey,
} from '../src/types/wfi.ts';
import type { OhlcvCandle } from './external.ts';

export interface BinanceVerifyResult {
  verified: boolean;
  symbol: string | null;
  baseAsset: string | null;
  quoteAsset: string | null;
  note: string;
}

const MAX_TRADES_BUFFER = 600;

export class BinanceSpotStream {
  private ws: WebSocket | null = null;
  private activeSymbol: string | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;
  private reconnectAttempts = 0;
  private sessionId = 0;

  private trades: BinanceTradeEvent[] = [];
  private ticker: BinanceTickerSnapshot | null = null;
  private depth: BinanceDepthSnapshot | null = null;
  private onTradeCb: ((trade: BinanceTradeEvent) => void) | null = null;
  private onUpdateCb: (() => void) | null = null;

  private readonly wsHealth: DataSourceHealth = {
    sourceKey: 'binance_spot_ws',
    name: 'Binance Spot Public WS',
    kind: 'EXCHANGE_WS',
    status: 'DISCONNECTED',
    endpoint: 'wss://stream.binance.com:9443',
    lastSuccessAt: null,
    lastBlockNumber: null,
    lastTxHash: null,
    latencyMs: null,
    errorCount: 0,
    missingBlockCount: 0,
    rateLimitNote: 'API Key gerektirmez. Kamu stream (@aggTrade, @depth20, @ticker, @kline_1m). Cüzdan kimliği sağlamaz.',
    lastError: null,
    verificationNote: 'Bağlı değil.',
  };

  private readonly restHealth: DataSourceHealth = {
    sourceKey: 'binance_spot_rest',
    name: 'Binance Spot Public REST',
    kind: 'EXCHANGE_REST',
    status: 'DISCONNECTED',
    endpoint: 'https://api.binance.com/api/v3',
    lastSuccessAt: null,
    lastBlockNumber: null,
    lastTxHash: null,
    latencyMs: null,
    errorCount: 0,
    missingBlockCount: 0,
    rateLimitNote: 'Kamu piyasa verisi; IP ağırlık limiti (~6000/dk).',
    lastError: null,
    verificationNote: 'Henüz doğrulanmadı.',
  };

  public getHealthList(): DataSourceHealth[] {
    return [this.wsHealth, this.restHealth];
  }

  public getRecentTrades(limit = 80): BinanceTradeEvent[] {
    return this.trades.slice(0, limit);
  }

  public getAllTrades(): BinanceTradeEvent[] {
    return this.trades;
  }

  public getTicker(): BinanceTickerSnapshot | null {
    return this.ticker;
  }

  public getDepth(): BinanceDepthSnapshot | null {
    return this.depth;
  }

  public setCallbacks(onTrade: (trade: BinanceTradeEvent) => void, onUpdate: () => void): void {
    this.onTradeCb = onTrade;
    this.onUpdateCb = onUpdate;
  }

  public async verifySymbolForToken(
    candidateSymbol: string | null | undefined,
    tokenSymbol: string,
  ): Promise<BinanceVerifyResult> {
    const clean = (candidateSymbol ?? '').trim().toUpperCase();
    if (!clean) {
      return {
        verified: false,
        symbol: null,
        baseAsset: null,
        quoteAsset: null,
        note: 'Binance Spot sembolü belirtilmedi; yalnızca zincir üstü veriler izleniyor.',
      };
    }

    const start = Date.now();
    try {
      const res = await fetch(`https://api.binance.com/api/v3/exchangeInfo?symbol=${encodeURIComponent(clean)}`);
      const latencyMs = Date.now() - start;
      this.restHealth.latencyMs = latencyMs;
      if (!res.ok) {
        this.restHealth.status = 'DEGRADED';
        this.restHealth.lastError = `HTTP ${res.status} (${clean})`;
        return {
          verified: false,
          symbol: null,
          baseAsset: null,
          quoteAsset: null,
          note: `Binance üzerinde "${clean}" işlem çifti doğrulanamadı (HTTP ${res.status}). Bağlanmadı.`,
        };
      }
      const data = (await res.json()) as {
        symbols?: Array<{ symbol: string; status: string; baseAsset: string; quoteAsset: string }>;
      };
      const match = data.symbols?.[0];
      if (!match || match.status !== 'TRADING') {
        return {
          verified: false,
          symbol: null,
          baseAsset: null,
          quoteAsset: null,
          note: `Binance sembolü aktif TRADING durumunda değil (${match?.status ?? 'BULUNAMADI'}).`,
        };
      }

      const normToken = tokenSymbol.toUpperCase().replace(/^W(?=BNB$|ETH$)/, '');
      const baseMatches =
        match.baseAsset.toUpperCase() === tokenSymbol.toUpperCase() ||
        match.baseAsset.toUpperCase() === normToken;

      this.restHealth.status = 'CONNECTED';
      this.restHealth.lastSuccessAt = Date.now();
      this.restHealth.lastError = null;
      this.restHealth.verificationNote = `${match.symbol} doğrulandı (${match.baseAsset}/${match.quoteAsset}).`;

      if (!baseMatches) {
        return {
          verified: false,
          symbol: null,
          baseAsset: match.baseAsset,
          quoteAsset: match.quoteAsset,
          note: `Sembol uyuşmazlığı: Token kontratı "${tokenSymbol}", Binance çifti baz varlığı "${match.baseAsset}". Yanlış eşleştirmeyi önlemek için bağlanmadı.`,
        };
      }

      const wrappedNote =
        tokenSymbol.toUpperCase().startsWith('W') && match.baseAsset.toUpperCase() !== tokenSymbol.toUpperCase()
          ? ` (Wrapped eşleşmesi: ${tokenSymbol} ↔ ${match.baseAsset}; kontrat ve borsa ayrı tutulur.)`
          : '';

      return {
        verified: true,
        symbol: match.symbol,
        baseAsset: match.baseAsset,
        quoteAsset: match.quoteAsset,
        note: `Binance Spot ${match.symbol} doğrulandı${wrappedNote}. Kullanıcı cüzdan kimliği içermez.`,
      };
    } catch (err) {
      this.restHealth.errorCount += 1;
      this.restHealth.status = 'DISCONNECTED';
      this.restHealth.lastError = err instanceof Error ? err.message : String(err);
      return {
        verified: false,
        symbol: null,
        baseAsset: null,
        quoteAsset: null,
        note: `Binance REST doğrulama hatası: ${this.restHealth.lastError}`,
      };
    }
  }

  public async fetchRecentAggTradesRest(symbol: string, limit = 150): Promise<BinanceTradeEvent[]> {
    try {
      const start = Date.now();
      const res = await fetch(
        `https://api.binance.com/api/v3/aggTrades?symbol=${encodeURIComponent(symbol)}&limit=${limit}`,
      );
      this.restHealth.latencyMs = Date.now() - start;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const rows = (await res.json()) as Array<{
        a: number;
        p: string;
        q: string;
        T: number;
        m: boolean;
      }>;
      this.restHealth.status = 'CONNECTED';
      this.restHealth.lastSuccessAt = Date.now();
      this.restHealth.lastError = null;
      return rows
        .map((r): BinanceTradeEvent => {
          const price = Number(r.p);
          const qty = Number(r.q);
          return {
            symbol,
            aggTradeId: r.a,
            price,
            quantity: qty,
            quoteQuantity: price * qty,
            isBuyerMaker: r.m,
            aggressorSide: r.m ? 'SELL' : 'BUY',
            timestamp: r.T,
            source: 'Binance Spot REST aggTrades',
          };
        })
        .sort((a, b) => b.timestamp - a.timestamp);
    } catch (err) {
      this.restHealth.errorCount += 1;
      this.restHealth.lastError = err instanceof Error ? err.message : String(err);
      return [];
    }
  }

  public async fetchKlinesRest(symbol: string, timeframe: TimeframeKey, limit = 120): Promise<OhlcvCandle[]> {
    const intervalMap: Record<TimeframeKey, string> = {
      '1m': '1m',
      '5m': '5m',
      '15m': '15m',
      '1h': '1h',
      '4h': '4h',
      '1d': '1d',
    };
    try {
      const start = Date.now();
      const res = await fetch(
        `https://api.binance.com/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${intervalMap[timeframe]}&limit=${limit}`,
      );
      this.restHealth.latencyMs = Date.now() - start;
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const rows = (await res.json()) as Array<[number, string, string, string, string, string]>;
      this.restHealth.status = 'CONNECTED';
      this.restHealth.lastSuccessAt = Date.now();
      return rows.map((r) => ({
        timestamp: Number(r[0]),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
        volume: Number(r[5]),
        source: `Binance Spot ${symbol} klines`,
      }));
    } catch (err) {
      this.restHealth.errorCount += 1;
      this.restHealth.lastError = err instanceof Error ? err.message : String(err);
      return [];
    }
  }

  public async start(symbol: string): Promise<void> {
    this.stop();
    const mySession = this.sessionId;
    this.activeSymbol = symbol.toUpperCase();
    this.stopped = false;
    this.trades = [];
    this.ticker = null;
    this.depth = null;

    const initialTrades = await this.fetchRecentAggTradesRest(this.activeSymbol, 180);
    if (!this.stopped && this.sessionId === mySession && this.activeSymbol === symbol.toUpperCase() && initialTrades.length > 0) {
      this.trades = initialTrades;
    }

    if (!this.stopped && this.sessionId === mySession) {
      this.connectSocket(mySession);
    }
  }

  public stop(): void {
    this.sessionId += 1;
    this.stopped = true;
    this.activeSymbol = null;
    this.trades = [];
    this.ticker = null;
    this.depth = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.removeAllListeners();
        oldWs.close();
      } catch {
        // ignore close error
      }
    }
    this.wsHealth.status = 'DISCONNECTED';
    this.wsHealth.lastSuccessAt = null;
    this.wsHealth.lastError = null;
    this.wsHealth.latencyMs = null;
    this.wsHealth.verificationNote = 'Durduruldu / aktif Binance çifti yok.';
  }

  private connectSocket(mySession: number): void {
    if (this.stopped || !this.activeSymbol || this.sessionId !== mySession) {
      return;
    }
    const lower = this.activeSymbol.toLowerCase();
    const streams = `${lower}@aggTrade/${lower}@ticker/${lower}@depth20@100ms/${lower}@kline_1m`;
    const url = `wss://stream.binance.com:9443/stream?streams=${streams}`;
    this.wsHealth.endpoint = url;

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.on('open', () => {
      if (this.stopped || this.sessionId !== mySession) return;
      this.reconnectAttempts = 0;
      this.wsHealth.status = 'CONNECTED';
      this.wsHealth.lastSuccessAt = Date.now();
      this.wsHealth.lastError = null;
      this.wsHealth.verificationNote = `${this.activeSymbol} canlı akış bağlı (@aggTrade, @ticker, @depth20, @kline_1m).`;
    });

    ws.on('message', (raw) => {
      if (this.stopped || this.sessionId !== mySession) return;
      try {
        const msg = JSON.parse(raw.toString()) as { stream?: string; data?: Record<string, unknown> };
        if (!msg.stream || !msg.data) {
          return;
        }
        const now = Date.now();
        this.wsHealth.lastSuccessAt = now;
        this.wsHealth.status = 'CONNECTED';

        if (msg.stream.endsWith('@aggTrade')) {
          const price = Number(msg.data.p);
          const qty = Number(msg.data.q);
          const isBuyerMaker = Boolean(msg.data.m);
          const tradeTs = Number(msg.data.T ?? now);
          const trade: BinanceTradeEvent = {
            symbol: String(msg.data.s ?? this.activeSymbol),
            aggTradeId: Number(msg.data.a ?? 0),
            price,
            quantity: qty,
            quoteQuantity: price * qty,
            isBuyerMaker,
            aggressorSide: isBuyerMaker ? 'SELL' : 'BUY',
            timestamp: tradeTs,
            source: 'Binance Spot WS @aggTrade',
          };
          this.wsHealth.latencyMs = Math.max(0, now - tradeTs);
          if (!this.trades.some((t) => t.aggTradeId === trade.aggTradeId)) {
            this.trades.unshift(trade);
            if (this.trades.length > MAX_TRADES_BUFFER) {
              this.trades.length = MAX_TRADES_BUFFER;
            }
            this.onTradeCb?.(trade);
          }
        } else if (msg.stream.endsWith('@ticker')) {
          this.ticker = {
            symbol: String(msg.data.s ?? this.activeSymbol),
            lastPrice: Number(msg.data.c ?? 0),
            priceChangePercent: Number(msg.data.P ?? 0),
            highPrice: Number(msg.data.h ?? 0),
            lowPrice: Number(msg.data.l ?? 0),
            volume: Number(msg.data.v ?? 0),
            quoteVolume: Number(msg.data.q ?? 0),
            updatedAt: now,
          };
          this.onUpdateCb?.();
        } else if (msg.stream.includes('@depth20')) {
          const rawBids = (msg.data.bids as Array<[string, string]>) ?? [];
          const rawAsks = (msg.data.asks as Array<[string, string]>) ?? [];
          const bids = rawBids.slice(0, 10).map(([p, q]): [number, number] => [Number(p), Number(q)]);
          const asks = rawAsks.slice(0, 10).map(([p, q]): [number, number] => [Number(p), Number(q)]);
          const bestBid = bids[0]?.[0] ?? 0;
          const bestAsk = asks[0]?.[0] ?? 0;
          const mid = bestBid && bestAsk ? (bestBid + bestAsk) / 2 : 0;
          const spreadBps = mid > 0 ? ((bestAsk - bestBid) / mid) * 10000 : null;
          const bidVol = bids.reduce((acc, [, q]) => acc + q, 0);
          const askVol = asks.reduce((acc, [, q]) => acc + q, 0);
          const imbalance = bidVol + askVol > 0 ? (bidVol - askVol) / (bidVol + askVol) : null;
          this.depth = {
            symbol: this.activeSymbol ?? '',
            lastUpdateId: Number(msg.data.lastUpdateId ?? 0),
            bids,
            asks,
            spreadBps,
            imbalance,
            updatedAt: now,
          };
        }
      } catch {
        // ignore malformed frame
      }
    });

    ws.on('error', (err) => {
      this.wsHealth.errorCount += 1;
      this.wsHealth.lastError = err.message;
      this.wsHealth.status = 'DEGRADED';
    });

    ws.on('close', () => {
      if (this.stopped || this.sessionId !== mySession) {
        return;
      }
      this.wsHealth.status = 'DISCONNECTED';
      this.wsHealth.verificationNote = 'Bağlantı koptu; yeniden bağlanılıyor...';
      this.reconnectAttempts += 1;
      const delay = Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempts, 4));
      this.reconnectTimer = setTimeout(() => this.connectSocket(mySession), delay);
    });
  }
}
