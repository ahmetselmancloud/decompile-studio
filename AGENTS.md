# Decompile Studio — Proje Hafızası

## Amaç ve Teknoloji Yığını
- **Amaç:** Kanıt odaklı Windows masaüstü tersine mühendislik, Clean Room inceleme ve Rebuild çalışma alanı.
- **Yığın:** Electron 45 · Node.js 20+ (ESM, `node:sqlite` + FTS5) · `rea-agents` MCP (288 araç) · Vanilla HTML/CSS/JS arayüz (`ui/`).
- **Veri Kökü:** Geliştirmede `workspace/`, paketli uygulamada `%APPDATA%\Decompile Studio\workspace`, eski kurulumda `%APPDATA%\REA Studio\workspace` (veya `REA_STUDIO_DATA_DIR`).

## Komutlar
- Başlat (dev): `npm start`
- Test (227 + 147 otomatik test; önce `npm run build:core`): `npm test` · Rust: `cargo test --manifest-path native/rea-core/Cargo.toml`
- Doğruluk ölçümü (60 soru, `objdump` gerekir): `npm run eval` · Performans: `node scripts/scale-benchmark.mjs`
- İkon üret (tek kaynak `build/icon-master.png` → PNG/ICO/UI/Docs): `npm run icon`
- Paketle: `npm run package` → `release/Decompile Studio-win32-x64/Decompile Studio.exe`
- Kısayolları güncelle + ikon önbelleğini yenile: `npm run shortcuts`

## Tasarım ve Kod Kuralları
- **Görsel Dil:** Mat obsidyen / Antigravity minimalist masaüstü tasarımı; 3 tema (`dark`, `light`, `warm`) + saydam kenar çubuğu; entegre pencere başlık çubuğu (`titleBarStyle: "hidden"` + `titleBarOverlay`). Cırtlak amber/neon AI-slop yasak.
- **Tek Kaynaklı Logo:** Seçili **Architectural R** logosu `build/icon-master.png` üzerinden tek hatla `build/icon.ico`, `ui/assets/app-icon.png`, `ui/assets/app-icon.ico` ve `docs/assets/logo.png` olarak üretilir.
- **Dil (TR/EN):** Kaynak metin Türkçedir; ekrana çıkan her yeni metnin karşılığı `ui/lib/en.js` sözlüğüne eklenir (değişkenler `{0}`, `{1}`). Ekran çevirisi otomatiktir; backend'de diyalog ve yanıt metinleri `tr()` ile sarılır. Eksik çeviriyi `npm test` yakalar.
- **Test Sözleşmesi:** `scripts/studio-tests.mjs` içindeki DOM ID ve IPC sözleşmeleri korunur; yeni değişiklik sonrası `node --check` + `npm test` zorunludur.
- **Kullanıcı Süreçleri:** Kullanıcının açık `llama-server` / Strata süreçleri zorla kapatılmaz.

## Alt Model Veri Güvenliği
- **Seviye 1 (Yasak — hiçbir alt modele verilmez):** `config/user-settings.json`, `.env*`, `CLAUDE.local.md`, API anahtarları, yerel kullanıcı yolları.
- **Seviye 2 (`delegate_claude_api`, `delegate_claude_code`, `delegate_evren`):** Yalnızca bu `AGENTS.md` özeti ve görevle ilgili 2–5 kaynak dosya (`ui/`, `electron/`, `backend/`, `scripts/`).
- **Seviye 3 (İzole ücretsiz modeller):** Gerçek yerel dosya yolları ve proje adı verilmez; yalnızca anonim şablon/parça verilir.

