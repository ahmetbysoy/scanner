// Pure ABI encoding/decoding helpers for ERC20, Uniswap V2/PancakeSwap V2, and V3 events.

const SELECTORS = {
  NAME: '0x06fdde03',
  SYMBOL: '0x95d89b41',
  DECIMALS: '0x313ce567',
  TOTAL_SUPPLY: '0x18160ddd',
  BALANCE_OF: '0x70a08231',
  TOKEN0: '0x0dfe1681',
  TOKEN1: '0xd21220a7',
  GET_RESERVES: '0x0902f1ac',
} as const;

export function getSelectors() {
  return SELECTORS;
}

export function encodeAddressCall(selector: string, address: string): string {
  const clean = address.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  return `${selector}${clean}`;
}

export function stripHexPrefix(hex: string): string {
  return hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
}

export function hexToBigInt(hex: string): bigint {
  const clean = stripHexPrefix(hex);
  if (!clean) {
    return 0n;
  }
  return BigInt(`0x${clean}`);
}

export function hexToSignedBigInt(hex: string): bigint {
  const clean = stripHexPrefix(hex).padStart(64, '0');
  const val = BigInt(`0x${clean}`);
  const maxPositive = (1n << 255n) - 1n;
  if (val > maxPositive) {
    return val - (1n << 256n);
  }
  return val;
}

export function decodeWordAt(data: string, wordIndex: number): string {
  const clean = stripHexPrefix(data);
  const start = wordIndex * 64;
  if (clean.length < start + 64) {
    return '0'.repeat(64);
  }
  return clean.slice(start, start + 64);
}

export function decodeAddressFromTopic(topic: string | undefined): string | null {
  if (!topic) {
    return null;
  }
  const clean = stripHexPrefix(topic);
  if (clean.length < 40) {
    return null;
  }
  return `0x${clean.slice(clean.length - 40).toLowerCase()}`;
}

export function decodeAddressFromWord(wordHex: string): string | null {
  const clean = stripHexPrefix(wordHex);
  if (clean.length < 40) {
    return null;
  }
  return `0x${clean.slice(clean.length - 40).toLowerCase()}`;
}

export function decodeStringResult(hex: string | null | undefined): string | null {
  if (!hex || hex === '0x') {
    return null;
  }
  const clean = stripHexPrefix(hex);
  if (clean.length === 64) {
    // bytes32 string (e.g., MKR)
    const buf = Buffer.from(clean, 'hex');
    const text = buf.toString('utf8').replace(/\0/g, '').trim();
    return text || null;
  }
  if (clean.length < 128) {
    return null;
  }
  try {
    const offset = Number(BigInt(`0x${clean.slice(0, 64)}`)) * 2;
    if (offset + 64 > clean.length) {
      return null;
    }
    const len = Number(BigInt(`0x${clean.slice(offset, offset + 64)}`));
    const strHex = clean.slice(offset + 64, offset + 64 + len * 2);
    const text = Buffer.from(strHex, 'hex').toString('utf8').replace(/\0/g, '').trim();
    return text || null;
  } catch {
    return null;
  }
}

export function decodeUintResult(hex: string | null | undefined): bigint | null {
  if (!hex || hex === '0x') {
    return null;
  }
  try {
    return hexToBigInt(hex);
  } catch {
    return null;
  }
}

export function scaleTokenAmount(raw: bigint, decimals: number): number {
  if (decimals <= 0) {
    return Number(raw);
  }
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const divisor = 10n ** BigInt(decimals);
  const whole = abs / divisor;
  const frac = abs % divisor;
  const fracStr = frac.toString().padStart(decimals, '0').slice(0, 10);
  const num = Number(`${whole.toString()}.${fracStr}`);
  return negative ? -num : num;
}

export interface DecodedTransferLog {
  from: string;
  to: string;
  amountRaw: bigint;
}

export function decodeErc20TransferLog(topics: string[], data: string): DecodedTransferLog | null {
  if (topics.length < 3) {
    return null;
  }
  const from = decodeAddressFromTopic(topics[1]);
  const to = decodeAddressFromTopic(topics[2]);
  if (!from || !to) {
    return null;
  }
  const amountRaw = hexToBigInt(decodeWordAt(data, 0));
  return { from, to, amountRaw };
}

export interface DecodedV2SwapLog {
  sender: string;
  to: string;
  amount0In: bigint;
  amount1In: bigint;
  amount0Out: bigint;
  amount1Out: bigint;
}

export function decodeV2SwapLog(topics: string[], data: string): DecodedV2SwapLog | null {
  if (topics.length < 3) {
    return null;
  }
  const sender = decodeAddressFromTopic(topics[1]);
  const to = decodeAddressFromTopic(topics[2]);
  if (!sender || !to) {
    return null;
  }
  const clean = stripHexPrefix(data);
  if (clean.length < 256) {
    return null;
  }
  return {
    sender,
    to,
    amount0In: hexToBigInt(decodeWordAt(data, 0)),
    amount1In: hexToBigInt(decodeWordAt(data, 1)),
    amount0Out: hexToBigInt(decodeWordAt(data, 2)),
    amount1Out: hexToBigInt(decodeWordAt(data, 3)),
  };
}

export interface DecodedV3SwapLog {
  sender: string;
  recipient: string;
  amount0: bigint;
  amount1: bigint;
}

export function decodeV3SwapLog(topics: string[], data: string): DecodedV3SwapLog | null {
  if (topics.length < 3) {
    return null;
  }
  const sender = decodeAddressFromTopic(topics[1]);
  const recipient = decodeAddressFromTopic(topics[2]);
  if (!sender || !recipient) {
    return null;
  }
  const clean = stripHexPrefix(data);
  if (clean.length < 128) {
    return null;
  }
  return {
    sender,
    recipient,
    amount0: hexToSignedBigInt(decodeWordAt(data, 0)),
    amount1: hexToSignedBigInt(decodeWordAt(data, 1)),
  };
}

export function decodeReservesResult(hex: string | null | undefined): { reserve0: bigint; reserve1: bigint } | null {
  if (!hex || hex === '0x') {
    return null;
  }
  const clean = stripHexPrefix(hex);
  if (clean.length < 128) {
    return null;
  }
  return {
    reserve0: hexToBigInt(decodeWordAt(hex, 0)),
    reserve1: hexToBigInt(decodeWordAt(hex, 1)),
  };
}
