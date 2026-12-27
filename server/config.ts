import type { ChainConfig, ProviderComparisonItem, SupportedChainId, TokenPreset } from '../src/types/wfi.ts';

export const EVENT_TOPICS = {
  ERC20_TRANSFER: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
  V2_SWAP: '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822',
  V2_MINT: '0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f',
  V2_BURN: '0xdccd412f0b1252819cb1fd330b93224ca42612892bb3f4f789976e6d81936496',
  V2_PAIR_CREATED: '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9',
  V3_SWAP: '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67',
  PANCAKE_V3_SWAP: '0x19b47279256b2a23a1665c810c8d55a1758940ee09377d4f8d26497a3577dc83',
  V3_MINT: '0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde',
  V3_BURN: '0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c',
  V3_POOL_CREATED: '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118',
} as const;

export function getChainConfigs(): Record<SupportedChainId, ChainConfig> {
  const bscCustomRpc = (process.env.BSC_RPC_URL ?? '').trim();
  const bscCustomWss = (process.env.BSC_WSS_URL ?? '').trim();
  const ethCustomRpc = (process.env.ETH_RPC_URL ?? '').trim();
  const ethCustomWss = (process.env.ETH_WSS_URL ?? '').trim();

  return {
    56: {
      chainId: 56,
      name: 'BNB Smart Chain',
      shortName: 'BSC',
      nativeSymbol: 'BNB',
      geckoNetwork: 'bsc',
      dexScreenerChain: 'bsc',
      explorerUrl: 'https://bscscan.com',
      blockTimeSec: 3,
      finalityBlocks: 15,
      maxCatchupBlocks: 2160,
      rpcUrls: [
        ...(bscCustomRpc ? [bscCustomRpc] : []),
        'https://bsc-rpc.publicnode.com',
        'https://bsc-dataseed.bnbchain.org',
        'https://bsc-dataseed1.defibit.io',
      ],
      wssUrls: [
        ...(bscCustomWss ? [bscCustomWss] : []),
        'wss://bsc-rpc.publicnode.com',
        'wss://bsc.drpc.org',
      ],
      wrappedNativeAddress: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
      stablecoinAddresses: [
        '0x55d398326f99059ff775485246999027b3197955', // USDT (BSC-USD)
        '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // USDC
        '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD
      ],
      knownRouters: {
        '0x10ed43c718714eb63d5aa57b78b54704e256024e': 'PancakeSwap V2 Router',
        '0x13f4ea83d0bd40e75c8222255bc855a974568dd4': 'PancakeSwap Smart Router V3',
        '0x1b81d678ffb9c0263b24a97847620c99d213eb14': 'PancakeSwap V3 SwapRouter',
        '0x1111111254fb6c44bac0bed2854e76f90643097d': '1inch v5 Aggregation Router',
        '0x111111125421ca6dc452d289314280a0f8842a65': '1inch v6 Aggregation Router',
        '0xdef1c0ded9bec7f1a1670819833240f027b25eff': '0x Exchange Proxy',
        '0xd99d1c33f9fc3444f8101754abc46c52416550d1': 'PancakeSwap Router (Legacy)',
      },
      knownBridges: {
        '0x3ee18b2214aff97000d974cf647e7c347e8fa585': 'Wormhole Portal Bridge',
        '0x4a364f8c717caad9a442737eb7b8a55cc6cf18d8': 'Stargate Router (BSC)',
        '0xb3d5c3dfc3a7aebff71897c8475a7652492114a3': 'cBridge (Celer)',
      },
      knownExchanges: {
        '0x8894e0a0c962cb723c1976a4421c95949be2d4e3': 'Binance Hot Wallet 6 (kamu etiketi)',
        '0x28c6c06298d514db089934071355e5743bf21d60': 'Binance 14 (kamu etiketi)',
        '0xe2fc31f816a9b94326492132018c3aecc4a93ae1': 'Binance Hot Wallet 7 (kamu etiketi)',
        '0xf977814e90da44bfa03b6295a0616a897441acec': 'Binance 8 (kamu etiketi)',
        '0x3c783c21a0383057d128bae431894a5c19f9cf06': 'Binance Hot Wallet 12 (kamu etiketi)',
        '0x0d0707963952f2fba59dd06f2b425ace40b492fe': 'Gate.io (kamu etiketi)',
      },
    },
    1: {
      chainId: 1,
      name: 'Ethereum Mainnet',
      shortName: 'ETH',
      nativeSymbol: 'ETH',
      geckoNetwork: 'eth',
      dexScreenerChain: 'ethereum',
      explorerUrl: 'https://etherscan.io',
      blockTimeSec: 12,
      finalityBlocks: 12,
      maxCatchupBlocks: 240,
      rpcUrls: [
        ...(ethCustomRpc ? [ethCustomRpc] : []),
        'https://ethereum-rpc.publicnode.com',
        'https://cloudflare-eth.com',
        'https://eth.drpc.org',
      ],
      wssUrls: [
        ...(ethCustomWss ? [ethCustomWss] : []),
        'wss://ethereum-rpc.publicnode.com',
        'wss://eth.drpc.org',
      ],
      wrappedNativeAddress: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
      stablecoinAddresses: [
        '0xdac17f958d2ee523a2206206994597c13d831ec7', // USDT
        '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', // USDC
        '0x6b175474e89094c44da98b954eedeac495271d0f', // DAI
      ],
      knownRouters: {
        '0x7a250d5630b4cf539739df2c5dacb4c659f2488d': 'Uniswap V2 Router02',
        '0xe592427a0aece92de3edee1f18e0157c05861564': 'Uniswap V3 SwapRouter',
        '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45': 'Uniswap V3 SwapRouter02',
        '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad': 'Uniswap Universal Router',
        '0x1111111254fb6c44bac0bed2854e76f90643097d': '1inch v5 Aggregation Router',
        '0x111111125421ca6dc452d289314280a0f8842a65': '1inch v6 Aggregation Router',
        '0xd9e1ce17f2641f24ae83637ab66a2cca9c378b9f': 'SushiSwap Router',
        '0xdef1c0ded9bec7f1a1670819833240f027b25eff': '0x Exchange Proxy',
      },
      knownBridges: {
        '0x3ee18b2214aff97000d974cf647e7c347e8fa585': 'Wormhole Portal Bridge',
        '0x8731d54e9d02c286767d56ac03e8037c07e01e98': 'Stargate Router (ETH)',
        '0x40ec5b33f54e0e8a33a975908c5ba1c14e5bbbdf': 'Polygon PoS Bridge',
      },
      knownExchanges: {
        '0x28c6c06298d514db089934071355e5743bf21d60': 'Binance 14 (kamu etiketi)',
        '0x21a31ee1afc51d94c2efccaa2092ad1028285549': 'Binance 15 (kamu etiketi)',
        '0xdfd5293d8e347dfe59e90efd55b2956a1343963d': 'Binance 16 (kamu etiketi)',
        '0x56eddb7aa87536c09ccc2793473599fd21a8b17f': 'Binance 17 (kamu etiketi)',
        '0xf977814e90da44bfa03b6295a0616a897441acec': 'Binance 8 (kamu etiketi)',
        '0xa9d1e08c7793af67e9d92fe308d5697fb81d3e43': 'Coinbase 10 (kamu etiketi)',
        '0x503828976d22510aad0201ac7ec88293211d23da': 'Coinbase 2 (kamu etiketi)',
        '0x0d0707963952f2fba59dd06f2b425ace40b492fe': 'Gate.io (kamu etiketi)',
      },
    },
  };
}

