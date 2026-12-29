import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AddressEntityType,
  AnomalyEventItem,
  DataSourceHealth,
  IndicatorPoint,
  NormalizedSwapEvent,
  NormalizedTransferEvent,
  PoolInfo,
  RecordedTokenSummary,
  SignalEventItem,
  SupportedChainId,
  TokenInfo,
  WalletMetricRow,
  WalletRelationshipEdge,
} from '../src/types/wfi.ts';
import { getChainConfigs } from './config.ts';

let dbInstance: DatabaseSync | null = null;

function resolveDbPath(): string {
  const custom = (process.env.WFI_DB_PATH ?? '').trim();
  const baseDir = path.resolve(process.cwd(), 'data');
  fs.mkdirSync(baseDir, { recursive: true });
  if (custom) {
    const resolved = path.resolve(custom);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    return resolved;
  }
  return path.join(baseDir, 'wfi.sqlite');
}

function removeStaleSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = `${dbPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      try {
        fs.unlinkSync(sidecar);
      } catch {
        // ignore if already removed
      }
    }
  }
}

function isCorruptionError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('malformed') ||
    msg.includes('corrupt') ||
    msg.includes('not a database') ||
    msg.includes('sqlite_corrupt')
  );
}

function openAndVerifyDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA journal_mode = DELETE;');
    db.exec('PRAGMA synchronous = FULL;');
    db.exec('PRAGMA foreign_keys = ON;');
    const check = db.prepare('PRAGMA quick_check(1);').get() as Record<string, unknown> | undefined;
    const resultVal = check ? String(Object.values(check)[0] ?? '').toLowerCase() : 'ok';
    if (resultVal !== 'ok') {
      throw new Error(`database disk image is malformed (quick_check: ${resultVal})`);
    }
    initializeSchema(db);
    seedChains(db);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error
    }
    throw err;
  }
}

export function closeDatabase(): void {
  if (!dbInstance) {
    return;
  }
  try {
    dbInstance.close();
  } catch {
    // ignore close error
  } finally {
    dbInstance = null;
  }
}

export function getDatabase(): DatabaseSync {
  if (dbInstance) {
    return dbInstance;
  }
  const dbPath = resolveDbPath();
  try {
    const db = openAndVerifyDatabase(dbPath);
    dbInstance = db;
    return db;
  } catch (err) {
    if (!isCorruptionError(err)) {
      throw err;
    }
    const backupPath = `${dbPath}.corrupt.${Date.now()}`;
    console.warn(`[WFI] SQLite bozulması algılandı; eski dosya yedeklenip temiz veritabanı oluşturuluyor: ${backupPath}`);
    try {
      if (fs.existsSync(dbPath)) {
        fs.renameSync(dbPath, backupPath);
      }
    } catch {
      try {
        fs.unlinkSync(dbPath);
      } catch {
        // ignore
      }
    }
    removeStaleSidecars(dbPath);
    const freshDb = openAndVerifyDatabase(dbPath);
    dbInstance = freshDb;
    return freshDb;
  }
}

function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chains (
      chain_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      short_name TEXT NOT NULL,
      native_symbol TEXT NOT NULL,
      explorer_url TEXT NOT NULL,
      block_time_sec INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tokens (
      chain_id INTEGER NOT NULL,
      address TEXT NOT NULL,
      symbol TEXT NOT NULL,
      name TEXT NOT NULL,
      decimals INTEGER NOT NULL,
      total_supply_raw TEXT,
      total_supply_formatted REAL,
      price_usd REAL,
      price_source TEXT,
      price_updated_at INTEGER,
      liquidity_usd REAL,
      volume_24h_usd REAL,
      binance_symbol TEXT,
      binance_verified INTEGER NOT NULL DEFAULT 0,
      binance_verify_note TEXT,
      verified_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, address)
    );

    CREATE TABLE IF NOT EXISTS pools (
      chain_id INTEGER NOT NULL,
      address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      dex_id TEXT NOT NULL,
      version TEXT NOT NULL,
      token0_address TEXT,
      token1_address TEXT,
      token0_symbol TEXT,
      token1_symbol TEXT,
      quote_symbol TEXT,
      quote_address TEXT,
      reserve_token REAL,
      reserve_quote REAL,
      liquidity_usd REAL,
      volume_24h_usd REAL,
      price_usd REAL,
      source TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, address)
    );

    CREATE TABLE IF NOT EXISTS wallets (
      chain_id INTEGER NOT NULL,
      address TEXT NOT NULL,
      entity_type TEXT NOT NULL DEFAULT 'UNKNOWN',
      is_contract INTEGER,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, address)
    );

    CREATE TABLE IF NOT EXISTS wallet_labels (
      chain_id INTEGER NOT NULL,
      address TEXT NOT NULL,
      label TEXT NOT NULL,
      label_type TEXT NOT NULL,
      source TEXT NOT NULL,
      verified INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, address, label)
    );

    CREATE TABLE IF NOT EXISTS wallet_balances (
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      balance_raw TEXT,
      balance_formatted REAL,
      block_number INTEGER,
      verified INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, token_address, wallet_address)
    );

    CREATE TABLE IF NOT EXISTS transactions (
      chain_id INTEGER NOT NULL,
      tx_hash TEXT NOT NULL,
      block_number INTEGER NOT NULL,
      tx_index INTEGER,
      from_address TEXT,
      to_address TEXT,
      timestamp INTEGER,
      source TEXT NOT NULL,
      confirmation_status TEXT NOT NULL DEFAULT 'CONFIRMED',
      PRIMARY KEY (chain_id, tx_hash)
    );

    CREATE TABLE IF NOT EXISTS token_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      block_hash TEXT,
      tx_hash TEXT NOT NULL,
      tx_index INTEGER NOT NULL DEFAULT 0,
      log_index INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      from_address TEXT NOT NULL,
      to_address TEXT NOT NULL,
      initiator_address TEXT,
      amount REAL,
      usd_value REAL,
      timestamp INTEGER NOT NULL,
      source TEXT NOT NULL,
      is_swap_related INTEGER NOT NULL DEFAULT 0,
      confirmation_status TEXT NOT NULL DEFAULT 'CONFIRMED',
      UNIQUE (chain_id, tx_hash, log_index)
    );

    CREATE TABLE IF NOT EXISTS swaps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chain_id INTEGER NOT NULL,
      block_number INTEGER NOT NULL,
      block_hash TEXT,
      tx_hash TEXT NOT NULL,
      tx_index INTEGER NOT NULL DEFAULT 0,
      log_index INTEGER NOT NULL,
      pool_address TEXT NOT NULL,
      token_address TEXT NOT NULL,
      wallet_address TEXT NOT NULL,
      sender_address TEXT NOT NULL,
      side TEXT NOT NULL,
      token_amount REAL,
      quote_amount REAL,
      quote_symbol TEXT,
      usd_value REAL,
      price_usd REAL,
      timestamp INTEGER NOT NULL,
      source TEXT NOT NULL,
      confirmation_status TEXT NOT NULL DEFAULT 'CONFIRMED',
      classification_note TEXT NOT NULL,
      UNIQUE (chain_id, tx_hash, log_index)
    );

    CREATE TABLE IF NOT EXISTS wallet_metrics (
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      address TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      categories_json TEXT NOT NULL,
      reasons_json TEXT NOT NULL,
      label TEXT,
      label_verified INTEGER NOT NULL DEFAULT 0,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      total_inflow REAL NOT NULL,
      total_outflow REAL NOT NULL,
      net_flow REAL NOT NULL,
      net_flow_usd REAL,
      current_balance REAL,
      balance_verified INTEGER NOT NULL DEFAULT 0,
      tx_count INTEGER NOT NULL,
      buy_count INTEGER NOT NULL,
      sell_count INTEGER NOT NULL,
      buy_volume REAL NOT NULL,
      sell_volume REAL NOT NULL,
      buy_volume_usd REAL,
      sell_volume_usd REAL,
      avg_tx_size REAL,
      max_tx_size REAL,
      tx_frequency_per_hour REAL,
      dex_interaction_count INTEGER NOT NULL,
      exchange_interaction_count INTEGER NOT NULL,
      first_buy_price_usd REAL,
      cost_basis_usd REAL,
      realized_pnl_usd REAL,
      unrealized_pnl_usd REAL,
      pnl_reliable INTEGER NOT NULL DEFAULT 0,
      pnl_note TEXT NOT NULL,
      data_reliability TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, token_address, address)
    );

    CREATE TABLE IF NOT EXISTS wallet_relationships (
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      from_address TEXT NOT NULL,
      to_address TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      strength REAL NOT NULL,
      event_count INTEGER NOT NULL,
      evidence TEXT NOT NULL,
      caveat TEXT NOT NULL,
      sample_tx_hashes_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, token_address, from_address, to_address, relation_type)
    );

    CREATE TABLE IF NOT EXISTS flow_metrics (
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      bucket_ts INTEGER NOT NULL,
      whale_net_flow REAL,
      whale_net_flow_usd REAL,
      smart_money_net_flow REAL,
      smart_money_net_flow_usd REAL,
      wallet_accumulation REAL,
      wallet_distribution REAL,
      new_wallet_inflow REAL,
      active_wallet_count INTEGER,
      dex_buy_volume REAL,
      dex_sell_volume REAL,
      binance_buy_volume REAL,
      binance_sell_volume REAL,
      exchange_inflow REAL,
      exchange_outflow REAL,
      liquidity_usd REAL,
      liquidity_change REAL,
      tx_frequency REAL,
      PRIMARY KEY (chain_id, token_address, timeframe, bucket_ts)
    );

    CREATE TABLE IF NOT EXISTS indicator_series (
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      bucket_ts INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (chain_id, token_address, timeframe, bucket_ts)
    );

    CREATE TABLE IF NOT EXISTS signal_events (
      id TEXT PRIMARY KEY,
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      state TEXT NOT NULL,
      title TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      started_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS signal_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      base_id TEXT NOT NULL,
      window_key TEXT NOT NULL,
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      state TEXT NOT NULL,
      direction TEXT NOT NULL,
      title TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      emitted_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      outcome_status TEXT NOT NULL DEFAULT 'PENDING',
      outcome_horizon_minutes INTEGER,
      outcome_entry_price REAL,
      outcome_exit_price REAL,
      outcome_net_return_pct REAL,
      outcome_evaluated_at INTEGER,
      UNIQUE (base_id, window_key)
    );
    CREATE INDEX IF NOT EXISTS idx_signal_history_pending ON signal_history (chain_id, token_address, outcome_status);

    CREATE TABLE IF NOT EXISTS anomalies (
      id TEXT PRIMARY KEY,
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      type TEXT NOT NULL,
      severity TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      timestamp INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS data_sources (
      source_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      last_success_at INTEGER,
      last_block_number INTEGER,
      last_tx_hash TEXT,
      latency_ms REAL,
      error_count INTEGER NOT NULL DEFAULT 0,
      missing_block_count INTEGER NOT NULL DEFAULT 0,
      rate_limit_note TEXT NOT NULL,
      last_error TEXT,
      verification_note TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ingestion_checkpoints (
      chain_id INTEGER NOT NULL,
      token_address TEXT NOT NULL,
      last_processed_block INTEGER,
      last_block_hash TEXT,
      scanned_range_start INTEGER,
      scanned_range_end INTEGER,
      reorg_events INTEGER NOT NULL DEFAULT 0,
      duplicates_prevented INTEGER NOT NULL DEFAULT 0,
      backfilled_blocks INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (chain_id, token_address)
    );

    CREATE INDEX IF NOT EXISTS idx_transfers_token_ts ON token_transfers (chain_id, token_address, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_transfers_token_block ON token_transfers (chain_id, token_address, block_number);
    CREATE INDEX IF NOT EXISTS idx_transfers_from ON token_transfers (chain_id, token_address, from_address);
    CREATE INDEX IF NOT EXISTS idx_transfers_to ON token_transfers (chain_id, token_address, to_address);
    CREATE INDEX IF NOT EXISTS idx_swaps_token_ts ON swaps (chain_id, token_address, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_swaps_token_block ON swaps (chain_id, token_address, block_number);
    CREATE INDEX IF NOT EXISTS idx_swaps_wallet ON swaps (chain_id, token_address, wallet_address);
    CREATE INDEX IF NOT EXISTS idx_wallet_metrics_token ON wallet_metrics (chain_id, token_address, net_flow DESC);
    CREATE INDEX IF NOT EXISTS idx_pools_token ON pools (chain_id, token_address);
    CREATE INDEX IF NOT EXISTS idx_anomalies_token_ts ON anomalies (chain_id, token_address, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_signals_token_ts ON signal_events (chain_id, token_address, started_at DESC);
  `);
  migrateSchema(db);
}

