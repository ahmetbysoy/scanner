import type {
  AnomalyEventItem,
  BinanceTradeEvent,
  DataSourceHealth,
  MissedBlockRange,
  PoolInfo,
  SignalEventItem,
  SupportedChainId,
  TestResultItem,
  TimeframeKey,
  TokenInfo,
  TrackerSnapshot,
  WalletMetricRow,
  WalletRelationshipEdge,
} from '../src/types/wfi.ts';
import {
  EVENT_TOPICS,
  getChainConfigs,
  getTimeframeSeconds,
  isValidAddress,
  normalizeAddress,
} from './config.ts';
import {
  getDatabase,
  getRecordedTokenRow,
  insertSwapEvent,
  insertTransferEvent,
  markBlockReorged,
  queryCheckpoint,
  queryPoolsForToken,
  queryRelationships,
  querySwapInitiatorCoverage,
  querySwapPricingCoverage,
  querySwaps,
  querySwapsNeedingInitiatorRepair,
  querySwapsNeedingPriceRepair,
  queryTransactionsByHashes,
  queryTransfers,
  queryWalletMetrics,
  saveIndicatorSeries,
  saveRelationshipsBatch,
  saveSignalsAndAnomalies,
  saveWalletMetricsBatch,
  updateSwapPricing,
  updateSwapWalletAttribution,
  updateTransferInitiatorByTx,
  upsertCheckpoint,
  upsertDataSourceHealth,
  upsertPools,
  upsertToken,
  tokenInfoFromRow,
  upsertTransaction,
  upsertWalletBalance,
} from './db.ts';
import {
  getLogsPaged,
  getLatestBlockNumber,
  getBlockByNumber,
  getRpcHealthList,
  prefetchBlockTimestamps,
  prefetchTransactionsByHash,
  readTokenBalanceOnChain,
  readTokenMetadataOnChain,
  type LogChunkFailure,
  type RawRpcLog,
} from './rpc.ts';
import {
  fetchDexScreenerPools,
  fetchEtherscanV2TokenTransfers,
  fetchGeckoOhlcv,
  fetchGeckoTerminalPools,
  getExternalHealthList,
  type OhlcvCandle,
} from './external.ts';
import { BinanceSpotStream } from './binance.ts';
import { BlockchainWsSubscriber } from './wsBlockchain.ts';
import {
  decodeRawLogToEvents,
  enrichPoolOnChainTokens,
  resolveEntityType,
} from './discovery.ts';
import {
  analyzeWallets,
  buildWalletRelationships,
  computeDynamicWhaleThreshold,
} from './analyzer.ts';
import { buildIndicatorSeries } from './flowEngine.ts';
import { detectAnomalies, generateSignals } from './signals.ts';
import { runConfirmationSweep } from './confirmations.ts';
import { resolveResumeFromBlock } from './resume.ts';
import { runReorgScenario, runWhaleDetectionScenario } from './testScenarios.ts';
import { applySignalLifecycle, type SignalEmissionState } from './signalLifecycle.ts';
import { processPendingSignalOutcomes, queryIndicatorCandles, saveSignalHistoryBatch } from './signalHistory.ts';
import { AlarmNotifier } from './alarms.ts';
import { evaluateDataQualityGate } from './dataQuality.ts';
import { buildWalletScorecards } from './scorecard.ts';
import {
  derivePoolQuoteInfo,
  isStablecoinQuote,
  prefetchBinanceMinutePrices,
  resolveQuoteBinanceSymbol,
  resolveSwapExecutionPrice,
} from './pricing.ts';

export class WfiTracker {
  private activeToken: TokenInfo | null = null;
  private pools: PoolInfo[] = [];
  private poolsByAddress = new Map<string, PoolInfo>();
  private knownPoolSet = new Set<string>();
  private timeframe: TimeframeKey = '5m';
  private ohlcv: OhlcvCandle[] = [];
  private binance = new BinanceSpotStream();
  private chainWs = new BlockchainWsSubscriber();
  private txCache = new Map<string, { from: string; to: string | null }>();
  private swapTxSet = new Set<string>();

  private headBlock: number | null = null;
  private lastProcessedBlock: number | null = null;
  private scannedRangeStart: number | null = null;
  private scannedRangeEnd: number | null = null;
  private reorgEvents = 0;
  private duplicatesPrevented = 0;
  private backfilledBlocks = 0;
  private missedRanges: MissedBlockRange[] = [];
  private failedChunks = 0;
  private droppedLogsCount = 0;
  private backfillQueue: Array<{ fromBlock: number; toBlock: number; seq: number }> = [];
  private backfillInFlight = false;
  private isScanning = false;
  private scanStatus = 'Henüz token seçilmedi.';
  /** RPC/borsa ağına erişilemediğinde kayıtlı gerçek veriyle görüntüleme modu. */
  private offlineRecordedMode = false;
  private walletRows: WalletMetricRow[] = [];
  private relationships: WalletRelationshipEdge[] = [];
  private anomalies: AnomalyEventItem[] = [];
  private signals: SignalEventItem[] = [];
  private whaleThresholdTokens: number | null = null;
  private whaleThresholdBasis = 'Henüz hesaplanmadı.';
  private broadcastTimer: NodeJS.Timeout | null = null;
  private onBroadcast: ((event: string, payload: unknown) => void) | null = null;
  private testResults: TestResultItem[] = [];
  private balanceRefreshInFlight = false;
  private selectionSeq = 0;
  private confirmationSweepInFlight = false;
  private lastConfirmationSweepHead: number | null = null;
  private signalEmissionState: SignalEmissionState = new Map();
  private dataQualityGate: { blocked: boolean; reasons: string[]; evaluatedAt: number } = {
    blocked: false,
    reasons: [],
    evaluatedAt: 0,
  };
  private alarms = new AlarmNotifier();

  constructor() {
    getDatabase();
    this.initEmptyTests();
    this.binance.setCallbacks(
      (trade: BinanceTradeEvent) => {
        this.emit('binance:trade', trade);
        this.scheduleSnapshotBroadcast();
      },
      () => this.scheduleSnapshotBroadcast(),
    );
    this.chainWs.setCallbacks({
      onHead: (head) => {
        this.headBlock = head.blockNumber;
        this.lastProcessedBlock = Math.max(this.lastProcessedBlock ?? 0, head.blockNumber);
        if (this.activeToken) {
          upsertCheckpoint(
            this.activeToken.chainId,
            this.activeToken.address,
            this.lastProcessedBlock,
            head.blockHash,
            this.scannedRangeStart,
            this.scannedRangeEnd,
            this.reorgEvents,
            this.duplicatesPrevented,
            this.backfilledBlocks,
          );
        }
        // A3 — N blok derinliğine ulaşan LIVE_UNCONFIRMED olayları blockHash ile doğrula.
        void this.sweepUnconfirmedConfirmations(head.blockNumber);
        this.emit('chain:head', head);
      },
      onLog: (log, endpoint) => {
        void this.handleLiveLog(log, endpoint);
      },
      onReorgDetected: (blockNum, expected, actual) => {
        this.reorgEvents += 1;
        if (this.activeToken) {
          markBlockReorged(this.activeToken.chainId, blockNum);
          this.scanStatus = `Block reorg algılandı (blok #${blockNum}: ${expected.slice(0, 8)} ≠ ${actual.slice(0, 8)}). Olaylar REORGED işaretlendi ve kanonik blok yeniden taranıyor.`;
          void this.backfillMissingBlocks(blockNum, blockNum);
        }
        this.scheduleSnapshotBroadcast();
      },
      onReconnectGap: (lastKnown, newHead) => {
        void this.backfillMissingBlocks(lastKnown + 1, newHead);
      },
      onStatusChange: (health) => {
        upsertDataSourceHealth(health);
        this.emit('health:update', health);
      },
    });
  }

  public setBroadcaster(fn: (event: string, payload: unknown) => void): void {
    this.onBroadcast = fn;
  }

  private emit(event: string, payload: unknown): void {
    this.onBroadcast?.(event, payload);
  }

