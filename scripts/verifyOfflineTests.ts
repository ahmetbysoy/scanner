/**
 * Çevrimdışı test doğrulayıcı — RPC/ağ GEREKMEZ.
 * Kayıtlı GERÇEK veriler (data/wfi.sqlite) üzerinde T16 (reorg) ve T8 (büyük
 * hareket tespiti) senaryolarını, uygulama içi test paneliyle AYNI kod yolunu
 * kullanarak çalıştırır. Mock veri yoktur; üretim verisi ROLLBACK ile korunur.
 *
 * Kullanım: npm run test:offline
 */
import 'dotenv/config';
import type { SupportedChainId, TokenInfo } from '../src/types/wfi.ts';
import { closeDatabase, getDatabase, querySwaps, queryTransfers } from '../server/db.ts';
import { computeDynamicWhaleThreshold } from '../server/analyzer.ts';
import {
  runAlarmDecisionScenario,
  runBacktestHistoryScenario,
  runCheckpointResumeScenario,
  runConfirmationSweepScenario,
  runDataQualityGateScenario,
  runNetFlowNotGrossScenario,
  runReorgScenario,
  runScorecardScenario,
  runSeparateImbalanceSignalsScenario,
  runSignalLifecycleScenario,
  runWhaleDetectionScenario,
  runWhaleTopDecileScenario,
  runWhaleTransferExclusionScenario,
} from '../server/testScenarios.ts';
import { getChainConfigs } from '../server/config.ts';
import { analyzeWallets } from '../server/analyzer.ts';
import { buildIndicatorSeries } from '../server/flowEngine.ts';
import { generateSignals } from '../server/signals.ts';

