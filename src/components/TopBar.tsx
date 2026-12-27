import { Activity, ChevronDown } from 'lucide-react';

export type WorkspaceTab = 'chart' | 'wallets' | 'relationships' | 'signals' | 'health' | 'providers';

interface TopBarProps {
  activeTab: WorkspaceTab;
  activeTokenSymbol: string | null;
  onSelectTab: (tab: WorkspaceTab) => void;
  onOpenSelector: () => void;
}

const NAV_ITEMS: Array<{ key: WorkspaceTab; label: string }> = [
  { key: 'chart', label: 'Grafik' },
  { key: 'wallets', label: 'Cüzdanlar' },
  { key: 'relationships', label: 'İlişkiler' },
  { key: 'signals', label: 'Sinyaller' },
  { key: 'health', label: 'Sağlık & Testler' },
  { key: 'providers', label: 'Sağlayıcılar' },
];

export function TopBar({ activeTab, activeTokenSymbol, onSelectTab, onOpenSelector }: TopBarProps) {
  return (
    <header className="flex h-13 shrink-0 items-center justify-between gap-4 border-b border-slate-800/80 bg-[#0d121d] px-4 md:h-14 md:gap-8 md:px-5">
      <div className="flex items-center gap-2 whitespace-nowrap shrink-0">
        <Activity className="h-4 w-4 text-sky-400" aria-hidden="true" />
        <span className="text-[15px] font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
          <span className="sm:hidden">WFI</span>
          <span className="hidden sm:inline">Wallet Flow Intelligence</span>
        </span>
      </div>

      {/* Desktop navigation tabs (mobile uses fixed BottomNav toolbar) */}
      <nav className="hidden items-center gap-5 md:flex">
        {NAV_ITEMS.map((item) => {
          const active = activeTab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onSelectTab(item.key)}
              className={`relative h-14 cursor-pointer whitespace-nowrap shrink-0 text-[13px] font-medium transition-colors ${
                active ? 'text-sky-400' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {item.label}
              {active && <span className="absolute inset-x-0 bottom-0 h-[2px] bg-sky-400" />}
            </button>
          );
        })}
      </nav>

      <div className="shrink-0">
        <button
          type="button"
          onClick={onOpenSelector}
          className="flex min-h-[38px] max-w-[140px] cursor-pointer items-center gap-1.5 whitespace-nowrap shrink-0 rounded-md bg-sky-500 px-3 py-1.5 text-[13px] font-semibold text-slate-950 transition-colors hover:bg-sky-400 active:scale-[0.98] sm:max-w-[190px]"
        >
          <span className="truncate">{activeTokenSymbol ? activeTokenSymbol : 'Coin Seç'}</span>
          <ChevronDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}
