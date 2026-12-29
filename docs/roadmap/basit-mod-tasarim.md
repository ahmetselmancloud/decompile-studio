# Basit Mod: Tasarım

**Durum:** 1. aşama (ilk bakış) uygulandı (2026-12-29, `feat/basit-mod`). 2. ve 3. aşama başlamadı.
**Taslak:** https://claude.ai/artifact/FcJe9XrNDfiNqRNtZUDS8T (özel bağlantı)
**1. aşamanın planı:** [basit-mod-plan.md](./basit-mod-plan.md)

## Amaç

Kod bilmeyen biri bir programı açıp "bu ne yapıyor, internete bağlanıyor mu, dosyalarıma dokunuyor mu?" sorularına anlaşılır ve kanıtlı cevap alabilsin. Bu, Uzman modun tuşları gizlenmiş hâli değil, kendi ekranları olan ayrı bir akıştır. İki mod aynı programı, aynı indeksi ve aynı kanıtı kullanır.

## Değişmeyen kurallar

1. **Etiketi kod verir, model vermez.** Bir cümlenin yanındaki "Kodda gördüm" yazısı her zaman denetim sonucundan gelir.
2. **"Yok" demek için bakmış olmak gerekir.** Görülmeyen yer varsa "göremedik" denir ve nereye bakılmadığı söylenir.
3. **"Güvenli" veya "zararlı" hükmü verilmez.** Bu soruya cevap "Buna evet ya da hayır diyemem" olur, ardından görülenler sıralanır.
4. **Program çalıştırılmaz**, yalnızca okunur.
5. **Kod bilgisayardan çıkıyorsa üst çubukta yazar.** İnternetteki bir model ancak açık onayla seçilir.
6. Mevcut kullanıcılar Uzman modda kalır. Mod değiştirmek açık programı, sohbeti ve adresi kaybettirmez.

## Aşamalar

Her aşama tek başına yayınlanabilir. Sonraki aşamanın ayrıntılı planı, önceki bitince güncel koda göre yazılır.

| Aşama | Kullanıcı ne kazanır | Model gerekir mi |
|---|---|---|
| **1. İlk bakış** | Basit/Uzman düğmesi, giriş ekranı, "Bu program neler yapabiliyor?" ve kanıt paneli | Hayır |
| **2. Soru sorma** | Etiketli kısa cevaplar, "Anlat" düğmesi, sorulan soruların listesi, gizlilik yazısı | Evet |
| **3. İlk açılış ve kapsam** | Hoş geldin ve model seçme ekranları; Electron, .NET ve telefon uygulamalarında ilk bakış; örnek program; eski sürümle karşılaştırma | Karşılaştırma ve ilk bakış için hayır |

Yeni kurulumlar 3. aşamaya kadar Uzman modda açılır. Hoş geldin ekranı gelmeden Basit modu varsayılan yapmak, modeli hazır olmayan kullanıcıyı yarım bir akışa bırakır.

## Ölçümler (2026-12-28)

### İlk bakış, gerçek programlarda

Kurallar 14 Windows programının indeksinde denendi. Sorgular program başına 2-22 ms sürdü; taramanın kendisi 0,2-11 saniye.

| Program | Sonuç | Tasarıma etkisi |
|---|---|---|
| OneDriveSetup, curl, node, LibreSprite | İnternet, dosya, başlangıç ve program çalıştırma izleri doğru yerlerde bulundu | İçe aktarılan işlev ve onu çağıran yer kanıt için yeterli |
| gh (Go) | Yalnızca işlev listesine bakınca "internet yok" çıkıyordu; bu yanlış | Go programlarında "yok" yerine "göremedik" denir |
| HandBrake (.NET başlatıcısı) | Asıl program dosyanın içine gömülü | "Bu dosya yalnızca bir başlatıcı" kutusu |
| tesseract | Asıl iş yanındaki DLL dosyalarında | "Yanındaki N dosyaya bakmadık" yazısı |
| git | Küçük bir başlatıcı, asıl programı çalıştırıyor | "Çalıştırdığı diğer programlara bakmadık" yazısı |

`packed_high_entropy` işareti tek başına yanlış alarm veriyor (HandBrake). "Paketlenmiş" demek için `packed_low_coverage` kullanılır.
`l2Stats.graphPartial` denenen 14 programın hepsinde açıktı, bu yüzden bugünkü `absence` denetimi Windows dosyalarında pratikte "yok" diyemiyor. İlk bakışın kendi tamlık kuralı bu yüzden var.

### Model cevabı

Ayarlı bulut modeliyle (OpenCode, gemma-4-31b) iki program ve iki soru denendi.

- Cevap 64 ve 92 saniyede geldi: inceleme 27-32, sade cümleler 14, denetim 17-51 saniye. Sayılar tek denemeliktir.
- Mevcut iddia defteri "0x1360 adresinde bir fonksiyon vardır" gibi teknik cümleler üretiyor; bunlar Basit modda gösterilemez. Önce sade cümleleri yazdırıp sonra onları denetlemek iyi sonuç verdi.
- **Mevcut bir hata bulundu:** Model kanıtı `Kart k1` diye yazınca denetleyici eşleştiremiyor ve doğru cümleyi "kanıtsız" sayıyor. İki tekrarda da, dört doğru cümlenin üçü bu yüzden düştü; düzeltmeyle üçü de onaylandı. Uzman moddaki denetleyiciyi de etkiliyor, bu yüzden 1. aşamanın ilk görevi.

