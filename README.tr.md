<div align="center">

<img src="docs/assets/logo.png" alt="Decompile Studio logosu" width="84" />

<h1>Decompile Studio</h1>

**Bir Windows programının ne yaptığını yapay zekâya Türkçe sor, her cevabın arkasındaki kodu gör.**

Ücretsiz ve açık kaynak. Arayüz Türkçe; Windows'un Türkçeyse uygulama da Türkçe açılır.

### [**Windows için indir**](https://github.com/ahmetselmancloud/decompile-studio/releases/latest)

[English](README.md)

</div>

<br />

<p align="center">
  <img src="docs/assets/screenshot-tr.png" alt="Decompile Studio'nun Türkçe arayüzünde zlib 1.3.1 ile 1.3.2 karşılaştırması: üstte değişen ve eklenen fonksiyonlar, altta compressBound fonksiyonundaki satır farkları" width="100%" />
</p>

<p align="center"><sub>zlib 1.3.1 ile 1.3.2'nin karşılaştırması. Kaynak kod gerekmeden, hangi fonksiyonun nasıl değiştiği satır satır görünür.</sub></p>

## Neler yapabilirsin?

- **Türkçe soru sor.** "Bu program ayarlarını nereye kaydediyor?" gibi. Yapay zekâ kodu inceler, cevabı Türkçe yazar.
- **Kod bilmiyorsan Basit modu kullan (2.0.5 ile geldi).** Üst çubukta **Basit**'i seçip programı pencereye bırak. İnternete bağlanabiliyor mu, dosya silebiliyor mu, Windows ile başlayabiliyor mu, başka program çalıştırabiliyor mu sorularına sade cümlelerle ve kanıtıyla cevap verir. Yapay zekâ modeli gerekmez.
- **Cevabı kontrol et.** Cevaptaki adres, sayı ve adlar okunan kodla karşılaştırılır; kodda bulunmayan bilgi "doğrulanamadı" diye işaretlenir. Bir adrese tıklayınca ilgili satır açılır.
- **İki sürümü karşılaştır.** Bir programın yeni sürümünde neyin değiştiğini gör, notlarını yeni sürüme taşı.
- **Büyük dosyalarla çalış.** 365 MB'lık `msedge.dll` dosyasındaki 828 bin fonksiyon yaklaşık 5 saniyede listelendi.
- **Kodun bilgisayarında kalsın.** Yerel bir modelle çalışırsan kod dışarı çıkmaz. Bulut modeli seçersen soruların ve kod parçaları o sağlayıcıya gider.

EXE, DLL, .NET, Android (APK) ve Electron uygulamalarını açar. Kodu açıklar; özgün kaynak dosyalarını geri vermez.

## Nasıl başlarım?

1. [Son sürümden](https://github.com/ahmetselmancloud/decompile-studio/releases/latest) `win32-x64.zip` ile biten dosyayı indir ve klasöre çıkar.
2. `Decompile Studio.exe` dosyasını aç. Uygulama imzalı olmadığı için Windows SmartScreen uyarı gösterebilir.
3. Bir model bağla: LM Studio, Ollama, bir API anahtarı ya da Claude Code, Gemini, Codex, OpenCode araçlarından biri. Kod açıklatmak için en az 30B boyutunda bir model öneriyoruz.
4. **Dosya Seç** ile bir program aç ve sorunu yaz.

Denemek için [`examples/secret-note`](examples/secret-note) klasöründeki küçük `secret_note.dll` dosyasını açıp "reveal_note nasıl çalışıyor?" diye sorabilirsin. Kaynak kodu da yanında, cevabı karşılaştırabilirsin.

Dili değiştirmek için: **Ayarlar → Görünüm**.

## Yardım

Tüm özellikler ve teknik ayrıntılar [İngilizce sayfada](README.md). Soru, hata ve önerilerini [Issues](https://github.com/ahmetselmancloud/decompile-studio/issues) bölümüne Türkçe yazabilirsin.

Yalnızca sana ait olan veya inceleme iznin bulunan yazılımları incele. Lisans: [MIT](LICENSE).