/**
 * Mevcut veritabanlarına yeni kolonlar ekler (idempotent).
 * Örn. block_hash: A3 — N blok sonrası blockHash kontrolü için gerekli.
 */
function migrateSchema(db: DatabaseSync): void {
  const ensureColumn = (table: string, column: string, ddlType: string): void => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddlType}`);
    }
  };
  ensureColumn('swaps', 'block_hash', 'TEXT');
  ensureColumn('token_transfers', 'block_hash', 'TEXT');
}

function seedChains(db: DatabaseSync): void {
  const configs = getChainConfigs();
  const stmt = db.prepare(`
    INSERT INTO chains (chain_id, name, short_name, native_symbol, explorer_url, block_time_sec)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id) DO UPDATE SET
      name = excluded.name,
      short_name = excluded.short_name,
      native_symbol = excluded.native_symbol,
      explorer_url = excluded.explorer_url,
      block_time_sec = excluded.block_time_sec
  `);
  for (const cfg of Object.values(configs)) {
    stmt.run(cfg.chainId, cfg.name, cfg.shortName, cfg.nativeSymbol, cfg.explorerUrl, cfg.blockTimeSec);
  }
}

export function upsertToken(token: TokenInfo): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO tokens (
      chain_id, address, symbol, name, decimals, total_supply_raw, total_supply_formatted,
      price_usd, price_source, price_updated_at, liquidity_usd, volume_24h_usd,
      binance_symbol, binance_verified, binance_verify_note, verified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, address) DO UPDATE SET
      symbol = excluded.symbol,
      name = excluded.name,
      decimals = excluded.decimals,
      total_supply_raw = COALESCE(excluded.total_supply_raw, tokens.total_supply_raw),
      total_supply_formatted = COALESCE(excluded.total_supply_formatted, tokens.total_supply_formatted),
      price_usd = COALESCE(excluded.price_usd, tokens.price_usd),
      price_source = COALESCE(excluded.price_source, tokens.price_source),
      price_updated_at = COALESCE(excluded.price_updated_at, tokens.price_updated_at),
      liquidity_usd = COALESCE(excluded.liquidity_usd, tokens.liquidity_usd),
      volume_24h_usd = COALESCE(excluded.volume_24h_usd, tokens.volume_24h_usd),
      binance_symbol = excluded.binance_symbol,
      binance_verified = excluded.binance_verified,
      binance_verify_note = excluded.binance_verify_note,
      verified_at = excluded.verified_at
  `).run(
    token.chainId,
    token.address,
    token.symbol,
    token.name,
    token.decimals,
    token.totalSupplyRaw,
    token.totalSupplyFormatted,
    token.priceUsd,
    token.priceSource,
    token.priceUpdatedAt,
    token.liquidityUsd,
    token.volume24hUsd,
    token.binanceSymbol,
    token.binanceVerified ? 1 : 0,
    token.binanceVerifyNote,
    token.verifiedAt,
  );
}

export function upsertPools(tokenAddress: string, pools: PoolInfo[]): void {
  const db = getDatabase();
  const stmt = db.prepare(`
    INSERT INTO pools (
      chain_id, address, token_address, dex_id, version, token0_address, token1_address,
      token0_symbol, token1_symbol, quote_symbol, quote_address, reserve_token, reserve_quote,
      liquidity_usd, volume_24h_usd, price_usd, source, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, address) DO UPDATE SET
      dex_id = excluded.dex_id,
      version = excluded.version,
      token0_address = COALESCE(excluded.token0_address, pools.token0_address),
      token1_address = COALESCE(excluded.token1_address, pools.token1_address),
      token0_symbol = COALESCE(excluded.token0_symbol, pools.token0_symbol),
      token1_symbol = COALESCE(excluded.token1_symbol, pools.token1_symbol),
      quote_symbol = COALESCE(excluded.quote_symbol, pools.quote_symbol),
      quote_address = COALESCE(excluded.quote_address, pools.quote_address),
      reserve_token = COALESCE(excluded.reserve_token, pools.reserve_token),
      reserve_quote = COALESCE(excluded.reserve_quote, pools.reserve_quote),
      liquidity_usd = COALESCE(excluded.liquidity_usd, pools.liquidity_usd),
      volume_24h_usd = COALESCE(excluded.volume_24h_usd, pools.volume_24h_usd),
      price_usd = COALESCE(excluded.price_usd, pools.price_usd),
      source = excluded.source,
      updated_at = excluded.updated_at
  `);
  for (const pool of pools) {
    stmt.run(
      pool.chainId,
      pool.address,
      tokenAddress,
      pool.dexId,
      pool.version,
      pool.token0Address,
      pool.token1Address,
      pool.token0Symbol,
      pool.token1Symbol,
      pool.quoteSymbol,
      pool.quoteAddress,
      pool.reserveToken,
      pool.reserveQuote,
      pool.liquidityUsd,
      pool.volume24hUsd,
      pool.priceUsd,
      pool.source,
      pool.updatedAt,
    );
  }
}

