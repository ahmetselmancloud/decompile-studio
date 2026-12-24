// Decompile Studio — kontrol akışı ile hedef verisini ayıran araç politikası (CaMeL yaklaşımı).
// Tur içinde güvenilmeyen veri okunduktan sonra salt-okuma listesinde olmayan her araç
// (yazma, ağ, süreç, ADB ve bilinmeyen adlar) kullanıcının açık onayını ister.

export const READ_ONLY_TOOLS = new Set([
  "decompile_function",
  "decompile_il2cpp_method",
  "decompile_method",
  "decompile_native_so",
  "decompile_type",
  "get_xrefs",
  "hybrid_search",
  "inspect_class",
  "inspect_il2cpp_type",
  "inspect_module_facts",
  "inspect_mono_types",
  "inspect_types",
  "list_apk_assets",
  "list_claims",
  "read_apk_asset",
  "read_manifest",
  "read_source_file",
  "search_apk_strings",
  "search_classes",
  "search_evidence",
  "search_code",
  "search_files",
  "search_flutter_packages",
  "search_flutter_tokens",
  "search_functions",
  "propose_name", // yalnızca öneri yazar; ad, kullanıcı onaylayınca geçerli olur
  "search_il2cpp_strings",
  "search_jni_links",
  "search_il2cpp_types",
  "search_mono_strings",
  "search_mono_types",
  "search_rn_bundle",
  "search_strings",
  "search_types",
  "search_user_strings",
  "trace_feature",
  "trace_references",
]);
// Yerel deftere yazar ve yalnızca kendi kaydını geri döndürür.
const LOCAL_WRITE_TOOLS = new Set(["add_evidence", "add_claim"]);

export class TurnToolGuard {
  #tainted;
  #approve;
  #approvedForTurn = new Set();

  /** `approve({ toolName, args, canRemember })` → { approved, remember }. Yoksa her istek reddedilir. */
  constructor({ tainted = false, approve = null } = {}) {
    this.#tainted = tainted;
    this.#approve = approve;
  }

  /** Araç çalıştırılmadan önce çağrılır; izin yoksa fırlatır. */
  async authorize(toolName, args) {
    if (!this.#tainted || READ_ONLY_TOOLS.has(toolName) || this.#approvedForTurn.has(toolName)) return;
    // Ağ aracının adresi veri sızdırabilir; bu yüzden tur boyu izin yalnızca yerel deftere verilir.
    const canRemember = LOCAL_WRITE_TOOLS.has(toolName);
    const answer = this.#approve ? await this.#approve({ toolName, args, canRemember }) : null;
    if (answer?.approved !== true) {
      throw new Error(
        `'${toolName}' çalıştırılmadı: bu turda hedef verisi okundu ve kullanıcı onayı yok. Aracı yeniden çağırma.`,
      );
    }
    if (answer.remember === true && canRemember) this.#approvedForTurn.add(toolName);
  }

  /** Çalışan aracın çıktısı modele verildiğinde çağrılır. */
  noteOutput(toolName) {
    if (!LOCAL_WRITE_TOOLS.has(toolName)) this.#tainted = true;
  }
}
