import { wrapUntrustedData } from "../contextGuard.js";
import { isToolBlockedInCleanRoom, CLEAN_ROOM_ALLOWED_TOOLS } from "../rebuildEngine.js";
import { unsupportedTool } from "./unsupported.js";
import * as android from "./android.js";
import * as il2cpp from "./il2cpp.js";
import * as managed from "./managed.js";
import * as native from "./native.js";
import * as web from "./web.js";

/** Ajan araçlarının tek kaydı: şema, hedef türü, Clean Room izni ve çıktı zarfı burada belirlenir. */
const MODULES = [
  { module: il2cpp, targets: null, available: (target) => Boolean(target.il2cppIndex?.ok) },
  { module: android, targets: ["android"] },
  { module: web, targets: ["electron"] },
  { module: managed, targets: ["managed"] },
  { module: native, targets: ["native"] },
];

export const TOOLS = MODULES.flatMap(({ module, targets, available = () => true }) =>
  Object.entries(module.handlers).map(([name, handler]) => ({
    name,
    targets,
    available,
    schema: (target) => module.definitions(target).find((d) => d.function.name === name) ?? null,
    cleanRoom: CLEAN_ROOM_ALLOWED_TOOLS.has(name),
    // Hedeften okunan her şey veridir; talimat sayılmasın diye <untrusted_data> zarfına girer.
    untrustedOutput: true,
    handler,
  })),
);

const serves = (entry, target) => (entry.targets === null || entry.targets.includes(target.kind)) && entry.available(target);

/** Modele sunulan şemalar; Clean Room'da yasak araçlar listeye hiç girmez. */
export function getToolsForTarget(target, analysisMode = "deep") {
  if (!target) return [];
  const { module } = MODULES.find((m) => m.targets?.includes(target.kind)) ?? MODULES.at(-1);
  return module.definitions(target).filter((d) => !isToolBlockedInCleanRoom(d.function.name, analysisMode));
}

export const wrapToolOutput = (toolName, output) =>
  TOOLS.some((t) => t.name === toolName && !t.untrustedOutput) ? output : wrapUntrustedData(output, toolName);

export async function executeTool(o, settings, toolName, args, emit = () => {}, signal = null, options = {}) {
  if (isToolBlockedInCleanRoom(toolName, settings?.analysisMode)) {
    throw new Error(
      `Clean Room modu aktif: '${toolName}' (kaynak kod / binary inceleme aracı) engellendi. Yalnızca ekran görüntüleri, gözlem defteri ve web kanıtları kullanılabilir. Deep moda geçmek için üst çubuktaki anahtarı kullanın.`,
    );
  }
  const target = o.targetSession.activeTarget;
  if (!target) throw new Error("Aktif hedef yok.");

  // Ajanın çıkardığı kodlar kullanıcının manuel açtıklarıyla karışmasın diye
  // doğrudan "Kod Sepeti"ne eklenir. Arayüzden yapılan incelemeler varsayılan
  // olarak "Çıkarılanlar" listesinde kalır.
  const recordArtifact = (payload) => {
    const withOrigin = options?.basket
      ? { ...payload, meta: { ...(payload.meta || {}), origin: "agent" } }
      : payload;
    const entry = o.codeStore.addArtifact(withOrigin);
    if (entry && options?.basket) {
      o.codeStore.addToBasket(entry.id);
    }
    return entry;
  };

  const tool = TOOLS.find((t) => t.name === toolName && serves(t, target));
  if (!tool) throw unsupportedTool(toolName);
  return await tool.handler({ o, settings, target, args, emit, signal, recordArtifact });
}