export function upsertWallet(
  chainId: SupportedChainId,
  address: string,
  entityType: AddressEntityType,
  isContract: boolean | null,
  timestamp: number,
): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO wallets (chain_id, address, entity_type, is_contract, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, address) DO UPDATE SET
      entity_type = CASE WHEN excluded.entity_type != 'UNKNOWN' THEN excluded.entity_type ELSE wallets.entity_type END,
      is_contract = COALESCE(excluded.is_contract, wallets.is_contract),
      first_seen_at = MIN(wallets.first_seen_at, excluded.first_seen_at),
      last_seen_at = MAX(wallets.last_seen_at, excluded.last_seen_at)
  `).run(chainId, address, entityType, isContract === null ? null : isContract ? 1 : 0, timestamp, timestamp);
}

export function upsertWalletLabel(
  chainId: SupportedChainId,
  address: string,
  label: string,
  labelType: string,
  source: string,
  verified: boolean,
): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO wallet_labels (chain_id, address, label, label_type, source, verified, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, address, label) DO UPDATE SET
      label_type = excluded.label_type,
      source = excluded.source,
      verified = excluded.verified,
      updated_at = excluded.updated_at
  `).run(chainId, address, label, labelType, source, verified ? 1 : 0, Date.now());
}

export function insertTransferEvent(ev: NormalizedTransferEvent): boolean {
  const db = getDatabase();
  const result = db.prepare(`
    INSERT INTO token_transfers (
      chain_id, block_number, block_hash, tx_hash, tx_index, log_index, token_address,
      from_address, to_address, initiator_address, amount, usd_value,
      timestamp, source, is_swap_related, confirmation_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, tx_hash, log_index) DO UPDATE SET
      block_number = excluded.block_number,
      block_hash = COALESCE(excluded.block_hash, token_transfers.block_hash),
      tx_index = excluded.tx_index,
      token_address = excluded.token_address,
      from_address = excluded.from_address,
      to_address = excluded.to_address,
      initiator_address = CASE
        WHEN token_transfers.confirmation_status = 'REORGED' THEN excluded.initiator_address
        ELSE COALESCE(excluded.initiator_address, token_transfers.initiator_address)
      END,
      amount = excluded.amount,
      usd_value = CASE
        WHEN token_transfers.confirmation_status = 'REORGED' THEN excluded.usd_value
        ELSE COALESCE(excluded.usd_value, token_transfers.usd_value)
      END,
      timestamp = excluded.timestamp,
      source = excluded.source,
      is_swap_related = excluded.is_swap_related,
      confirmation_status = excluded.confirmation_status
    WHERE excluded.confirmation_status != 'REORGED'
      AND (
        token_transfers.confirmation_status = 'REORGED'
        OR (token_transfers.confirmation_status = 'LIVE_UNCONFIRMED' AND excluded.confirmation_status = 'CONFIRMED')
      )
  `).run(
    ev.chainId,
    ev.blockNumber,
    ev.blockHash ?? null,
    ev.txHash,
    ev.txIndex,
    ev.logIndex,
    ev.tokenAddress,
    ev.fromAddress,
    ev.toAddress,
    ev.initiatorAddress,
    ev.amount,
    ev.usdValue,
    ev.timestamp,
    ev.source,
    ev.isSwapRelated ? 1 : 0,
    ev.confirmationStatus,
  );
  return Number(result.changes) > 0;
}

export function insertSwapEvent(ev: NormalizedSwapEvent): boolean {
  const db = getDatabase();
  const result = db.prepare(`
    INSERT INTO swaps (
      chain_id, block_number, block_hash, tx_hash, tx_index, log_index, pool_address,
      token_address, wallet_address, sender_address, side, token_amount,
      quote_amount, quote_symbol, usd_value, price_usd, timestamp,
      source, confirmation_status, classification_note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, tx_hash, log_index) DO UPDATE SET
      block_number = excluded.block_number,
      block_hash = COALESCE(excluded.block_hash, swaps.block_hash),
      tx_index = excluded.tx_index,
      pool_address = excluded.pool_address,
      token_address = excluded.token_address,
      wallet_address = excluded.wallet_address,
      sender_address = excluded.sender_address,
      side = excluded.side,
      token_amount = excluded.token_amount,
      quote_amount = excluded.quote_amount,
      quote_symbol = excluded.quote_symbol,
      usd_value = CASE
        WHEN swaps.confirmation_status = 'REORGED' THEN excluded.usd_value
        ELSE COALESCE(excluded.usd_value, swaps.usd_value)
      END,
      price_usd = CASE
        WHEN swaps.confirmation_status = 'REORGED' THEN excluded.price_usd
        ELSE COALESCE(excluded.price_usd, swaps.price_usd)
      END,
      timestamp = excluded.timestamp,
      source = excluded.source,
      confirmation_status = excluded.confirmation_status,
      classification_note = excluded.classification_note
    WHERE excluded.confirmation_status != 'REORGED'
      AND (
        swaps.confirmation_status = 'REORGED'
        OR (swaps.confirmation_status = 'LIVE_UNCONFIRMED' AND excluded.confirmation_status = 'CONFIRMED')
      )
  `).run(
    ev.chainId,
    ev.blockNumber,
    ev.blockHash ?? null,
    ev.txHash,
    ev.txIndex,
    ev.logIndex,
    ev.poolAddress,
    ev.tokenAddress,
    ev.walletAddress,
    ev.senderAddress,
    ev.side,
    ev.tokenAmount,
    ev.quoteAmount,
    ev.quoteSymbol,
    ev.usdValue,
    ev.priceUsd,
    ev.timestamp,
    ev.source,
    ev.confirmationStatus,
    ev.classificationNote,
  );
  return Number(result.changes) > 0;
}

export function markBlockReorged(chainId: SupportedChainId, blockNumber: number): number {
  const db = getDatabase();
  const r1 = db
    .prepare(`UPDATE swaps SET confirmation_status = 'REORGED' WHERE chain_id = ? AND block_number = ? AND confirmation_status != 'REORGED'`)
    .run(chainId, blockNumber);
  const r2 = db
    .prepare(`UPDATE token_transfers SET confirmation_status = 'REORGED' WHERE chain_id = ? AND block_number = ? AND confirmation_status != 'REORGED'`)
    .run(chainId, blockNumber);
  return Number(r1.changes) + Number(r2.changes);
}

/**
 * A3 — N blok derinliğine ulaşmış, block_hash'i kayıtlı LIVE_UNCONFIRMED
 * satırların bloklarını (blok numarası + satır sayısıyla) döndürür.
 */
export function queryUnconfirmedSweepBlocks(
  chainId: SupportedChainId,
  maxBlockNumber: number,
  limit = 200,
): Array<{ blockNumber: number; rowCount: number }> {
  const db = getDatabase();
  const byBlock = new Map<number, number>();
  for (const table of ['swaps', 'token_transfers'] as const) {
    const rows = db
      .prepare(
        `SELECT block_number, COUNT(*) AS cnt FROM ${table}
         WHERE chain_id = ? AND confirmation_status = 'LIVE_UNCONFIRMED'
           AND block_hash IS NOT NULL AND block_number <= ?
         GROUP BY block_number`,
      )
      .all(chainId, maxBlockNumber) as Array<{ block_number: number; cnt: number }>;
    for (const r of rows) {
      byBlock.set(Number(r.block_number), (byBlock.get(Number(r.block_number)) ?? 0) + Number(r.cnt));
    }
  }
  return Array.from(byBlock.entries())
    .map(([blockNumber, rowCount]) => ({ blockNumber, rowCount }))
    .sort((a, b) => a.blockNumber - b.blockNumber)
    .slice(0, limit);
}

