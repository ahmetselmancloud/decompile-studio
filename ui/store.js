// Arayüzün tek durum nesnesi. Abonesi olan alanlar setState ile değişir; diğerleri
// henüz renderer.js içinde doğrudan yazılır.
export const state = {
  settings: null,
  models: [],
  activeTarget: null,
  adbPackages: [],
  chatHistory: [],
  isGenerating: false,
  codeItems: [],
  basketIds: [],
  activeCodeTab: "extracted",
  selectedCodeId: null,
  evidenceItems: [],
  claims: [],
  observationSchema: [],
  observationRows: [],
  questions: [],
  conflicts: [],
  taskMode: true,
  codeListLimit: 100,
  threads: [],
  activeThreadId: null,
  lastActivitySummary: "",
  currentAddress: null, // RVA; tüm adres görünümlerinin tek kaynağı
  currentInfo: null, // adresin fonksiyonu: ad, notlar, öneriler
  viewerItem: null, // doluysa ekranda adresin kodu değil, bu kayıt var
  appVersion: "",
  modelLabel: "Yerel Model",
  modelShortLabel: "Yerel Model",
};

const subscribers = new Map();

/** `key` alanı setState ile her yazıldığında `fn` çağrılır. */
export function subscribe(key, fn) {
  if (!subscribers.has(key)) subscribers.set(key, new Set());
  subscribers.get(key).add(fn);
}

/** Alanları birlikte yazar; birden çok alana abone olan işlev bir kez çağrılır. */
export function setState(patch) {
  Object.assign(state, patch);
  for (const fn of new Set(Object.keys(patch).flatMap((key) => [...(subscribers.get(key) || [])]))) fn();
}

const list = (value) => (Array.isArray(value) ? value : []);

export function applyEvidenceState(next) {
  if (next) setState({ evidenceItems: list(next.evidence), claims: list(next.claims), conflicts: list(next.conflicts) });
}

export function applyObservationState(next) {
  if (next) setState({ observationSchema: list(next.schema), observationRows: list(next.rows) });
}

export function applyQuestionState(next) {
  if (next) setState({ questions: list(next.questions) });
}
