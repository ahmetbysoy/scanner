/**
 * CANLI UI DENETİMİ — ekran görüntüsü metin destekli DOM analizi.
 * Her adımda görünür metni çıkarır ve UI durum iddialarını kontrol eder.
 */
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';

const BASE = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:3210';

async function main(): Promise<void> {
  const browser = await puppeteer.launch({
    executablePath: '/tmp/chromium',
    headless: true,
    env: { ...process.env, LD_LIBRARY_PATH: '/tmp/al2023/lib', HOME: process.env.HOME },
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--use-gl=angle', '--use-angle=swiftshader', '--hide-scrollbars'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });

  const dump = (label: string): void => {
    const text = (await2.textContent ?? '').replace(/\s+/g, ' ').trim();
    console.log(`\n########## ${label} ##########`);
    console.log(text.slice(0, 1800));
  };
  let await2: { textContent: string | null };
  const grabBody = async (): Promise<void> => {
    await2 = { textContent: await page.evaluate(() => document.body.innerText) };
  };

  await page.goto(BASE + '/', { waitUntil: 'networkidle2', timeout: 60_000 });
  await new Promise((r) => setTimeout(r, 2000));
  await grabBody();
  dump('ANA SAYFA (token yok)');

  // Coin Seç
  await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent ?? '').includes('Coin Seç'));
    (b as HTMLElement)?.click();
  });
  await new Promise((r) => setTimeout(r, 800));
  await grabBody();
  dump('TOKEN MODALI');

  // Manuel form
  await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll('button')).find((x) => (x.textContent ?? '').includes('Manuel Kontrat'));
    (b as HTMLElement)?.click();
  });
  await new Promise((r) => setTimeout(r, 500));
  await grabBody();
  dump('MANUEL FORM');

  // Doldur + submit
  await page.type('#wfi-contract', '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82');
  await page.type('#wfi-binance', 'CAKEUSDT');
  await page.evaluate(() => {
    const form = document.querySelector('form');
    const btn = form?.querySelector('button[type="submit"]');
    (btn as HTMLElement)?.click();
  });
  const t0 = Date.now();
  while (Date.now() - t0 < 50_000) {
    await new Promise((r) => setTimeout(r, 2000));
    const state = await page.evaluate(() => {
      const err = Array.from(document.querySelectorAll('[class*="rose"], [class*="red"], [class*="amber"]'))
        .map((e) => (e.textContent ?? '').trim())
        .filter((t) => t.length > 10);
      const btn = document.querySelector('button[type="submit"]') as HTMLButtonElement | null;
      return { err: err.slice(0, 3), disabled: btn?.disabled ?? null, btnText: btn?.textContent?.trim() ?? null };
    });
    if (state.err.length > 0 || state.disabled === false) {
      console.log(`\n[submit +${((Date.now() - t0) / 1000).toFixed(0)} sn] disabled=${state.disabled} btn="${state.btnText}"`);
      if (state.err.length > 0) {
        console.log('HATA MESAJLARI:');
        for (const e of state.err) console.log('  ·', e.slice(0, 300));
      }
      if (state.err.length > 0) break;
    }
  }
  await grabBody();
  dump('SUBMIT SONRASI');

  await browser.close();
  void fs;
}

main().catch((e) => {
  console.error('HATA:', e);
  process.exit(1);
});