/** A3 — Bloktaki LIVE_UNCONFIRMED satırların distinct block_hash değerleri. */
export function getUnconfirmedBlockHashes(chainId: SupportedChainId, blockNumber: number): string[] {
  const db = getDatabase();
  const hashes = new Set<string>();
  for (const table of ['swaps', 'token_transfers'] as const) {
    const rows = db
      .prepare(
        `SELECT DISTINCT block_hash FROM ${table}
         WHERE chain_id = ? AND block_number = ? AND confirmation_status = 'LIVE_UNCONFIRMED'
           AND block_hash IS NOT NULL`,
      )
      .all(chainId, blockNumber) as Array<{ block_hash: string }>;
    for (const r of rows) {
      hashes.add(String(r.block_hash).toLowerCase());
    }
  }
  return Array.from(hashes);
}

/** A3 — Kanonik blockHash ile eşleşen LIVE_UNCONFIRMED satırları CONFIRMED yapar. */
export function confirmUnconfirmedRowsByHash(
  chainId: SupportedChainId,
  blockNumber: number,
  canonicalBlockHash: string,
): number {
  const db = getDatabase();
  const canonical = canonicalBlockHash.toLowerCase();
  let changed = 0;
  for (const table of ['swaps', 'token_transfers'] as const) {
    const r = db
      .prepare(
        `UPDATE ${table} SET confirmation_status = 'CONFIRMED'
         WHERE chain_id = ? AND block_number = ? AND confirmation_status = 'LIVE_UNCONFIRMED'
           AND LOWER(block_hash) = ?`,
      )
      .run(chainId, blockNumber, canonical);
    changed += Number(r.changes);
  }
  return changed;
}

export function upsertTransaction(
  chainId: SupportedChainId,
  txHash: string,
  blockNumber: number,
  txIndex: number | null,
  fromAddress: string | null,
  toAddress: string | null,
  timestamp: number | null,
  source: string,
): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO transactions (chain_id, tx_hash, block_number, tx_index, from_address, to_address, timestamp, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, tx_hash) DO UPDATE SET
      from_address = COALESCE(excluded.from_address, transactions.from_address),
      to_address = COALESCE(excluded.to_address, transactions.to_address),
      timestamp = COALESCE(excluded.timestamp, transactions.timestamp)
  `).run(chainId, txHash, blockNumber, txIndex, fromAddress, toAddress, timestamp, source);
}

export function queryTransactionsByHashes(
  chainId: SupportedChainId,
  txHashes: string[],
): Map<string, { from: string; to: string | null }> {
  const result = new Map<string, { from: string; to: string | null }>();
  const unique = Array.from(new Set(txHashes.map((h) => h.trim().toLowerCase()).filter(Boolean)));
  if (unique.length === 0) {
    return result;
  }
  const db = getDatabase();
  const chunkSize = 200;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const slice = unique.slice(i, i + chunkSize);
    const placeholders = slice.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT tx_hash, from_address, to_address FROM transactions WHERE chain_id = ? AND from_address IS NOT NULL AND tx_hash IN (${placeholders})`,
      )
      .all(chainId, ...slice) as Array<{ tx_hash: string; from_address: string; to_address: string | null }>;
    for (const r of rows) {
      result.set(r.tx_hash.toLowerCase(), {
        from: r.from_address.toLowerCase(),
        to: r.to_address ? r.to_address.toLowerCase() : null,
      });
    }
  }
  return result;
}

export function querySwapsNeedingInitiatorRepair(
  chainId: SupportedChainId,
  tokenAddress: string,
): Array<{
  txHash: string;
  blockNumber: number;
  txIndex: number;
  poolAddress: string;
  timestamp: number;
  source: string;
  knownFrom: string | null;
}> {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT s.tx_hash, MAX(s.block_number) as block_number, MAX(s.tx_index) as tx_index,
              MAX(s.pool_address) as pool_address, MAX(s.timestamp) as timestamp, MAX(s.source) as source,
              MAX(t.from_address) as known_from
       FROM swaps s
       LEFT JOIN transactions t ON s.chain_id = t.chain_id AND s.tx_hash = t.tx_hash
       WHERE s.chain_id = ? AND s.token_address = ? AND s.confirmation_status != 'REORGED'
         AND (
           t.from_address IS NULL
           OR LOWER(s.wallet_address) != LOWER(t.from_address)
           OR s.classification_note LIKE '%çözümlenemedi%'
         )
       GROUP BY s.tx_hash`,
    )
    .all(chainId, tokenAddress) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    txHash: String(r.tx_hash).toLowerCase(),
    blockNumber: Number(r.block_number),
    txIndex: Number(r.tx_index),
    poolAddress: String(r.pool_address).toLowerCase(),
    timestamp: Number(r.timestamp),
    source: String(r.source),
    knownFrom: r.known_from ? String(r.known_from).toLowerCase() : null,
  }));
}

export function updateSwapWalletAttribution(
  chainId: SupportedChainId,
  txHash: string,
  fromAddress: string,
): number {
  const db = getDatabase();
  const lowerFrom = fromAddress.toLowerCase();
  const rows = db
    .prepare(
      `SELECT id, wallet_address, classification_note FROM swaps WHERE chain_id = ? AND tx_hash = ? AND confirmation_status != 'REORGED'`,
    )
    .all(chainId, txHash.toLowerCase()) as Array<{ id: number; wallet_address: string; classification_note: string }>;

  const updateStmt = db.prepare(
    `UPDATE swaps SET wallet_address = ?, classification_note = ? WHERE id = ?`,
  );
  let updated = 0;
  for (const r of rows) {
    const oldWallet = r.wallet_address.toLowerCase();
    const hadFallbackNote = r.classification_note.includes('çözümlenemedi');
    if (oldWallet === lowerFrom && !hadFallbackNote) {
      continue;
    }
    let nextNote = r.classification_note
      .replace(/\s*tx\.from çözümlenemedi;[^.]*\./g, '')
      .trim();
    if (oldWallet !== lowerFrom) {
      const caveat = ' Ekonomik kullanıcı adayı tx.from üzerinden alındı (router/aggregator katmanı olabilir).';
      if (!nextNote.includes('tx.from üzerinden alındı')) {
        nextNote = `${nextNote}${caveat}`.trim();
      }
    }
    updateStmt.run(lowerFrom, nextNote, r.id);
    updated += 1;
  }
  return updated;
}

export function updateTransferInitiatorByTx(
  chainId: SupportedChainId,
  txHash: string,
  fromAddress: string,
): number {
  const db = getDatabase();
  const res = db
    .prepare(
      `UPDATE token_transfers SET initiator_address = ? WHERE chain_id = ? AND tx_hash = ? AND (initiator_address IS NULL OR LOWER(initiator_address) != ?)`,
    )
    .run(fromAddress.toLowerCase(), chainId, txHash.toLowerCase(), fromAddress.toLowerCase());
  return Number(res.changes);
}

export function querySwapInitiatorCoverage(
  chainId: SupportedChainId,
  tokenAddress: string,
): {
  totalSwaps: number;
  resolvedSwaps: number;
  unresolvedSwaps: number;
  unresolvedTxHashes: number;
} {
  const db = getDatabase();
  const row = db
    .prepare(
      `SELECT
         COUNT(*) as total_swaps,
         SUM(CASE WHEN t.from_address IS NOT NULL AND LOWER(s.wallet_address) = LOWER(t.from_address) THEN 1 ELSE 0 END) as resolved_swaps,
         COUNT(DISTINCT CASE WHEN t.from_address IS NULL OR LOWER(s.wallet_address) != LOWER(t.from_address) THEN s.tx_hash ELSE NULL END) as unresolved_txs
       FROM swaps s
       LEFT JOIN transactions t ON s.chain_id = t.chain_id AND s.tx_hash = t.tx_hash
       WHERE s.chain_id = ? AND s.token_address = ? AND s.confirmation_status != 'REORGED'`,
    )
    .get(chainId, tokenAddress) as {
    total_swaps: number | null;
    resolved_swaps: number | null;
    unresolved_txs: number | null;
  };
  const totalSwaps = Number(row.total_swaps ?? 0);
  const resolvedSwaps = Number(row.resolved_swaps ?? 0);
  return {
    totalSwaps,
    resolvedSwaps,
    unresolvedSwaps: Math.max(0, totalSwaps - resolvedSwaps),
    unresolvedTxHashes: Number(row.unresolved_txs ?? 0),
  };
}

export interface SwapPriceRepairRow {
  id: number;
  poolAddress: string;
  tokenAmount: number | null;
  quoteAmount: number | null;
  quoteSymbol: string | null;
  timestamp: number;
  priceUsd: number | null;
  classificationNote: string;
}

export function querySwapsNeedingPriceRepair(
  chainId: SupportedChainId,
  tokenAddress: string,
): SwapPriceRepairRow[] {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT id, pool_address, token_amount, quote_amount, quote_symbol, timestamp, price_usd, classification_note
       FROM swaps
       WHERE chain_id = ? AND token_address = ? AND confirmation_status != 'REORGED'
         AND (
           classification_note NOT LIKE '%Fiyat:%'
           OR (price_usd IS NULL AND quote_amount IS NOT NULL AND token_amount IS NOT NULL AND token_amount > 0)
         )`,
    )
    .all(chainId, tokenAddress) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: Number(r.id),
    poolAddress: String(r.pool_address).toLowerCase(),
    tokenAmount: r.token_amount === null ? null : Number(r.token_amount),
    quoteAmount: r.quote_amount === null ? null : Number(r.quote_amount),
    quoteSymbol: r.quote_symbol ? String(r.quote_symbol) : null,
    timestamp: Number(r.timestamp),
    priceUsd: r.price_usd === null ? null : Number(r.price_usd),
    classificationNote: String(r.classification_note),
  }));
}

