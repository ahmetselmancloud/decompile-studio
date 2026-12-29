// Basit modun cümleleri. DOM'a dokunmaz; ne gösterileceğine burada karar verilir.
const ABILITY = {
  internet: { yes: "İnternete bağlanabiliyor", no: "İnternete bağlandığını görmedik", topic: "İnternet" },
  files: { yes: "Dosya silebiliyor veya taşıyabiliyor", no: "Dosya sildiğini veya taşıdığını görmedik", topic: "Dosyaların" },
  startup: { yes: "Windows ile birlikte başlayabiliyor", no: "Windows ile birlikte başladığını görmedik", topic: "Açılışta çalışma" },
  programs: { yes: "Başka programları çalıştırabiliyor", no: "Başka program çalıştırdığını görmedik", topic: "Başka programlar" },
};

const CLOSED = {
  packed: { title: "Bu program paketlenmiş", text: "Kodunun çoğu, program çalışana kadar açılmıyor. Biz programı çalıştırmadığımız için o kısmı göremiyoruz." },
  dotnet_host: { title: "Bu dosya yalnızca bir başlatıcı", text: "Asıl program bu dosyanın içine .NET ile paketlenmiş. İlk bakış o kısmı henüz okuyamıyor." },
  go: { title: "Bu program Go diliyle yazılmış", text: "Go programları Windows işlevlerini farklı bir yoldan çağırır. İlk bakış o yolu henüz izleyemiyor." },
};

function foundText({ total, evidence }) {
  if (total === 1) return "Kodda bir yerde bulduk";
  return total > evidence.length ? `Kodda en az ${total} yerde bulduk, ${evidence.length} tanesini gösteriyoruz` : `Kodda ${total} ayrı yerde bulduk`;
}

function rowView(row, { companions, startsPrograms }) {
  const words = ABILITY[row.id];
  if (row.verdict === "yes") return { title: words.yes, sub: foundText(row) };
  if (row.verdict === "trace") return { title: `${words.topic}: izi var, emin değiliz`, sub: "Gereken işlevin adı geçiyor ama kullanıldığı yeri bulamadık" };
  if (row.verdict === "unsure") return { title: `${words.topic}: göremedik`, sub: "Okuyabildiğimiz kısımda iz yok" };
  const unseen = companions ? `Yanındaki ${companions} dosyaya bakmadık` : startsPrograms ? "Çalıştırdığı diğer programlara bakmadık" : "Bu dosyanın tamamına bakıldı";
  return { title: words.no, sub: unseen };
}

/** `firstLook` sonucunu ekrandaki başlık, not ve satırlara çevirir. */
export function lookView(look) {
  if (look.state === "scanning") return { title: "Programın içine bakıyoruz", note: "Büyük dosyalarda biraz sürebilir.", box: null, rows: [] };
  if (look.state !== "ready") {
    return { title: "Bu tür programlar için ilk bakış henüz yok", note: "Şimdilik yalnızca Windows için derlenmiş programları okuyabiliyoruz. Uzman modda inceleyebilirsin.", box: null, rows: [] };
  }
  const startsPrograms = look.rows.some((r) => r.id === "programs" && r.verdict === "yes");
  const context = { companions: look.companions.length, startsPrograms };
  const tone = { yes: "found", no: "clear", trace: "unsure", unsure: "unsure" };
  return {
    title: look.closed ? "İçinin büyük kısmı kapalı" : "Bu program neler yapabiliyor?",
    note: look.closed ? "Yalnızca bir bölümünü okuyabildik." : look.rows.some((r) => r.evidence.length) ? "Dosyanın içinde bunlara baktık. Merak ettiğine tıkla." : "Dosyanın içinde bunlara baktık.",
    box: look.closed ? CLOSED[look.closed] : null,
    rows: look.rows.map((row) => ({ id: row.id, tone: tone[row.verdict], canOpen: row.evidence.length > 0, ...rowView(row, context) })),
  };
}

const PLAIN = [
  [/^(?:CreateProcess|ShellExecute|WinExec)/, "Burada başka bir program veya dosya açılıyor."],
  [/^(?:DeleteFile|RemoveDirectory)/, "Burada bir dosya veya klasör siliniyor."],
  [/^(?:MoveFile|ReplaceFile)/, "Burada bir dosya taşınıyor ya da yerine yenisi konuyor."],
  [/^SHFileOperation/, "Burada Windows'un kopyalama, taşıma ve silme işlevi kullanılıyor."],
  [/^CreateService/, "Burada Windows'a bir hizmet ekleniyor. Hizmetler bilgisayar açılınca kendiliğinden çalışabilir."],
  [/CurrentVersion\\Run/i, "Burada Windows'un açılışta çalıştırdığı programların listesine bakılıyor. Program bu listeyi okuyor da olabilir, değiştiriyor da."],
];

/** Kanıt panelindeki tek cümlelik açıklama. */
export function evidenceSentence(evidence) {
  return PLAIN.find(([re]) => re.test(evidence.symbol))?.[1] ?? "Burada internet veya ağ için kullanılan bir işlev çağrılıyor.";
}
