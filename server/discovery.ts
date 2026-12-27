import type {
  AddressEntityType,
  NormalizedSwapEvent,
  NormalizedTransferEvent,
  PoolInfo,
  SupportedChainId,
  TokenInfo,
} from '../src/types/wfi.ts';
import {
  decodeErc20TransferLog,
  decodeV2SwapLog,
  decodeV3SwapLog,
  scaleTokenAmount,
} from './abi.ts';
import { EVENT_TOPICS, getChainConfigs, normalizeAddress } from './config.ts';
import {
  queryEntityType,
  upsertWallet,
  upsertWalletLabel,
} from './db.ts';
import {
  getBlockTimestampMs,
  getTransactionByHash,
  isSmartContract,
  readPoolTokensAndReserves,
  readTokenMetadataOnChain,
  type RawRpcLog,
} from './rpc.ts';
import type { OhlcvCandle } from './external.ts';
import { matchOhlcvPriceAtTimestamp, resolveSwapExecutionPrice } from './pricing.ts';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const quoteDecimalsCache = new Map<string, number>();

export async function getTokenDecimalsCached(chainId: SupportedChainId, address: string): Promise<number> {
  const key = `${chainId}:${normalizeAddress(address)}`;
  const cached = quoteDecimalsCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const cfg = getChainConfigs()[chainId];
  const lower = normalizeAddress(address);
  if (lower === cfg.wrappedNativeAddress) {
    quoteDecimalsCache.set(key, 18);
    return 18;
  }
  if (chainId === 1 && lower === '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48') {
    quoteDecimalsCache.set(key, 6);
    return 6;
  }
  if (chainId === 1 && lower === '0xdac17f958d2ee523a2206206994597c13d831ec7') {
    quoteDecimalsCache.set(key, 6);
    return 6;
  }
  try {
    const meta = await readTokenMetadataOnChain(chainId, lower);
    if (meta.decimals !== null) {
      quoteDecimalsCache.set(key, meta.decimals);
      return meta.decimals;
    }
  } catch {
    // default handled below
  }
  return 18;
}

export async function enrichPoolOnChainTokens(chainId: SupportedChainId, pools: PoolInfo[]): Promise<PoolInfo[]> {
  const enriched: PoolInfo[] = [];
  for (const pool of pools.slice(0, 8)) {
    const copy: PoolInfo = { ...pool };
    try {
      const res = await readPoolTokensAndReserves(chainId, copy.address);
      if (res.token0) {
        copy.token0Address = normalizeAddress(res.token0);
      }
      if (res.token1) {
        copy.token1Address = normalizeAddress(res.token1);
      }
      if (res.reserve0 !== null && copy.reserveToken === null && copy.token0Address) {
        const dec0 = await getTokenDecimalsCached(chainId, copy.token0Address);
        copy.reserveToken = scaleTokenAmount(res.reserve0, dec0);
      }
      if (res.reserve1 !== null && copy.reserveQuote === null && copy.token1Address) {
        const dec1 = await getTokenDecimalsCached(chainId, copy.token1Address);
        copy.reserveQuote = scaleTokenAmount(res.reserve1, dec1);
      }
    } catch {
      // pool may be non-standard; keep DEX Screener metadata
    }
    enriched.push(copy);
  }
  return [...enriched, ...pools.slice(8)];
}