export function updateSwapPricing(
  id: number,
  priceUsd: number | null,
  usdValue: number | null,
  priceSourceNote: string,
  existingNote: string,
): void {
  const db = getDatabase();
  const stripped = existingNote.replace(/\s*Fiyat:[^.]*\./g, '').trim();
  const nextNote = `${stripped} ${priceSourceNote}`.trim();
  db.prepare(`UPDATE swaps SET price_usd = ?, usd_value = ?, classification_note = ? WHERE id = ?`).run(
    priceUsd,
    usdValue,
    nextNote,
    id,
  );
}

export function querySwapPricingCoverage(
  chainId: SupportedChainId,
  tokenAddress: string,
): {
  totalSwaps: number;
  verifiedPriceSwaps: number;
  unverifiedOrNullSwaps: number;
} {
  const db = getDatabase();
  const row = db
    .prepare(
      `SELECT
         COUNT(*) as total_swaps,
         SUM(CASE WHEN price_usd IS NOT NULL AND price_usd > 0 AND classification_note LIKE '%Fiyat:%' AND classification_note NOT LIKE '%bulunamadı%' THEN 1 ELSE 0 END) as verified_price
       FROM swaps
       WHERE chain_id = ? AND token_address = ? AND confirmation_status != 'REORGED'`,
    )
    .get(chainId, tokenAddress) as { total_swaps: number | null; verified_price: number | null };
  const totalSwaps = Number(row.total_swaps ?? 0);
  const verifiedPriceSwaps = Number(row.verified_price ?? 0);
  return {
    totalSwaps,
    verifiedPriceSwaps,
    unverifiedOrNullSwaps: Math.max(0, totalSwaps - verifiedPriceSwaps),
  };
}

export function saveWalletMetricsBatch(rows: WalletMetricRow[]): void {
  if (rows.length === 0) {
    return;
  }
  const db = getDatabase();
  const stmt = db.prepare(`
    INSERT INTO wallet_metrics (
      chain_id, token_address, address, entity_type, categories_json, reasons_json,
      label, label_verified, first_seen_at, last_seen_at, total_inflow, total_outflow,
      net_flow, net_flow_usd, current_balance, balance_verified, tx_count, buy_count,
      sell_count, buy_volume, sell_volume, buy_volume_usd, sell_volume_usd, avg_tx_size,
      max_tx_size, tx_frequency_per_hour, dex_interaction_count, exchange_interaction_count,
      first_buy_price_usd, cost_basis_usd, realized_pnl_usd, unrealized_pnl_usd,
      pnl_reliable, pnl_note, data_reliability, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, token_address, address) DO UPDATE SET
      entity_type = excluded.entity_type,
      categories_json = excluded.categories_json,
      reasons_json = excluded.reasons_json,
      label = excluded.label,
      label_verified = excluded.label_verified,
      first_seen_at = excluded.first_seen_at,
      last_seen_at = excluded.last_seen_at,
      total_inflow = excluded.total_inflow,
      total_outflow = excluded.total_outflow,
      net_flow = excluded.net_flow,
      net_flow_usd = excluded.net_flow_usd,
      current_balance = COALESCE(excluded.current_balance, wallet_metrics.current_balance),
      balance_verified = CASE WHEN excluded.balance_verified = 1 THEN 1 ELSE wallet_metrics.balance_verified END,
      tx_count = excluded.tx_count,
      buy_count = excluded.buy_count,
      sell_count = excluded.sell_count,
      buy_volume = excluded.buy_volume,
      sell_volume = excluded.sell_volume,
      buy_volume_usd = excluded.buy_volume_usd,
      sell_volume_usd = excluded.sell_volume_usd,
      avg_tx_size = excluded.avg_tx_size,
      max_tx_size = excluded.max_tx_size,
      tx_frequency_per_hour = excluded.tx_frequency_per_hour,
      dex_interaction_count = excluded.dex_interaction_count,
      exchange_interaction_count = excluded.exchange_interaction_count,
      first_buy_price_usd = excluded.first_buy_price_usd,
      cost_basis_usd = excluded.cost_basis_usd,
      realized_pnl_usd = excluded.realized_pnl_usd,
      unrealized_pnl_usd = excluded.unrealized_pnl_usd,
      pnl_reliable = excluded.pnl_reliable,
      pnl_note = excluded.pnl_note,
      data_reliability = excluded.data_reliability,
      updated_at = excluded.updated_at
  `);
  for (const r of rows) {
    stmt.run(
      r.chainId,
      r.tokenAddress,
      r.address,
      r.entityType,
      JSON.stringify(r.categories),
      JSON.stringify(r.classificationReasons),
      r.label,
      r.labelVerified ? 1 : 0,
      r.firstSeenAt,
      r.lastSeenAt,
      r.totalInflow,
      r.totalOutflow,
      r.netFlow,
      r.netFlowUsd,
      r.currentBalance,
      r.balanceVerified ? 1 : 0,
      r.txCount,
      r.buyCount,
      r.sellCount,
      r.buyVolume,
      r.sellVolume,
      r.buyVolumeUsd,
      r.sellVolumeUsd,
      r.avgTxSize,
      r.maxTxSize,
      r.txFrequencyPerHour,
      r.dexInteractionCount,
      r.exchangeInteractionCount,
      r.firstBuyPriceUsd,
      r.costBasisUsd,
      r.realizedPnlUsd,
      r.unrealizedPnlUsd,
      r.pnlReliable ? 1 : 0,
      r.pnlNote,
      r.dataReliability,
      r.updatedAt,
    );
  }
}

