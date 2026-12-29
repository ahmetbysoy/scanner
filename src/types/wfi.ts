export type SupportedChainId = 56 | 1;

export type TimeframeKey = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export type AddressEntityType =
  | 'EOA_CANDIDATE'
  | 'SMART_CONTRACT'
  | 'DEX_ROUTER'
  | 'LIQUIDITY_POOL'
  | 'BRIDGE'
  | 'EXCHANGE'
  | 'UNKNOWN';

export type WalletCategory =
  | 'EARLY_BUYER'
  | 'WHALE'
  | 'SMART_MONEY_CANDIDATE'
  | 'ACTIVE_TRADER'
  | 'ACCUMULATION'
  | 'DISTRIBUTION'
  | 'NEW_WALLET'
  | 'LONG_TERM_HOLDER'
  | 'HIGH_FREQUENCY'
  | 'EXCHANGE'
  | 'UNKNOWN';

export type SignalState =
  | 'ALICI BASKISI'
  | 'SATICI BASKISI'
  | 'DEX ALICI BASKISI'
  | 'DEX SATICI BASKISI'
  | 'BINANCE ALICI BASKISI'
  | 'BINANCE SATICI BASKISI'
  | 'DEX–CEX AYRIŞMASI'
  | 'SOĞURMA'
  | 'TÜKENME'
  | 'BİRİKİM'
  | 'DAĞITIM'
  | 'SIKIŞMA'
  | 'ANOMALİ'
  | 'BELİRSİZ';

export interface ChainConfig {
  chainId: SupportedChainId;
  name: string;
  shortName: string;
  nativeSymbol: string;
  geckoNetwork: string;
  dexScreenerChain: string;
  explorerUrl: string;
  blockTimeSec: number;
  /** N blok sonrası blockHash kontrolüyle LIVE_UNCONFIRMED → CONFIRMED/REORGED geçişi. */
  finalityBlocks: number;
  /** Açılışta checkpoint'ten devam ederken en fazla taranacak blok sayısı (kopukluk sınırı). */
  maxCatchupBlocks: number;
  rpcUrls: string[];
  wssUrls: string[];
  wrappedNativeAddress: string;
  stablecoinAddresses: string[];
  knownRouters: Record<string, string>;
  knownBridges: Record<string, string>;
  knownExchanges: Record<string, string>;
}

export interface TokenInfo {
  chainId: SupportedChainId;
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  totalSupplyRaw: string | null;
  totalSupplyFormatted: number | null;
  priceUsd: number | null;
  priceSource: string | null;
  priceUpdatedAt: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  binanceSymbol: string | null;
  binanceVerified: boolean;
  binanceVerifyNote: string;
  verifiedAt: number;
}

export interface PoolInfo {
  chainId: SupportedChainId;
  address: string;
  dexId: string;
  version: 'V2' | 'V3' | 'UNKNOWN';
  token0Address: string | null;
  token1Address: string | null;
  token0Symbol: string | null;
  token1Symbol: string | null;
  quoteSymbol: string | null;
  quoteAddress: string | null;
  reserveToken: number | null;
  reserveQuote: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  priceUsd: number | null;
  source: string;
  updatedAt: number;
}

export interface NormalizedSwapEvent {
  chainId: SupportedChainId;
  blockNumber: number;
  /** Olayın ilk gözlendiği blok hash'i (reorg doğrulaması için). */
  blockHash?: string | null;
  txHash: string;
  txIndex: number;
  logIndex: number;
  poolAddress: string;
  tokenAddress: string;
  walletAddress: string;
  senderAddress: string;
  side: 'BUY' | 'SELL' | 'UNKNOWN';
  tokenAmount: number | null;
  quoteAmount: number | null;
  quoteSymbol: string | null;
  usdValue: number | null;
  priceUsd: number | null;
  timestamp: number;
  source: string;
  confirmationStatus: 'CONFIRMED' | 'LIVE_UNCONFIRMED' | 'REORGED';
  classificationNote: string;
}

export interface NormalizedTransferEvent {
  chainId: SupportedChainId;
  blockNumber: number;
  /** Olayın ilk gözlendiği blok hash'i (reorg doğrulaması için). */
  blockHash?: string | null;
  txHash: string;
  txIndex: number;
  logIndex: number;
  tokenAddress: string;
  fromAddress: string;
  toAddress: string;
  initiatorAddress: string | null;
  amount: number | null;
  usdValue: number | null;
  timestamp: number;
  source: string;
  isSwapRelated: boolean;
  confirmationStatus: 'CONFIRMED' | 'LIVE_UNCONFIRMED' | 'REORGED';
}

export interface BinanceTradeEvent {
  symbol: string;
  aggTradeId: number;
  price: number;
  quantity: number;
  quoteQuantity: number;
  isBuyerMaker: boolean;
  aggressorSide: 'BUY' | 'SELL';
  timestamp: number;
  source: string;
}