export async function resolveEntityType(
  chainId: SupportedChainId,
  address: string,
  knownPoolSet: Set<string>,
  timestamp: number,
  checkOnChainCode: boolean,
): Promise<{ entityType: AddressEntityType; label: string | null; labelVerified: boolean }> {
  const lower = normalizeAddress(address);
  const cfg = getChainConfigs()[chainId];

  if (lower === ZERO_ADDRESS) {
    return { entityType: 'SMART_CONTRACT', label: 'Null / Burn Adresi', labelVerified: true };
  }
  if (cfg.knownRouters[lower]) {
    const label = cfg.knownRouters[lower];
    upsertWallet(chainId, lower, 'DEX_ROUTER', true, timestamp);
    upsertWalletLabel(chainId, lower, label, 'DEX_ROUTER', 'Doğrulanmış Kontrat Listesi', true);
    return { entityType: 'DEX_ROUTER', label, labelVerified: true };
  }
  if (knownPoolSet.has(lower)) {
    upsertWallet(chainId, lower, 'LIQUIDITY_POOL', true, timestamp);
    return { entityType: 'LIQUIDITY_POOL', label: 'Likidite Havuzu', labelVerified: true };
  }
  if (cfg.knownBridges[lower]) {
    const label = cfg.knownBridges[lower];
    upsertWallet(chainId, lower, 'BRIDGE', true, timestamp);
    upsertWalletLabel(chainId, lower, label, 'BRIDGE', 'Doğrulanmış Köprü Listesi', true);
    return { entityType: 'BRIDGE', label, labelVerified: true };
  }
  if (cfg.knownExchanges[lower]) {
    const label = cfg.knownExchanges[lower];
    upsertWallet(chainId, lower, 'EXCHANGE', null, timestamp);
    upsertWalletLabel(chainId, lower, label, 'EXCHANGE', 'Kamuya Açık Etiket (doğrulama önerilir)', false);
    return { entityType: 'EXCHANGE', label, labelVerified: false };
  }

  const cached = queryEntityType(chainId, lower);
  if (cached && cached.entityType !== 'UNKNOWN') {
    return { entityType: cached.entityType, label: null, labelVerified: false };
  }

  if (checkOnChainCode) {
    const isCtr = await isSmartContract(chainId, lower);
    if (isCtr === true) {
      upsertWallet(chainId, lower, 'SMART_CONTRACT', true, timestamp);
      return { entityType: 'SMART_CONTRACT', label: null, labelVerified: false };
    }
    if (isCtr === false) {
      upsertWallet(chainId, lower, 'EOA_CANDIDATE', false, timestamp);
      return { entityType: 'EOA_CANDIDATE', label: null, labelVerified: false };
    }
  }

  upsertWallet(chainId, lower, 'UNKNOWN', null, timestamp);
  return { entityType: 'UNKNOWN', label: null, labelVerified: false };
}