export function saveRelationshipsBatch(
  chainId: SupportedChainId,
  tokenAddress: string,
  edges: WalletRelationshipEdge[],
): void {
  const db = getDatabase();
  db.prepare(`DELETE FROM wallet_relationships WHERE chain_id = ? AND token_address = ?`).run(chainId, tokenAddress);
  const stmt = db.prepare(`
    INSERT INTO wallet_relationships (
      chain_id, token_address, from_address, to_address, relation_type,
      strength, event_count, evidence, caveat, sample_tx_hashes_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const now = Date.now();
  for (const e of edges) {
    stmt.run(
      chainId,
      tokenAddress,
      e.fromAddress,
      e.toAddress,
      e.relationType,
      e.strength,
      e.eventCount,
      e.evidence,
      e.caveat,
      JSON.stringify(e.sampleTxHashes),
      now,
    );
  }
}

export function saveIndicatorSeries(
  chainId: SupportedChainId,
  tokenAddress: string,
  timeframe: string,
  series: IndicatorPoint[],
): void {
  const db = getDatabase();
  const stmtSeries = db.prepare(`
    INSERT INTO indicator_series (chain_id, token_address, timeframe, bucket_ts, payload_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, token_address, timeframe, bucket_ts) DO UPDATE SET payload_json = excluded.payload_json
  `);
  const stmtFlow = db.prepare(`
    INSERT INTO flow_metrics (
      chain_id, token_address, timeframe, bucket_ts, whale_net_flow, whale_net_flow_usd,
      smart_money_net_flow, smart_money_net_flow_usd, wallet_accumulation, wallet_distribution,
      new_wallet_inflow, active_wallet_count, dex_buy_volume, dex_sell_volume,
      binance_buy_volume, binance_sell_volume, exchange_inflow, exchange_outflow,
      liquidity_usd, liquidity_change, tx_frequency
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, token_address, timeframe, bucket_ts) DO UPDATE SET
      whale_net_flow = excluded.whale_net_flow,
      whale_net_flow_usd = excluded.whale_net_flow_usd,
      smart_money_net_flow = excluded.smart_money_net_flow,
      smart_money_net_flow_usd = excluded.smart_money_net_flow_usd,
      wallet_accumulation = excluded.wallet_accumulation,
      wallet_distribution = excluded.wallet_distribution,
      new_wallet_inflow = excluded.new_wallet_inflow,
      active_wallet_count = excluded.active_wallet_count,
      dex_buy_volume = excluded.dex_buy_volume,
      dex_sell_volume = excluded.dex_sell_volume,
      binance_buy_volume = excluded.binance_buy_volume,
      binance_sell_volume = excluded.binance_sell_volume,
      exchange_inflow = excluded.exchange_inflow,
      exchange_outflow = excluded.exchange_outflow,
      liquidity_usd = excluded.liquidity_usd,
      liquidity_change = excluded.liquidity_change,
      tx_frequency = excluded.tx_frequency
  `);
  for (const p of series) {
    stmtSeries.run(chainId, tokenAddress, timeframe, p.timestamp, JSON.stringify(p));
    stmtFlow.run(
      chainId,
      tokenAddress,
      timeframe,
      p.timestamp,
      p.whaleNetFlow,
      p.whaleNetFlowUsd,
      p.smartMoneyNetFlow,
      p.smartMoneyNetFlowUsd,
      p.walletAccumulation,
      p.walletDistribution,
      p.newWalletInflow,
      p.activeWalletCount,
      p.dexBuyVolume,
      p.dexSellVolume,
      p.binanceBuyVolume,
      p.binanceSellVolume,
      p.exchangeInflow,
      p.exchangeOutflow,
      p.liquidityUsd,
      p.liquidityChange,
      p.txFrequency,
    );
  }
}

export function saveSignalsAndAnomalies(
  chainId: SupportedChainId,
  tokenAddress: string,
  timeframe: string,
  signals: SignalEventItem[],
  anomalies: AnomalyEventItem[],
): void {
  const db = getDatabase();
  const stmtSig = db.prepare(`
    INSERT INTO signal_events (id, chain_id, token_address, timeframe, state, title, payload_json, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json
  `);
  for (const s of signals) {
    stmtSig.run(s.id, chainId, tokenAddress, timeframe, s.state, s.title, JSON.stringify(s), s.startedAt);
  }
  const stmtAnom = db.prepare(`
    INSERT INTO anomalies (id, chain_id, token_address, type, severity, payload_json, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json
  `);
  for (const a of anomalies) {
    stmtAnom.run(a.id, chainId, tokenAddress, a.type, a.severity, JSON.stringify(a), a.timestamp);
  }
}

export function upsertDataSourceHealth(source: DataSourceHealth): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO data_sources (
      source_key, name, kind, status, endpoint, last_success_at, last_block_number,
      last_tx_hash, latency_ms, error_count, missing_block_count, rate_limit_note,
      last_error, verification_note
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_key) DO UPDATE SET
      status = excluded.status,
      endpoint = excluded.endpoint,
      last_success_at = COALESCE(excluded.last_success_at, data_sources.last_success_at),
      last_block_number = COALESCE(excluded.last_block_number, data_sources.last_block_number),
      last_tx_hash = COALESCE(excluded.last_tx_hash, data_sources.last_tx_hash),
      latency_ms = COALESCE(excluded.latency_ms, data_sources.latency_ms),
      error_count = excluded.error_count,
      missing_block_count = excluded.missing_block_count,
      rate_limit_note = excluded.rate_limit_note,
      last_error = excluded.last_error,
      verification_note = excluded.verification_note
  `).run(
    source.sourceKey,
    source.name,
    source.kind,
    source.status,
    source.endpoint,
    source.lastSuccessAt,
    source.lastBlockNumber,
    source.lastTxHash,
    source.latencyMs,
    source.errorCount,
    source.missingBlockCount,
    source.rateLimitNote,
    source.lastError,
    source.verificationNote,
  );
}

export function upsertCheckpoint(
  chainId: SupportedChainId,
  tokenAddress: string,
  lastProcessedBlock: number | null,
  lastBlockHash: string | null,
  scannedRangeStart: number | null,
  scannedRangeEnd: number | null,
  reorgEvents: number,
  duplicatesPrevented: number,
  backfilledBlocks: number,
): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO ingestion_checkpoints (
      chain_id, token_address, last_processed_block, last_block_hash,
      scanned_range_start, scanned_range_end, reorg_events, duplicates_prevented,
      backfilled_blocks, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, token_address) DO UPDATE SET
      last_processed_block = COALESCE(excluded.last_processed_block, ingestion_checkpoints.last_processed_block),
      last_block_hash = COALESCE(excluded.last_block_hash, ingestion_checkpoints.last_block_hash),
      scanned_range_start = COALESCE(excluded.scanned_range_start, ingestion_checkpoints.scanned_range_start),
      scanned_range_end = COALESCE(excluded.scanned_range_end, ingestion_checkpoints.scanned_range_end),
      reorg_events = excluded.reorg_events,
      duplicates_prevented = excluded.duplicates_prevented,
      backfilled_blocks = excluded.backfilled_blocks,
      updated_at = excluded.updated_at
  `).run(
    chainId,
    tokenAddress,
    lastProcessedBlock,
    lastBlockHash,
    scannedRangeStart,
    scannedRangeEnd,
    reorgEvents,
    duplicatesPrevented,
    backfilledBlocks,
    Date.now(),
  );
}

export function queryCheckpoint(chainId: SupportedChainId, tokenAddress: string): {
  lastProcessedBlock: number | null;
  lastBlockHash: string | null;
  scannedRangeStart: number | null;
  scannedRangeEnd: number | null;
  reorgEvents: number;
  duplicatesPrevented: number;
  backfilledBlocks: number;
} | null {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT * FROM ingestion_checkpoints WHERE chain_id = ? AND token_address = ?`)
    .get(chainId, tokenAddress) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    lastProcessedBlock: row.last_processed_block === null ? null : Number(row.last_processed_block),
    lastBlockHash: row.last_block_hash ? String(row.last_block_hash) : null,
    scannedRangeStart: row.scanned_range_start === null ? null : Number(row.scanned_range_start),
    scannedRangeEnd: row.scanned_range_end === null ? null : Number(row.scanned_range_end),
    reorgEvents: Number(row.reorg_events ?? 0),
    duplicatesPrevented: Number(row.duplicates_prevented ?? 0),
    backfilledBlocks: Number(row.backfilled_blocks ?? 0),
  };
}

export function querySwaps(chainId: SupportedChainId, tokenAddress: string, limit = 1500): NormalizedSwapEvent[] {
  const db = getDatabase();
  const rows = db
    .prepare(`SELECT * FROM swaps WHERE chain_id = ? AND token_address = ? AND confirmation_status != 'REORGED' ORDER BY timestamp DESC, log_index DESC LIMIT ?`)
    .all(chainId, tokenAddress, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    chainId: Number(r.chain_id) as SupportedChainId,
    blockNumber: Number(r.block_number),
    blockHash: r.block_hash === null || r.block_hash === undefined ? null : String(r.block_hash),
    txHash: String(r.tx_hash),
    txIndex: Number(r.tx_index),
    logIndex: Number(r.log_index),
    poolAddress: String(r.pool_address),
    tokenAddress: String(r.token_address),
    walletAddress: String(r.wallet_address),
    senderAddress: String(r.sender_address),
    side: String(r.side) as 'BUY' | 'SELL' | 'UNKNOWN',
    tokenAmount: r.token_amount === null ? null : Number(r.token_amount),
    quoteAmount: r.quote_amount === null ? null : Number(r.quote_amount),
    quoteSymbol: r.quote_symbol ? String(r.quote_symbol) : null,
    usdValue: r.usd_value === null ? null : Number(r.usd_value),
    priceUsd: r.price_usd === null ? null : Number(r.price_usd),
    timestamp: Number(r.timestamp),
    source: String(r.source),
    confirmationStatus: String(r.confirmation_status) as 'CONFIRMED' | 'LIVE_UNCONFIRMED' | 'REORGED',
    classificationNote: String(r.classification_note),
  }));
}

