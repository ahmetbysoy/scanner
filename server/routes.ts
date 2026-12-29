import express, { type Request, type Response } from 'express';
import type { PublicTokenSearchResult, SupportedChainId, TimeframeKey } from '../src/types/wfi.ts';
import {
  getChainConfigs,
  getProviderComparisons,
  isValidAddress,
  isValidBinanceSymbol,
  isValidChainId,
  normalizeAddress,
} from './config.ts';
import { querySingleWalletMetric, queryWalletHistory } from './db.ts';
import { getTimeframeSeconds } from './config.ts';
import { queryIndicatorCandles, querySignalHistory } from './signalHistory.ts';
import { runBacktest } from './backtest.ts';
import { fetchPublicTrendingTokens, searchPublicTokensDexScreener } from './external.ts';
import { listRecordedTokenSummaries } from './db.ts';
import { loadPublicBinanceUsdtSymbols, matchBinanceSymbolForBase } from './publicSymbols.ts';
import { readTokenMetadataOnChain } from './rpc.ts';
import type { WfiTracker } from './tracker.ts';

const VALID_TIMEFRAMES: TimeframeKey[] = ['1m', '5m', '15m', '1h', '4h', '1d'];

export function createApiRouter(tracker: WfiTracker): express.Router {
  const router = express.Router();

  router.get('/api/meta', (_req: Request, res: Response) => {
    const configs = getChainConfigs();
    res.json({
      chains: [
        {
          chainId: configs[56].chainId,
          name: configs[56].name,
          shortName: configs[56].shortName,
          nativeSymbol: configs[56].nativeSymbol,
          explorerUrl: configs[56].explorerUrl,
        },
        {
          chainId: configs[1].chainId,
          name: configs[1].name,
          shortName: configs[1].shortName,
          nativeSymbol: configs[1].nativeSymbol,
          explorerUrl: configs[1].explorerUrl,
        },
      ],
      providers: getProviderComparisons(),
      etherscanKeyConfigured: Boolean((process.env.ETHERSCAN_API_KEY ?? '').trim()),
    });
  });

  router.get('/api/snapshot', (_req: Request, res: Response) => {
    res.json(tracker.getSnapshot());
  });

  router.get('/api/tokens/search', async (req: Request, res: Response) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
      if (q.length < 2) {
        res.json({ results: [], warning: null });
        return;
      }
      const chainParam = req.query.chainId !== undefined && req.query.chainId !== '' ? Number(req.query.chainId) : null;
      const chainFilter: SupportedChainId | null =
        chainParam !== null && isValidChainId(chainParam) ? chainParam : null;

      const [searchRes, usdtMap] = await Promise.all([
        searchPublicTokensDexScreener(q, chainFilter),
        loadPublicBinanceUsdtSymbols(),
      ]);

      const results: PublicTokenSearchResult[] = searchRes.results.map((c) => ({
        ...c,
        binanceSymbolSuggestion: matchBinanceSymbolForBase(usdtMap, c.symbol),
      }));
      res.json({ results, warning: searchRes.warning });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Token araması başarısız.' });
    }
  });

  // Coin Seç panelindeki "Kayıtlı Coinler" bölümü — yalnız bu sunucuda kayıtlı
  // GERÇEK tarama verisi olan tokenlar (offline/preview ortamında kullanılabilir).
  router.get('/api/tokens/recorded', (_req: Request, res: Response) => {
    try {
      res.json({ results: listRecordedTokenSummaries() });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Kayıtlı tokenlar okunamadı.' });
    }
  });

  router.get('/api/tokens/trending', async (_req: Request, res: Response) => {
    try {
      const [candidates, usdtMap] = await Promise.all([
        fetchPublicTrendingTokens(),
        loadPublicBinanceUsdtSymbols(),
      ]);
      const results: PublicTokenSearchResult[] = candidates.map((c) => ({
        ...c,
        binanceSymbolSuggestion: matchBinanceSymbolForBase(usdtMap, c.symbol),
      }));
      res.json({ results });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Trend listesi alınamadı.' });
    }
  });

  router.post('/api/token/select', async (req: Request, res: Response) => {
    try {
      const chainIdNum = Number(req.body?.chainId);
      if (!isValidChainId(chainIdNum)) {
        res.status(400).json({ error: 'Desteklenen ağlar: 56 (BNB Smart Chain) veya 1 (Ethereum).' });
        return;
      }
      const contractAddress = typeof req.body?.contractAddress === 'string' ? req.body.contractAddress.trim() : '';
      if (!isValidAddress(contractAddress)) {
        res.status(400).json({ error: 'Geçersiz token kontrat adresi. 0x ile başlayan 42 karakterli EVM adresi girin.' });
        return;
      }
      let binanceSymbolRaw = typeof req.body?.binanceSymbol === 'string' ? req.body.binanceSymbol.trim() : '';
      if (binanceSymbolRaw && !isValidBinanceSymbol(binanceSymbolRaw)) {
        res.status(400).json({ error: 'Geçersiz Binance Spot sembol formatı (örn. CAKEUSDT).' });
        return;
      }
      const poolAddressRaw = typeof req.body?.poolAddress === 'string' ? req.body.poolAddress.trim() : '';
      if (poolAddressRaw && !isValidAddress(poolAddressRaw)) {
        res.status(400).json({ error: 'Geçersiz DEX havuz adresi formatı.' });
        return;
      }

      // If Binance symbol omitted, try keyless public auto-match from on-chain symbol
      if (!binanceSymbolRaw && req.body?.autoMatchBinance !== false) {
        try {
          const [meta, usdtMap] = await Promise.all([
            readTokenMetadataOnChain(chainIdNum, normalizeAddress(contractAddress)),
            loadPublicBinanceUsdtSymbols(),
          ]);
          if (meta.symbol) {
            const autoSym = matchBinanceSymbolForBase(usdtMap, meta.symbol);
            if (autoSym) {
              binanceSymbolRaw = autoSym;
            }
          }
        } catch {
          // safe fallback: continue on-chain only
        }
      }

      const snapshot = await tracker.selectToken({
        chainId: chainIdNum,
        contractAddress,
        binanceSymbol: binanceSymbolRaw || undefined,
        poolAddress: poolAddressRaw || undefined,
      });
      res.json(snapshot);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Token doğrulanırken hata oluştu.' });
    }
  });

  router.post('/api/timeframe', async (req: Request, res: Response) => {
    try {
      const tf = typeof req.body?.timeframe === 'string' ? req.body.timeframe : '';
      if (!VALID_TIMEFRAMES.includes(tf as TimeframeKey)) {
        res.status(400).json({ error: 'Geçersiz zaman dilimi. Desteklenenler: 1m, 5m, 15m, 1h, 4h, 1d.' });
        return;
      }
      const snapshot = await tracker.setTimeframe(tf as TimeframeKey);
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Zaman dilimi değiştirilemedi.' });
    }
  });

  router.post('/api/scan/earlier', async (_req: Request, res: Response) => {
    try {
      const snapshot = await tracker.scanEarlierHistory();
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Geçmiş tarama hatası.' });
    }
  });

  router.post('/api/scan/retry-gaps', async (_req: Request, res: Response) => {
    try {
      const snapshot = await tracker.retryMissedRanges();
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Eksik blokları yeniden deneme hatası.' });
    }
  });

  router.post('/api/scan/repair-initiators', async (_req: Request, res: Response) => {
    try {
      const snapshot = await tracker.repairSwapInitiators();
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'tx.from onarım hatası.' });
    }
  });

  router.post('/api/scan/repair-prices', async (_req: Request, res: Response) => {
    try {
      const snapshot = await tracker.repairSwapPrices();
      res.json(snapshot);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Tarihsel fiyat onarım hatası.' });
    }
  });

  router.get('/api/wallets', (req: Request, res: Response) => {
    const category = typeof req.query.category === 'string' ? req.query.category.trim().toUpperCase() : null;
    const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 64) : null;
    const page = Math.max(1, Number(req.query.page ?? 1) || 1);
    const pageSize = Math.min(100, Math.max(5, Number(req.query.pageSize ?? 25) || 25));
    res.json(tracker.getWalletsPage(category, search, page, pageSize));
  });

  router.get('/api/wallet/:address/history', (req: Request, res: Response) => {
    const active = tracker.getActiveToken();
    if (!active) {
      res.status(404).json({ error: 'Önce bir token seçilmelidir.' });
      return;
    }
    const addr = normalizeAddress(String(req.params.address ?? ''));
    if (!isValidAddress(addr)) {
      res.status(400).json({ error: 'Geçersiz cüzdan adresi.' });
      return;
    }
    const wallet = querySingleWalletMetric(active.chainId, active.address, addr);
    if (!wallet) {
      res.status(404).json({ error: 'Bu adres için kayıtlı analiz bulunamadı.' });
      return;
    }
    const history = queryWalletHistory(active.chainId, active.address, addr);
    const cfg = getChainConfigs()[active.chainId];
    res.json({
      wallet,
      swaps: history.swaps,
      transfers: history.transfers,
      explorerAddressUrl: `${cfg.explorerUrl}/address/${addr}`,
    });
  });

  router.get('/api/relationships', (_req: Request, res: Response) => {
    res.json({ edges: tracker.getRelationships() });
  });

  router.get('/api/signals/history', (req: Request, res: Response) => {
    try {
      const active = tracker.getActiveToken();
      if (!active) {
        res.status(404).json({ error: 'Önce bir token seçilmelidir.' });
        return;
      }
      const limit = Math.min(1000, Math.max(10, Number(req.query.limit ?? 200) || 200));
      res.json({ signals: querySignalHistory(active.chainId, active.address, limit) });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Sinyal geçmişi okunamadı.' });
    }
  });

  router.get('/api/backtest', (req: Request, res: Response) => {
    try {
      const active = tracker.getActiveToken();
      if (!active) {
        res.status(404).json({ error: 'Önce bir token seçilmelidir.' });
        return;
      }
      const timeframe = (
        VALID_TIMEFRAMES.includes(String(req.query.timeframe) as TimeframeKey) ? String(req.query.timeframe) : tracker.getTimeframe()
      ) as TimeframeKey;
      const bucketMs = getTimeframeSeconds(timeframe) * 1000;
      const candles = queryIndicatorCandles(active.chainId, active.address, timeframe);
      const signals = querySignalHistory(active.chainId, active.address, 1000);
      res.json(runBacktest({ timeframe, bucketMs, candles, signals }));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Backtest hesaplanamadı.' });
    }
  });

  router.get('/api/health', (_req: Request, res: Response) => {
    res.json({ sources: tracker.getAllSourcesHealth() });
  });

  router.get('/api/tests', (_req: Request, res: Response) => {
    res.json({ tests: tracker.getTestResults() });
  });

  router.post('/api/tests/run', async (_req: Request, res: Response) => {
    try {
      const results = await tracker.runRealVerificationTests();
      res.json({ tests: results });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Testler çalıştırılamadı.' });
    }
  });

  return router;
}
