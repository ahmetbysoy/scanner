// Keyless public Binance Spot USDT symbol cache (no API key required)
let cachedUsdtSymbols = new Map<string, string>();
let cacheFetchedAt = 0;

export async function loadPublicBinanceUsdtSymbols(): Promise<Map<string, string>> {
  if (cachedUsdtSymbols.size > 0 && Date.now() - cacheFetchedAt < 600_000) {
    return cachedUsdtSymbols;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch('https://api.binance.com/api/v3/exchangeInfo?permissions=SPOT', {
      signal: controller.signal,
    });
    if (!res.ok) {
      return cachedUsdtSymbols;
    }
    const data = (await res.json()) as {
      symbols?: Array<{ symbol: string; status: string; baseAsset: string; quoteAsset: string }>;
    };
    const next = new Map<string, string>();
    for (const s of data.symbols ?? []) {
      if (s.status === 'TRADING' && s.quoteAsset === 'USDT') {
        next.set(s.baseAsset.toUpperCase(), s.symbol.toUpperCase());
      }
    }
    if (next.size > 0) {
      cachedUsdtSymbols = next;
      cacheFetchedAt = Date.now();
    }
    return cachedUsdtSymbols;
  } catch {
    return cachedUsdtSymbols;
  } finally {
    clearTimeout(timer);
  }
}

export function matchBinanceSymbolForBase(
  usdtMap: Map<string, string>,
  tokenSymbol: string,
): string | null {
  const upper = tokenSymbol.trim().toUpperCase();
  if (!upper) return null;
  if (usdtMap.has(upper)) {
    return usdtMap.get(upper) ?? null;
  }
  // Safe wrapped native mapping (WBNB -> BNBUSDT, WETH -> ETHUSDT)
  if (upper === 'WBNB' && usdtMap.has('BNB')) {
    return usdtMap.get('BNB') ?? null;
  }
  if (upper === 'WETH' && usdtMap.has('ETH')) {
    return usdtMap.get('ETH') ?? null;
  }
  return null;
}
