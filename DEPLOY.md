# Deployment Rehberi

## Bu uygulama neden Vercel'de (statik) ÇALIŞMAZ?

Proje iki parçadan oluşur:

| Parça | Ne yapar | Nerede çalışır |
|---|---|---|
| Ön yüz (`src/`) | React SPA; `vite build` → `dist/` | Herhangi bir statik hosting |
| **Arka uç (`server.ts` + `server/`)** | Express REST (`/api/*`), WebSocket (`/ws`), BSC/ETH RPC taraması, Binance WS, SQLite (`data/wfi.sqlite`) | **Uzun süreçli bir sunucu** |

Vercel projesi **"vite" framework preset'i** ile kurulu: build logunda yalnızca
`npm run build` → `vite build` çalışır ve `dist/` klasörü statik olarak sunulur.
Build'de express sunucusu **hiç deploy edilmez**; sonuç:

- `/api/meta`, `/api/snapshot`, `/api/health`, `/api/token/select` … → **404**
- `/ws` WebSocket → bağlanılamaz → durum göstergesi "Kapalı"
- SQLite veritabanı yok (serverless FS geçicidir, kalıcı değil)
- Uygulama arka uç olmadan **tek bir gerçek veri gösteremez** — bu tasarım gereği
  (tüm veriler zincir/borsa üzerinden sunucuda toplanır).

> Doğrulama: production build logu (`dpl_CoKk…`): `Running "npm run build"` →
> `vite build` → `dist/index.html + assets` — sunucu kodu build çıktısında yok.

## Seçenek A — Doğru çözüm: uzun süreçli host (önerilen)

Repo bu yola hazır: `npm start` (`tsx server.ts`) express + WS + statik `dist/`
birlikte sunar; Node sürümü `package.json` → `"engines": { "node": ">=22.13" }"`
ile kilitli; SQLite yolu `WFI_DB_PATH` env'i ile volume'a yönlendirilebilir
(`server/db.ts` destekler); `render.yaml` blueprint mevcut.

### A1 — Render (tek tık)

[![Deploy to Render](https://render.com/images/deploy-to-render.svg)](https://render.com/deploy?repo=https://github.com/ahmetbysoy/scanner)

Blueprint (`render.yaml`) şunları ayarlar: build `npm ci && npm run build`,
start `npm start`, health check `/api/health`, **1 GB kalıcı disk** `/data`
(→ `WFI_DB_PATH=/data/wfi.sqlite`), deploy sırasında `WFI_API_TOKEN` sorar.

> ⚠️ Render'da kalıcı disk **Starter (ücretli ~$7/ay)** plan gerektirir.
> Free planda disk takılamaz: uygulama çalışır ama her uykuya dalmada
> SQLite sıfırlanır ve WS bağlantıları düşer.

### A2 — Railway

1. Repo'yu bağla (nixpacks, `engines`'ten Node 22+ seçer).
2. Servise **Volume** ekle, mount point: `/data`.
3. Env: `WFI_DB_PATH=/data/wfi.sqlite`, `WFI_API_TOKEN=…`,
   `WFI_RATE_LIMIT_PER_MIN=120` (tavsiye).
4. Start komutu otomatik: `npm start` (start script).

### A3 — Fly.io

```bash
fly launch              # Node builder (Dockerfile'ı üretir)
fly volumes create wfi_data --size 1
fly secrets set WFI_API_TOKEN=… WFI_DB_PATH=/data/wfi.sqlite
fly deploy
```
`fly.toml` içine `[mounts]` → `source="wfi_data" destination="/data"` ekle.

### A4 — VPS

```bash
git clone https://github.com/ahmetbysoy/scanner && cd scanner
npm ci && npm run build
HOST=0.0.0.0 PORT=3000 npm start   # systemd/PM2 ile servis haline getirin
```

### Ortak gereksinimler

- **Kalıcı disk** (SQLite) — yoksa veriler her yeniden başlatmada sıfırlanır
  (uygulama yine çalışır, geçmiş birikmez). **Supabase gerekmez**; yalnız
  yönetilen DB istenirse ayrı bir iş (B seçeneğine evrilir).
- Giden ağ erişimi (BSC/ETH RPC, Binance WS, DEX Screener …).
- Opsiyonel env'ler: `.env.example` içinde (RPC URL'leri, `WFI_API_TOKEN`,
  `WFI_RATE_LIMIT_PER_MIN`, Telegram alarm, veri kalite kapısı sınırları).

Güvenlik notu: dışa açık deployment'ta `WFI_API_TOKEN`'ı mutlaka set edin
(POST uçları token ister) ve `WFI_RATE_LIMIT_PER_MIN` ile sınır koyun.

## Seçenek B — Vercel'de kalmak (sunucusuz yeniden yazım gerekir)

Küçük bir iş değildir; mimari değişiklik ister:

1. REST uçları → `api/` dizinine Vercel Functions olarak taşınmalı.
2. `/ws` canlı akış → serverless'ta WebSocket yok; istemciden **polling**'e
   (örn. 3-5 sn'de bir `/api/snapshot`) geçirilmeli.
3. SQLite → yönetilen veritabanı (örn. bağlı **Supabase**) — `server/db.ts`
   sorgu katmanının Postgres'e uyarlanması gerekir.
4. RPC tarama + Binance WS gibi uzun süreçli işler → harici worker
   (ayrı bir host üzerinde A seçeneğiyle) + Vercel ön yüzün ona proxy yapması.

## Yerel kullanım

```bash
npm install
npm run dev            # http://127.0.0.1:3000 (varsayılan HOST=127.0.0.1)
```

Tarayıcıda "Coin Seç" → kontrat adresi gir (örn. CAKE) → "Doğrula ve İzle" →
grafik, cüzdanlar, sinyaller ve sağlık panelleri gerçek zincir verisiyle dolar.
