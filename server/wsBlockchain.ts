import WebSocket from 'ws';
import type { DataSourceHealth, SupportedChainId } from '../src/types/wfi.ts';
import { EVENT_TOPICS, getChainConfigs } from './config.ts';
import type { RawRpcLog } from './rpc.ts';

export interface HeadEvent {
  blockNumber: number;
  blockHash: string;
  parentHash: string;
  timestampMs: number;
}

export interface BlockchainWsCallbacks {
  onHead: (head: HeadEvent) => void;
  onLog: (log: RawRpcLog, sourceEndpoint: string) => void;
  onReorgDetected: (affectedBlockNumber: number, expectedParent: string, actualParent: string) => void;
  onReconnectGap: (lastKnownBlock: number, newHeadBlock: number) => void;
  onStatusChange: (health: DataSourceHealth) => void;
}

export class BlockchainWsSubscriber {
  private ws: WebSocket | null = null;
  private stopped = true;
  private chainId: SupportedChainId | null = null;
  private tokenAddress: string | null = null;
  private poolAddresses: string[] = [];
  private endpointIndex = 0;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastHeadNumber: number | null = null;
  private lastHeadHash: string | null = null;
  private callbacks: BlockchainWsCallbacks | null = null;
  private reqId = 1;
  private subIds = new Set<string>();
  private waitingForBackfillGap = false;

  private readonly health: DataSourceHealth = {
    sourceKey: 'rpc_wss_live',
    name: 'Blockchain WebSocket RPC',
    kind: 'RPC_WSS',
    status: 'DISCONNECTED',
    endpoint: '',
    lastSuccessAt: null,
    lastBlockNumber: null,
    lastTxHash: null,
    latencyMs: null,
    errorCount: 0,
    missingBlockCount: 0,
    rateLimitNote: 'eth_subscribe (newHeads + filtreli logs). Bağlantı koparsa otomatik yeniden bağlanma ve blok tamamlama.',
    lastError: null,
    verificationNote: 'Bağlı değil.',
  };

  public getHealth(): DataSourceHealth {
    return { ...this.health };
  }

  public setCallbacks(cb: BlockchainWsCallbacks): void {
    this.callbacks = cb;
  }

  public forceReconnectForTest(): void {
    if (this.ws && !this.stopped) {
      this.waitingForBackfillGap = true;
      this.ws.terminate();
    }
  }

