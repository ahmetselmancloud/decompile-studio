# REA Studio — Proje Hafızası

## Amaç ve Teknoloji Yığını
- **Amaç:** Kanıt odaklı Windows masaüstü tersine mühendislik, Clean Room inceleme ve Rebuild çalışma alanı.
- **Yığın:** Electron 35 · Node.js 20+ (ESM, `node:sqlite` + FTS5) · `rea-agents` MCP (207 araç) · Vanilla HTML/CSS/JS arayüz (`ui/`).
- **Veri Kökü:** Geliştirmede `workspace/`, paketli uygulamada `%APPDATA%\REA Studio\workspace` (veya `REA_STUDIO_DATA_DIR`).

## Komutlar
- Başlat (dev): `npm start`
- Test (169+ otomatik test): `npm test`
- İkon üret (tek kaynak `build/icon-master.png` → PNG/ICO/UI/Docs): `npm run icon`
- Paketle: `npm run package` → `release/REA Studio-win32-x64/REA Studio.exe`
- Kısayolları güncelle + ikon önbelleğini yenile: `npm run shortcuts`

## Tasarım ve Kod Kuralları
- **Görsel Dil:** Mat obsidyen / Antigravity minimalist masaüstü tasarımı; 3 tema (`dark`, `light`, `warm`) + saydam kenar çubuğu; entegre pencere başlık çubuğu (`titleBarStyle: "hidden"` + `titleBarOverlay`). Cırtlak amber/neon AI-slop yasak.
- **Tek Kaynaklı Logo:** Seçili **Architectural R** logosu `build/icon-master.png` üzerinden tek hatla `build/icon.ico`, `ui/assets/app-icon.png`, `ui/assets/app-icon.ico` ve `docs/assets/logo.png` olarak üretilir.
- **Test Sözleşmesi:** `scripts/studio-tests.mjs` içindeki DOM ID ve IPC sözleşmeleri korunur; yeni değişiklik sonrası `node --check` + `npm test` zorunludur.
- **Kullanıcı Süreçleri:** Kullanıcının açık `llama-server` / Strata süreçleri zorla kapatılmaz.

## Alt Model Veri Güvenliği
- **Seviye 1 (Yasak — hiçbir alt modele verilmez):** `config/user-settings.json`, `.env*`, `CLAUDE.local.md`, API anahtarları, yerel kullanıcı yolları.
- **Seviye 2 (`delegate_claude_api`, `delegate_claude_code`, `delegate_evren`):** Yalnızca bu `AGENTS.md` özeti ve görevle ilgili 2–5 kaynak dosya (`ui/`, `electron/`, `backend/`, `scripts/`).
- **Seviye 3 (İzole ücretsiz modeller):** Gerçek yerel dosya yolları ve proje adı verilmez; yalnızca anonim şablon/parça verilir.

## Mevcut Durum
- v1.4.1 masaüstü yükseltmesi tamamlandı: Architectural R tek kaynaklı logo + kısayol önbellek yenileme, entegre başlık çubuğu (`Deep | Clean Room` belirgin mod seçici, tek Motor Durumu açılır menüsü, sol+sağ açılır-kapanır paneller), 3 tema (`dark`/`light`/`warm`) + saydam kenar çubuğu, `backend/toolManager.js` (otomatik araç algılama + sürüm denetimi + indirme linkleri), yenilenmiş composer ve 5 denetçi sekmesi, 173/173 test.