export function queryTransfers(chainId: SupportedChainId, tokenAddress: string, limit = 1500): NormalizedTransferEvent[] {
  const db = getDatabase();
  const rows = db
    .prepare(`SELECT * FROM token_transfers WHERE chain_id = ? AND token_address = ? AND confirmation_status != 'REORGED' ORDER BY timestamp DESC, log_index DESC LIMIT ?`)
    .all(chainId, tokenAddress, limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    chainId: Number(r.chain_id) as SupportedChainId,
    blockNumber: Number(r.block_number),
    blockHash: r.block_hash === null || r.block_hash === undefined ? null : String(r.block_hash),
    txHash: String(r.tx_hash),
    txIndex: Number(r.tx_index),
    logIndex: Number(r.log_index),
    tokenAddress: String(r.token_address),
    fromAddress: String(r.from_address),
    toAddress: String(r.to_address),
    initiatorAddress: r.initiator_address ? String(r.initiator_address) : null,
    amount: r.amount === null ? null : Number(r.amount),
    usdValue: r.usd_value === null ? null : Number(r.usd_value),
    timestamp: Number(r.timestamp),
    source: String(r.source),
    isSwapRelated: Number(r.is_swap_related) === 1,
    confirmationStatus: String(r.confirmation_status) as 'CONFIRMED' | 'LIVE_UNCONFIRMED' | 'REORGED',
  }));
}

export function getRecordedTokenRow(
  chainId: SupportedChainId,
  tokenAddress: string,
): Record<string, unknown> | null {
  const db = getDatabase();
  const row = db
    .prepare('SELECT * FROM tokens WHERE chain_id = ? AND LOWER(address) = LOWER(?)')
    .get(chainId, tokenAddress) as Record<string, unknown> | undefined;
  return row ?? null;
}

/** tokens tablosu satırını TokenInfo'ya çevirir (kaydedilmiş gerçek doğrulama verisi). */
export function tokenInfoFromRow(r: Record<string, unknown>): TokenInfo {
  return {
    chainId: Number(r.chain_id) as SupportedChainId,
    address: String(r.address),
    symbol: String(r.symbol),
    name: String(r.name),
    decimals: Number(r.decimals ?? 18),
    totalSupplyRaw: r.total_supply_raw === null ? null : String(r.total_supply_raw),
    totalSupplyFormatted: r.total_supply_formatted === null ? null : Number(r.total_supply_formatted),
    priceUsd: r.price_usd === null ? null : Number(r.price_usd),
    priceSource: r.price_source === null ? null : String(r.price_source),
    priceUpdatedAt: r.price_updated_at === null ? null : Number(r.price_updated_at),
    liquidityUsd: r.liquidity_usd === null ? null : Number(r.liquidity_usd),
    volume24hUsd: r.volume_24h_usd === null ? null : Number(r.volume_24h_usd),
    binanceSymbol: r.binance_symbol === null ? null : String(r.binance_symbol),
    binanceVerified: Number(r.binance_verified ?? 0) === 1,
    binanceVerifyNote: String(r.binance_verify_note ?? ''),
    verifiedAt: r.verified_at === null ? 0 : Number(r.verified_at),
  };
}

/** Kayıtlı havuz satırlarını PoolInfo'ya geri yükler (offline görüntüleme modu). */
export function queryPoolsForToken(chainId: SupportedChainId, tokenAddress: string): PoolInfo[] {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT * FROM pools WHERE chain_id = ? AND token_address = ?
       ORDER BY (liquidity_usd IS NULL), liquidity_usd DESC`,
    )
    .all(chainId, tokenAddress) as Array<Record<string, unknown>>;
  return rows.map((r) => {
    const v = String(r.version);
    return {
      chainId: Number(r.chain_id) as SupportedChainId,
      address: String(r.address),
      dexId: String(r.dex_id),
      version: (v === 'V2' || v === 'V3' ? v : 'UNKNOWN') as PoolInfo['version'],
      token0Address: r.token0_address === null ? null : String(r.token0_address),
      token1Address: r.token1_address === null ? null : String(r.token1_address),
      token0Symbol: r.token0_symbol === null ? null : String(r.token0_symbol),
      token1Symbol: r.token1_symbol === null ? null : String(r.token1_symbol),
      quoteSymbol: r.quote_symbol === null ? null : String(r.quote_symbol),
      quoteAddress: r.quote_address === null ? null : String(r.quote_address),
      reserveToken: r.reserve_token === null ? null : Number(r.reserve_token),
      reserveQuote: r.reserve_quote === null ? null : Number(r.reserve_quote),
      liquidityUsd: r.liquidity_usd === null ? null : Number(r.liquidity_usd),
      volume24hUsd: r.volume_24h_usd === null ? null : Number(r.volume_24h_usd),
      priceUsd: r.price_usd === null ? null : Number(r.price_usd),
      source: String(r.source),
      updatedAt: Number(r.updated_at ?? 0),
    };
  });
}

/** Coin Seç panelindeki "Kayıtlı Coinler" listesi — yalnız gerçek kayıtlı veri. */
export function listRecordedTokenSummaries(): RecordedTokenSummary[] {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT t.chain_id, t.address, t.symbol, t.name, t.price_usd, t.liquidity_usd,
              t.volume_24h_usd, t.binance_symbol,
         (SELECT COUNT(*) FROM swaps s WHERE s.chain_id = t.chain_id AND s.token_address = t.address) AS swap_count,
         (SELECT COUNT(*) FROM token_transfers tr WHERE tr.chain_id = t.chain_id AND tr.token_address = t.address) AS transfer_count,
         (SELECT COUNT(DISTINCT timeframe) FROM indicator_series i WHERE i.chain_id = t.chain_id AND i.token_address = t.address) AS timeframe_count,
         (SELECT MAX(bucket_ts) FROM indicator_series i WHERE i.chain_id = t.chain_id AND i.token_address = t.address) AS last_bucket_ts
       FROM tokens t
       ORDER BY swap_count DESC, transfer_count DESC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    chainId: Number(r.chain_id) as SupportedChainId,
    address: String(r.address),
    symbol: String(r.symbol),
    name: String(r.name),
    priceUsd: r.price_usd === null ? null : Number(r.price_usd),
    liquidityUsd: r.liquidity_usd === null ? null : Number(r.liquidity_usd),
    volume24hUsd: r.volume_24h_usd === null ? null : Number(r.volume_24h_usd),
    binanceSymbol: r.binance_symbol === null ? null : String(r.binance_symbol),
    swapCount: Number(r.swap_count ?? 0),
    transferCount: Number(r.transfer_count ?? 0),
    timeframeCount: Number(r.timeframe_count ?? 0),
    lastBucketTs: r.last_bucket_ts === null ? null : Number(r.last_bucket_ts),
  }));
}

export function queryWalletMetrics(
  chainId: SupportedChainId,
  tokenAddress: string,
  filterCategory: string | null,
  search: string | null,
  page: number,
  pageSize: number,
): { rows: WalletMetricRow[]; total: number } {
  const db = getDatabase();
  const conditions: string[] = ['chain_id = ?', 'token_address = ?'];
  const params: Array<string | number> = [chainId, tokenAddress];

  if (filterCategory && filterCategory !== 'ALL') {
    conditions.push('categories_json LIKE ?');
    params.push(`%"${filterCategory.replace(/[^A-Z_]/g, '')}"%`);
  }
  if (search && search.trim()) {
    const q = `%${search.trim().toLowerCase()}%`;
    conditions.push('(LOWER(address) LIKE ? OR LOWER(COALESCE(label, \'\')) LIKE ?)');
    params.push(q, q);
  }

  const where = conditions.join(' AND ');
  const countRow = db
    .prepare(`SELECT COUNT(*) as cnt FROM wallet_metrics WHERE ${where}`)
    .get(...params) as { cnt: number };
  const offset = Math.max(0, (page - 1) * pageSize);

  const rows = db
    .prepare(`SELECT * FROM wallet_metrics WHERE ${where} ORDER BY (buy_volume + sell_volume + ABS(net_flow)) DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset) as Array<Record<string, unknown>>;

  return {
    total: Number(countRow.cnt ?? 0),
    rows: rows.map(mapWalletMetricRow),
  };
}