## Mevcut Durum
- v1.4.1 masaüstü yükseltmesi tamamlandı (Architectural R tek kaynaklı logo, 3 tema + saydam kenar çubuğu, entegre başlık çubuğu, `backend/toolManager.js`, yenilenmiş composer ve 5 denetçi sekmesi).
- **Büyük Ölçek Faz 1 + Faz 2 + Faz 3 (2026-12-22/23) tamamlandı:**
  - Faz 1: Streaming PE + `.pdata` (`UNW_FLAG_CHAININFO`) + `limitations[]` (`backend/peInspector.js`), tek yazıcılı SQLite WAL + FTS5 `trigram (detail=none)` + sıkıştırılmış decompile cache + 2-çökme karantina (`backend/binaryIndexStore.js`), Windows Job Object bellek tavanlı worker (`backend/workerGuard.js`), Ghidra 4-analyzer fast pre-script + dinamik heap + 64 KiB/20 sn erteleme (`backend/ghidraTargeted.js`, `backend/rizinFast.js`), sayfalı Explorer IPC (`target:query-items`) + canlı kapsam göstergesi (`ui/renderer.js`), `scripts/scale-benchmark.mjs`.
  - Faz 2: Çok modüllü Windows suite tarayıcı + 2 aşamalı API Set/forwarder/system-leaf/IPC bağlayıcı (`backend/suiteIndexer.js`), arka plan duraklatılabilir/iptal edilebilir E8 + x64 LEA string XREF tarayıcı (v1.6'da `native/rea-core` ile değişti), hibrit RRF + IDF string XREF + hub cezalı 2-hop retrieval (`backend/hybridRetrieval.js`), 5 deterministik kanıt kapısı (`backend/evidenceGates.js`), context rot gözlem maskeleme + sayfalı kapsam + bütçe/stall/reddedilen hipotez koruması (`backend/contextGuard.js`), `targetResolver.js` ve `agentOrchestrator.js` entegrasyonu.
  - Faz 3: 50+ MB minified JS byte-offset segmentleyici + Source Map v3 (Base64-VLQ) + `.node` addon bağlayıcı (`backend/jsBundleIndexer.js`), streaming Go `.gopclntab` + Rust panic/crate + MSVC x64 C++ RTTI demangler + maskeli byte-hash (`backend/nativeSymbols.js`), Android Multi-DEX fast-pass + sınıf çakışma kaydı + Hermes HBC V1/New Arch + Flutter AOT snapshot tespitçisi (`backend/dexFastPass.js`), Unity IL2CPP 2022.1+ çoktan-çoğa generic sharing (`backend/il2cppParser.js`), `193/193` test, paketlendi ve `v1.5.0` Release (`9d74e94`) olarak yayınlandı.
- **v1.6 `rea-core.exe` sidecar (2026-12-23, `feat/rea-core-sidecar`):**
  - `native/rea-core/` tek Rust CLI: `guard` (Job Object), `inspect-pe`, `index-l2` (SQLite'a doğrudan yazar), `disasm`. Node köprüsü `backend/reaCoreBridge.js`. Derleme: `npm run build:core`; paketleme exe yoksa hata verir ve `resources/bin/` altına kopyalar.
  - Şemanın sahibi `backend/binaryIndexStore.js`'tir (v3: `fragments`, `scan_runs`, `edges_in`). Şemayı değiştirirsen `native/rea-core/src/index.rs` ile birlikte değiştir. Hedefe göre kenar sorguları `edges_in` tablosundan yapılır.
  - Clean Room varsayılan kapalı izin listesidir (`CLEAN_ROOM_ALLOWED_TOOLS`); hedeften modele giden her metin `wrapUntrustedData` zarfından geçer; CLI köprüsü boş geçici klasörde ve araçları kapalı çalışır.
  - Veri dosyaları: `project.db` (kullanıcı verisi, günlük yedekli), `index/<parmak izi>.db` (silinebilir), `cache.db` (LRU, silinebilir). İndeks bozulursa silinip yeniden kurulur; `project.db` asla silinmez, kenara taşınır.
  - Yeni bir araç eklersen `backend/toolPolicy.js` içindeki `READ_ONLY_TOOLS` listesine yalnızca salt okunursa ekle; listede olmayan araç, veri okunmuş turda kullanıcı onayı ister.
  - Arayüz ES modülüdür: ortak durum `ui/store.js` (`setState` / `subscribe`), sekmeler `ui/tabs/`. Yeni modül en çok 400 satır; her modül yalnızca kendi DOM'una dokunur. Görseller `rea-asset://` ile yüklenir, `file:` CSP'de kapalıdır.
  - Büyük tabloyu parça parça okuyan SQLite sorgularında `+module_id` kullan; aksi hâlde her parça tüm dizini tarar (açılışı 3,7 → 14 sn yapmıştı).
  - Durum ve bilinen sınırlar: `docs/roadmap/v1.6-plan.md` "Uygulama Durumu".
- **v1.6 → v1.7 → v2.0 Yol Haritası Planları (2026-12-23):** 2. tur 3-model beyaz-kutu + adli kod denetimi sonrası 3 ayrı yol haritası belgesi oluşturuldu: `docs/roadmap/v1.6-plan.md` (ölü bağlantılar, `.pdata` `fragments`, worker thread, kapsam/kenar kapısı, Clean Room allowlist, CLI köprüsü kilidi, 7 KB `rea-guard.exe`, Electron 45.x, kalıcı Ghidra, `project.db`/`index.db`, 60 soruluk PDB eval), `docs/roadmap/v1.7-plan.md` (yapılandırılmış iddia + kör doğrulayıcı + sabit yönlendirici, 4 katmanlı kütüphane etiketleme, `annotations` `user_asserted`, ELF/JNI + `.NET`/ILSpy, `iced-x86 WASM` senkron disasm/XREF/yerel graf, `agentOrchestrator.js` modülerleştirme) ve `docs/roadmap/v2.0-plan.md` (ETW/Frida/TTD `dynamic_confirmed`, taint-bariyerli Clean Room Spec IR + diferansiyel uygunluk matrisi, `v1 ↔ v2` Binary Diff, Flutter/Hermes tam üreticileri).
- **v1.7 Workbench (2026-12-24, `feat/v1.7-workbench`):**
  - Orkestratör parçaları `backend/agent/` (`loop`, `prompts`, `verify`, `context`, `session`, `model`, `router`, `claimLedger`, `ledgerRun`, `featureTask`), araçlar `backend/tools/` (`registry` + hedef türüne göre dosyalar). Her dosya <= 40 KB.
  - Hedef okuyucular: `elfReader` + `elfInspector` + `itanium`, `jniBridge`, `dotnetMetadata` + `dotnetInspector`; hepsi `backend/indexWorker.js` iş parçacığında indekslenir. Ortak anahtar `(module_id, addr_kind, addr)`, modüller arası bağlar `xedges`.
  - Adlar ve notlar `project.db` içinde (`backend/annotationStore.js`). Ajan önerisi kullanıcı onaylayana kadar hiçbir araçta gerçek ad gibi dönmez.
  - Arayüzün tek adres kaynağı `state.currentAddress`; geçiş `ui/lib/navigation.js` içindeki `goTo` ile yapılır. Görünümler: `ui/tabs/{codeViewer,xrefDrawer,localGraph,palette,explorer,privacy}.js`; arka uçtaki karşılığı `backend/workbench.js` (tek IPC: `workbench:call`).
  - `scripts/tests/conversations.golden.json` ajan davranışını sabitler. Bilerek değiştirdiysen önce farkın nedenini doğrula, sonra `UPDATE_GOLDEN=1` ile yenile.
  - Durum ve ölçülmeyen ölçütler: `docs/roadmap/v1.7-plan.md` "Uygulama Durumu".
- **v2.0 Dalga 1 (2026-12-28, `feat/v2.0-wave1-diff-xedges`):**
  - `native/rea-core/src/diff.rs` (`rea-core diff` alt komutu) + `backend/reaCoreBridge.js` (`diffIndexes`) + `backend/binaryDiff.js` (`diffLineTexts`, `diffStores`, `compareBinaryIndexes`, `relocateDiffAnnotations`, `renderBinaryDiffMarkdown`): 3 aşamalı deterministik fonksiyon farkı (`body_hash` → `symbol_name` → yapısal string+boyut+callee Jaccard), belirsiz hash sayımı ve `annotationStore.relocate` not taşıma.
  - `backend/crossBoundary.js` (`linkSuiteXEdges`, `linkAsarNativeXEdges`, `linkIl2CppXEdges`, `queryCrossBoundary`, `crossBoundaryNeighbors`): `suiteIndexer.js`, `hybridRetrieval.js` (`crossNeighbors`), `workbench.js` (`xrefs`, `graph`, `crossBoundary`, `diff`, `diffCode`, `relocateDiff`), `ui/tabs/localGraph.js` ve `ui/tabs/xrefDrawer.js` entegrasyonu.
  - `ui/tabs/diffView.js` (`290` satır, `<= 400`, TR/EN sözlüklü, sayfalı): sağ panelde `Fark` sekmesi, filtreler, satır bazlı assembly/metin farkı ve tek tıkla not taşıma. Doğrulama: `cargo test` **25/25**, `npm test` **319/319**, `npm run eval` **60/60**.
- **v2.0 Dalga 2 (2026-12-28, `feat/v2.0-wave2-cleanroom-rebuild`):**
  - `backend/specIr.js`: makine-okur `SPEC-xxx` Spec IR (`buildSpecIr`, `mapObligationsToSpecs`, `validateSpecIr`, `renderSpecMarkdown`, `writeSpecBundle`), Clean Room kanıt/taint filtresi ve hukuki ayrım bildirimi (`LEGAL_SEPARATION_NOTICE`).
  - `backend/conformanceRunner.js`: nondeterministik çıktı normalizasyonu (`normalizeOracleOutput`, `stableHash`), loopback-only HTTP/stdio/file adaptörü (`executeAdapter`), `recordGoldenVector`, `generateConformanceTests`, toleranslı `evaluateExpectation`, `classifyMismatch` (`spec_gap | impl_bug | oracle_noise`) ve `runConformanceSuite`.
  - `backend/cleanRoomBuilder.js`: yasak kök çakışma + symlink + girdi taint taraması, temiz ortam değişkeni (`buildSanitizedEnv`), denetimli `readAllowedPath`, `SPEC_GAP` çıkarımı, `cleanroom-audit.json` ve diferansiyel uygunluk matrisi.
  - `ui/tabs/rebuildMatrix.js` (`152` satır, `<= 400`, TR/EN) + `electron/main.js` (`rebuild:generate-spec` + `rebuild:start` Clean Room hattı) + `scripts/tests/cleanRoomRebuild.test.mjs`. Doğrulama: `npm test` **328/328**, `npm run eval` **60/60**.
- **v2.0 Dalga 3 (2026-12-28, `feat/v2.0-wave3-dynamic-mobile-scale`):**
  - **Altyapı hazır (canlı ETW/Frida yakalama oturumu ve `backend/tools/dynamic.js` v2.1'e ayrıldı):** `backend/dynamicStore.js` (`DynamicObservationStore` + `openDynamicStoreSafe` `PRAGMA quick_check` kurtarma → `workspace/observations.db`, ASLR + fonksiyon başlangıcı RVA normalizasyonu, parmak izi doğrulaması, 4 kenar durumu, gzip `traces/` arşivi) + `backend/evidenceGates.js` (`dynamic_not_exercised` yokluk kapısı) + `backend/dynamicRunner.js` (korumalı süreç engelleyici, D0/D1/D2 gözlem planlayıcısı, `normalizeFridaEdges`, salt-okunur Frida doğrulayıcısı) + `workbench.js`, `localGraph.js`, `xrefDrawer.js` görüntüleme desteği.
  - **Ürüne bağlı:** `backend/hermesProducer.js` (`dexFastPass.js` bağlı), `backend/flutterProducer.js` (`targetResolver.js` APK Flutter tespitine bağlı), `backend/crashReport.js` (opt-in, `electron/main.js` `enableCrashReports === true` ile bağlı), `scripts/package-app.mjs` (imza-önce → `rea-core.sha256` + `SHA256SUMS.txt` + `release-manifest.json`), `scripts/scale-benchmark.mjs`.
  - **Sertleştirme durumu:** `docs/roadmap/v2.0-hardening-plan.md` Faz A (`3fe4506`), Faz B (`b368ea0`) ve Faz C (indeks şeması v7, sürüm 2.0.0) çapraz denetimden geçti.
- **Basit Mod, 1. aşama (2026-12-29, `feat/basit-mod`):**
  - `body[data-ui-mode]` ve `uiMode` ayarı (`expert` varsayılan, `simple`) hangi arayüzün görüneceğini belirler; Uzman arayüz gizlenir, kapatılmaz. Ekranlar `ui/simple/{shell,home,look,texts}.js` + `simple.css`, kök `#simpleRoot`.
  - `backend/firstLook.js` (`workbench:call` → `firstLook`) model kullanmadan dört yetenek için `yes | trace | no | unsure` hükmü verir. "Yok" yalnızca tarama tamsa ve dosya kapalı değilse söylenir; paketli dosya, .NET başlatıcısı ve Go programında "göremedik" denir. `l2Stats.graphPartial` pratikte hep açıktır, tamlık ölçütü olarak kullanma.
  - Basit mod metinleri "yapabiliyor" der ve programı asla güvenli/zararlı ilan etmez (`simpleTexts.test.mjs`).
  - Tasarım ve sonraki aşamalar: `docs/roadmap/basit-mod-tasarim.md`.
