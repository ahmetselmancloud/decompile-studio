// Decompile Studio — obfuscation / anti-tamper tespiti.
//
// Reklamlar asla sertifika/anti-cheat atlatmaz; yalnızca "bu hedefte sayı
// çıkarma güvenilir değil" uyarısı üretir. Sinyaller: şifreli metadata,
// yoğun karartma, anti-cheat/integrity izleri.

const ANTI_TAMPER_PATTERNS = [
  /anti[-_ ]?cheat/i,
  /integrity[-_ ]?check/i,
  /obfuscat/i,
  /tamper/i,
  /protect(ion)?[-_ ]?check/i,
  /license[-_ ]?verif/i,
  /checksum[-_ ]?verif/i,
];

export function looksObfuscated(name) {
  const clean = String(name || "").trim();
  if (!clean) return false;
  if (/^[A-Za-z_][a-zA-Z0-9_]{0,1}$/.test(clean)) return true; // 1–2 karakterlik adlar
  // Rastgele ünsüz yığılımları: 4+ ardışık sessiz harf.
  if (/[bcdfghjklmnpqrstvwxz]{4,}/i.test(clean)) return true;
  return false;
}

export function detectAntiTamperSignals({ il2cppIndex = null, strings = [], codeSample = "" } = {}) {
  const signals = [];

  if (il2cppIndex?.encrypted) {
    signals.push({
      id: "encrypted_metadata",
      severity: "kritik",
      message: "global-metadata.dat şifreli/korumalı görünüyor; sayı ve sabit çıkarımı güvenilir değil.",
    });
  }

  const types = Array.isArray(il2cppIndex?.types) ? il2cppIndex.types : [];
  if (types.length >= 20) {
    const obfuscated = types.filter((t) => looksObfuscated(t.name || t.fullName || "")).length;
    const ratio = obfuscated / types.length;
    if (ratio >= 0.25) {
      signals.push({
        id: "obfuscated_names",
        severity: "yüksek",
        message: `Tür adlarının ~%${Math.round(ratio * 100)}'i karartılmış; sınıf/metod adlarından sonuç çıkarmak riskli.`,
      });
    }
  }

  const haystacks = [...(Array.isArray(strings) ? strings : []), String(codeSample || "")];
  const joined = haystacks.join("\n");
  for (const pattern of ANTI_TAMPER_PATTERNS) {
    if (pattern.test(joined)) {
      signals.push({
        id: "integrity_trace",
        severity: "orta",
        message: "Anti-tamper/integrity izi bulundu; değişiklik tespit mantığı varsa bellek kurcalama riskli.",
        detail: String(pattern),
      });
      break;
    }
  }

  return { signals, reliable: signals.length === 0 };
}
