import { LineChart, Wallet, Zap, GitBranch, ShieldCheck } from 'lucide-react';
import type { WorkspaceTab } from './TopBar.tsx';

interface BottomNavProps {
  activeTab: WorkspaceTab;
  onSelectTab: (tab: WorkspaceTab) => void;
}

const MOBILE_TABS: Array<{
  key: WorkspaceTab;
  label: string;
  matchKeys: WorkspaceTab[];
  Icon: typeof LineChart;
}> = [
  { key: 'chart', label: 'Grafik', matchKeys: ['chart'], Icon: LineChart },
  { key: 'wallets', label: 'Cüzdanlar', matchKeys: ['wallets'], Icon: Wallet },
  { key: 'signals', label: 'Sinyaller', matchKeys: ['signals'], Icon: Zap },
  { key: 'relationships', label: 'İlişkiler', matchKeys: ['relationships'], Icon: GitBranch },
  { key: 'health', label: 'Sağlık', matchKeys: ['health', 'providers'], Icon: ShieldCheck },
];

export function BottomNav({ activeTab, onSelectTab }: BottomNavProps) {
  return (
    <nav
      aria-label="Mobil ana menü"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-800/90 bg-[#0d121d]/95 backdrop-blur-md md:hidden pb-[env(safe-area-inset-bottom)]"
    >
      <div className="grid h-16 grid-cols-5 items-stretch">
        {MOBILE_TABS.map(({ key, label, matchKeys, Icon }) => {
          const isActive = matchKeys.includes(activeTab);
          return (
            <button
              key={key}
              type="button"
              onClick={() => onSelectTab(key)}
              className={`relative flex min-h-[44px] cursor-pointer flex-col items-center justify-center gap-1 transition-colors active:scale-95 ${
                isActive ? 'text-sky-400' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {isActive && (
                <span className="absolute top-0 h-[2px] w-8 rounded-b bg-sky-400" aria-hidden="true" />
              )}
              <Icon className="h-[19px] w-[19px]" strokeWidth={isActive ? 2.2 : 1.75} aria-hidden="true" />
              <span className="text-[11px] font-medium leading-none whitespace-nowrap">
                {label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