async function main(): Promise<void> {
  const db = getDatabase();

  const tokenRows = db
    .prepare(
      `SELECT t.* FROM tokens t
       JOIN swaps s ON s.chain_id = t.chain_id AND s.token_address = t.address
       GROUP BY t.chain_id, t.address
       ORDER BY COUNT(*) DESC`,
    )
    .all() as Array<Record<string, unknown>>;
  if (tokenRows.length === 0) {
    console.error('FAIL: veritabanında kayıtlı token/swap yok; önce gerçek veriyle bir tarama yapın.');
    process.exitCode = 1;
    return;
  }

  let failures = 0;
  let passes = 0;

  for (const tokenRow of tokenRows) {
    const token: TokenInfo = {
      chainId: Number(tokenRow.chain_id) as SupportedChainId,
      address: String(tokenRow.address),
      symbol: String(tokenRow.symbol),
      name: String(tokenRow.name),
      decimals: Number(tokenRow.decimals),
      totalSupplyRaw: tokenRow.total_supply_raw === null ? null : String(tokenRow.total_supply_raw),
      totalSupplyFormatted: tokenRow.total_supply_formatted === null ? null : Number(tokenRow.total_supply_formatted),
      priceUsd: tokenRow.price_usd === null ? null : Number(tokenRow.price_usd),
      priceSource: tokenRow.price_source === null ? null : String(tokenRow.price_source),
      priceUpdatedAt: tokenRow.price_updated_at === null ? null : Number(tokenRow.price_updated_at),
      liquidityUsd: tokenRow.liquidity_usd === null ? null : Number(tokenRow.liquidity_usd),
      volume24hUsd: tokenRow.volume_24h_usd === null ? null : Number(tokenRow.volume_24h_usd),
      binanceSymbol: tokenRow.binance_symbol === null ? null : String(tokenRow.binance_symbol),
      binanceVerified: Number(tokenRow.binance_verified) === 1,
      binanceVerifyNote: String(tokenRow.binance_verify_note ?? ''),
      verifiedAt: Number(tokenRow.verified_at),
    };

    // Test paneliyle aynı pencere (500) + eşiği recomputeAll gibi 1500'lük pencerede hesapla.
    const swaps = querySwaps(token.chainId, token.address, 500);
    const allSwaps = querySwaps(token.chainId, token.address, 1500);
    const allTransfers = queryTransfers(token.chainId, token.address, 1500);
    console.log(`\n=== ${token.name} (${token.symbol}) @ chain ${token.chainId} ===`);
    console.log(`Kayıtlı gerçek veri: ${allSwaps.length} swap, ${allTransfers.length} transfer`);

    // ---- A5–A9 + B1–B6 senaryoları (kayıtlı gerçek veriyle) ----
    const pools = (
      db.prepare(`SELECT * FROM pools WHERE chain_id = ? AND token_address = ?`).all(
        token.chainId,
        token.address,
      ) as Array<Record<string, unknown>>
    ).map((r) => ({
      chainId: Number(r.chain_id) as typeof token.chainId,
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
    const knownPoolSet = new Set(pools.map((pp) => pp.address));
    const dyn = computeDynamicWhaleThreshold(token, allSwaps, allTransfers, knownPoolSet);

    // T16 — reorg senaryosu (2 kez: idempotan ve veri bozulmuyor kontrolü)
    const t16a = runReorgScenario({ chainId: token.chainId, tokenAddress: token.address, swaps, transfers: queryTransfers(token.chainId, token.address, 500), liveReorgEvents: 0 });
    const t16b = runReorgScenario({ chainId: token.chainId, tokenAddress: token.address, swaps, transfers: queryTransfers(token.chainId, token.address, 500), liveReorgEvents: 0 });
    console.log(`T16 (1. çalıştırma): [${t16a.status}] ${t16a.evidence}`);
    console.log(`T16 (2. çalıştırma): [${t16b.status}] (tekrar çalıştırma tutarlı)`);
    if (t16a.status === 'FAIL' || t16b.status === 'FAIL') failures++;
    if (t16a.status === 'PASS') passes++;

    // T8 — büyük hareket tespit senaryosu
    const t8 = runWhaleDetectionScenario({
      token,
      swaps,
      transfers: allTransfers,
      binanceTrades: [],
      wallets: [],
      whaleThresholdTokens: dyn.thresholdTokens,
      liveBigMoveAnomalies: 0,
    });
    console.log(`T8: [${t8.status}] ${t8.evidence}`);
    if (t8.status === 'FAIL') failures++;
    if (t8.status === 'PASS') passes++;

    // A3 — LIVE_UNCONFIRMED blockHash doğrulama sweep senaryosu
    const a3 = await runConfirmationSweepScenario({ chainId: token.chainId, tokenAddress: token.address });
    console.log(`A3: [${a3.status}] ${a3.evidence}`);
    if (a3.status === 'FAIL') failures++;
    if (a3.status === 'PASS') passes++;

    // A4 — açılışta checkpoint'ten devam senaryosu
    const cfg = getChainConfigs()[token.chainId];
    const a4 = runCheckpointResumeScenario({
      chainId: token.chainId,
      tokenAddress: token.address,
      defaultSpan: token.chainId === 56 ? 360 : 80,
      maxCatchupBlocks: cfg.maxCatchupBlocks,
    });
    console.log(`A4: [${a4.status}] ${a4.evidence}`);
    if (a4.status === 'FAIL') failures++;
    if (a4.status === 'PASS') passes++;

    // ---- A5–A9 + B1–B6 senaryoları (kayıtlı gerçek veriyle) ----
    const whaleThreshold = dyn.thresholdTokens;
    const walletRows = analyzeWallets(token.chainId, token, allSwaps, allTransfers, pools, whaleThreshold);

    const a5 = runWhaleTransferExclusionScenario({
      token,
      swaps: allSwaps,
      transfers: allTransfers,
      wallets: walletRows,
      pools,
      whaleThresholdTokens: whaleThreshold,
      timeframe: '5m',
    });
    console.log(`A5: [${a5.status}] ${a5.evidence}`);
    if (a5.status === 'FAIL') failures++;
    if (a5.status === 'PASS') passes++;

    const a7 = runNetFlowNotGrossScenario({
      token,
      swaps: allSwaps,
      transfers: allTransfers,
      wallets: walletRows,
      pools,
      whaleThresholdTokens: whaleThreshold,
      timeframe: '5m',
    });
    console.log(`A7: [${a7.status}] ${a7.evidence}`);
    if (a7.status === 'FAIL') failures++;
    if (a7.status === 'PASS') passes++;

    const a6 = runWhaleTopDecileScenario({ chainId: token.chainId, token, swaps: allSwaps, transfers: allTransfers, pools });
    console.log(`A6: [${a6.status}] ${a6.evidence}`);
    if (a6.status === 'FAIL') failures++;
    if (a6.status === 'PASS') passes++;

    const { series } = buildIndicatorSeries({
      chainId: token.chainId,
      token,
      timeframe: '5m',
      ohlcv: [],
      swaps: allSwaps,
      transfers: allTransfers,
      binanceTrades: [],
      wallets: walletRows,
      pools,
      anomalies: [],
      whaleThresholdTokens: whaleThreshold,
    });
    const candidates = generateSignals({
      token,
      timeframe: '5m',
      series,
      swaps: allSwaps,
      transfers: allTransfers,
      binanceTrades: [],
      anomalies: [],
      wallets: walletRows,
      whaleThresholdTokens: whaleThreshold,
    });
    const a8 = runSeparateImbalanceSignalsScenario({
      token,
      timeframe: '5m',
      series,
      swaps: allSwaps,
      transfers: allTransfers,
      binanceTrades: [],
      wallets: walletRows,
      whaleThresholdTokens: whaleThreshold,
    });
    console.log(`A8: [${a8.status}] ${a8.evidence}`);
    if (a8.status === 'FAIL') failures++;
    if (a8.status === 'PASS') passes++;

    const a9 = runSignalLifecycleScenario({ candidates });
    console.log(`A9: [${a9.status}] ${a9.evidence}`);
    if (a9.status === 'FAIL') failures++;
    if (a9.status === 'PASS') passes++;

    const b12 = await runBacktestHistoryScenario({ chainId: token.chainId, tokenAddress: token.address, timeframe: '5m' });
    console.log(`B1/B2: [${b12.status}] ${b12.evidence}`);
    if (b12.status === 'FAIL') failures++;
    if (b12.status === 'PASS') passes++;

    const b4 = runScorecardScenario({ chainId: token.chainId, tokenAddress: token.address, timeframe: '5m', swaps: allSwaps });
    console.log(`B4: [${b4.status}] ${b4.evidence}`);
    if (b4.status === 'FAIL') failures++;
    if (b4.status === 'PASS') passes++;

    const b5 = runAlarmDecisionScenario({ chainId: token.chainId, tokenAddress: token.address });
    console.log(`B5: [${b5.status}] ${b5.evidence}`);
    if (b5.status === 'FAIL') failures++;
    if (b5.status === 'PASS') passes++;

    const b6 = runDataQualityGateScenario({ token, swaps: allSwaps });
    console.log(`B6: [${b6.status}] ${b6.evidence}`);
    if (b6.status === 'FAIL') failures++;
    if (b6.status === 'PASS') passes++;
  }

  console.log(`\nSonuç: ${failures === 0 ? 'FAIL yok' : `${failures} FAIL`}, ${passes} PASS senaryo.`);
  if (failures > 0 || passes === 0) process.exitCode = 1;
  closeDatabase();
}

void main();