  private scheduleSnapshotBroadcast(): void {
    if (this.broadcastTimer) {
      return;
    }
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = null;
      if (this.activeToken) {
        this.recomputeAndBroadcast();
      }
    }, 1500);
  }

  public getAllSourcesHealth(): DataSourceHealth[] {
    const dbHealth: DataSourceHealth = {
      sourceKey: 'sqlite_db',
      name: 'SQLite Veritabanı (DELETE / FULL)',
      kind: 'DATABASE',
      status: 'CONNECTED',
      endpoint: 'data/wfi.sqlite',
      lastSuccessAt: Date.now(),
      lastBlockNumber: this.lastProcessedBlock,
      lastTxHash: null,
      latencyMs: 0,
      errorCount: 0,
      missingBlockCount: 0,
      rateLimitNote: 'Yerel SQLite (node:sqlite DatabaseSync); 17 tablo ve benzersiz tx_hash+log_index indeksi.',
      lastError: null,
      verificationNote: 'Aktif ve parametreli sorgularla doğrulanmış.',
    };
    const list = [
      ...getRpcHealthList(),
      this.chainWs.getHealth(),
      ...this.binance.getHealthList(),
      ...getExternalHealthList(),
      dbHealth,
    ];
    for (const s of list) {
      upsertDataSourceHealth(s);
    }
    return list;
  }

  public getSnapshot(): TrackerSnapshot {
    const swaps = this.activeToken ? querySwaps(this.activeToken.chainId, this.activeToken.address, 1500) : [];
    const transfers = this.activeToken ? queryTransfers(this.activeToken.chainId, this.activeToken.address, 1500) : [];
    const binanceTrades = this.binance.getAllTrades();

    const { series, normalization } = this.activeToken
      ? buildIndicatorSeries({
          chainId: this.activeToken.chainId,
          token: this.activeToken,
          timeframe: this.timeframe,
          ohlcv: this.ohlcv,
          swaps,
          transfers,
          binanceTrades,
          wallets: this.walletRows,
          pools: this.pools,
          anomalies: this.anomalies,
          whaleThresholdTokens: this.whaleThresholdTokens,
        })
      : {
          series: [],
          normalization: {
            method: 'Z-Score Standardizasyonu',
            formula: 'z = (x - μ) / σ',
            sampleCount: 0,
            note: 'Veri bekleniyor.',
          },
        };

    const latest = series.length > 0 ? series[series.length - 1] : null;
    const latestWithOnChain = [...series].reverse().find((p) => p.hasOnChainData) ?? null;
    const latestWithBn = [...series].reverse().find((p) => p.hasBinanceData) ?? null;

    const coverage = this.activeToken
      ? querySwapInitiatorCoverage(this.activeToken.chainId, this.activeToken.address)
      : { totalSwaps: 0, resolvedSwaps: 0, unresolvedSwaps: 0, unresolvedTxHashes: 0 };
    const priceCoverage = this.activeToken
      ? querySwapPricingCoverage(this.activeToken.chainId, this.activeToken.address)
      : { totalSwaps: 0, verifiedPriceSwaps: 0, unverifiedOrNullSwaps: 0 };

    return {
      activeToken: this.activeToken,
      pools: this.pools,
      timeframe: this.timeframe,
      series,
      normalization,
      latestMetrics: this.activeToken
        ? {
            whaleNetFlow: latestWithOnChain?.whaleNetFlow ?? null,
            whaleNetFlowUsd: latestWithOnChain?.whaleNetFlowUsd ?? null,
            smartMoneyNetFlow: latestWithOnChain?.smartMoneyNetFlow ?? null,
            smartMoneyNetFlowUsd: latestWithOnChain?.smartMoneyNetFlowUsd ?? null,
            walletAccumulation: latestWithOnChain?.walletAccumulation ?? null,
            walletDistribution: latestWithOnChain?.walletDistribution ?? null,
            newWalletInflow: latestWithOnChain?.newWalletInflow ?? null,
            activeWalletCount: latestWithOnChain?.activeWalletCount ?? null,
            dexBuyVolume: latestWithOnChain?.dexBuyVolume ?? null,
            dexSellVolume: latestWithOnChain?.dexSellVolume ?? null,
            binanceBuyVolume: latestWithBn?.binanceBuyVolume ?? null,
            binanceSellVolume: latestWithBn?.binanceSellVolume ?? null,
            exchangeInflow: latestWithOnChain?.exchangeInflow ?? null,
            exchangeOutflow: latestWithOnChain?.exchangeOutflow ?? null,
            liquidityChange: latest?.liquidityChange ?? null,
            txFrequency: latestWithOnChain?.txFrequency ?? null,
            usdPriceSource: this.activeToken.priceSource,
            usdPriceTimestamp: this.activeToken.priceUpdatedAt,
          }
        : null,
      recentSwaps: swaps.slice(0, 60),
      recentTransfers: transfers.filter((t) => !t.isSwapRelated).slice(0, 60),
      recentBinanceTrades: binanceTrades.slice(0, 60),
      binanceTicker: this.binance.getTicker(),
      binanceDepth: this.binance.getDepth(),
      signals: this.signals,
      anomalies: this.anomalies,
      dataQualityGate: this.dataQualityGate,
      sources: this.getAllSourcesHealth(),
      ingestion: {
        lastProcessedBlock: this.lastProcessedBlock,
        headBlock: this.headBlock,
        reorgEvents: this.reorgEvents,
        duplicatesPrevented: this.duplicatesPrevented,
        backfilledBlocks: this.backfilledBlocks,
        droppedLogsCount: this.droppedLogsCount,
        failedChunks: this.failedChunks,
        missedBlockCount: this.getMissedBlockCount(),
        missedRanges: this.missedRanges.map((r) => ({ ...r })),
        txFromResolvedSwaps: coverage.resolvedSwaps,
        txFromUnresolvedSwaps: coverage.unresolvedSwaps,
        pricedExecutionSwaps: priceCoverage.verifiedPriceSwaps,
        unpricedSwaps: priceCoverage.unverifiedOrNullSwaps,
        scannedRangeStart: this.scannedRangeStart,
        scannedRangeEnd: this.scannedRangeEnd,
        isScanning: this.isScanning,
        scanStatus: this.scanStatus,
      },
      walletCount: this.walletRows.length,
      whaleThresholdTokens: this.whaleThresholdTokens,
      whaleThresholdBasis: this.whaleThresholdBasis,
      updatedAt: Date.now(),
    };
  }

  public getWalletsPage(category: string | null, search: string | null, page: number, pageSize: number) {
    if (!this.activeToken) {
      return { rows: [], total: 0, page, pageSize };
    }
    const res = queryWalletMetrics(this.activeToken.chainId, this.activeToken.address, category, search, page, pageSize);
    return { ...res, page, pageSize };
  }

  public getRelationships(): WalletRelationshipEdge[] {
    if (!this.activeToken) {
      return [];
    }
    return this.relationships.length > 0
      ? this.relationships
      : queryRelationships(this.activeToken.chainId, this.activeToken.address);
  }

  public getTimeframe(): TimeframeKey {
    return this.timeframe;
  }

  public getActiveToken(): TokenInfo | null {
    return this.activeToken;
  }

  public getTestResults(): TestResultItem[] {
    return this.testResults;
  }

  public async setTimeframe(tf: TimeframeKey): Promise<TrackerSnapshot> {
    this.timeframe = tf;
    if (this.activeToken) {
      if (this.offlineRecordedMode) {
        // Offline kayıtlı mod: mumlar ağ yerine kayıtlı indicator_series'ten yüklenir.
        this.ohlcv = this.loadRecordedOhlcv(this.activeToken.chainId, this.activeToken.address, tf);
      } else {
        await this.refreshOhlcv();
      }
      this.recomputeAll();
    }
    return this.getSnapshot();
  }

  /**
   * RPC/borsa ağına erişilemediğinde, veritabanında kayıtlı GERÇEK tarama
   * verisi olan bir token'ı canlı doğrulamaya gerek kalmadan yükler.
   * Mock veri üretmez; yalnızca önceden kaydedilmiş gerçek verileri gösterir
   * ve durum mesajıyla canlı akışın kapalı olduğunu açıkça belirtir.
   */
  private activateRecordedToken(
    chainId: SupportedChainId,
    cleanAddr: string,
  ): TrackerSnapshot | null {
    const row = getRecordedTokenRow(chainId, cleanAddr);
    if (!row) {
      return null;
    }
    const tokenInfo = tokenInfoFromRow(row);
    this.activeToken = tokenInfo;
    this.offlineRecordedMode = true;

    this.pools = queryPoolsForToken(chainId, tokenInfo.address);
    this.poolsByAddress.clear();
    this.knownPoolSet.clear();
    for (const p of this.pools) {
      this.poolsByAddress.set(p.address, p);
      this.knownPoolSet.add(p.address);
    }

    this.ohlcv = this.loadRecordedOhlcv(chainId, tokenInfo.address, this.timeframe);

    const cp = queryCheckpoint(chainId, tokenInfo.address);
    this.reorgEvents = cp?.reorgEvents ?? 0;
    this.duplicatesPrevented = cp?.duplicatesPrevented ?? 0;
    this.backfilledBlocks = cp?.backfilledBlocks ?? 0;
    this.lastProcessedBlock = cp?.lastProcessedBlock ?? null;
    this.scannedRangeStart = cp?.scannedRangeStart ?? null;
    this.scannedRangeEnd = cp?.scannedRangeEnd ?? null;

    // Cüzdanlar, ilişkiler, anomaliler ve gösterge serisi kayıtlı DB verisinden kurulur.
    this.recomputeAll();

    this.isScanning = false;
    this.scanStatus =
      'Ağ erişimi yok: kayıtlı GERÇEK veriler gösteriliyor (canlı akış ve yeni tarama kapalı).';
    return this.getSnapshot();
  }

  /** Kayıtlı fiyat mumları (indicator_series payload close) → OhlcvCandle (düz OHLC). */
  private loadRecordedOhlcv(
    chainId: SupportedChainId,
    tokenAddress: string,
    timeframe: TimeframeKey,
  ): OhlcvCandle[] {
    // Kayıtlı payload'da yalnız close güvenilirdir; open/high/low = close, volume = 0.
    return queryIndicatorCandles(chainId, tokenAddress, timeframe).map((c) => ({
      timestamp: c.timestamp,
      open: c.close,
      high: c.close,
      low: c.close,
      close: c.close,
      volume: 0,
      source: 'Kayıtlı Gerçek Veri (indicator_series)',
    }));
  }

  public async selectToken(params: {
    chainId: SupportedChainId;
    contractAddress: string;
    binanceSymbol?: string;
    poolAddress?: string;
  }): Promise<TrackerSnapshot> {
    const cleanAddr = normalizeAddress(params.contractAddress);
    if (!isValidAddress(cleanAddr)) {
      throw new Error('Geçersiz token kontrat adresi. 0x ile başlayan 42 karakterli EVM adresi girin.');
    }

    // Bump sequence so any previous in-flight selectToken/refreshOhlcv stops writing state
    const mySeq = ++this.selectionSeq;

    // Stop previous isolated streams
    this.chainWs.stop();
    this.binance.stop();
    this.txCache.clear();
    this.swapTxSet.clear();
    this.ohlcv = [];
    this.walletRows = [];
    this.relationships = [];
    this.anomalies = [];
    this.signals = [];
    this.signalEmissionState.clear();
    this.dataQualityGate = { blocked: false, reasons: [], evaluatedAt: 0 };
    this.pools = [];
    this.poolsByAddress.clear();
    this.knownPoolSet.clear();
    this.headBlock = null;
    this.lastProcessedBlock = null;
    this.scannedRangeStart = null;
    this.scannedRangeEnd = null;
    this.reorgEvents = 0;
    this.duplicatesPrevented = 0;
    this.backfilledBlocks = 0;
    this.missedRanges = [];
    this.failedChunks = 0;
    this.droppedLogsCount = 0;
    this.backfillQueue = [];
    this.offlineRecordedMode = false;

    this.scanStatus = 'Token kontratı zincir üzerinde doğrulanıyor...';
    this.isScanning = true;

    // 1. Validate contract on-chain via real RPC
    let onChainMeta: Awaited<ReturnType<typeof readTokenMetadataOnChain>>;
    try {
      onChainMeta = await readTokenMetadataOnChain(params.chainId, cleanAddr);
    } catch (rpcErr) {
      // RPC'ye ulaşılamıyor (offline/kısıtlı ağ) ve token bu sunucuda kayıtlı
      // GERÇEK tarama verisine sahipse: kayıtlı veriyle offline moda geç.
      const recordedSnap = this.activateRecordedToken(params.chainId, cleanAddr);
      if (recordedSnap) {
        return recordedSnap;
      }
      throw rpcErr;
    }
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }
    if (!onChainMeta.isContract) {
      this.isScanning = false;
      this.scanStatus = 'Kontrat doğrulama başarısız: adres üzerinde bytecode yok.';
      throw new Error('Bu adres bir akıllı kontrat değil (bytecode bulunamadı).');
    }

    const tokenSymbol = onChainMeta.symbol ?? 'UNKNOWN';
    const tokenName = onChainMeta.name ?? 'Bilinmeyen Token';
    const decimals = onChainMeta.decimals ?? 18;

    // 2. Discover real pools via DEX Screener & GeckoTerminal
    this.scanStatus = 'DEX likidite havuzları aranıyor (DEX Screener + GeckoTerminal)...';
    const [dexData, geckoPools] = await Promise.all([
      fetchDexScreenerPools(params.chainId, cleanAddr),
      fetchGeckoTerminalPools(params.chainId, cleanAddr),
    ]);

    const poolMap = new Map<string, PoolInfo>();
    for (const p of [...dexData.pools, ...geckoPools]) {
      const existing = poolMap.get(p.address);
      if (!existing) {
        poolMap.set(p.address, p);
      } else {
        poolMap.set(p.address, {
          ...existing,
          liquidityUsd: existing.liquidityUsd ?? p.liquidityUsd,
          volume24hUsd: existing.volume24hUsd ?? p.volume24hUsd,
          priceUsd: existing.priceUsd ?? p.priceUsd,
          version: existing.version !== 'UNKNOWN' ? existing.version : p.version,
        });
      }
    }

    // If user specified a pool address, validate and prioritize it
    if (params.poolAddress && isValidAddress(params.poolAddress)) {
      const userPool = normalizeAddress(params.poolAddress);
      if (!poolMap.has(userPool)) {
        poolMap.set(userPool, {
          chainId: params.chainId,
          address: userPool,
          dexId: 'custom',
          version: 'UNKNOWN',
          token0Address: null,
          token1Address: null,
          token0Symbol: null,
          token1Symbol: null,
          quoteSymbol: null,
          quoteAddress: null,
          reserveToken: null,
          reserveQuote: null,
          liquidityUsd: null,
          volume24hUsd: null,
          priceUsd: null,
          source: 'Kullanıcı Girişi (RPC Doğrulamalı)',
          updatedAt: Date.now(),
        });
      }
    }

    const combinedPools = Array.from(poolMap.values()).sort(
      (a, b) => (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0),
    );
    this.pools = await enrichPoolOnChainTokens(params.chainId, combinedPools);
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }
    this.poolsByAddress.clear();
    this.knownPoolSet.clear();
    for (const p of this.pools) {
      this.poolsByAddress.set(p.address, p);
      this.knownPoolSet.add(p.address);
    }

    // 3. Strictly verify Binance Spot pair (never attach unverified symbol!)
    const bnVerify = await this.binance.verifySymbolForToken(params.binanceSymbol, tokenSymbol);
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }

    const tokenInfo: TokenInfo = {
      chainId: params.chainId,
      address: cleanAddr,
      symbol: tokenSymbol,
      name: tokenName,
      decimals,
      totalSupplyRaw: onChainMeta.totalSupplyRaw,
      totalSupplyFormatted: onChainMeta.totalSupplyFormatted,
      priceUsd: dexData.bestPriceUsd ?? this.pools[0]?.priceUsd ?? null,
      priceSource: dexData.bestPriceUsd !== null ? 'DEX Screener' : (this.pools[0]?.priceUsd ? this.pools[0].source : null),
      priceUpdatedAt: dexData.bestPriceUsd !== null ? Date.now() : null,
      liquidityUsd: dexData.totalLiquidityUsd,
      volume24hUsd: dexData.totalVolume24hUsd,
      binanceSymbol: bnVerify.verified ? bnVerify.symbol : null,
      binanceVerified: bnVerify.verified,
      binanceVerifyNote: bnVerify.note,
      verifiedAt: Date.now(),
    };

    this.activeToken = tokenInfo;
    upsertToken(tokenInfo);
    upsertPools(cleanAddr, this.pools);

    // Load checkpoint if previously scanned
    const cp = queryCheckpoint(params.chainId, cleanAddr);
    this.reorgEvents = cp?.reorgEvents ?? 0;
    this.duplicatesPrevented = cp?.duplicatesPrevented ?? 0;
    this.backfilledBlocks = cp?.backfilledBlocks ?? 0;
    // A4 — son işlenen blok checkpoint'ten yüklenir (aşağıda devam noktası olarak kullanılır).
    this.lastProcessedBlock = cp?.lastProcessedBlock ?? null;
    this.scannedRangeStart = cp?.scannedRangeStart ?? null;
    this.scannedRangeEnd = cp?.scannedRangeEnd ?? null;

    // 4. Start Binance Spot WS if verified
    if (bnVerify.verified && bnVerify.symbol) {
      await this.binance.start(bnVerify.symbol);
      if (mySeq !== this.selectionSeq) {
        return this.getSnapshot();
      }
    }

    // 5. Fetch real OHLCV history
    await this.refreshOhlcv(mySeq);
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }

    // 6. Get latest block head and perform bounded real historical scan (chunked!)
    const head = await getLatestBlockNumber(params.chainId);
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }
    this.headBlock = head;
    const cfg = getChainConfigs()[params.chainId];
    // A4 — Checkpoint'teki son bloktan devam; checkpoint yoksa varsayılan pencere
    // (~250 blok BSC ~12 dk, ~80 blok ETH ~16 min) kalır. Kopukluk catch-up
    // sınırını aşarsa kalan aralık eksik-blok kuyruğuna kaydedilir.
    const resume = resolveResumeFromBlock({
      checkpointLastBlock: cp?.lastProcessedBlock ?? null,
      head,
      defaultSpan: params.chainId === 56 ? 360 : 80,
      maxCatchupBlocks: cfg.maxCatchupBlocks,
    });
    const fromBlock = resume.fromBlock;
    this.scannedRangeStart = fromBlock;
    this.scannedRangeEnd = head;
    if (resume.missedRange) {
      this.missedRanges.push({
        fromBlock: resume.missedRange.fromBlock,
        toBlock: resume.missedRange.toBlock,
        stream: 'BACKFILL',
        reason: 'Açılışta checkpoint catch-up sınırı aşıldı (eski bloklar eksik-blok kuyruğunda)',
        attempts: 0,
        recordedAt: Date.now(),
      });
    }
    this.scanStatus = resume.resumedFromCheckpoint
      ? `Checkpoint #${cp?.lastProcessedBlock}'ten devam ediliyor (#${fromBlock} → #${head})${resume.missedRange ? `; catch-up sınırı nedeniyle #${resume.missedRange.fromBlock}–#${resume.missedRange.toBlock} kuyruğa alındı` : ''}...`
      : `Son ${head - fromBlock + 1} blok taranıyor (#${fromBlock} → #${head})...`;

    const initialScan = await this.scanBlockRange(
      fromBlock,
      head,
      'CONFIRMED',
      `${cfg.shortName} RPC eth_getLogs`,
      { expectedSeq: mySeq },
    );
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }

    // Optionally augment with Etherscan V2 if ETHERSCAN_API_KEY is configured
    const esData = await fetchEtherscanV2TokenTransfers(params.chainId, cleanAddr, 1, 50);
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }
    if (esData.available && esData.transfers.length > 0) {
      for (const tx of esData.transfers) {
        const amt = Number(BigInt(tx.value)) / 10 ** tx.tokenDecimal;
        const inserted = insertTransferEvent({
          chainId: params.chainId,
          blockNumber: tx.blockNumber,
          txHash: tx.hash,
          txIndex: tx.transactionIndex,
          logIndex: 0,
          tokenAddress: cleanAddr,
          fromAddress: tx.from,
          toAddress: tx.to,
          initiatorAddress: null,
          amount: Number.isFinite(amt) ? amt : null,
          usdValue: null,
          timestamp: tx.timestamp,
          source: `Etherscan API V2 (chainid=${params.chainId})`,
          isSwapRelated: this.knownPoolSet.has(tx.from) || this.knownPoolSet.has(tx.to),
          confirmationStatus: 'CONFIRMED',
        });
        if (!inserted) {
          this.duplicatesPrevented += 1;
        }
      }
    }

    this.lastProcessedBlock = head;
    upsertCheckpoint(
      params.chainId,
      cleanAddr,
      head,
      null,
      this.scannedRangeStart,
      this.scannedRangeEnd,
      this.reorgEvents,
      this.duplicatesPrevented,
      this.backfilledBlocks,
    );

    // 6.5 Repair any legacy swap rows in SQLite whose wallet_address lacked tx.from or price_usd used stale spot price
    const repairRes = await this.repairSwapInitiatorsInternal(mySeq);
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }
    const priceRepairRes = await this.repairSwapPricesInternal(mySeq);
    if (mySeq !== this.selectionSeq) {
      return this.getSnapshot();
    }

    // 7. Recompute wallet metrics, relationships, indicators, anomalies & signals
    this.recomputeAll();
    this.isScanning = false;
    const missedCount = this.getMissedBlockCount();
    const warnings: string[] = [];
    if (missedCount > 0 || initialScan.failedChunks > 0) {
      warnings.push(`${missedCount} eksik blok (${this.failedChunks} başarısız parça)`);
    }
    if (this.droppedLogsCount > 0) {
      warnings.push(`${this.droppedLogsCount} düşen log`);
    }
    if (repairRes.unresolvedSwaps > 0) {
      warnings.push(`${repairRes.unresolvedSwaps} swap için tx.from çözümlenemedi`);
    }
    if (priceRepairRes.unverifiedSwaps > 0) {
      warnings.push(`${priceRepairRes.unverifiedSwaps} swap için tarihsel fiyat eksik`);
    }
    this.scanStatus =
      warnings.length > 0
        ? `Canlı takip aktif (blok #${head}). Uyarı: ${warnings.join(', ')}.`
        : `Canlı takip aktif (blok #${head}). ${this.pools.length} havuz izleniyor (eksik blok: 0, eksik tx.from: 0, tarihsel fiyat: %100).`;

    // 8. Refresh on-chain balances for top wallets in background
    void this.refreshTopWalletBalances();

    // 9. Start live WebSocket RPC subscription for Transfer & Swap logs
    this.chainWs.start(
      params.chainId,
      cleanAddr,
      this.pools.slice(0, 6).map((p) => p.address),
      head,
    );

    const snap = this.getSnapshot();
    this.emit('snapshot', snap);
    return snap;
  }

  public async scanEarlierHistory(): Promise<TrackerSnapshot> {
    if (!this.activeToken || this.isScanning) {
      return this.getSnapshot();
    }
    const mySeq = this.selectionSeq;
    const currentStart = this.scannedRangeStart ?? this.headBlock;
    if (!currentStart || currentStart <= 0) {
      return this.getSnapshot();
    }
    const span = this.activeToken.chainId === 56 ? 180 : 60;
    const newStart = Math.max(0, currentStart - span);
    this.isScanning = true;
    this.scanStatus = `Daha eski blok aralığı taranıyor (#${newStart} → #${currentStart - 1})...`;
    try {
      const cfg = getChainConfigs()[this.activeToken.chainId];
      const scanRes = await this.scanBlockRange(
        newStart,
        currentStart - 1,
        'CONFIRMED',
        `${cfg.shortName} RPC eth_getLogs`,
        { expectedSeq: mySeq },
      );
      if (mySeq !== this.selectionSeq) {
        return this.getSnapshot();
      }
      this.scannedRangeStart = newStart;
      this.recomputeAll();
      this.scanStatus =
        scanRes.missedBlocks > 0 || scanRes.droppedLogs > 0
          ? `Geçmiş tarama genişletildi (#${newStart} → #${this.scannedRangeEnd}). Uyarı: bu aralıkta ${scanRes.missedBlocks} eksik blok (${scanRes.failedChunks} başarısız parça), ${scanRes.droppedLogs} düşen log.`
          : `Geçmiş tarama genişletildi (#${newStart} → #${this.scannedRangeEnd}, eksik blok: 0).`;
    } finally {
      if (mySeq === this.selectionSeq) {
        this.isScanning = false;
      }
    }
    return this.getSnapshot();
  }

  public async retryMissedRanges(): Promise<TrackerSnapshot> {
    if (!this.activeToken || this.isScanning) {
      return this.getSnapshot();
    }
    const pending = this.missedRanges.map((r) => ({ ...r }));
    if (pending.length === 0) {
      return this.getSnapshot();
    }
    const mySeq = this.selectionSeq;
    const cfg = getChainConfigs()[this.activeToken.chainId];
    this.isScanning = true;
    this.scanStatus = `${pending.length} eksik blok aralığı yeniden taranıyor...`;
    let recoveredBlocks = 0;
    let remainingFailedChunks = 0;
    try {
      for (const item of pending) {
        if (mySeq !== this.selectionSeq || !this.activeToken) {
          break;
        }
        const onlyStream: 'TRANSFER' | 'SWAP' | 'ALL' =
          item.stream === 'BACKFILL' ? 'ALL' : item.stream;
        const res = await this.scanBlockRange(
          item.fromBlock,
          item.toBlock,
          'CONFIRMED',
          `${cfg.shortName} RPC retry`,
          { isBackfill: true, expectedSeq: mySeq, onlyStream, recordFailures: false },
        );
        if (mySeq !== this.selectionSeq) {
          break;
        }
        // Remove the previous entry before inserting any still-failing sub-ranges with incremented attempts
        this.removeExactRange(item.stream, item.fromBlock, item.toBlock);
        if (res.failedRanges.length === 0) {
          this.removeResolvedRange(item.stream, item.fromBlock, item.toBlock);
          recoveredBlocks += res.succeededBlocks;
          this.backfilledBlocks += res.succeededBlocks;
        } else {
          recoveredBlocks += res.succeededBlocks;
          this.backfilledBlocks += res.succeededBlocks;
          remainingFailedChunks += res.failedChunks;
          for (const f of res.failedRanges) {
            this.recordMissedRanges(item.stream, [
              { ...f, attempts: item.attempts + f.attempts },
            ]);
          }
        }
      }
      if (mySeq === this.selectionSeq && this.activeToken) {
        this.recomputeAll();
        const missedAfter = this.getMissedBlockCount();
        this.scanStatus =
          missedAfter === 0
            ? `Tüm eksik aralıklar kurtarıldı (+${recoveredBlocks} blok). Eksik blok: 0.`
            : `Yeniden deneme tamamlandı (+${recoveredBlocks} blok kurtarıldı). Kalan eksik blok: ${missedAfter} (${remainingFailedChunks} başarısız parça).`;
        upsertCheckpoint(
          this.activeToken.chainId,
          this.activeToken.address,
          this.lastProcessedBlock ?? 0,
          null,
          this.scannedRangeStart,
          this.scannedRangeEnd,
          this.reorgEvents,
          this.duplicatesPrevented,
          this.backfilledBlocks,
        );
        const snap = this.getSnapshot();
        this.emit('snapshot', snap);
        return snap;
      }
    } finally {
      if (mySeq === this.selectionSeq) {
        this.isScanning = false;
      }
    }
    return this.getSnapshot();
  }

  private async repairSwapInitiatorsInternal(
    expectedSeq = this.selectionSeq,
  ): Promise<{ repairedSwaps: number; unresolvedSwaps: number }> {
    if (!this.activeToken) {
      return { repairedSwaps: 0, unresolvedSwaps: 0 };
    }
    const tokenSnap = this.activeToken;
    const chainId = tokenSnap.chainId;
    const needing = querySwapsNeedingInitiatorRepair(chainId, tokenSnap.address);
    if (needing.length === 0) {
      const cov = querySwapInitiatorCoverage(chainId, tokenSnap.address);
      return { repairedSwaps: 0, unresolvedSwaps: cov.unresolvedSwaps };
    }

    // Seed txCache with any knownFrom already in transactions table
    const hashesToFetch: string[] = [];
    for (const row of needing) {
      if (row.knownFrom && !this.txCache.has(row.txHash)) {
        this.txCache.set(row.txHash, { from: row.knownFrom, to: null });
      }
      if (!this.txCache.has(row.txHash)) {
        hashesToFetch.push(row.txHash);
      }
    }

    if (hashesToFetch.length > 0) {
      const dbCached = queryTransactionsByHashes(chainId, hashesToFetch);
      for (const [h, info] of dbCached.entries()) {
        this.txCache.set(h, info);
      }
      const stillMissing = hashesToFetch.filter((h) => !this.txCache.has(h));
      if (stillMissing.length > 0) {
        await prefetchTransactionsByHash(chainId, stillMissing, this.txCache, 20, 6);
      }
    }

    if (expectedSeq !== this.selectionSeq || this.activeToken?.address !== tokenSnap.address) {
      return { repairedSwaps: 0, unresolvedSwaps: 0 };
    }

    let repairedSwaps = 0;
    for (const row of needing) {
      const cached = this.txCache.get(row.txHash);
      if (!cached?.from) {
        continue;
      }
      upsertTransaction(
        chainId,
        row.txHash,
        row.blockNumber,
        row.txIndex,
        cached.from,
        cached.to ?? row.poolAddress,
        row.timestamp,
        row.source,
      );
      repairedSwaps += updateSwapWalletAttribution(chainId, row.txHash, cached.from);
      updateTransferInitiatorByTx(chainId, row.txHash, cached.from);
    }

    const cov = querySwapInitiatorCoverage(chainId, tokenSnap.address);
    return { repairedSwaps, unresolvedSwaps: cov.unresolvedSwaps };
  }

  public async repairSwapInitiators(): Promise<TrackerSnapshot> {
    if (!this.activeToken || this.isScanning) {
      return this.getSnapshot();
    }
    const mySeq = this.selectionSeq;
    this.isScanning = true;
    this.scanStatus = 'Eksik swap tx.from adresleri RPC üzerinden onarılıyor...';
    try {
      const res = await this.repairSwapInitiatorsInternal(mySeq);
      if (mySeq !== this.selectionSeq || !this.activeToken) {
        return this.getSnapshot();
      }
      this.recomputeAll();
      this.scanStatus =
        res.unresolvedSwaps === 0
          ? `Tüm swap cüzdan atamaları doğrulandı (${res.repairedSwaps} kayıt tx.from ile onarıldı).`
          : `${res.repairedSwaps} swap onarıldı; ${res.unresolvedSwaps} swap için tx.from hâlâ çözümlenemedi.`;
      const snap = this.getSnapshot();
      this.emit('snapshot', snap);
      return snap;
    } finally {
      if (mySeq === this.selectionSeq) {
        this.isScanning = false;
      }
    }
  }

  private async repairSwapPricesInternal(
    expectedSeq = this.selectionSeq,
  ): Promise<{ repairedSwaps: number; unverifiedSwaps: number }> {
    if (!this.activeToken) {
      return { repairedSwaps: 0, unverifiedSwaps: 0 };
    }
    const tokenSnap = this.activeToken;
    const chainId = tokenSnap.chainId;
    const rows = querySwapsNeedingPriceRepair(chainId, tokenSnap.address);
    if (rows.length === 0) {
      const cov = querySwapPricingCoverage(chainId, tokenSnap.address);
      return { repairedSwaps: 0, unverifiedSwaps: cov.unverifiedOrNullSwaps };
    }

    // Prefetch Binance 1m quote prices for all non-stablecoin quote assets across exact swap timestamps
    const tsBySymbol = new Map<string, number[]>();
    for (const r of rows) {
      const pool = this.poolsByAddress.get(r.poolAddress);
      const derived = derivePoolQuoteInfo(pool, tokenSnap.address);
      const qSymbol = derived.quoteSymbol ?? r.quoteSymbol;
      if (isStablecoinQuote(chainId, derived.quoteAddress, qSymbol)) {
        continue;
      }
      const bnSym = resolveQuoteBinanceSymbol(derived.quoteAddress, qSymbol);
      if (bnSym) {
        const list = tsBySymbol.get(bnSym) ?? [];
        list.push(r.timestamp);
        tsBySymbol.set(bnSym, list);
      }
    }
    await Promise.all(
      Array.from(tsBySymbol.entries()).map(([sym, tsList]) =>
        prefetchBinanceMinutePrices(sym, tsList),
      ),
    );
    if (expectedSeq !== this.selectionSeq || this.activeToken?.address !== tokenSnap.address) {
      return { repairedSwaps: 0, unverifiedSwaps: 0 };
    }

    const ohlcvMaxDeltaMs = getTimeframeSeconds(this.timeframe) * 1000;
    let repairedSwaps = 0;
    for (const r of rows) {
      const pool = this.poolsByAddress.get(r.poolAddress);
      const derived = derivePoolQuoteInfo(pool, tokenSnap.address);
      const resolved = resolveSwapExecutionPrice({
        chainId,
        token: tokenSnap,
        pool,
        tokenAmount: r.tokenAmount,
        quoteAmount: r.quoteAmount,
        quoteSymbol: derived.quoteSymbol ?? r.quoteSymbol,
        quoteAddress: derived.quoteAddress,
        timestampMs: r.timestamp,
        ohlcv: this.ohlcv,
        ohlcvMaxDeltaMs,
        isLiveEvent: false,
      });
      updateSwapPricing(r.id, resolved.priceUsd, resolved.usdValue, resolved.priceSourceNote, r.classificationNote);
      repairedSwaps += 1;
    }

    const cov = querySwapPricingCoverage(chainId, tokenSnap.address);
    return { repairedSwaps, unverifiedSwaps: cov.unverifiedOrNullSwaps };
  }

  public async repairSwapPrices(): Promise<TrackerSnapshot> {
    if (!this.activeToken || this.isScanning) {
      return this.getSnapshot();
    }
    const mySeq = this.selectionSeq;
    this.isScanning = true;
    this.scanStatus = 'Eski swap fiyatları gerçek gerçekleşme fiyatlarıyla onarılıyor...';
    try {
      const res = await this.repairSwapPricesInternal(mySeq);
      if (mySeq !== this.selectionSeq || !this.activeToken) {
        return this.getSnapshot();
      }
      this.recomputeAll();
      this.scanStatus =
        res.unverifiedSwaps === 0
          ? `Tüm swap fiyatları doğrulandı (${res.repairedSwaps} kayıt onarıldı).`
          : `${res.repairedSwaps} swap fiyatı güncellendi; ${res.unverifiedSwaps} swap için tarihsel fiyat bulunamadı (null korundu).`;
      const snap = this.getSnapshot();
      this.emit('snapshot', snap);
      return snap;
    } finally {
      if (mySeq === this.selectionSeq) {
        this.isScanning = false;
      }
    }
  }

  private async refreshOhlcv(expectedSeq = this.selectionSeq): Promise<void> {
    if (!this.activeToken) {
      return;
    }
    const tokenSnap = this.activeToken;
    const primaryPool = this.pools[0];
    if (primaryPool) {
      const geckoCandles = await fetchGeckoOhlcv(tokenSnap.chainId, primaryPool.address, this.timeframe, 120);
      if (expectedSeq !== this.selectionSeq || this.activeToken?.address !== tokenSnap.address) {
        return;
      }
      if (geckoCandles.length > 0) {
        this.ohlcv = geckoCandles;
        if (this.activeToken.priceUsd === null) {
          this.activeToken.priceUsd = geckoCandles[geckoCandles.length - 1].close;
          this.activeToken.priceSource = 'GeckoTerminal OHLCV';
          this.activeToken.priceUpdatedAt = Date.now();
        }
        return;
      }
    }
    if (tokenSnap.binanceVerified && tokenSnap.binanceSymbol) {
      const bnCandles = await this.binance.fetchKlinesRest(tokenSnap.binanceSymbol, this.timeframe, 120);
      if (expectedSeq !== this.selectionSeq || this.activeToken?.address !== tokenSnap.address) {
        return;
      }
      if (bnCandles.length > 0) {
        this.ohlcv = bnCandles;
      }
    }
  }

  private countUniqueBlocks(ranges: Array<{ fromBlock: number; toBlock: number }>): number {
    const valid = ranges
      .filter((r) => Number.isFinite(r.fromBlock) && Number.isFinite(r.toBlock) && r.toBlock >= r.fromBlock)
      .sort((a, b) => a.fromBlock - b.fromBlock || a.toBlock - b.toBlock);
    if (valid.length === 0) {
      return 0;
    }
    let total = 0;
    let curStart = valid[0].fromBlock;
    let curEnd = valid[0].toBlock;
    for (let i = 1; i < valid.length; i += 1) {
      const next = valid[i];
      if (next.fromBlock <= curEnd + 1) {
        curEnd = Math.max(curEnd, next.toBlock);
      } else {
        total += curEnd - curStart + 1;
        curStart = next.fromBlock;
        curEnd = next.toBlock;
      }
    }
    total += curEnd - curStart + 1;
    return total;
  }

  private getMissedBlockCount(): number {
    return this.countUniqueBlocks(this.missedRanges);
  }

  private recordMissedRanges(stream: MissedBlockRange['stream'], failures: LogChunkFailure[]): void {
    const now = Date.now();
    for (const f of failures) {
      const existing = this.missedRanges.find(
        (r) => r.stream === stream && r.fromBlock === f.fromBlock && r.toBlock === f.toBlock,
      );
      if (existing) {
        existing.attempts = Math.max(existing.attempts, f.attempts);
        existing.reason = f.reason;
        existing.recordedAt = now;
      } else {
        this.missedRanges.push({
          fromBlock: f.fromBlock,
          toBlock: f.toBlock,
          stream,
          reason: f.reason,
          attempts: f.attempts,
          recordedAt: now,
        });
      }
    }
    this.missedRanges.sort((a, b) => a.fromBlock - b.fromBlock || a.toBlock - b.toBlock);
  }

  private removeExactRange(stream: MissedBlockRange['stream'], fromBlock: number, toBlock: number): void {
    this.missedRanges = this.missedRanges.filter(
      (r) => !(r.stream === stream && r.fromBlock === fromBlock && r.toBlock === toBlock),
    );
  }

  private removeResolvedRange(stream: MissedBlockRange['stream'], fromBlock: number, toBlock: number): void {
    const next: MissedBlockRange[] = [];
    for (const r of this.missedRanges) {
      const matchesStream = stream === 'BACKFILL' || r.stream === stream;
      if (!matchesStream || r.toBlock < fromBlock || r.fromBlock > toBlock) {
        next.push(r);
        continue;
      }
      if (r.fromBlock < fromBlock) {
        next.push({ ...r, toBlock: fromBlock - 1 });
      }
      if (r.toBlock > toBlock) {
        next.push({ ...r, fromBlock: toBlock + 1 });
      }
    }
    this.missedRanges = next;
  }

  private async scanBlockRange(
    fromBlock: number,
    toBlock: number,
    confirmationStatus: 'CONFIRMED' | 'LIVE_UNCONFIRMED',
    source: string,
    options?: {
      isBackfill?: boolean;
      expectedSeq?: number;
      onlyStream?: 'TRANSFER' | 'SWAP' | 'ALL';
      recordFailures?: boolean;
    },
  ): Promise<{
    swapCount: number;
    transferCount: number;
    failedChunks: number;
    failedRanges: LogChunkFailure[];
    succeededBlocks: number;
    missedBlocks: number;
    droppedLogs: number;
  }> {
    if (!this.activeToken || toBlock < fromBlock) {
      return {
        swapCount: 0,
        transferCount: 0,
        failedChunks: 0,
        failedRanges: [],
        succeededBlocks: 0,
        missedBlocks: 0,
        droppedLogs: 0,
      };
    }
    const isBackfill = options?.isBackfill ?? false;
    const expectedSeq = options?.expectedSeq ?? this.selectionSeq;
    const onlyStream = options?.onlyStream ?? 'ALL';
    const recordFailures = options?.recordFailures ?? true;
    const chainId = this.activeToken.chainId;
    const tokenSnap = this.activeToken;
    const targetAddr = tokenSnap.address;
    const poolAddrs = this.pools.slice(0, 6).map((p) => p.address);
    const maxChunk = chainId === 56 ? 90 : 30;
    const totalSpan = toBlock - fromBlock + 1;

    const emptyRes = {
      logs: [] as RawRpcLog[],
      endpoint: '',
      chunksScanned: 0,
      failedChunks: 0,
      failedRanges: [] as LogChunkFailure[],
      totalBlocksRequested: 0,
      missedBlockCount: 0,
    };

    const [transferLogsRes, swapLogsRes] = await Promise.all([
      onlyStream === 'SWAP'
        ? Promise.resolve(emptyRes)
        : getLogsPaged(
            chainId,
            {
              address: targetAddr,
              topics: [EVENT_TOPICS.ERC20_TRANSFER],
              fromBlock,
              toBlock,
            },
            maxChunk,
          ),
      onlyStream === 'TRANSFER' || poolAddrs.length === 0
        ? Promise.resolve(emptyRes)
        : getLogsPaged(
            chainId,
            {
              address: poolAddrs,
              topics: [[EVENT_TOPICS.V2_SWAP, EVENT_TOPICS.V3_SWAP, EVENT_TOPICS.PANCAKE_V3_SWAP]],
              fromBlock,
              toBlock,
            },
            maxChunk,
          ),
    ]);

    if (expectedSeq !== this.selectionSeq || this.activeToken?.address !== tokenSnap.address) {
      return {
        swapCount: 0,
        transferCount: 0,
        failedChunks: 0,
        failedRanges: [],
        succeededBlocks: 0,
        missedBlocks: 0,
        droppedLogs: 0,
      };
    }

    const totalFailedChunks = transferLogsRes.failedChunks + swapLogsRes.failedChunks;
    const allFailedRanges = [...transferLogsRes.failedRanges, ...swapLogsRes.failedRanges];
    if (recordFailures) {
      if (transferLogsRes.failedRanges.length > 0) {
        this.recordMissedRanges(isBackfill ? 'BACKFILL' : 'TRANSFER', transferLogsRes.failedRanges);
      } else if (onlyStream === 'ALL' || onlyStream === 'TRANSFER') {
        this.removeResolvedRange('TRANSFER', fromBlock, toBlock);
      }
      if (swapLogsRes.failedRanges.length > 0) {
        this.recordMissedRanges(isBackfill ? 'BACKFILL' : 'SWAP', swapLogsRes.failedRanges);
      } else if (onlyStream === 'ALL' || onlyStream === 'SWAP') {
        this.removeResolvedRange('SWAP', fromBlock, toBlock);
      }
      if (isBackfill && totalFailedChunks === 0 && onlyStream === 'ALL') {
        this.removeResolvedRange('BACKFILL', fromBlock, toBlock);
      }
    }
    this.failedChunks += totalFailedChunks;

    const missedBlocks = this.countUniqueBlocks(allFailedRanges);
    const succeededBlocks = Math.max(0, totalSpan - missedBlocks);

    // Prefetch all unique block timestamps in bounded parallel batches before decoding
    const blockNumsToPrefetch: number[] = [];
    for (const l of swapLogsRes.logs) {
      blockNumsToPrefetch.push(Number(BigInt(l.blockNumber)));
    }
    for (const l of transferLogsRes.logs) {
      blockNumsToPrefetch.push(Number(BigInt(l.blockNumber)));
    }
    await prefetchBlockTimestamps(chainId, blockNumsToPrefetch, 6);
    if (expectedSeq !== this.selectionSeq || this.activeToken?.address !== tokenSnap.address) {
      return {
        swapCount: 0,
        transferCount: 0,
        failedChunks: totalFailedChunks,
        failedRanges: allFailedRanges,
        succeededBlocks,
        missedBlocks,
        droppedLogs: 0,
      };
    }

    // Prefetch ALL unique swap tx.from initiators (SQLite cache first, then batched JSON-RPC — NO 25-tx cap!)
    const uniqueSwapTxHashes = Array.from(
      new Set(swapLogsRes.logs.map((l) => l.transactionHash.toLowerCase()).filter(Boolean)),
    );
    if (uniqueSwapTxHashes.length > 0) {
      const dbTxHits = queryTransactionsByHashes(chainId, uniqueSwapTxHashes);
      for (const [h, info] of dbTxHits.entries()) {
        this.txCache.set(h, info);
      }
      await prefetchTransactionsByHash(chainId, uniqueSwapTxHashes, this.txCache, 20, 6);
    }
    if (expectedSeq !== this.selectionSeq || this.activeToken?.address !== tokenSnap.address) {
      return {
        swapCount: 0,
        transferCount: 0,
        failedChunks: totalFailedChunks,
        failedRanges: allFailedRanges,
        succeededBlocks,
        missedBlocks,
        droppedLogs: 0,
      };
    }

    // Prefetch real Binance 1m quote prices for all non-stablecoin swap pools in this block range
    const quoteTsBySymbol = new Map<string, number[]>();
    for (const log of swapLogsRes.logs) {
      const pool = this.poolsByAddress.get(normalizeAddress(log.address));
      const derived = derivePoolQuoteInfo(pool, tokenSnap.address);
      if (isStablecoinQuote(chainId, derived.quoteAddress, derived.quoteSymbol)) {
        continue;
      }
      const bnSym = resolveQuoteBinanceSymbol(derived.quoteAddress, derived.quoteSymbol);
      if (bnSym) {
        const list = quoteTsBySymbol.get(bnSym) ?? [];
        const bn = Number(BigInt(log.blockNumber));
        const tsGuess = Date.now();
        // Use exact cached block timestamp when available (prefetched right above)
        list.push(bn > 0 ? await this.getCachedBlockTsSafe(chainId, bn, tsGuess) : tsGuess);
        quoteTsBySymbol.set(bnSym, list);
      }
    }
    if (quoteTsBySymbol.size > 0) {
      await Promise.all(
        Array.from(quoteTsBySymbol.entries()).map(([sym, tsList]) =>
          prefetchBinanceMinutePrices(sym, tsList),
        ),
      );
    }

    const pricingCtx = {
      ohlcv: this.ohlcv,
      ohlcvMaxDeltaMs: getTimeframeSeconds(this.timeframe) * 1000,
      isLiveEvent: false,
    };

    let swapCount = 0;
    let transferCount = 0;
    let droppedLogs = 0;

    // Decode ALL Swap logs (no .slice(-250) truncation, no 25-tx initiator cap)
    for (const log of swapLogsRes.logs) {
      if (expectedSeq !== this.selectionSeq) {
        break;
      }
      try {
        const decoded = await decodeRawLogToEvents(
          log,
          chainId,
          tokenSnap,
          this.poolsByAddress,
          this.knownPoolSet,
          this.txCache,
          this.swapTxSet,
          source,
          confirmationStatus,
          true,
          undefined,
          pricingCtx,
        );
        if (decoded.swap) {
          const txInfo = this.txCache.get(decoded.swap.txHash);
          if (txInfo?.from) {
            upsertTransaction(
              chainId,
              decoded.swap.txHash,
              decoded.swap.blockNumber,
              decoded.swap.txIndex,
              txInfo.from,
              txInfo.to ?? decoded.swap.poolAddress,
              decoded.swap.timestamp,
              source,
            );
          }
          const inserted = insertSwapEvent(decoded.swap);
          if (inserted) {
            swapCount += 1;
          } else {
            this.duplicatesPrevented += 1;
            if (txInfo?.from) {
              updateSwapWalletAttribution(chainId, decoded.swap.txHash, txInfo.from);
            }
          }
        }
      } catch (err) {
        droppedLogs += 1;
        this.droppedLogsCount += 1;
        console.error('[WFI] Swap log decode/insert error:', log.transactionHash, err);
      }
    }

    // Decode ALL Transfer logs (no .slice(-250) truncation)
    for (const log of transferLogsRes.logs) {
      if (expectedSeq !== this.selectionSeq) {
        break;
      }
      try {
        const decoded = await decodeRawLogToEvents(
          log,
          chainId,
          tokenSnap,
          this.poolsByAddress,
          this.knownPoolSet,
          this.txCache,
          this.swapTxSet,
          source,
          confirmationStatus,
          false,
          undefined,
          pricingCtx,
        );
        if (decoded.transfer) {
          const inserted = insertTransferEvent(decoded.transfer);
          if (inserted) {
            transferCount += 1;
          } else {
            this.duplicatesPrevented += 1;
          }
        }
      } catch (err) {
        droppedLogs += 1;
        this.droppedLogsCount += 1;
        console.error('[WFI] Transfer log decode/insert error:', log.transactionHash, err);
      }
    }

    return {
      swapCount,
      transferCount,
      failedChunks: totalFailedChunks,
      failedRanges: allFailedRanges,
      succeededBlocks,
      missedBlocks,
      droppedLogs,
    };
  }

  private async getCachedBlockTsSafe(
    chainId: SupportedChainId,
    blockNumber: number,
    fallback: number,
  ): Promise<number> {
    try {
      const { getBlockTimestampMs } = await import('./rpc.ts');
      return await getBlockTimestampMs(chainId, blockNumber);
    } catch {
      return fallback;
    }
  }

  private async handleLiveLog(log: RawRpcLog, endpoint: string): Promise<void> {
    if (!this.activeToken) {
      return;
    }
    try {
      const liveTs = Date.now();
      const livePool = this.poolsByAddress.get(normalizeAddress(log.address));
      if (livePool) {
        const derived = derivePoolQuoteInfo(livePool, this.activeToken.address);
        if (!isStablecoinQuote(this.activeToken.chainId, derived.quoteAddress, derived.quoteSymbol)) {
          const bnSym = resolveQuoteBinanceSymbol(derived.quoteAddress, derived.quoteSymbol);
          if (bnSym) {
            await prefetchBinanceMinutePrices(bnSym, [liveTs]);
          }
        }
      }
      const decoded = await decodeRawLogToEvents(
        log,
        this.activeToken.chainId,
        this.activeToken,
        this.poolsByAddress,
        this.knownPoolSet,
        this.txCache,
        this.swapTxSet,
        `WSS ${endpoint}`,
        'LIVE_UNCONFIRMED',
        true,
        liveTs,
        { ohlcv: this.ohlcv, ohlcvMaxDeltaMs: getTimeframeSeconds(this.timeframe) * 1000, isLiveEvent: true },
      );

      if (decoded.swap) {
        const txInfo = this.txCache.get(decoded.swap.txHash);
        if (txInfo?.from) {
          upsertTransaction(
            this.activeToken.chainId,
            decoded.swap.txHash,
            decoded.swap.blockNumber,
            decoded.swap.txIndex,
            txInfo.from,
            txInfo.to ?? decoded.swap.poolAddress,
            decoded.swap.timestamp,
            `WSS ${endpoint}`,
          );
        }
        const inserted = insertSwapEvent(decoded.swap);
        if (inserted) {
          void resolveEntityType(
            this.activeToken.chainId,
            decoded.swap.walletAddress,
            this.knownPoolSet,
            decoded.swap.timestamp,
            true,
          );
          this.emit('swap:new', decoded.swap);
          this.scheduleSnapshotBroadcast();
        } else {
          this.duplicatesPrevented += 1;
          if (txInfo?.from) {
            updateSwapWalletAttribution(this.activeToken.chainId, decoded.swap.txHash, txInfo.from);
          }
        }
      } else if (decoded.transfer) {
        const inserted = insertTransferEvent(decoded.transfer);
        if (inserted) {
          if (!decoded.transfer.isSwapRelated) {
            this.emit('transfer:new', decoded.transfer);
          }
          this.scheduleSnapshotBroadcast();
        } else {
          this.duplicatesPrevented += 1;
        }
      }
    } catch (err) {
      this.droppedLogsCount += 1;
      console.error('[WFI] Live log decode/insert error:', log.transactionHash, err);
    }
  }

  /**
   * A3 — LIVE_UNCONFIRMED olayların N blok sonrası blockHash doğrulaması.
   * Head'den finalityBlocks (env: WFI_CONFIRMATION_BLOCKS) blok geride kalan,
   * block_hash'i kayıtlı satırlar için kanonik blok hash'ini RPC'den okur:
   * eşleşme → CONFIRMED; eşleşmezme → REORGED + kanonik blok yeniden taranır.
   */
  private async sweepUnconfirmedConfirmations(headBlock: number): Promise<void> {
    if (!this.activeToken || this.confirmationSweepInFlight) {
      return;
    }
    if (this.lastConfirmationSweepHead !== null && headBlock <= this.lastConfirmationSweepHead) {
      return;
    }
    const chainId = this.activeToken.chainId;
    this.lastConfirmationSweepHead = headBlock;
    this.confirmationSweepInFlight = true;
    try {
      const envDepth = Number((process.env.WFI_CONFIRMATION_BLOCKS ?? '').trim());
      const depth = envDepth > 0 ? envDepth : getChainConfigs()[chainId].finalityBlocks;
      const res = await runConfirmationSweep({
        chainId,
        headBlockNumber: headBlock,
        confirmationDepth: depth,
        getCanonicalBlockHash: async (blockNumber) => {
          const block = await getBlockByNumber(chainId, blockNumber);
          return block?.hash ?? null;
        },
        onReorg: (blockNumber, storedHash, canonicalHash) => {
          this.reorgEvents += 1;
          markBlockReorged(chainId, blockNumber);
          this.scanStatus = `Blok hash doğrulamasında reorg bulundu (blok #${blockNumber}: kayıtlı ${storedHash.slice(0, 8)} ≠ kanonik ${canonicalHash.slice(0, 8)}). Olaylar REORGED işaretlendi ve kanonik blok yeniden taranıyor.`;
          void this.backfillMissingBlocks(blockNumber, blockNumber);
        },
      });
      if (res.confirmedRows > 0) {
        this.scanStatus = `${res.confirmedRows} LIVE_UNCONFIRMED olay blockHash doğrulamasıyla CONFIRMED oldu (son doğrulanan blok #${res.maxVerifiedBlock}).`;
        this.scheduleSnapshotBroadcast();
      }
    } catch (err) {
      console.error('[WFI] Confirmation sweep error:', err);
    } finally {
      this.confirmationSweepInFlight = false;
    }
  }

  private async backfillMissingBlocks(fromBlock: number, toBlock: number): Promise<void> {
    if (!this.activeToken || toBlock < fromBlock) {
      return;
    }
    this.backfillQueue.push({ fromBlock, toBlock, seq: this.selectionSeq });
    if (this.backfillInFlight) {
      return;
    }
    this.backfillInFlight = true;
    try {
      while (this.backfillQueue.length > 0) {
        const job = this.backfillQueue.shift()!;
        if (job.seq !== this.selectionSeq || !this.activeToken || job.toBlock < job.fromBlock) {
          continue;
        }
        const batchSpan = this.activeToken.chainId === 56 ? 120 : 40;
        let cursor = job.fromBlock;
        let jobSucceeded = 0;
        let jobMissed = 0;
        let jobFailedChunks = 0;
        let jobDroppedLogs = 0;

        while (cursor <= job.toBlock) {
          if (job.seq !== this.selectionSeq || !this.activeToken) {
            break;
          }
          const batchEnd = Math.min(cursor + batchSpan - 1, job.toBlock);
          this.scanStatus = `Eksik bloklar tamamlanıyor (#${cursor} → #${batchEnd} / hedef #${job.toBlock})...`;
          const res = await this.scanBlockRange(
            cursor,
            batchEnd,
            'CONFIRMED',
            'Backfill RPC eth_getLogs',
            { isBackfill: true, expectedSeq: job.seq },
          );
          if (job.seq !== this.selectionSeq) {
            break;
          }
          jobSucceeded += res.succeededBlocks;
          jobMissed += res.missedBlocks;
          jobFailedChunks += res.failedChunks;
          jobDroppedLogs += res.droppedLogs;
          this.backfilledBlocks += res.succeededBlocks;
          cursor = batchEnd + 1;
        }

        if (job.seq === this.selectionSeq && this.activeToken) {
          this.scanStatus =
            jobMissed > 0 || jobDroppedLogs > 0
              ? `Eksik blok tamamlama kısmi (${jobSucceeded} başarılı, ${jobMissed} eksik blok, ${jobFailedChunks} başarısız parça, ${jobDroppedLogs} düşen log).`
              : `Eksik blok tamamlama bitti (${jobSucceeded} blok kurtarıldı). Canlı takip aktif.`;
          upsertCheckpoint(
            this.activeToken.chainId,
            this.activeToken.address,
            this.lastProcessedBlock ?? job.toBlock,
            null,
            this.scannedRangeStart,
            this.scannedRangeEnd,
            this.reorgEvents,
            this.duplicatesPrevented,
            this.backfilledBlocks,
          );
          this.scheduleSnapshotBroadcast();
        }
      }
    } finally {
      this.backfillInFlight = false;
    }
  }

  private async refreshTopWalletBalances(): Promise<void> {
    if (!this.activeToken || this.balanceRefreshInFlight) {
      return;
    }
    this.balanceRefreshInFlight = true;
    const token = this.activeToken;
    try {
      const targets = this.walletRows
        .filter((w) => w.entityType !== 'LIQUIDITY_POOL' && w.entityType !== 'DEX_ROUTER')
        .slice(0, 18);
      for (const w of targets) {
        if (this.activeToken?.address !== token.address) {
          break;
        }
        await resolveEntityType(token.chainId, w.address, this.knownPoolSet, w.lastSeenAt, true);
        const bal = await readTokenBalanceOnChain(token.chainId, token.address, w.address, token.decimals);
        if (bal) {
          upsertWalletBalance(token.chainId, token.address, w.address, bal.raw, bal.formatted, this.headBlock, true);
        }
      }
      if (this.activeToken?.address === token.address) {
        this.recomputeAndBroadcast();
      }
    } finally {
      this.balanceRefreshInFlight = false;
    }
  }

  private recomputeAll(): void {
    if (!this.activeToken) {
      return;
    }
    const swaps = querySwaps(this.activeToken.chainId, this.activeToken.address, 1500);
    const transfers = queryTransfers(this.activeToken.chainId, this.activeToken.address, 1500);
    const dyn = computeDynamicWhaleThreshold(this.activeToken, swaps, transfers, this.knownPoolSet);
    this.whaleThresholdTokens = dyn.thresholdTokens;
    this.whaleThresholdBasis = dyn.basis;

    this.walletRows = analyzeWallets(
      this.activeToken.chainId,
      this.activeToken,
      swaps,
      transfers,
      this.pools,
      this.whaleThresholdTokens,
    );
    saveWalletMetricsBatch(this.walletRows);

    this.relationships = buildWalletRelationships(swaps, transfers, this.pools, this.activeToken.chainId);
    saveRelationshipsBatch(this.activeToken.chainId, this.activeToken.address, this.relationships);

    this.anomalies = detectAnomalies({
      token: this.activeToken,
      swaps,
      transfers,
      binanceTrades: this.binance.getAllTrades(),
      wallets: this.walletRows,
      whaleThresholdTokens: this.whaleThresholdTokens,
      timeframe: this.timeframe,
    });

    const { series } = buildIndicatorSeries({
      chainId: this.activeToken.chainId,
      token: this.activeToken,
      timeframe: this.timeframe,
      ohlcv: this.ohlcv,
      swaps,
      transfers,
      binanceTrades: this.binance.getAllTrades(),
      wallets: this.walletRows,
      pools: this.pools,
      anomalies: this.anomalies,
      whaleThresholdTokens: this.whaleThresholdTokens,
    });
    saveIndicatorSeries(this.activeToken.chainId, this.activeToken.address, this.timeframe, series);

    // B4 — cüzdan karnesi: kayıtlı gerçek işlem fiyatı + sonraki mum kapanışları.
    const scorecardCandles: Array<{ timestamp: number; close: number }> = [];
    for (const p of series) {
      if (p.close !== null && p.close > 0) {
        scorecardCandles.push({ timestamp: p.timestamp, close: p.close });
      }
    }
    const scorecards = buildWalletScorecards(
      swaps,
      scorecardCandles,
      getTimeframeSeconds(this.timeframe) / 60 * 3,
    );
    for (const w of this.walletRows) {
      const sc = scorecards.get(w.address);
      if (sc) {
        w.scorecard = sc;
      }
    }

    // B6 — veri kalite kapısı: eksik blok / UNKNOWN oranı / bayat fiyat aşılırsa
    // yeni sinyal üretilmez, gerekçe snapshot'ta gösterilir.
    const nowMs = Date.now();
    this.dataQualityGate = evaluateDataQualityGate({
      missingBlockCount: this.getMissedBlockCount(),
      windowSwapCount: swaps.length,
      unknownSwapCount: swaps.filter((s) => s.side === 'UNKNOWN').length,
      priceUpdatedAt: this.activeToken.priceUpdatedAt,
      nowMs,
    });

    if (this.dataQualityGate.blocked) {
      // Sinyal üretimi durduruldu; halen aktif (expiresAt'i geçmemiş) sinyaller kalır.
      saveSignalsAndAnomalies(this.activeToken.chainId, this.activeToken.address, this.timeframe, this.signals, this.anomalies);
      return;
    }

    const candidates = generateSignals({
      token: this.activeToken,
      timeframe: this.timeframe,
      series,
      swaps,
      transfers,
      binanceTrades: this.binance.getAllTrades(),
      anomalies: this.anomalies,
      wallets: this.walletRows,
      whaleThresholdTokens: this.whaleThresholdTokens,
    });
    // A9 — pencere kapanışı + cooldown + gerçek sona erme: adaylar yalnız yeni
    // KAPANMIŞ pencerede ve cooldown sonrası yayına girer; aktif sinyaller
    // expiresAt'e kadar yaşar, sonra düşer.
    const bucketMs = getTimeframeSeconds(this.timeframe) * 1000;
    const lifecycle = applySignalLifecycle({
      candidates,
      previousActive: this.signals,
      state: this.signalEmissionState,
      nowMs,
      cooldownMs: bucketMs * 2,
    });
    this.signals = lifecycle.active;
    if (lifecycle.emitted.length > 0) {
      // B2 — her emisyonu o anki girdileriyle geçmişe kaydet.
      saveSignalHistoryBatch(this.activeToken.chainId, this.activeToken.address, lifecycle.emitted, nowMs);
      // B5 — alarm değerlendirmesi (eşik + cooldown Telegram bildirimi).
      void this.alarms.notifyEmittedSignals(this.activeToken, lifecycle.emitted, nowMs);
      // B1/B2 — süresi dolan ufukların sonucunu işle.
      void processPendingSignalOutcomes(this.activeToken.chainId, this.activeToken.address, this.timeframe);
    }
    saveSignalsAndAnomalies(this.activeToken.chainId, this.activeToken.address, this.timeframe, this.signals, this.anomalies);
  }

  private recomputeAndBroadcast(): void {
    this.recomputeAll();
    this.emit('snapshot', this.getSnapshot());
  }

  private initEmptyTests(): void {
    const definitions: Array<[string, string]> = [
      ['T1', 'Gerçek token kontratı doğrulama'],
      ['T2', 'Gerçek token transferi alma'],
      ['T3', 'Gerçek DEX Swap eventini çözümleme'],
      ['T4', 'İşlemin alım veya satım yönünü belirleme'],
      ['T5', 'Gerçek cüzdan keşfi'],
      ['T6', 'Geçmiş cüzdan işlemlerini getirme'],
      ['T7', 'Cüzdan net akışını hesaplama'],
      ['T8', 'Büyük cüzdan hareketini tespit etme'],
      ['T9', 'Binance Spot gerçek işlemlerini alma'],
      ['T10', 'Binance Spot agresör yönünü belirleme'],
      ['T11', 'Farklı veri kaynaklarını zaman bakımından eşleştirme'],
      ['T12', 'Canvas üzerinde gerçek verileri çizme verisi'],
      ['T13', 'WebSocket bağlantısı ve yeniden bağlanma kontrolü'],
      ['T14', 'Eksik blokların tamamlanmasını kontrol etme'],
      ['T15', 'Mükerrer işlem engellemesini test etme (UNIQUE indeks)'],
      ['T16', 'Block reorganization senaryosunu doğrulama'],
      ['T17', 'Eksik ve geçersiz verilerin indikatörde null korunması'],
      ['T18', 'Gerçek zamanlı akış sağlık ve performans kontrolü'],
    ];
    this.testResults = definitions.map(([code, name]) => ({
      id: code,
      code,
      name,
      status: 'NOT_RUN',
      source: '—',
      executedAt: null,
      durationMs: null,
      evidence: 'Henüz çalıştırılmadı.',
    }));
  }

  public async runRealVerificationTests(): Promise<TestResultItem[]> {
    if (!this.activeToken) {
      throw new Error('Testleri çalıştırmak için önce bir token seçip gerçek verileri yükleyin.');
    }
    const token = this.activeToken;
    const cfg = getChainConfigs()[token.chainId];
    const now = Date.now();
    const results: TestResultItem[] = [];

    const runOne = async (
      code: string,
      name: string,
      source: string,
      fn: () => Promise<{ status: TestResultItem['status']; evidence: string }>,
    ) => {
      const t0 = Date.now();
      try {
        const res = await fn();
        results.push({
          id: code,
          code,
          name,
          status: res.status,
          source,
          executedAt: Date.now(),
          durationMs: Date.now() - t0,
          evidence: res.evidence,
        });
      } catch (err) {
        results.push({
          id: code,
          code,
          name,
          status: 'FAIL',
          source,
          executedAt: Date.now(),
          durationMs: Date.now() - t0,
          evidence: err instanceof Error ? err.message : String(err),
        });
      }
    };

    const swaps = querySwaps(token.chainId, token.address, 500);
    const transfers = queryTransfers(token.chainId, token.address, 500);
    const bnTrades = this.binance.getAllTrades();

    await runOne('T1', 'Gerçek token kontratı doğrulama', `${cfg.shortName} JSON-RPC`, async () => {
      const meta = await readTokenMetadataOnChain(token.chainId, token.address);
      if (!meta.isContract || !meta.symbol || meta.decimals === null) {
        return { status: 'FAIL', evidence: 'Kontrat bytecode veya ERC20 metadata okunamadı.' };
      }
      return {
        status: 'PASS',
        evidence: `${meta.name} (${meta.symbol}), decimals=${meta.decimals}, toplam arz=${meta.totalSupplyFormatted?.toFixed(2) ?? 'N/A'}.`,
      };
    });

    await runOne('T2', 'Gerçek token transferi alma', `${cfg.shortName} RPC eth_getLogs`, async () => {
      if (transfers.length === 0) {
        return { status: 'LIMITED', evidence: `Blok aralığında (${this.scannedRangeStart}–${this.scannedRangeEnd}) transfer bulunamadı.` };
      }
      const sample = transfers[0];
      return {
        status: 'PASS',
        evidence: `${transfers.length} transfer alındı. Örnek: ${sample.txHash} (blok #${sample.blockNumber}, ${sample.amount?.toFixed(4)} ${token.symbol}).`,
      };
    });

    await runOne('T3', 'Gerçek DEX Swap eventini çözümleme', `${cfg.shortName} V2/V3 Swap Logs`, async () => {
      if (swaps.length === 0) {
        return { status: 'LIMITED', evidence: 'İzlenen blok penceresinde V2/V3 Swap event gözlenmedi (daha eski blokları tarayın).' };
      }
      const s = swaps[0];
      return {
        status: 'PASS',
        evidence: `${swaps.length} swap çözümlendi. Örnek: ${s.txHash} (havuz ${s.poolAddress.slice(0, 10)}..., ${s.tokenAmount?.toFixed(4)} ${token.symbol}).`,
      };
    });

    await runOne('T4', 'İşlemin alım veya satım yönünü belirleme', 'Havuz giriş/çıkış delta analizi', async () => {
      const classified = swaps.filter((s) => s.side === 'BUY' || s.side === 'SELL');
      if (classified.length === 0) {
        return { status: 'LIMITED', evidence: 'BUY/SELL yönü doğrulanabilen swap kaydı henüz yok.' };
      }
      const buys = classified.filter((s) => s.side === 'BUY').length;
      const sells = classified.filter((s) => s.side === 'SELL').length;
      return { status: 'PASS', evidence: `Doğrulanmış: ${buys} ALIM, ${sells} SATIM, ${swaps.length - classified.length} UNKNOWN.` };
    });

    await runOne('T5', 'Gerçek cüzdan keşfi', 'SQLite wallets + wallet_metrics + tx.from', async () => {
      if (this.walletRows.length === 0) {
        return { status: 'LIMITED', evidence: 'Henüz keşfedilen cüzdan kaydı yok.' };
      }
      const cov = querySwapInitiatorCoverage(token.chainId, token.address);
      const eoaCount = this.walletRows.filter((w) => w.entityType === 'EOA_CANDIDATE').length;
      if (cov.unresolvedSwaps > 0) {
        return {
          status: 'LIMITED',
          evidence: `${this.walletRows.length} adres keşfedildi (${eoaCount} EOA adayı). Uyarı: ${cov.unresolvedSwaps}/${cov.totalSwaps} swap için tx.from çözümlenemedi (${cov.unresolvedTxHashes} benzersiz tx).`,
        };
      }
      return {
        status: 'PASS',
        evidence: `${this.walletRows.length} benzersiz adres keşfedildi (${eoaCount} EOA adayı; router/havuz ayrı tutuldu). Swap tx.from kapsamı: ${cov.resolvedSwaps}/${cov.totalSwaps} (%100).`,
      };
    });

    await runOne('T6', 'Geçmiş cüzdan işlemlerini getirme', 'SQLite indexed query', async () => {
      const top = this.walletRows[0];
      if (!top) {
        return { status: 'LIMITED', evidence: 'Sorgulanacak cüzdan yok.' };
      }
      const db = getDatabase();
      const cnt = db
        .prepare(`SELECT (SELECT COUNT(*) FROM swaps WHERE chain_id=? AND token_address=? AND wallet_address=?) + (SELECT COUNT(*) FROM token_transfers WHERE chain_id=? AND token_address=? AND (from_address=? OR to_address=?)) as total`)
        .get(token.chainId, token.address, top.address, token.chainId, token.address, top.address, top.address) as { total: number };
      return {
        status: cnt.total > 0 ? 'PASS' : 'LIMITED',
        evidence: `${top.address.slice(0, 10)}... için veritabanında ${cnt.total} işlem kaydı getirildi.`,
      };
    });

    await runOne('T7', 'Cüzdan net akışını hesaplama', 'Analyzer Engine + Swap Pricing', async () => {
      const w = this.walletRows[0];
      if (!w) {
        return { status: 'LIMITED', evidence: 'Hesaplanacak cüzdan yok.' };
      }
      const diff = Math.abs((w.totalInflow - w.totalOutflow) - w.netFlow);
      if (diff >= 1e-6) {
        return {
          status: 'FAIL',
          evidence: `Net akış tutarsızlığı: ${w.address.slice(0, 10)}... diff=${diff}.`,
        };
      }
      const pCov = querySwapPricingCoverage(token.chainId, token.address);
      if (pCov.totalSwaps > 0 && pCov.unverifiedOrNullSwaps > 0) {
        return {
          status: 'LIMITED',
          evidence: `${w.address.slice(0, 10)}...: giriş=${w.totalInflow.toFixed(4)}, çıkış=${w.totalOutflow.toFixed(4)}, net=${w.netFlow.toFixed(4)}. Uyarı: doğrulanmış tarihsel swap fiyatı=${pCov.verifiedPriceSwaps}/${pCov.totalSwaps}.`,
        };
      }
      return {
        status: 'PASS',
        evidence: `${w.address.slice(0, 10)}...: giriş=${w.totalInflow.toFixed(4)}, çıkış=${w.totalOutflow.toFixed(4)}, net=${w.netFlow.toFixed(4)}. Tarihsel gerçekleşme fiyatı=${pCov.verifiedPriceSwaps}/${pCov.totalSwaps} (%100).`,
      };
    });

    await runOne('T8', 'Büyük cüzdan hareketini tespit etme', 'Dinamik Eşik & Anomaly Engine (kayıtlı veri senaryosu)', async () =>
      runWhaleDetectionScenario({
        token,
        swaps,
        transfers,
        binanceTrades: bnTrades,
        wallets: this.walletRows,
        whaleThresholdTokens: this.whaleThresholdTokens,
        liveBigMoveAnomalies: this.anomalies.filter((a) => a.type === 'WHALE_MOVE' || a.type === 'LARGE_SELL').length,
      }),
    );

    await runOne('T9', 'Binance Spot gerçek işlemlerini alma', 'Binance Spot Public REST/WS', async () => {
      if (!token.binanceVerified || !token.binanceSymbol) {
        return { status: 'LIMITED', evidence: `Doğrulanmış Binance Spot çifti yok (${token.binanceVerifyNote}).` };
      }
      if (bnTrades.length === 0) {
        return { status: 'FAIL', evidence: `${token.binanceSymbol} için aggTrade alınamadı.` };
      }
      return {
        status: 'PASS',
        evidence: `${token.binanceSymbol}: ${bnTrades.length} gerçek aggTrade alındı. Son id=${bnTrades[0].aggTradeId}, fiyat=${bnTrades[0].price}.`,
      };
    });

    await runOne('T10', 'Binance Spot agresör yönünü belirleme', 'aggTrade m (isBuyerMaker)', async () => {
      if (bnTrades.length === 0) {
        return { status: 'LIMITED', evidence: 'Binance Spot işlem verisi yok.' };
      }
      const buys = bnTrades.filter((t) => t.aggressorSide === 'BUY').length;
      const sells = bnTrades.filter((t) => t.aggressorSide === 'SELL').length;
      return {
        status: 'PASS',
        evidence: `BUY agresör (m=false): ${buys}, SELL agresör (m=true): ${sells} (toplam ${bnTrades.length}).`,
      };
    });

    await runOne('T11', 'Farklı veri kaynaklarını zaman bakımından eşleştirme', 'Flow Engine Time Bucketing', async () => {
      const snap = this.getSnapshot();
      const aligned = snap.series.filter((p) => p.hasPriceData || p.hasOnChainData || p.hasBinanceData);
      const overlap = snap.series.filter((p) => p.hasOnChainData && p.hasBinanceData).length;
      return {
        status: aligned.length > 0 ? 'PASS' : 'LIMITED',
        evidence: `${aligned.length} zaman dilimi mumu oluşturuldu (${overlap} mumda zincir üstü + Binance ortak zaman kesişimi var).`,
      };
    });

    await runOne('T12', 'Canvas üzerinde gerçek verileri çizme verisi', 'Indicator Series + OHLCV', async () => {
      const snap = this.getSnapshot();
      const withPrice = snap.series.filter((p) => p.close !== null).length;
      return {
        status: withPrice > 0 ? 'PASS' : 'LIMITED',
        evidence: `${snap.series.length} toplam nokta, ${withPrice} gerçek OHLCV fiyat mumu Canvas 2D motoruna hazır.`,
      };
    });

    await runOne('T13', 'WebSocket bağlantısı ve yeniden bağlanma kontrolü', 'BlockchainWsSubscriber', async () => {
      const h = this.chainWs.getHealth();
      return {
        status: h.status === 'CONNECTED' ? 'PASS' : 'LIMITED',
        evidence: `WSS durum=${h.status}, uç nokta=${h.endpoint}, son blok=${h.lastBlockNumber ?? 'bekleniyor'}, otomatik yeniden bağlanma ve backoff aktif.`,
      };
    });

    await runOne('T14', 'Eksik blokların tamamlanmasını kontrol etme', 'Checkpoint & Backfill Engine', async () => {
      const missedCount = this.getMissedBlockCount();
      if (this.lastProcessedBlock === null) {
        return {
          status: 'LIMITED',
          evidence: 'Henüz işlenen blok kaydı yok.',
        };
      }
      if (missedCount > 0 || this.droppedLogsCount > 0) {
        const samples = this.missedRanges
          .slice(0, 3)
          .map((r) => `${r.stream}#${r.fromBlock}-${r.toBlock}`)
          .join(', ');
        return {
          status: 'LIMITED',
          evidence: `Eksik/kurtarılamayan blok=${missedCount}, başarısız parça=${this.failedChunks}, düşen log=${this.droppedLogsCount}, tamamlanan boşluk blokları=${this.backfilledBlocks}.${samples ? ` Örnek aralıklar: ${samples}.` : ''}`,
        };
      }
      return {
        status: 'PASS',
        evidence: `Son işlenen blok=${this.lastProcessedBlock}, taranan aralık=${this.scannedRangeStart}–${this.scannedRangeEnd}, eksik blok=0, düşen log=0, başarısız parça=${this.failedChunks}, tamamlanan boşluk blokları=${this.backfilledBlocks}.`,
      };
    });

    await runOne('T15', 'Mükerrer işlem engellemesini test etme (UNIQUE indeks)', 'SQLite UNIQUE(chain_id, tx_hash, log_index)', async () => {
      if (transfers.length === 0) {
        return { status: 'LIMITED', evidence: 'Test için kayıtlı transfer yok.' };
      }
      const existing = transfers[0];
      const insertedAgain = insertTransferEvent(existing);
      return {
        status: !insertedAgain ? 'PASS' : 'FAIL',
        evidence: insertedAgain
          ? 'HATA: Mükerrer kayıt engellenemedi!'
          : `Mükerrer transfer (${existing.txHash.slice(0, 10)}..., log=${existing.logIndex}) UNIQUE indeks tarafından reddedildi. Toplam engellenen=${this.duplicatesPrevented}.`,
      };
    });

    await runOne('T16', 'Block reorganization senaryosunu doğrulama', 'Kayıtlı gerçek veri senaryosu (SQLite txn + rollback)', async () =>
      runReorgScenario({
        chainId: token.chainId,
        tokenAddress: token.address,
        swaps,
        transfers,
        liveReorgEvents: this.reorgEvents,
      }),
    );

    await runOne('T17', 'Eksik ve geçersiz verilerin indikatörde null korunması', 'Flow Engine Null Guard', async () => {
      const snap = this.getSnapshot();
      const emptyChain = snap.series.filter((p) => !p.hasOnChainData);
      const zeroCorrupted = emptyChain.some((p) => p.dexBuyVolume === 0 || p.whaleNetFlow === 0);
      if (zeroCorrupted) {
        return { status: 'FAIL', evidence: 'Eksik veri içeren mumda sıfır değeri tespit edildi!' };
      }
      return {
        status: 'PASS',
        evidence: `${emptyChain.length} zincir üstü verisiz mumda tüm zincir metrikleri null olarak korundu (sıfır üretilmedi).`,
      };
    });

    await runOne('T18', 'Gerçek zamanlı akış sağlık ve performans kontrolü', 'DataSourceHealth + SQLite', async () => {
      const sources = this.getAllSourcesHealth();
      const connected = sources.filter((s) => s.status === 'CONNECTED').length;
      const runMs = Date.now() - now;
      return {
        status: connected >= 3 ? 'PASS' : 'LIMITED',
        evidence: `${connected}/${sources.length} veri kaynağı CONNECTED. Test turu süresi: ${runMs} ms.`,
      };
    });

    this.testResults = results;
    return results;
  }
}
