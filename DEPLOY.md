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

Render / Railway / Fly.io / VPS üzerinde:

```bash
npm install
npm run build          # dist/ üretir
HOST=0.0.0.0 PORT=3000 npm start   # tsx server.ts (express + ws + vite static)
```

Gereksinimler:
- **Kalıcı disk** (SQLite için `./data` dizini) — örn. Render persistent disk,
  Railway volume, Fly volume. Yoksa veriler her yeniden başlatmada sıfırlanır
  (uygulama yine çalışır, geçmiş birikmez).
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