  public start(
    chainId: SupportedChainId,
    tokenAddress: string,
    poolAddresses: string[],
    initialBlock: number | null,
  ): void {
    this.stop();
    this.chainId = chainId;
    this.tokenAddress = tokenAddress;
    this.poolAddresses = poolAddresses.slice(0, 10);
    this.lastHeadNumber = initialBlock;
    this.lastHeadHash = null;
    this.stopped = false;
    this.endpointIndex = 0;
    this.health.name = `${getChainConfigs()[chainId].shortName} WebSocket RPC`;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    this.subIds.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close error
      }
      this.ws = null;
    }
    this.health.status = 'DISCONNECTED';
  }

  private connect(): void {
    if (this.stopped || !this.chainId || !this.tokenAddress) {
      return;
    }
    const cfg = getChainConfigs()[this.chainId];
    const url = cfg.wssUrls[this.endpointIndex % cfg.wssUrls.length];
    this.health.endpoint = url;

    const ws = new WebSocket(url, { handshakeTimeout: 8000 });
    this.ws = ws;

    ws.on('open', () => {
      this.reconnectAttempts = 0;
      this.health.status = 'CONNECTED';
      this.health.lastSuccessAt = Date.now();
      this.health.lastError = null;
      this.health.verificationNote = `eth_subscribe başlatıldı (${cfg.shortName}).`;
      this.callbacks?.onStatusChange(this.getHealth());

      // Subscribe newHeads
      this.sendJson({ jsonrpc: '2.0', id: this.reqId++, method: 'eth_subscribe', params: ['newHeads'] });

      // Subscribe filtered ERC20 Transfer logs for target token ONLY
      this.sendJson({
        jsonrpc: '2.0',
        id: this.reqId++,
        method: 'eth_subscribe',
        params: [
          'logs',
          {
            address: this.tokenAddress,
            topics: [EVENT_TOPICS.ERC20_TRANSFER],
          },
        ],
      });

      // Subscribe filtered DEX pool Swap/Mint/Burn logs if pools discovered
      if (this.poolAddresses.length > 0) {
        this.sendJson({
          jsonrpc: '2.0',
          id: this.reqId++,
          method: 'eth_subscribe',
          params: [
            'logs',
            {
              address: this.poolAddresses,
              topics: [
                [
                  EVENT_TOPICS.V2_SWAP,
                  EVENT_TOPICS.V3_SWAP,
                  EVENT_TOPICS.PANCAKE_V3_SWAP,
                  EVENT_TOPICS.V2_MINT,
                  EVENT_TOPICS.V2_BURN,
                ],
              ],
            },
          ],
        });
      }

      if (this.pingTimer) {
        clearInterval(this.pingTimer);
      }
      this.pingTimer = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.ping();
        }
      }, 25_000);
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          id?: number;
          result?: unknown;
          method?: string;
          error?: { message?: string };
          params?: { subscription?: string; result?: unknown };
        };

        if (msg.error) {
          this.health.errorCount += 1;
          this.health.lastError = msg.error.message ?? 'WSS subscription error';
          this.callbacks?.onStatusChange(this.getHealth());
          return;
        }

        if (msg.id && typeof msg.result === 'string') {
          this.subIds.add(msg.result);
          return;
        }

        if (msg.method === 'eth_subscription' && msg.params?.result) {
          const payload = msg.params.result as Record<string, unknown>;
          const now = Date.now();
          this.health.lastSuccessAt = now;
          this.health.status = 'CONNECTED';

          if (typeof payload.parentHash === 'string' && typeof payload.number === 'string') {
            const blockNumber = Number(BigInt(payload.number));
            const blockHash = String(payload.hash ?? '');
            const parentHash = String(payload.parentHash ?? '');
            const tsMs = payload.timestamp ? Number(BigInt(String(payload.timestamp))) * 1000 : now;
            this.health.latencyMs = Math.max(0, now - tsMs);
            this.health.lastBlockNumber = blockNumber;

            // Block reorganization check
            if (
              this.lastHeadNumber !== null &&
              this.lastHeadHash !== null &&
              blockNumber === this.lastHeadNumber + 1 &&
              parentHash.toLowerCase() !== this.lastHeadHash.toLowerCase()
            ) {
              this.callbacks?.onReorgDetected(this.lastHeadNumber, this.lastHeadHash, parentHash);
            }

            // Gap backfill check after reconnect
            if (this.lastHeadNumber !== null && (this.waitingForBackfillGap || blockNumber > this.lastHeadNumber + 1)) {
              const gap = blockNumber - this.lastHeadNumber - 1;
              if (gap > 0) {
                this.health.missingBlockCount += gap;
                this.callbacks?.onReconnectGap(this.lastHeadNumber, blockNumber);
              }
              this.waitingForBackfillGap = false;
            }

            this.lastHeadNumber = blockNumber;
            this.lastHeadHash = blockHash;
            this.callbacks?.onHead({ blockNumber, blockHash, parentHash, timestampMs: tsMs });
          } else if (Array.isArray(payload.topics) && typeof payload.transactionHash === 'string') {
            const log: RawRpcLog = {
              address: String(payload.address ?? '').toLowerCase(),
              topics: payload.topics.map(String),
              data: String(payload.data ?? '0x'),
              blockNumber: String(payload.blockNumber ?? '0x0'),
              transactionHash: String(payload.transactionHash).toLowerCase(),
              transactionIndex: String(payload.transactionIndex ?? '0x0'),
              logIndex: String(payload.logIndex ?? '0x0'),
              blockHash: payload.blockHash ? String(payload.blockHash) : undefined,
              removed: Boolean(payload.removed),
            };
            this.health.lastTxHash = log.transactionHash;
            if (log.removed) {
              const reorgBlock = Number(BigInt(log.blockNumber));
              this.callbacks?.onReorgDetected(reorgBlock, 'canonical', 'removed-flag');
              return;
            }
            this.callbacks?.onLog(log, url);
          }
        }
      } catch {
        // ignore invalid message
      }
    });

    ws.on('error', (err) => {
      this.health.errorCount += 1;
      this.health.lastError = err.message;
      this.health.status = 'DEGRADED';
      this.callbacks?.onStatusChange(this.getHealth());
    });

    ws.on('close', () => {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.stopped) {
        return;
      }
      this.waitingForBackfillGap = true;
      this.health.status = 'DISCONNECTED';
      this.health.verificationNote = 'WSS koptu; yeniden bağlanma bekleniyor.';
      this.callbacks?.onStatusChange(this.getHealth());

      this.endpointIndex += 1;
      this.reconnectAttempts += 1;
      const delay = Math.min(12_000, 1200 * 2 ** Math.min(this.reconnectAttempts, 4));
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    });
  }

  private sendJson(obj: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(obj));
    }
  }
}