export interface BinanceDepthSnapshot {
  symbol: string;
  lastUpdateId: number;
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
  spreadBps: number | null;
  imbalance: number | null;
  updatedAt: number;
}

export interface BinanceTickerSnapshot {
  symbol: string;
  lastPrice: number;
  priceChangePercent: number;
  highPrice: number;
  lowPrice: number;
  volume: number;
  quoteVolume: number;
  updatedAt: number;
}

export interface WalletMetricRow {
  chainId: SupportedChainId;
  tokenAddress: string;
  address: string;
  entityType: AddressEntityType;
  categories: WalletCategory[];
  classificationReasons: string[];
  label: string | null;
  labelVerified: boolean;
  firstSeenAt: number;
  lastSeenAt: number;
  totalInflow: number;
  totalOutflow: number;
  netFlow: number;
  netFlowUsd: number | null;
  currentBalance: number | null;
  balanceVerified: boolean;
  txCount: number;
  buyCount: number;
  sellCount: number;
  buyVolume: number;
  sellVolume: number;
  buyVolumeUsd: number | null;
  sellVolumeUsd: number | null;
  avgTxSize: number | null;
  maxTxSize: number | null;
  txFrequencyPerHour: number | null;
  dexInteractionCount: number;
  exchangeInteractionCount: number;
  firstBuyPriceUsd: number | null;
  costBasisUsd: number | null;
  realizedPnlUsd: number | null;
  unrealizedPnlUsd: number | null;
  pnlReliable: boolean;
  pnlNote: string;
  dataReliability: 'YÜKSEK' | 'ORTA' | 'DÜŞÜK';
  updatedAt: number;
  /** B4 — cüzdan karnesi: alım/satım sonrası fiyat performansı (örneklem sayılarıyla). */
  scorecard?: {
    avgReturnAfterBuysPct: number | null;
    avgReturnAfterSellsPct: number | null;
    buySampleCount: number;
    sellSampleCount: number;
    horizonMinutes: number;
  };
}

export interface WalletHistoryResponse {
  wallet: WalletMetricRow;
  swaps: NormalizedSwapEvent[];
  transfers: NormalizedTransferEvent[];
  explorerAddressUrl: string;
}

export interface WalletRelationshipEdge {
  fromAddress: string;
  toAddress: string;
  relationType: 'DIRECT_TRANSFER' | 'COMMON_TIME_WINDOW' | 'SHARED_DEX';
  strength: number;
  eventCount: number;
  evidence: string;
  caveat: string;
  sampleTxHashes: string[];
}

export interface IndicatorPoint {
  timestamp: number;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  priceSource: string | null;
  whaleNetFlow: number | null;
  whaleNetFlowUsd: number | null;
  smartMoneyNetFlow: number | null;
  smartMoneyNetFlowUsd: number | null;
  walletAccumulation: number | null;
  walletDistribution: number | null;
  largeWalletBalanceDelta: number | null;
  newWalletInflow: number | null;
  activeWalletCount: number | null;
  dexBuyVolume: number | null;
  dexSellVolume: number | null;
  dexDelta: number | null;
  binanceBuyVolume: number | null;
  binanceSellVolume: number | null;
  binanceDelta: number | null;
  exchangeInflow: number | null;
  exchangeOutflow: number | null;
  liquidityUsd: number | null;
  liquidityChange: number | null;
  txFrequency: number | null;
  anomalyCount: number | null;
  largeTxCount: number | null;
  normalizedWhaleFlow: number | null;
  normalizedDexDelta: number | null;
  normalizedBinanceDelta: number | null;
  hasOnChainData: boolean;
  hasBinanceData: boolean;
  hasPriceData: boolean;
}

export interface SignalEventItem {
  id: string;
  state: SignalState;
  title: string;
  triggerCondition: string;
  evidenceSummary: string;
  metricsUsed: Record<string, number | string | null>;
  startedAt: number;
  expiryCondition: string;
  reliability: 'YÜKSEK' | 'ORTA' | 'DÜŞÜK';
  dataCoverageNote: string;
  relatedWallets: string[];
  relatedTxHashes: string[];
  timeframe: TimeframeKey;
  /** A9 — üretildiği kapanmış pencere kimliği (emisyon denetimi). */
  windowKey?: string;
  /** A9 — gerçek sona erme zamanı (ms); bu zamandan sonra sinyal düşer. */
  expiresAt?: number;
}

export interface AnomalyEventItem {
  id: string;
  type:
    | 'VOLUME_SPIKE'
    | 'WHALE_MOVE'
    | 'LIQUIDITY_SHIFT'
    | 'ACTIVITY_SURGE'
    | 'LARGE_SELL'
    | 'PRICE_VOLUME_DIVERGENCE'
    | 'NEW_WALLET_SURGE'
    | 'COORDINATED_MOVEMENT';
  severity: 'HIGH' | 'MEDIUM' | 'INFO';
  title: string;
  description: string;
  rawEvidence: string;
  comparisonPeriod: string;
  observedValue: number | null;
  baselineValue: number | null;
  unit: string;
  timestamp: number;
  relatedWallets: string[];
  relatedTxHashes: string[];
}