export function querySingleWalletMetric(
  chainId: SupportedChainId,
  tokenAddress: string,
  address: string,
): WalletMetricRow | null {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT * FROM wallet_metrics WHERE chain_id = ? AND token_address = ? AND address = ?`)
    .get(chainId, tokenAddress, address) as Record<string, unknown> | undefined;
  return row ? mapWalletMetricRow(row) : null;
}

function mapWalletMetricRow(r: Record<string, unknown>): WalletMetricRow {
  return {
    chainId: Number(r.chain_id) as SupportedChainId,
    tokenAddress: String(r.token_address),
    address: String(r.address),
    entityType: String(r.entity_type) as AddressEntityType,
    categories: JSON.parse(String(r.categories_json ?? '[]')),
    classificationReasons: JSON.parse(String(r.reasons_json ?? '[]')),
    label: r.label ? String(r.label) : null,
    labelVerified: Number(r.label_verified) === 1,
    firstSeenAt: Number(r.first_seen_at),
    lastSeenAt: Number(r.last_seen_at),
    totalInflow: Number(r.total_inflow),
    totalOutflow: Number(r.total_outflow),
    netFlow: Number(r.net_flow),
    netFlowUsd: r.net_flow_usd === null ? null : Number(r.net_flow_usd),
    currentBalance: r.current_balance === null ? null : Number(r.current_balance),
    balanceVerified: Number(r.balance_verified) === 1,
    txCount: Number(r.tx_count),
    buyCount: Number(r.buy_count),
    sellCount: Number(r.sell_count),
    buyVolume: Number(r.buy_volume),
    sellVolume: Number(r.sell_volume),
    buyVolumeUsd: r.buy_volume_usd === null ? null : Number(r.buy_volume_usd),
    sellVolumeUsd: r.sell_volume_usd === null ? null : Number(r.sell_volume_usd),
    avgTxSize: r.avg_tx_size === null ? null : Number(r.avg_tx_size),
    maxTxSize: r.max_tx_size === null ? null : Number(r.max_tx_size),
    txFrequencyPerHour: r.tx_frequency_per_hour === null ? null : Number(r.tx_frequency_per_hour),
    dexInteractionCount: Number(r.dex_interaction_count),
    exchangeInteractionCount: Number(r.exchange_interaction_count),
    firstBuyPriceUsd: r.first_buy_price_usd === null ? null : Number(r.first_buy_price_usd),
    costBasisUsd: r.cost_basis_usd === null ? null : Number(r.cost_basis_usd),
    realizedPnlUsd: r.realized_pnl_usd === null ? null : Number(r.realized_pnl_usd),
    unrealizedPnlUsd: r.unrealized_pnl_usd === null ? null : Number(r.unrealized_pnl_usd),
    pnlReliable: Number(r.pnl_reliable) === 1,
    pnlNote: String(r.pnl_note),
    dataReliability: String(r.data_reliability) as 'YÜKSEK' | 'ORTA' | 'DÜŞÜK',
    updatedAt: Number(r.updated_at),
  };
}

export function queryWalletHistory(
  chainId: SupportedChainId,
  tokenAddress: string,
  address: string,
): { swaps: NormalizedSwapEvent[]; transfers: NormalizedTransferEvent[] } {
  const db = getDatabase();
  const swapsRaw = db
    .prepare(`SELECT * FROM swaps WHERE chain_id = ? AND token_address = ? AND wallet_address = ? ORDER BY timestamp DESC LIMIT 100`)
    .all(chainId, tokenAddress, address) as Array<Record<string, unknown>>;
  const transfersRaw = db
    .prepare(`SELECT * FROM token_transfers WHERE chain_id = ? AND token_address = ? AND (from_address = ? OR to_address = ?) ORDER BY timestamp DESC LIMIT 100`)
    .all(chainId, tokenAddress, address, address) as Array<Record<string, unknown>>;

  return {
    swaps: swapsRaw.map((r) => ({
      chainId: Number(r.chain_id) as SupportedChainId,
      blockNumber: Number(r.block_number),
      txHash: String(r.tx_hash),
      txIndex: Number(r.tx_index),
      logIndex: Number(r.log_index),
      poolAddress: String(r.pool_address),
      tokenAddress: String(r.token_address),
      walletAddress: String(r.wallet_address),
      senderAddress: String(r.sender_address),
      side: String(r.side) as 'BUY' | 'SELL' | 'UNKNOWN',
      tokenAmount: r.token_amount === null ? null : Number(r.token_amount),
      quoteAmount: r.quote_amount === null ? null : Number(r.quote_amount),
      quoteSymbol: r.quote_symbol ? String(r.quote_symbol) : null,
      usdValue: r.usd_value === null ? null : Number(r.usd_value),
      priceUsd: r.price_usd === null ? null : Number(r.price_usd),
      timestamp: Number(r.timestamp),
      source: String(r.source),
      confirmationStatus: String(r.confirmation_status) as 'CONFIRMED' | 'LIVE_UNCONFIRMED' | 'REORGED',
      classificationNote: String(r.classification_note),
    })),
    transfers: transfersRaw.map((r) => ({
      chainId: Number(r.chain_id) as SupportedChainId,
      blockNumber: Number(r.block_number),
      txHash: String(r.tx_hash),
      txIndex: Number(r.tx_index),
      logIndex: Number(r.log_index),
      tokenAddress: String(r.token_address),
      fromAddress: String(r.from_address),
      toAddress: String(r.to_address),
      initiatorAddress: r.initiator_address ? String(r.initiator_address) : null,
      amount: r.amount === null ? null : Number(r.amount),
      usdValue: r.usd_value === null ? null : Number(r.usd_value),
      timestamp: Number(r.timestamp),
      source: String(r.source),
      isSwapRelated: Number(r.is_swap_related) === 1,
      confirmationStatus: String(r.confirmation_status) as 'CONFIRMED' | 'LIVE_UNCONFIRMED' | 'REORGED',
    })),
  };
}

export function queryRelationships(chainId: SupportedChainId, tokenAddress: string): WalletRelationshipEdge[] {
  const db = getDatabase();
  const rows = db
    .prepare(`SELECT * FROM wallet_relationships WHERE chain_id = ? AND token_address = ? ORDER BY strength DESC LIMIT 120`)
    .all(chainId, tokenAddress) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    fromAddress: String(r.from_address),
    toAddress: String(r.to_address),
    relationType: String(r.relation_type) as WalletRelationshipEdge['relationType'],
    strength: Number(r.strength),
    eventCount: Number(r.event_count),
    evidence: String(r.evidence),
    caveat: String(r.caveat),
    sampleTxHashes: JSON.parse(String(r.sample_tx_hashes_json ?? '[]')),
  }));
}

export function queryWalletBalanceCache(
  chainId: SupportedChainId,
  tokenAddress: string,
  walletAddress: string,
): { balanceFormatted: number | null; verified: boolean; updatedAt: number } | null {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT balance_formatted, verified, updated_at FROM wallet_balances WHERE chain_id = ? AND token_address = ? AND wallet_address = ?`)
    .get(chainId, tokenAddress, walletAddress) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    balanceFormatted: row.balance_formatted === null ? null : Number(row.balance_formatted),
    verified: Number(row.verified) === 1,
    updatedAt: Number(row.updated_at),
  };
}

export function upsertWalletBalance(
  chainId: SupportedChainId,
  tokenAddress: string,
  walletAddress: string,
  balanceRaw: string | null,
  balanceFormatted: number | null,
  blockNumber: number | null,
  verified: boolean,
): void {
  const db = getDatabase();
  db.prepare(`
    INSERT INTO wallet_balances (chain_id, token_address, wallet_address, balance_raw, balance_formatted, block_number, verified, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, token_address, wallet_address) DO UPDATE SET
      balance_raw = excluded.balance_raw,
      balance_formatted = excluded.balance_formatted,
      block_number = COALESCE(excluded.block_number, wallet_balances.block_number),
      verified = excluded.verified,
      updated_at = excluded.updated_at
  `).run(chainId, tokenAddress, walletAddress, balanceRaw, balanceFormatted, blockNumber, verified ? 1 : 0, Date.now());
}

export function queryEntityType(chainId: SupportedChainId, address: string): { entityType: AddressEntityType; isContract: boolean | null } | null {
  const db = getDatabase();
  const row = db
    .prepare(`SELECT entity_type, is_contract FROM wallets WHERE chain_id = ? AND address = ?`)
    .get(chainId, address) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }
  return {
    entityType: String(row.entity_type) as AddressEntityType,
    isContract: row.is_contract === null ? null : Number(row.is_contract) === 1,
  };
}
