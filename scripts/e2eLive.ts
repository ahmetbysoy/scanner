/**
 * CANLI KULLANICI TESTİ — puppeteer-core + sandbox içi chromium.
 * Gerçek tarayıcıda kullanıcı akışı: sayfa yükleme, token seçme modalı,
 * form doldurma/submit, sekme gezinmesi, test paneli; her adımda ekran
 * görüntüsü (screenshots/) + konsol/ağ hataları toplanır.
 *
 * Kullanım: sunucu ayakta olmalı → npx tsx scripts/e2eLive.ts
 */
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3210';
const OUT = 'screenshots';

interface ConsoleEntry {
  type: string;
  text: string;
}

async function main(): Promise<void> {
  fs.mkdirSync(OUT, { recursive: true });
  const consoleEntries: ConsoleEntry[] = [];
  const pageErrors: string[] = [];
  const failedRequests: Array<{ url: string; error: string }> = [];

  const browser = await puppeteer.launch({
    executablePath: '/tmp/chromium',
    headless: true,
    env: {
      ...process.env,
      LD_LIBRARY_PATH: '/tmp/al2023/lib',
      HOME: process.env.HOME,
    },
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--disable-software-rasterizer',
      '--hide-scrollbars',
    ],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  page.on('console', (msg) => {
    consoleEntries.push({ type: msg.type(), text: msg.text() });
  });
  page.on('pageerror', (err: unknown) => {
    pageErrors.push(err instanceof Error ? err.message : String(err));
  });
  page.on('requestfailed', (req) => {
    failedRequests.push({ url: req.url(), error: req.failure()?.errorText ?? '?' });
  });

  const shot = async (name: string): Promise<void> => {
    await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
    console.log(`[shot] ${name}.png`);
  };
  const clickText = async (text: string, waitMs = 700): Promise<boolean> => {
    const ok = await page.evaluate((t) => {
      const els = Array.from(document.querySelectorAll('button, [role="button"], a'));
      const el = els.find((e) => (e.textContent ?? '').trim().includes(t));
      if (el) {
        (el as HTMLElement).click();
        return true;
      }
      return false;
    }, text);
    await new Promise((r) => setTimeout(r, waitMs));
    return ok;
  };

  // 1) Ana sayfa (boş durum — A12: token yok)
  await page.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 60_000 });
  await new Promise((r) => setTimeout(r, 2500));
  await shot('01-home-empty');

  // 2) Coin Seç modalı
  await clickText('Coin Seç');
  await shot('02-token-modal');

  // 3) Manuel kontrat formu aç
  await clickText('Manuel Kontrat / Havuz Adresi Gir');
  await shot('03-manual-form');

  // 4) Formu doldur (CAKE + CAKEUSDT)
  await page.type('#wfi-contract', '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82');
  await page.type('#wfi-binance', 'CAKEUSDT');
  await shot('04-manual-filled');

  // 5) Submit → çevrimdışı ortamda hata UX'i (RPC erişimi yok)
  await clickText('Doğrula ve İzle', 0);
  const submitStart = Date.now();
  // Hata veya 45 sn bekle
  await new Promise<void>((resolve) => {
    const t0 = Date.now();
    const timer = setInterval(async () => {
      const hasError = await page.evaluate(() => document.body.textContent?.includes('hata') ?? false);
      const loadingDone = await page.evaluate(
        () => !document.querySelector('button[type="submit"]')?.hasAttribute('disabled'),
      );
      if (hasError || (loadingDone && Date.now() - t0 > 8000) || Date.now() - t0 > 45_000) {
        clearInterval(timer);
        resolve();
      }
    }, 1000);
  });
  console.log(`[info] token select süresi: ${((Date.now() - submitStart) / 1000).toFixed(1)} sn`);
  await shot('05-token-select-result');

  // 6) Modalı kapat, sekmeleri gez
  await page.keyboard.press('Escape');
  await new Promise((r) => setTimeout(r, 500));
  await page.evaluate(() => {
    const btn = Array.from(document.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === 'Kapat');
    if (btn) (btn as HTMLElement).click();
  });
  await new Promise((r) => setTimeout(r, 600));

  for (const [tab, shotName] of [
    ['Sinyaller', '06-signals'],
    ['Cüzdanlar', '07-wallets'],
    ['İlişkiler', '08-relationships'],
    ['Sağlık', '09-health'],
  ] as Array<[string, string]>) {
    const ok = await clickText(tab, 1200);
    if (!ok) console.log(`[warn] "${tab}" sekmesi bulunamadı`);
    await shot(shotName);
  }

  // 7) Testleri çalıştır (RPC olmadan — LIMITED/FAIL davranışı)
  await clickText('Testleri Gerçek Veri ile Çalıştır', 0);
  await new Promise((r) => setTimeout(r, 20_000));
  await shot('10-tests-run');

  // 8) Mobil görünüm
  await page.setViewport({ width: 390, height: 844 });
  await new Promise((r) => setTimeout(r, 800));
  await shot('11-mobile-home');

  // ---- Özet ----
  const errors = consoleEntries.filter((c) => c.type === 'error' || c.type === 'warn');
  console.log('\n=== KONSOL HATALARI/UYARILARI ===');
  for (const e of errors.slice(0, 25)) {
    console.log(`[${e.type}] ${e.text.slice(0, 220)}`);
  }
  if (errors.length > 25) console.log(`... toplam ${errors.length}`);
  console.log('\n=== SAYFA HATALARI (pageerror) ===');
  for (const e of pageErrors.slice(0, 10)) console.log(e.slice(0, 220));
  console.log('\n=== BAŞARISIZ AĞ İSTEKLERİ ===');
  for (const f of failedRequests.slice(0, 20)) console.log(`${f.error} → ${f.url.slice(0, 120)}`);
  if (failedRequests.length > 20) console.log(`... toplam ${failedRequests.length}`);

  await browser.close();
}

main().catch((err: unknown) => {
  console.error('E2E HATA:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