export interface DataSourceHealth {
  sourceKey: string;
  name: string;
  kind: 'RPC_HTTP' | 'RPC_WSS' | 'EXCHANGE_WS' | 'EXCHANGE_REST' | 'DEX_API' | 'EXPLORER_API' | 'DATABASE';
  status: 'CONNECTED' | 'DEGRADED' | 'DISCONNECTED' | 'OPTIONAL_KEY_MISSING';
  endpoint: string;
  lastSuccessAt: number | null;
  lastBlockNumber: number | null;
  lastTxHash: string | null;
  latencyMs: number | null;
  errorCount: number;
  missingBlockCount: number;
  rateLimitNote: string;
  lastError: string | null;
  verificationNote: string;
}

export interface MissedBlockRange {
  fromBlock: number;
  toBlock: number;
  stream: 'TRANSFER' | 'SWAP' | 'BACKFILL';
  reason: string;
  attempts: number;
  recordedAt: number;
}

export interface TestResultItem {
  id: string;
  code: string;
  name: string;
  status: 'NOT_RUN' | 'PASS' | 'FAIL' | 'LIMITED';
  source: string;
  executedAt: number | null;
  durationMs: number | null;
  evidence: string;
}

export interface ProviderComparisonItem {
  name: string;
  category: string;
  freeTier: string;
  rateLimits: string;
  websocketSupport: string;
  historicalData: string;
  latency: string;
  pricing: string;
  termsNote: string;
  verificationDate: string;
  integratedInWfi: boolean;
}

export interface NormalizationMeta {
  method: string;
  formula: string;
  sampleCount: number;
  note: string;
}

export interface TrackerSnapshot {
  activeToken: TokenInfo | null;
  pools: PoolInfo[];
  timeframe: TimeframeKey;
  series: IndicatorPoint[];
  normalization: NormalizationMeta;
  latestMetrics: {
    whaleNetFlow: number | null;
    whaleNetFlowUsd: number | null;
    smartMoneyNetFlow: number | null;
    smartMoneyNetFlowUsd: number | null;
    walletAccumulation: number | null;
    walletDistribution: number | null;
    newWalletInflow: number | null;
    activeWalletCount: number | null;
    dexBuyVolume: number | null;
    dexSellVolume: number | null;
    binanceBuyVolume: number | null;
    binanceSellVolume: number | null;
    exchangeInflow: number | null;
    exchangeOutflow: number | null;
    liquidityChange: number | null;
    txFrequency: number | null;
    usdPriceSource: string | null;
    usdPriceTimestamp: number | null;
  } | null;
  recentSwaps: NormalizedSwapEvent[];
  recentTransfers: NormalizedTransferEvent[];
  recentBinanceTrades: BinanceTradeEvent[];
  binanceTicker: BinanceTickerSnapshot | null;
  binanceDepth: BinanceDepthSnapshot | null;
  signals: SignalEventItem[];
  anomalies: AnomalyEventItem[];
  /** B6 — veri kalite kapısı sonucu (blokluysa sinyal üretilmez, gerekçesi burada). */
  dataQualityGate: { blocked: boolean; reasons: string[]; evaluatedAt: number };
  sources: DataSourceHealth[];
  ingestion: {
    lastProcessedBlock: number | null;
    headBlock: number | null;
    reorgEvents: number;
    duplicatesPrevented: number;
    backfilledBlocks: number;
    droppedLogsCount: number;
    failedChunks: number;
    missedBlockCount: number;
    missedRanges: MissedBlockRange[];
    txFromResolvedSwaps: number;
    txFromUnresolvedSwaps: number;
    pricedExecutionSwaps: number;
    unpricedSwaps: number;
    scannedRangeStart: number | null;
    scannedRangeEnd: number | null;
    isScanning: boolean;
    scanStatus: string;
  };
  walletCount: number;
  whaleThresholdTokens: number | null;
  whaleThresholdBasis: string;
  updatedAt: number;
}

export interface PublicTokenSearchResult {
  chainId: SupportedChainId | null;
  chainSlug: string;
  chainLabel: string;
  canTrackLive: boolean;
  address: string;
  symbol: string;
  name: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  dexId: string;
  pairAddress: string | null;
  binanceSymbolSuggestion: string | null;
  source: string;
}

/** Bu sunucunun SQLite veritabanında kayıtlı GERÇEK tarama verisi olan token özeti. */
export interface RecordedTokenSummary {
  chainId: SupportedChainId;
  address: string;
  symbol: string;
  name: string;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume24hUsd: number | null;
  binanceSymbol: string | null;
  swapCount: number;
  transferCount: number;
  timeframeCount: number;
  lastBucketTs: number | null;
}