export async function decodeRawLogToEvents(
  log: RawRpcLog,
  chainId: SupportedChainId,
  token: TokenInfo,
  poolsByAddress: Map<string, PoolInfo>,
  knownPoolSet: Set<string>,
  txCache: Map<string, { from: string; to: string | null }>,
  swapTxSet: Set<string>,
  source: string,
  confirmationStatus: 'CONFIRMED' | 'LIVE_UNCONFIRMED',
  resolveTxInitiator: boolean,
  fallbackTimestampMs?: number,
  pricingContext?: { ohlcv?: OhlcvCandle[]; ohlcvMaxDeltaMs?: number; isLiveEvent?: boolean },
): Promise<{
  transfer: NormalizedTransferEvent | null;
  swap: NormalizedSwapEvent | null;
  initiatorResolved: boolean;
}> {
  const topic0 = (log.topics[0] ?? '').toLowerCase();
  const blockNumber = Number(BigInt(log.blockNumber));
  const txIndex = Number(BigInt(log.transactionIndex || '0x0'));
  const logIndex = Number(BigInt(log.logIndex || '0x0'));
  const txHash = log.transactionHash.toLowerCase();
  const contractAddr = normalizeAddress(log.address);
  const timestamp = fallbackTimestampMs ?? (await getBlockTimestampMs(chainId, blockNumber));

  let initiatorAddress: string | null = txCache.get(txHash)?.from ?? null;
  let initiatorResolved = false;

  if (!initiatorAddress && resolveTxInitiator) {
    const tx = await getTransactionByHash(chainId, txHash);
    if (tx?.from) {
      const from = normalizeAddress(tx.from);
      const to = tx.to ? normalizeAddress(tx.to) : null;
      txCache.set(txHash, { from, to });
      initiatorAddress = from;
      initiatorResolved = true;
    }
  }

  if (topic0 === EVENT_TOPICS.ERC20_TRANSFER && contractAddr === normalizeAddress(token.address)) {
    const decoded = decodeErc20TransferLog(log.topics, log.data);
    if (!decoded) {
      return { transfer: null, swap: null, initiatorResolved };
    }
    const amount = scaleTokenAmount(decoded.amountRaw, token.decimals);
    let transferUsd: number | null = null;
    if (pricingContext?.isLiveEvent && token.priceUsd !== null) {
      transferUsd = amount * token.priceUsd;
    } else if (pricingContext?.ohlcv && pricingContext.ohlcv.length > 0) {
      const matched = matchOhlcvPriceAtTimestamp(
        pricingContext.ohlcv,
        timestamp,
        pricingContext.ohlcvMaxDeltaMs ?? 5 * 60_000,
      );
      transferUsd = matched ? amount * matched.priceUsd : null;
    }
    const isSwapRelated =
      swapTxSet.has(txHash) || knownPoolSet.has(decoded.from) || knownPoolSet.has(decoded.to);

    return {
      transfer: {
        chainId,
        blockNumber,
        blockHash: log.blockHash ? log.blockHash.toLowerCase() : null,
        txHash,
        txIndex,
        logIndex,
        tokenAddress: normalizeAddress(token.address),
        fromAddress: decoded.from,
        toAddress: decoded.to,
        initiatorAddress,
        amount,
        usdValue: transferUsd,
        timestamp,
        source,
        isSwapRelated,
        confirmationStatus,
      },
      swap: null,
      initiatorResolved,
    };
  }

  if (
    topic0 === EVENT_TOPICS.V2_SWAP ||
    topic0 === EVENT_TOPICS.V3_SWAP ||
    topic0 === EVENT_TOPICS.PANCAKE_V3_SWAP
  ) {
    const pool = poolsByAddress.get(contractAddr);
    if (!pool) {
      return { transfer: null, swap: null, initiatorResolved };
    }
    const targetAddr = normalizeAddress(token.address);
    const token0 = pool.token0Address ? normalizeAddress(pool.token0Address) : null;
    const token1 = pool.token1Address ? normalizeAddress(pool.token1Address) : null;

    if (!token0 || !token1 || (token0 !== targetAddr && token1 !== targetAddr)) {
      return {
        transfer: {
          chainId,
          blockNumber,
          blockHash: log.blockHash ? log.blockHash.toLowerCase() : null,
          txHash,
          txIndex,
          logIndex,
          tokenAddress: targetAddr,
          fromAddress: contractAddr,
          toAddress: contractAddr,
          initiatorAddress,
          amount: null,
          usdValue: null,
          timestamp,
          source,
          isSwapRelated: true,
          confirmationStatus,
        },
        swap: null,
        initiatorResolved,
      };
    }

    const isToken0 = token0 === targetAddr;
    const quoteAddr = isToken0 ? token1 : token0;
    const quoteDecimals = await getTokenDecimalsCached(chainId, quoteAddr);
    const cfg = getChainConfigs()[chainId];
    let side: 'BUY' | 'SELL' | 'UNKNOWN' = 'UNKNOWN';
    let tokenAmount: number | null = null;
    let quoteAmount: number | null = null;
    let senderAddress = ZERO_ADDRESS;
    let recipientAddress = ZERO_ADDRESS;
    let classificationNote = '';

    if (topic0 === EVENT_TOPICS.V2_SWAP) {
      const dec = decodeV2SwapLog(log.topics, log.data);
      if (!dec) {
        return { transfer: null, swap: null, initiatorResolved };
      }
      senderAddress = dec.sender;
      recipientAddress = dec.to;
      const tIn = isToken0 ? dec.amount0In : dec.amount1In;
      const tOut = isToken0 ? dec.amount0Out : dec.amount1Out;
      const qIn = isToken0 ? dec.amount1In : dec.amount0In;
      const qOut = isToken0 ? dec.amount1Out : dec.amount0Out;

      if (tOut > 0n && tIn === 0n && qIn > 0n) {
        side = 'BUY';
        tokenAmount = scaleTokenAmount(tOut, token.decimals);
        quoteAmount = scaleTokenAmount(qIn, quoteDecimals);
        classificationNote = 'V2 Swap: havuzdan hedef token çıkışı, karşılık varlık girişi → ALIM.';
      } else if (tIn > 0n && tOut === 0n && qOut > 0n) {
        side = 'SELL';
        tokenAmount = scaleTokenAmount(tIn, token.decimals);
        quoteAmount = scaleTokenAmount(qOut, quoteDecimals);
        classificationNote = 'V2 Swap: havuza hedef token girişi, karşılık varlık çıkışı → SATIM.';
      } else {
        side = 'UNKNOWN';
        tokenAmount = scaleTokenAmount(tIn > tOut ? tIn : tOut, token.decimals);
        quoteAmount = scaleTokenAmount(qIn > qOut ? qIn : qOut, quoteDecimals);
        classificationNote = 'V2 Swap çift yönlü/belirsiz akış; UNKNOWN olarak işaretlendi.';
      }
    } else {
      const dec = decodeV3SwapLog(log.topics, log.data);
      if (!dec) {
        return { transfer: null, swap: null, initiatorResolved };
      }
      senderAddress = dec.sender;
      recipientAddress = dec.recipient;
      const tDelta = isToken0 ? dec.amount0 : dec.amount1;
      const qDelta = isToken0 ? dec.amount1 : dec.amount0;

      // In V3 Swap events, positive delta = token paid INTO pool, negative delta = token sent OUT of pool.
      if (tDelta < 0n && qDelta > 0n) {
        side = 'BUY';
        tokenAmount = scaleTokenAmount(-tDelta, token.decimals);
        quoteAmount = scaleTokenAmount(qDelta, quoteDecimals);
        classificationNote = 'V3 Swap: havuzdan hedef token çıkışı (negatif delta) → ALIM.';
      } else if (tDelta > 0n && qDelta < 0n) {
        side = 'SELL';
        tokenAmount = scaleTokenAmount(tDelta, token.decimals);
        quoteAmount = scaleTokenAmount(-qDelta, quoteDecimals);
        classificationNote = 'V3 Swap: havuza hedef token girişi (pozitif delta) → SATIM.';
      } else {
        side = 'UNKNOWN';
        tokenAmount = scaleTokenAmount(tDelta < 0n ? -tDelta : tDelta, token.decimals);
        quoteAmount = scaleTokenAmount(qDelta < 0n ? -qDelta : qDelta, quoteDecimals);
        classificationNote = 'V3 Swap belirsiz delta işareti; UNKNOWN olarak işaretlendi.';
      }
    }

    // Prefer transaction.from over router/aggregator contracts, while flagging caveat transparently
    let walletAddress = recipientAddress;
    if (initiatorAddress) {
      walletAddress = initiatorAddress;
      if (
        cfg.knownRouters[recipientAddress] ||
        cfg.knownRouters[senderAddress] ||
        recipientAddress !== initiatorAddress
      ) {
        classificationNote += ' Ekonomik kullanıcı adayı tx.from üzerinden alındı (router/aggregator katmanı olabilir).';
      }
    } else if (cfg.knownRouters[recipientAddress] || knownPoolSet.has(recipientAddress)) {
      classificationNote += ' tx.from çözümlenemedi; router/havuz adresi gösteriliyor.';
    } else {
      classificationNote += ' tx.from çözümlenemedi; kontrat/alıcı adresi geçici olarak gösteriliyor.';
    }

    const resolvedPrice = resolveSwapExecutionPrice({
      chainId,
      token,
      pool,
      tokenAmount,
      quoteAmount,
      quoteSymbol: pool.quoteSymbol ?? null,
      quoteAddress: quoteAddr,
      timestampMs: timestamp,
      ohlcv: pricingContext?.ohlcv,
      ohlcvMaxDeltaMs: pricingContext?.ohlcvMaxDeltaMs,
      isLiveEvent: pricingContext?.isLiveEvent ?? confirmationStatus === 'LIVE_UNCONFIRMED',
    });
    classificationNote = `${classificationNote} ${resolvedPrice.priceSourceNote}`.trim();

    swapTxSet.add(txHash);
    return {
      transfer: null,
      swap: {
        chainId,
        blockNumber,
        blockHash: log.blockHash ? log.blockHash.toLowerCase() : null,
        txHash,
        txIndex,
        logIndex,
        poolAddress: contractAddr,
        tokenAddress: targetAddr,
        walletAddress,
        senderAddress,
        side,
        tokenAmount,
        quoteAmount,
        quoteSymbol: pool.quoteSymbol ?? null,
        usdValue: resolvedPrice.usdValue,
        priceUsd: resolvedPrice.priceUsd,
        timestamp,
        source,
        confirmationStatus,
        classificationNote,
      },
      initiatorResolved,
    };
  }

  return { transfer: null, swap: null, initiatorResolved };
}