export function getVerifiedPresets(): TokenPreset[] {
  return [
    {
      chainId: 56,
      label: 'CAKE (PancakeSwap Token · BSC)',
      address: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82',
      binanceSymbol: 'CAKEUSDT',
      note: 'Yüksek DEX + Binance Spot hacmi, canlı swap/transfer testi için uygun.',
    },
    {
      chainId: 56,
      label: 'WBNB (Wrapped BNB · BSC)',
      address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
      binanceSymbol: 'BNBUSDT',
      note: 'BSC ana likidite varlığı; yoğun gerçek zamanlı akış.',
    },
    {
      chainId: 1,
      label: 'UNI (Uniswap · Ethereum)',
      address: '0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984',
      binanceSymbol: 'UNIUSDT',
      note: 'Ethereum ERC20 + Uniswap V2/V3 + Binance Spot.',
    },
    {
      chainId: 1,
      label: 'LINK (Chainlink · Ethereum)',
      address: '0x514910771AF9Ca656af840dff83E8264EcF986CA',
      binanceSymbol: 'LINKUSDT',
      note: 'Ethereum yüksek likidite ERC20 token.',
    },
  ];
}

export function getProviderComparisons(): ProviderComparisonItem[] {
  return [
    {
      name: 'Binance Spot Public WS/REST',
      category: 'Merkezi Borsa (CEX)',
      freeTier: 'Ücretsiz (API Key gerektirmez)',
      rateLimits: 'REST: ağırlık bazlı (~6000/dk IP). WS: bağlantı başına maks 1024 stream, 5 mesaj/sn.',
      websocketSupport: 'Var (wss://stream.binance.com:9443 — @trade, @aggTrade, @depth, @ticker, @kline)',
      historicalData: 'REST klines, aggTrades, recent trades (emir defteri geçmişi yok).',
      latency: 'Çok düşük (~20–150 ms)',
      pricing: 'Ücretsiz (kamu piyasa verisi)',
      termsNote: 'Yalnızca piyasa işlemi ve agresör yönü sağlar; kullanıcı cüzdan kimliği sağlamaz.',
      verificationDate: '2026-12-26',
      integratedInWfi: true,
    },
    {
      name: 'DEX Screener',
      category: 'DEX Analitik API',
      freeTier: 'Ücretsiz, anahtarsız (keyless)',
      rateLimits: '300 istek/dk (pair/arama), 60 istek/dk (token profili/boost).',
      websocketSupport: 'Sınırlı (yalnızca profil/boost; canlı swap/fiyat WSS yok).',
      historicalData: 'Tarihsel OHLCV / mum endpointi yok.',
      latency: 'Düşük–orta (REST polling)',
      pricing: 'Ücretsiz kamu API',
      termsNote: 'Ticari yeniden dağıtım ve rate-limit kurallarına tabidir.',
      verificationDate: '2026-12-26',
      integratedInWfi: true,
    },
    {
      name: 'GeckoTerminal (CoinGecko)',
      category: 'DEX Havuz & OHLCV API',
      freeTier: 'Ücretsiz beta tier (anahtarsız)',
      rateLimits: '~30 istek/dk (dokümante baz 10–30/dk, ~1 dk önbellek).',
      websocketSupport: 'Yok (public GeckoTerminal WSS yok; ücretli CoinGecko planı gerekir).',
      historicalData: 'Var (OHLCV: minute, hour, day; 220+ ağ).',
      latency: 'Orta (~1 dk cache)',
      pricing: 'Ücretsiz beta; yüksek limitler ücretli CoinGecko API planlarında (250+ rpm).',
      termsNote: 'Ücretsiz katman yüksek frekanslı tarama için uygun değildir; WFI önbellekle kullanır.',
      verificationDate: '2026-12-26',
      integratedInWfi: true,
    },
    {
      name: 'Etherscan API V2 (Unified)',
      category: 'Blok Gezgini & Arşiv API',
      freeTier: 'Ücretsiz katman mevcut (tek API key ile çoklu zincir).',
      rateLimits: 'Ücretsiz: 5 çağrı/sn (zincirler arası ortak). Pro: ~30 çağrı/sn.',
      websocketSupport: 'Yok (REST tabanlı).',
      historicalData: 'Güçlü (txlist, tokentx, getlogs, ABI, kaynak kodu, holder).',
      latency: 'Orta (~300–1500 ms REST)',
      pricing: 'Ücretsiz (sınırlı zincir/çağrı); BSC vb. yoğun sorgular Lite/Standard/Pro (~399$/ay Pro) gerektirebilir.',
      termsNote: 'Eski api.bscscan.com yerine https://api.etherscan.io/v2/api?chainid=56 kullanılır. ETHERSCAN_API_KEY ortam değişkeni ile aktifleştirilir.',
      verificationDate: '2026-12-26',
      integratedInWfi: true,
    },
    {
      name: 'dRPC',
      category: 'Web3 RPC / WSS Altyapısı',
      freeTier: 'Aylık ~50M Compute Unit (CU) ücretsiz (veya public node).',
      rateLimits: '~25 RPS (dinamik CUPS eşdeğeri).',
      websocketSupport: 'Var (wss://bsc.drpc.org, wss://eth.drpc.org — eth_subscribe logs/newHeads).',
      historicalData: 'Arşiv ve eth_getLogs desteği var (blok aralığı limitli).',
      latency: 'Düşük (~80–250 ms)',
      pricing: 'Pay-as-you-go ~$0.30 / 1M CU (doğrulanmalı).',
      termsNote: 'Public WSS yedek bağlantı olarak WFI içinde tanımlı.',
      verificationDate: '2026-12-26',
      integratedInWfi: true,
    },
    {
      name: 'PublicNode (Allnodes)',
      category: 'Web3 RPC / WSS Altyapısı',
      freeTier: 'Ücretsiz public endpoint (SLA yok).',
      rateLimits: 'Dinamik IP rate-limit; geniş eth_getLogs aralıkları kısıtlanır.',
      websocketSupport: 'Var (wss://bsc-rpc.publicnode.com, wss://ethereum-rpc.publicnode.com).',
      historicalData: 'Sınırlı son bloklar (arşiv için özel anahtar önerilir).',
      latency: 'Düşük (~80–250 ms)',
      pricing: 'Public ücretsiz; kurumsal SLA ücretli.',
      termsNote: 'WFI birincil anahtarsız canlı WSS kaynağı olarak kullanır; BSC_WSS_URL / ETH_WSS_URL ile değiştirilebilir.',
      verificationDate: '2026-12-26',
      integratedInWfi: true,
    },
    {
      name: 'NodeReal (MegaNode)',
      category: 'Web3 RPC / WSS Altyapısı',
      freeTier: 'Aylık 10M CU ücretsiz (3 API anahtarına kadar).',
      rateLimits: '150 CUPS / API key.',
      websocketSupport: 'Var (WSS bant genişliği: 0.04 CU / byte).',
      historicalData: 'Var (debug/trace ağırlıklı CU tüketimi).',
      latency: 'Düşük (BSC üzerinde güçlü)',
      pricing: 'Ücretsiz başlangıç + kademeli Growth/Business planları.',
      termsNote: 'API key gerektirir; kullanıcı BSC_RPC_URL/BSC_WSS_URL ile doğrudan bağlayabilir.',
      verificationDate: '2026-12-26',
      integratedInWfi: false,
    },
    {
      name: 'QuickNode',
      category: 'Web3 RPC / WSS Altyapısı',
      freeTier: '10M API kredisi (1 aylık deneme).',
      rateLimits: '15 RPS (deneme katmanı), admin/streams 3 RPS.',
      websocketSupport: 'Var (WSS, JSON-RPC, gRPC, Streams).',
      historicalData: 'Var (arşiv eklentisi/kredisiyle).',
      latency: 'Çok düşük',
      pricing: 'Ücretli aylık planlar (API kredisi bazlı).',
      termsNote: 'Özel endpoint verildiğinde BSC_RPC_URL / ETH_RPC_URL ortam değişkeni üzerinden bağlanır.',
      verificationDate: '2026-12-26',
      integratedInWfi: false,
    },
    {
      name: 'Moralis',
      category: 'Çözümlenmiş Web3 Data API',
      freeTier: 'Kalıcı self-serve ücretsiz katman kısıtlandı (deneme/starter).',
      rateLimits: 'Starter ücretli katmanda ~40 RPS (2M CU/ay).',
      websocketSupport: 'Doğrudan WSS yerine Streams/Webhook (Postgres/Kafka teslimi).',
      historicalData: 'Çözümlenmiş transfer, holder ve fiyat geçmişi.',
      latency: 'Düşük–orta',
      pricing: 'Ücretli planlar (aylık CU bazlı).',
      termsNote: 'Kalıcı ücretsiz kabul edilmedi; entegre edilmedi.',
      verificationDate: '2026-12-26',
      integratedInWfi: false,
    },
    {
      name: 'Bitquery',
      category: 'GraphQL Streaming DEX API',
      freeTier: '1.000 API puanı (7 günlük deneme; maks 2 stream, 17 stream-dk).',
      rateLimits: 'Deneme katmanında sıkı kota; puan bazlı.',
      websocketSupport: 'Var (wss://streaming.bitquery.io/graphql).',
      historicalData: '28+ zincirde geniş DEX/transfer geçmişi.',
      latency: 'Düşük',
      pricing: 'Ücretli planlar (puan/stream bazlı).',
      termsNote: 'Sürekli ücretsiz değildir; entegre edilmedi.',
      verificationDate: '2026-12-26',
      integratedInWfi: false,
    },
  ];
}

export function isValidAddress(value: string): boolean {
  return /^0x[a-fA-F0-9]{40}$/.test(value.trim());
}

export function normalizeAddress(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidTxHash(value: string): boolean {
  return /^0x[a-fA-F0-9]{64}$/.test(value.trim());
}

export function isValidChainId(value: number): value is SupportedChainId {
  return value === 56 || value === 1;
}

export function isValidBinanceSymbol(value: string): boolean {
  return /^[A-Z0-9]{4,20}$/.test(value.trim().toUpperCase());
}

export function getTimeframeSeconds(tf: string): number {
  switch (tf) {
    case '1m':
      return 60;
    case '5m':
      return 300;
    case '15m':
      return 900;
    case '1h':
      return 3600;
    case '4h':
      return 14400;
    case '1d':
      return 86400;
    default:
      return 300;
  }
}
