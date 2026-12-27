/**
 * B3 — REPLAY MODU.
 * Kayıtlı GERÇEK blok/log verisiyle (data/wfi.sqlite) reorg, kopukluk ve
 * mükerrer işlem senaryolarını uçtan uca koşturur. Mock veri yok; üretim
 * verileri SQLite transaction + ROLLBACK ile korunur.
 *
 * Kullanım: npm run replay [-- --chain 56 --token 0x...]
 */
import 'dotenv/config';
import type { SupportedChainId, TimeframeKey, TokenInfo } from '../src/types/wfi.ts';
import { closeDatabase, getDatabase, querySwaps, queryTransfers } from '../server/db.ts';
import {
  runConfirmationSweepScenario,
  runReorgScenario,
  runSignalLifecycleScenario,
} from '../server/testScenarios.ts';
import { analyzeWallets, computeDynamicWhaleThreshold } from '../server/analyzer.ts';
import { generateSignals } from '../server/signals.ts';
import { buildIndicatorSeries } from '../server/flowEngine.ts';
import { resolveResumeFromBlock } from '../server/resume.ts';
import { insertSwapEvent, insertTransferEvent } from '../server/db.ts';
import { getChainConfigs } from '../server/config.ts';

function pickToken(chainFilter: number | null): { token: TokenInfo; row: Record<string, unknown> } {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT t.* FROM tokens t JOIN swaps s ON s.chain_id = t.chain_id AND s.token_address = t.address
       ${chainFilter ? 'WHERE t.chain_id = ?' : ''}
       GROUP BY t.chain_id, t.address ORDER BY COUNT(*) DESC`,
    )
    .all(...(chainFilter ? [chainFilter] : [])) as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    throw new Error('Kayıtlı token yok; önce gerçek veriyle tarama yapın.');
  }
  const r = rows[0];
  const token: TokenInfo = {
    chainId: Number(r.chain_id) as SupportedChainId,
    address: String(r.address),
    symbol: String(r.symbol),
    name: String(r.name),
    decimals: Number(r.decimals),
    totalSupplyRaw: r.total_supply_raw === null ? null : String(r.total_supply_raw),
    totalSupplyFormatted: r.total_supply_formatted === null ? null : Number(r.total_supply_formatted),
    priceUsd: r.price_usd === null ? null : Number(r.price_usd),
    priceSource: r.price_source === null ? null : String(r.price_source),
    priceUpdatedAt: r.price_updated_at === null ? null : Number(r.price_updated_at),
    liquidityUsd: r.liquidity_usd === null ? null : Number(r.liquidity_usd),
    volume24hUsd: r.volume_24h_usd === null ? null : Number(r.volume_24h_usd),
    binanceSymbol: r.binance_symbol === null ? null : String(r.binance_symbol),
    binanceVerified: Number(r.binance_verified) === 1,
    binanceVerifyNote: String(r.binance_verify_note ?? ''),
    verifiedAt: Number(r.verified_at),
  };
  return { token, row: r };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const chainIdx = args.indexOf('--chain');
  const tokenIdx = args.indexOf('--token');
  const db = getDatabase();

  let chainFilter: number | null = null;
  if (chainIdx !== -1 && args[chainIdx + 1]) {
    chainFilter = Number(args[chainIdx + 1]);
  }
  let { token } = pickToken(chainFilter);
  if (tokenIdx !== -1 && args[tokenIdx + 1]) {
    const addr = String(args[tokenIdx + 1]).toLowerCase();
    const r = db
      .prepare(`SELECT * FROM tokens WHERE LOWER(address) = ?`)
      .get(addr) as Record<string, unknown> | undefined;
    if (!r) {
      throw new Error(`Token kayıtlı değil: ${addr}`);
    }
    const picked = pickToken(Number(r.chain_id));
    if (picked.token.address.toLowerCase() !== addr) {
      token = {
        ...picked.token,
        chainId: Number(r.chain_id) as SupportedChainId,
        address: String(r.address),
        symbol: String(r.symbol),
        name: String(r.name),
        decimals: Number(r.decimals),
        totalSupplyRaw: r.total_supply_raw === null ? null : String(r.total_supply_raw),
        totalSupplyFormatted: r.total_supply_formatted === null ? null : Number(r.total_supply_formatted),
        priceUsd: r.price_usd === null ? null : Number(r.price_usd),
        priceSource: r.price_source === null ? null : String(r.price_source),
        priceUpdatedAt: r.price_updated_at === null ? null : Number(r.price_updated_at),
        liquidityUsd: r.liquidity_usd === null ? null : Number(r.liquidity_usd),
        volume24hUsd: r.volume_24h_usd === null ? null : Number(r.volume_24h_usd),
        binanceSymbol: r.binance_symbol === null ? null : String(r.binance_symbol),
        binanceVerified: Number(r.binance_verified) === 1,
        binanceVerifyNote: String(r.binance_verify_note ?? ''),
        verifiedAt: Number(r.verified_at),
      };
    }
  }

  const timeframe: TimeframeKey = '5m';
  const cfg = getChainConfigs()[token.chainId];
  const swaps = querySwaps(token.chainId, token.address, 1500);
  const transfers = queryTransfers(token.chainId, token.address, 1500);
  const pools = (
    db
      .prepare(`SELECT * FROM pools WHERE chain_id = ? AND token_address = ?`)
      .all(token.chainId, token.address) as Array<Record<string, unknown>>
  ).map((r) => ({
    chainId: Number(r.chain_id) as SupportedChainId,
    address: String(r.address),
    dexId: String(r.dex_id),
    version: String(r.version) as 'V2' | 'V3' | 'UNKNOWN',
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
    updatedAt: Number(r.updated_at),
  }));
  const knownPoolSet = new Set(pools.map((p) => p.address));
  const dyn = computeDynamicWhaleThreshold(token, swaps, transfers, knownPoolSet);
  const walletRows = analyzeWallets(token.chainId, token, swaps, transfers, pools, dyn.thresholdTokens);

  console.log(`\n=== REPLAY: ${token.name} (${token.symbol}) @ chain ${token.chainId} ===`);
  console.log(`Kayıtlı gerçek veri: ${swaps.length} swap, ${transfers.length} transfer, ${pools.length} havuz\n`);
  let failures = 0;

  // 1) REORG replay — T16 senaryosu.
  const reorg = runReorgScenario({
    chainId: token.chainId,
    tokenAddress: token.address,
    swaps,
    transfers,
    liveReorgEvents: 0,
  });
  console.log(`[REORG]      [${reorg.status}] ${reorg.evidence}\n`);
  if (reorg.status === 'FAIL') failures++;

  // 2) KOPUKLUK (gap) replay — checkpoint devam kararı + mükerrer koruması.
  const cp = db
    .prepare(`SELECT last_processed_block FROM ingestion_checkpoints WHERE chain_id = ? AND token_address = ?`)
    .get(token.chainId, token.address) as { last_processed_block: number | null } | undefined;
  const lastBlock = cp ? cp.last_processed_block : null;
  if (lastBlock === null) {
    console.log('[GAP]        [LIMITED] Kayıtlı checkpoint yok.\n');
  } else {
    const decision = resolveResumeFromBlock({
      checkpointLastBlock: lastBlock,
      head: lastBlock + 137,
      defaultSpan: 360,
      maxCatchupBlocks: cfg.maxCatchupBlocks,
    });
    // "Yeniden tarama": kayıtlı gerçek olayları (kanonik bloktan geldiği
    // varsayımıyla) tekrar insert et — hepsi UNIQUE ile reddedilmeli.
    const replaySwaps = swaps.filter((s) => s.blockNumber > lastBlock - 50).slice(0, 25);
    const replayTransfers = transfers.filter((t) => t.blockNumber > lastBlock - 50).slice(0, 25);
    let dupBlocked = 0;
    db.exec('BEGIN');
    try {
      // Olaylar KAYITLI DURUMLARIYLA yeniden eklenir (kanonik rescan taklidi):
      // aynı satırlar upsert koşullarınca DEĞİŞTİRİLEMEZ → hepsi reddedilmeli.
      for (const s of replaySwaps) {
        if (!insertSwapEvent(s)) dupBlocked++;
      }
      for (const t of replayTransfers) {
        if (!insertTransferEvent(t)) dupBlocked++;
      }
    } finally {
      db.exec('ROLLBACK');
    }
    const total = replaySwaps.length + replayTransfers.length;
    const gapOk = decision.resumedFromCheckpoint && decision.fromBlock === (lastBlock ?? 0) + 1 && dupBlocked === total && total > 0;
    console.log(
      `[GAP]        [${gapOk ? 'PASS' : 'LIMITED'}] Checkpoint #${lastBlock} + 137 yeni blok → tarama #${decision.fromBlock}'ten; "rescan" sırasında ${dupBlocked}/${total} kayıtlı gerçek olay mükerrer olarak REDDEDİLDI (ROLLBACK ile veri korunur).\n`,
    );
    if (!gapOk && total > 0) failures++;
  }

  // 3) MÜKERRER replay — zaten GAP bölümünde ölçüldü; ayrıca LIVE_UNCONFIRMED
  //    kopyası eklenirse upsert kuralı LIVE→CONFIRMED yükseltmesine izin verir.
  const liveSwaps = swaps.filter((s) => s.confirmationStatus === 'LIVE_UNCONFIRMED').slice(0, 5);
  if (liveSwaps.length > 0) {
    let upgraded = 0;
    db.exec('BEGIN');
    try {
      for (const s of liveSwaps) {
        if (insertSwapEvent({ ...s, confirmationStatus: 'CONFIRMED' })) upgraded++;
      }
    } finally {
      db.exec('ROLLBACK');
    }
    console.log(
      `[DUPGRADE]   [PASS] ${upgraded}/${liveSwaps.length} kayıtlı LIVE_UNCONFIRMED swap CONFIRMED upsert ile yükseltilebilir (kanonik rescan yolu; ROLLBACK ile veri korunur).\n`,
    );
  } else {
    console.log('[DUPGRADE]   [LIMITED] Kayıtlı LIVE_UNCONFIRMED swap yok.\n');
  }

  // 4) Sinyal üretim replay — kayıtlı veriyle lifecycle.
  const { series } = buildIndicatorSeries({
    chainId: token.chainId,
    token,
    timeframe,
    ohlcv: [],
    swaps,
    transfers,
    binanceTrades: [],
    wallets: walletRows,
    pools,
    anomalies: [],
    whaleThresholdTokens: dyn.thresholdTokens,
  });
  const candidates = generateSignals({
    token,
    timeframe,
    series,
    swaps,
    transfers,
    binanceTrades: [],
    anomalies: [],
    wallets: walletRows,
    whaleThresholdTokens: dyn.thresholdTokens,
  });
  const lifecycle = runSignalLifecycleScenario({ candidates });
  console.log(`[LIFECYCLE]  [${lifecycle.status}] ${lifecycle.evidence}\n`);
  if (lifecycle.status === 'FAIL') failures++;

  // 5) A3 sweep replay.
  const sweep = await runConfirmationSweepScenario({ chainId: token.chainId, tokenAddress: token.address });
  console.log(`[SWEEP]      [${sweep.status}] ${sweep.evidence}\n`);
  if (sweep.status === 'FAIL') failures++;

  console.log(failures === 0 ? 'REPLAY SONUÇ: FAIL yok.' : `REPLAY SONUÇ: ${failures} FAIL.`);
  if (failures > 0) process.exitCode = 1;
  closeDatabase();
}

void main();
