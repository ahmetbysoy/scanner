import type { AddressEntityType, SupportedChainId, WalletCategory } from '../types/wfi.ts';

export const MISSING_LABEL = 'Veri yok';

export function formatNumberHonest(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return MISSING_LABEL;
  }
  const abs = Math.abs(value);
  if (abs >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 10_000) {
    return `${(value / 1_000).toFixed(2)}K`;
  }
  if (abs > 0 && abs < 0.001) {
    return value.toExponential(2);
  }
  return value.toLocaleString('tr-TR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: decimals,
  });
}

export function formatSignedNumberHonest(value: number | null | undefined, decimals = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return MISSING_LABEL;
  }
  const prefix = value > 0 ? '+' : '';
  return `${prefix}${formatNumberHonest(value, decimals)}`;
}

export function formatUsdHonest(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return MISSING_LABEL;
  }
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000) {
    return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 10_000) {
    return `${sign}$${(abs / 1_000).toFixed(2)}K`;
  }
  if (abs > 0 && abs < 0.01) {
    return `${sign}$${abs.toFixed(6)}`;
  }
  return `${sign}$${abs.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: abs < 10 ? 4 : 2 })}`;
}

export function formatPriceHonest(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return MISSING_LABEL;
  }
  if (value >= 100) {
    return `$${value.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (value >= 1) {
    return `$${value.toFixed(4)}`;
  }
  return `$${value.toFixed(6)}`;
}

export function shortenAddress(addr: string | null | undefined): string {
  if (!addr) {
    return MISSING_LABEL;
  }
  if (addr.length <= 12) {
    return addr;
  }
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export function formatTimestamp(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) {
    return MISSING_LABEL;
  }
  return new Date(ts).toLocaleString('tr-TR', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatShortTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) {
    return MISSING_LABEL;
  }
  return new Date(ts).toLocaleTimeString('tr-TR', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getExplorerBase(chainId: SupportedChainId): string {
  return chainId === 56 ? 'https://bscscan.com' : 'https://etherscan.io';
}

export function getExplorerTxUrl(chainId: SupportedChainId, txHash: string): string {
  return `${getExplorerBase(chainId)}/tx/${encodeURIComponent(txHash)}`;
}

export function getExplorerAddressUrl(chainId: SupportedChainId, address: string): string {
  return `${getExplorerBase(chainId)}/address/${encodeURIComponent(address)}`;
}

export function getCategoryLabel(cat: WalletCategory): string {
  switch (cat) {
    case 'EARLY_BUYER':
      return 'Erken Alıcı';
    case 'WHALE':
      return 'Büyük Cüzdan';
    case 'SMART_MONEY_CANDIDATE':
      return 'Smart Money Adayı';
    case 'ACTIVE_TRADER':
      return 'Aktif Trader';
    case 'ACCUMULATION':
      return 'Birikim';
    case 'DISTRIBUTION':
      return 'Dağıtım';
    case 'NEW_WALLET':
      return 'Yeni Cüzdan';
    case 'LONG_TERM_HOLDER':
      return 'Uzun Vadeli Tutucu';
    case 'HIGH_FREQUENCY':
      return 'Yüksek Frekans';
    case 'EXCHANGE':
      return 'Borsa Etiketi';
    default:
      return 'Bilinmeyen';
  }
}

export function getEntityTypeLabel(entity: AddressEntityType): string {
  switch (entity) {
    case 'EOA_CANDIDATE':
      return 'Kullanıcı Adayı (EOA)';
    case 'SMART_CONTRACT':
      return 'Akıllı Kontrat';
    case 'DEX_ROUTER':
      return 'DEX Router';
    case 'LIQUIDITY_POOL':
      return 'Likidite Havuzu';
    case 'BRIDGE':
      return 'Köprü Kontratı';
    case 'EXCHANGE':
      return 'Merkezi Borsa (etiket)';
    default:
      return 'Bilinmeyen';
  }
}