## 1. Aşama: ilk bakış

`backend/firstLook.js` yalnızca indeksi okur ve her yetenek için dört hükümden birini verir:

| Hüküm | Ne zaman | Ekranda |
|---|---|---|
| `yes` | İlgili Windows işlevini çağıran yer bulundu ya da başlangıç kaydı metnini kullanan kod var | "İnternete bağlanabiliyor" + "Kanıtı gör" |
| `trace` | İşlevin adı var, kullanıldığı yer bulunamadı | "İzi var, emin değiliz" |
| `no` | Tarama tam, dosya kapalı değil, hiçbir iz yok | "Görmedik" + bakılmayan dosya varsa onun notu |
| `unsure` | Paketli dosya, .NET başlatıcısı, Go programı veya metin sınırı aşıldı | "Göremedik" |

Cümleler `ui/simple/texts.js` içinde, DOM'dan ayrı durur ve ayrı test edilir. Cümleler "yapıyor" değil "yapabiliyor" der: kodda bulunması, her çalıştırmada olacağı anlamına gelmez.

### Uygulama durumu (2026-12-29)

- Gerçek pencerede denendi: mod geçişi ve kalıcılığı, sürükleyip bırakma, son bakılanlar, açık programlar listesi, bozuk dosya, curl, OneDriveSetup, gh, HandBrake, tesseract, bir ASAR dosyası, kanıt paneli, Uzman moda geçiş, yalnızca klavyeyle kullanım, üç tema, 1280/1120/760 piksel genişlik, Türkçe ve İngilizce.
- Denenmedi: "Dosya seç" düğmesinin açtığı Windows penceresi, ekran okuyucu, paketlenmiş sürüm.
- "Kodda en az N yerde" sayısı alt sınırdır: her Windows işlevi için ilk çağıran fonksiyon sayılır.

## 2. Aşama: soru sorma

Akış: normal inceleme turu → sade cümleler (yapılandırılmış JSON) → kör denetim → etiketler → ekran.

- **Modelin yazdığı:** `{ short, sentences: [{ text, kind }], detail }`. Fonksiyon adı, adres ve onaltılık sayı yasak; en fazla 5 cümle.
- **Kodun verdiği etiket:**
  - Denetleyici karttan birebir alıntıyla onayladıysa: **"Kodda gördüm"**.
  - Çürüttüyse: cümle gösterilmez.
  - "Yok" diyen cümle, ilk bakışın dört konusundan birine denk geliyor ve orada hüküm `no` ise: **"Aradım, bulamadım"**.
  - Geri kalan her şey: **"Tahminim, kanıtım yok"**. Modelin seçtiği arama sözcükleri güvenilir çıkmadı ("Windows API" gibi), onlara dayanarak "yok" denmez.
- **Kısa cevap da denetlenir.** Onaylanmadıysa başına "Tahminim:" gelir.
- Basit mod denetimi `reviewer` ayarı kapalıyken de çalıştırır.
- Okunur JSON gelmezse cevap etiketsiz gösterilmez; "Bu soruya kanıtlı bir cevap çıkaramadım" denir ve tekrar deneme sunulur.
- **"Anlat"** düğmesi incelemeyi atlar, ilk bakışın bulduğu yerleri doğrudan kanıt kartı yapar. Daha hızlı olması bekleniyor, ölçülmedi.
- Bilinen sınır: cümleleri yazan ve denetleyen aynı model olabilir. Alıntının kodda gerçekten geçtiği kodla denetlenir, yorumun doğruluğu denetlenemez. Küçük modellerde (≤14B) uyarı görünür.

Aşama kabul ölçütü: 5 program × 4 sorudan oluşan sabit bir listede, elle bakıldığında "Kodda gördüm" etiketli cümlelerde yanlış bulunmaması.

## 3. Aşama: ilk açılış ve kapsam

- Model ekranı mevcut parçaları kullanır: `discoverLocalModels`, `models:list-remote`, `checkCliHealth`, `isSmallModel`, `isCloudSettings`. "Bağlantıyı dene" kısa bir gerçek soru gönderir; `checkCliHealth` yalnızca sürüm sorduğu için tek başına yetmez.
- Electron, .NET ve telefon uygulamalarında yetenekler başka yerden okunur (JavaScript çağrıları, .NET tür adları, telefon uygulamasının izin listesi). Her tür kendi kuralını ve gerçek program ölçümünü ister.
- Sürüm karşılaştırması mevcut `workbench.diff` üzerine kurulur; cümleler ilk bakış hükümlerinin farkından çıkar ("Yeni: internete bağlanabiliyor").

## Kapsam dışı

Programı çalıştırıp izleme, tehlike puanı, virüs taraması, otomatik rapor paylaşımı.
