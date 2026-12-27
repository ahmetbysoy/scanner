import { useCallback, useEffect, useState } from 'react';
import type {
  ProviderComparisonItem,
  SupportedChainId,
  TestResultItem,
  TimeframeKey,
  TrackerSnapshot,
} from './types/wfi.ts';
import {
  fetchMeta,
  fetchSnapshot,
  fetchTests,
  repairSwapInitiatorsApi,
  repairSwapPricesApi,
  retryMissedRangesApi,
  runVerificationTestsApi,
  scanEarlierHistoryApi,
  selectTokenApi,
  setTimeframeApi,
} from './services/api.ts';
import { createWfiSocketClient } from './services/wsClient.ts';
import { TopBar, type WorkspaceTab } from './components/TopBar.tsx';
import { BottomNav } from './components/BottomNav.tsx';
import { TokenSelectorModal } from './components/TokenSelectorModal.tsx';
import { ChartWorkspace } from './components/ChartWorkspace.tsx';
import { WalletTablePanel } from './components/WalletTablePanel.tsx';
import { RelationshipPanel } from './components/RelationshipPanel.tsx';
import { SignalsPanel } from './components/SignalsPanel.tsx';
import { HealthAndTestsPanel } from './components/HealthAndTestsPanel.tsx';
import { ProvidersPanel } from './components/ProvidersPanel.tsx';

const EMPTY_SNAPSHOT: TrackerSnapshot = {
  activeToken: null,
  pools: [],
  timeframe: '5m',
  series: [],
  normalization: {
    method: 'Z-Score Standardizasyonu',
    formula: 'z = (x - μ) / σ',
    sampleCount: 0,
    note: 'Veri bekleniyor.',
  },
  latestMetrics: null,
  recentSwaps: [],
  recentTransfers: [],
  recentBinanceTrades: [],
  binanceTicker: null,
  binanceDepth: null,
  signals: [],
  anomalies: [],
  dataQualityGate: { blocked: false, reasons: [], evaluatedAt: 0 },
  sources: [],
  ingestion: {
    lastProcessedBlock: null,
    headBlock: null,
    reorgEvents: 0,
    duplicatesPrevented: 0,
    backfilledBlocks: 0,
    droppedLogsCount: 0,
    failedChunks: 0,
    missedBlockCount: 0,
    missedRanges: [],
    txFromResolvedSwaps: 0,
    txFromUnresolvedSwaps: 0,
    pricedExecutionSwaps: 0,
    unpricedSwaps: 0,
    scannedRangeStart: null,
    scannedRangeEnd: null,
    isScanning: false,
    scanStatus: 'Public veri kaynaklarına bağlanılıyor...',
  },
  walletCount: 0,
  whaleThresholdTokens: null,
  whaleThresholdBasis: 'Hesaplanmadı.',
  updatedAt: Date.now(),
};

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('chart');
  const [snapshot, setSnapshot] = useState<TrackerSnapshot>(EMPTY_SNAPSHOT);
  const [providers, setProviders] = useState<ProviderComparisonItem[]>([]);
  const [etherscanKeyConfigured, setEtherscanKeyConfigured] = useState(false);
  const [tests, setTests] = useState<TestResultItem[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [selectorOpen, setSelectorOpen] = useState(false);
  const [selectorLoading, setSelectorLoading] = useState(false);
  const [selectorError, setSelectorError] = useState<string | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [apiUnavailable, setApiUnavailable] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const loadInitialState = useCallback(async () => {
    try {
      const [meta, snap, testData] = await Promise.all([
        fetchMeta(),
        fetchSnapshot(),
        fetchTests(),
      ]);
      setProviders(meta.providers);
      setEtherscanKeyConfigured(meta.etherscanKeyConfigured);
      setSnapshot(snap);
      setTests(testData.tests);
      setApiUnavailable(false);
      setRefreshKey((k) => k + 1);
    } catch {
      // Statik deployment (örn. yalnız dist sunan hosting) veya arka uç kapalı:
      // sessiz boş durum yerine kullanıcıya açık bildirim göster.
      setApiUnavailable(true);
    }
  }, []);

  useEffect(() => {
    void loadInitialState();
    const disconnect = createWfiSocketClient({
      onStatusChange: setWsConnected,
      onMessage: (msg) => {
        if (msg.event === 'snapshot' && msg.payload) {
          setSnapshot(msg.payload as TrackerSnapshot);
          setRefreshKey((k) => k + 1);
        }
      },
    });
    return () => disconnect();
  }, [loadInitialState]);

  async function handleSelectToken(payload: {
    chainId: SupportedChainId;
    contractAddress: string;
    binanceSymbol?: string;
    poolAddress?: string;
  }): Promise<void> {
    setSelectorLoading(true);
    setSelectorError(null);
    try {
      const next = await selectTokenApi(payload);
      setSnapshot(next);
      setRefreshKey((k) => k + 1);
      setSelectorOpen(false);
      setActiveTab('chart');
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      // Ağ/RPC erişim hatasında kullanıcı dostu açıklama (ham 'fetch failed' yerine).
      const friendly = /fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|network/i.test(raw)
        ? `Ağ hatası: blockchain RPC servislerine ulaşılamadı (${raw}). İnternet bağlantınızı kontrol edin veya .env dosyasında özel RPC (BSC_RPC_URL / ETH_RPC_URL) tanımlayın.`
        : raw;
      setSelectorError(friendly);
    } finally {
      setSelectorLoading(false);
    }
  }

  async function handleChangeTimeframe(tf: TimeframeKey): Promise<void> {
    const next = await setTimeframeApi(tf);
    setSnapshot(next);
  }

  async function handleScanEarlier(): Promise<void> {
    setPanelError(null);
    try {
      const next = await scanEarlierHistoryApi();
      setSnapshot(next);
      setRefreshKey((k) => k + 1);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Geçmiş tarama başarısız.');
    }
  }

  async function handleRunTests(): Promise<void> {
    setPanelError(null);
    try {
      const res = await runVerificationTestsApi();
      setTests(res.tests);
      const snap = await fetchSnapshot();
      setSnapshot(snap);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Testler çalıştırılamadı.');
    }
  }

  async function handleRetryMissedRanges(): Promise<void> {
    setPanelError(null);
    try {
      const next = await retryMissedRangesApi();
      setSnapshot(next);
      setRefreshKey((k) => k + 1);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Eksik blok yeniden denemesi başarısız.');
    }
  }

  async function handleRepairInitiators(): Promise<void> {
    setPanelError(null);
    try {
      const next = await repairSwapInitiatorsApi();
      setSnapshot(next);
      setRefreshKey((k) => k + 1);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'tx.from onarımı başarısız.');
    }
  }

  async function handleRepairPrices(): Promise<void> {
    setPanelError(null);
    try {
      const next = await repairSwapPricesApi();
      setSnapshot(next);
      setRefreshKey((k) => k + 1);
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Tarihsel fiyat onarımı başarısız.');
    }
  }

  const activeChainId: SupportedChainId = snapshot.activeToken?.chainId ?? 56;
  const showMobileHealthSwitch = activeTab === 'health' || activeTab === 'providers';

  return (
    <div className="flex h-[100dvh] flex-col overflow-hidden bg-[#0b0f17] text-slate-200">
      <TopBar
        activeTab={activeTab}
        activeTokenSymbol={snapshot.activeToken?.symbol ?? null}
        onSelectTab={setActiveTab}
        onOpenSelector={() => {
          setSelectorError(null);
          setSelectorOpen(true);
        }}
      />

      {/* Mobile sub-switcher between Sağlık & Testler and Sağlayıcılar */}
      {showMobileHealthSwitch && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-slate-800/80 bg-[#0e1420] px-4 py-2 md:hidden">
          <button
            type="button"
            onClick={() => setActiveTab('health')}
            className={`min-h-[34px] flex-1 cursor-pointer rounded-md text-[12px] font-medium ${
              activeTab === 'health' ? 'bg-sky-500 text-slate-950' : 'bg-slate-900 text-slate-400'
            }`}
          >
            Sağlık & Testler
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('providers')}
            className={`min-h-[34px] flex-1 cursor-pointer rounded-md text-[12px] font-medium ${
              activeTab === 'providers' ? 'bg-sky-500 text-slate-950' : 'bg-slate-900 text-slate-400'
            }`}
          >
            Sağlayıcılar
          </button>
        </div>
      )}

      {apiUnavailable && (
        <div className="shrink-0 border-b border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-[12px] text-amber-200">
          <span className="font-semibold">API sunucusuna ulaşılamıyor.</span> Bu sayfa yalnızca ön yüz (statik
          dosyalar) sunuyor gibi görünüyor — /api uçları ve WebSocket yok. Uygulamanın tamamı için
          <span className="font-semibold"> tsx server.ts </span>
          ile çalışan arka uç gerekir (bkz. DEPLOY.md).
        </div>
      )}

      <main className="min-h-0 flex-1 overflow-hidden">
        {activeTab === 'chart' && (
          <ChartWorkspace
            snapshot={snapshot}
            wsConnected={wsConnected}
            onChangeTimeframe={handleChangeTimeframe}
            onScanEarlier={handleScanEarlier}
          />
        )}
        {activeTab === 'wallets' && (
          <WalletTablePanel
            tokenSymbol={snapshot.activeToken?.symbol ?? ''}
            whaleThresholdTokens={snapshot.whaleThresholdTokens}
            whaleThresholdBasis={snapshot.whaleThresholdBasis}
            refreshKey={refreshKey}
          />
        )}
        {activeTab === 'relationships' && (
          <div className="h-full overflow-y-auto pb-16 md:overflow-hidden md:pb-0">
            <RelationshipPanel chainId={activeChainId} refreshKey={refreshKey} />
          </div>
        )}
        {activeTab === 'signals' && (
          <div className="h-full overflow-y-auto pb-16 md:pb-0">
            <SignalsPanel
              chainId={activeChainId}
              signals={snapshot.signals}
              anomalies={snapshot.anomalies}
              dataQualityGate={snapshot.dataQualityGate}
            />
          </div>
        )}
        {activeTab === 'health' && (
          <div className="h-full overflow-y-auto pb-16 md:pb-0">
            <HealthAndTestsPanel
              sources={snapshot.sources}
              ingestion={snapshot.ingestion}
              normalization={snapshot.normalization}
              tests={tests}
              runError={panelError}
              onRunTests={handleRunTests}
              onRetryGaps={handleRetryMissedRanges}
              onRepairInitiators={handleRepairInitiators}
              onRepairPrices={handleRepairPrices}
            />
          </div>
        )}
        {activeTab === 'providers' && (
          <div className="h-full overflow-y-auto pb-16 md:pb-0">
            <ProvidersPanel
              providers={providers}
              etherscanKeyConfigured={etherscanKeyConfigured}
            />
          </div>
        )}
      </main>

      <BottomNav activeTab={activeTab} onSelectTab={setActiveTab} />

      <TokenSelectorModal
        open={selectorOpen}
        isSubmitting={selectorLoading}
        errorText={selectorError}
        onClose={() => setSelectorOpen(false)}
        onSubmit={handleSelectToken}
      />
    </div>
  );
}
