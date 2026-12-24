// Çağrı grafiğinden aşağıdan yukarıya, deterministik fonksiyon kartları (modelsiz).
import { createHash } from 'node:crypto';

const VERSION = 'fncard-v1';
const MAX_DEPTH = 3;

// Sıra önemli: özel kurallar genel olanlardan önce gelir.
const RULES = [
  ['kayıt defteri', /^_?(Reg(Open|Create|Query|Set|Delete|Enum|Close|Get|Load|Save|Unload|Notify|Flush|Connect|Copy|Rename|Restore|Replace)|SHReg|(Nt|Zw)\w*(Key|ValueKey)(Ex)?$)/],
  ['kripto', /^(BCrypt|NCrypt|Crypt|Cert[A-Z]|EVP_|RSA_|AES_|SHA(1|224|256|384|512)(_|$)|MD5(_|$|Init|Update|Final)|HMAC|SSL_CTX_use|RtlGenRandom|SystemFunction036|getrandom$|CC_?(SHA|MD5|Crypt))/],
  ['ağ', /^(WSA|WinHttp|Internet|Http[A-Z]|Ftp[A-Z]|URLDownload|Dns[A-Z_]|SSL_|curl_)|^_?(socket|connect|bind|listen|accept4?|send|sendto|sendmsg|recv|recvfrom|recvmsg|closesocket|shutdown|select|inet_\w+|gethostby\w+|getaddrinfo|freeaddrinfo|[sg]etsockopt|hton[sl]|ntoh[sl]|ioctlsocket)(@\d+)?$/],
  ['eşzamanlama', /(CriticalSection|SRWLock|ConditionVariable|Mutex|Semaphore|Interlocked|WaitFor(Single|Multiple)|^(Create|Open|Set|Reset|Pulse)Event(Ex)?[AW]?$|^pthread_(mutex|cond|rwlock|spin|barrier|join)|^sem_)/],
  ['süreç', /(Process(?!Heap|or)|Thread(?!Locale)|ShellExecute|^WinExec$|^_?(fork|vfork|exec[lv]\w*|system|popen|posix_spawn\w*|waitpid|kill|exit|abort|pthread_create)$|^(LoadLibrary|GetProcAddress|FreeLibrary|dlopen|dlsym))/],
  ['bellek', /^_?(Virtual(Alloc|Free|Protect|Query)|Heap[A-Z]|Global(Alloc|Free|Lock|Unlock|ReAlloc)|Local(Alloc|Free|ReAlloc)|CoTaskMem|(m|c|re)alloc$|free$|mem(cpy|move|set|cmp|chr)(_s)?$|mmap$|munmap$|mprotect$|(Create|Open)FileMapping|(Un)?[Mm]apViewOfFile|RtlMoveMemory|RtlZeroMemory|RtlCopyMemory)|^\?\?[23]@|^_Zn[wa]|^_Zd[la]/],
  ['dosya', /(File|Directory)(?!Time)|^_?(f?open(at|64)?|f?close|f?read|f?write|fseek\w*|ftell\w*|fflush|fgets|fputs|fprintf|fscanf|l?stat(64)?|fstat(64)?|unlink|remove|rename|mkdir|rmdir|opendir|readdir|closedir|lseek(64)?|creat)$|^(Find(First|Next|Close)|GetTempPath)/],
  ['zaman', /^_?(GetTickCount|QueryPerformance|GetSystemTime|GetLocalTime|SystemTimeTo|FileTimeTo|Sleep|sleep$|usleep$|nanosleep$|time(32|64)?$|clock|gettimeofday$|localtime|gmtime|mktime|strftime|difftime|timeGetTime|SetTimer|KillTimer)/],
  ['arayüz', /^(MessageBox|CreateWindow|DialogBox|ShowWindow|DefWindowProc|RegisterClass|(Get|Peek|Dispatch|Translate|Post|Send)Message|BitBlt|TextOut|DrawText|BeginPaint|EndPaint|GetDC$)/],
];
const DLL_HINTS = [
  [/^(ws2_32|wsock32|winhttp|wininet)/i, 'ağ'],
  [/^(bcrypt|ncrypt|crypt32|libcrypto)/i, 'kripto'],
  [/^(user32|gdi32)/i, 'arayüz'],
];

export function categorizeApi(name) {
  const s = String(name ?? '');
  const cut = s.indexOf('::');
  const dll = cut < 0 ? '' : s.slice(0, cut);
  const sym = (cut < 0 ? s : s.slice(cut + 2)).replace(/^__imp_/, '').replace(/@@?[A-Z_]+[\d.]+$/, '');
  return RULES.find(([, re]) => re.test(sym))?.[0] ?? DLL_HINTS.find(([re]) => re.test(dll))?.[1] ?? null;
}

const hex = (v) => '0x' + v.toString(16);

function tarjan(adj) {
  const n = adj.length;
  const num = new Int32Array(n), low = new Int32Array(n), ptr = new Int32Array(n);
  const open = new Uint8Array(n);
  const stack = [], work = [], comps = [];
  let time = 0;
  const visit = (v) => {
    num[v] = low[v] = ++time;
    open[v] = 1;
    stack.push(v);
    work.push(v);
  };
  for (let root = 0; root < n; root++) {
    if (num[root]) continue;
    visit(root);
    while (work.length) {
      const v = work[work.length - 1];
      if (ptr[v] < adj[v].length) {
        const w = adj[v][ptr[v]++];
        if (!num[w]) visit(w);
        else if (open[w]) low[v] = Math.min(low[v], num[w]);
        continue;
      }
      work.pop();
      if (work.length) {
        const p = work[work.length - 1];
        low[p] = Math.min(low[p], low[v]);
      }
      if (low[v] !== num[v]) continue;
      const comp = [];
      let w;
      do {
        w = stack.pop();
        open[w] = 0;
        comp.push(w);
      } while (w !== v);
      comps.push(comp);
    }
  }
  return comps;
}

function inherit(into, from) {
  for (const [cat, d] of from) {
    if (d < MAX_DEPTH && !(into.get(cat) <= d + 1)) into.set(cat, d + 1);
  }
}

function purposeOf(effects, depths, strings) {
  const phrase = (list) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} ve ${list.at(-1)}` : list[0]) + ' işlemi yapar';
  const own = effects.filter((c) => depths.get(c) === 0);
  const far = effects.filter((c) => depths.get(c) > 0);
  const parts = [];
  if (own.length) parts.push(phrase(own));
  if (far.length) parts.push('çağırdığı fonksiyonlar üzerinden ' + phrase(far));
  if (strings.length) parts.push(`“${strings[0]}” metnini kullanır`);
  if (!parts.length) return 'Amacı koddan belirlenemedi.';
  const text = parts.join('; ') + '.';
  return text.startsWith('“') ? text : text[0].toLocaleUpperCase('tr') + text.slice(1);
}

export function buildFunctionCards({ functions, edgesFrom, stringsOf = () => [], cache = new Map() }) {
  const index = new Map();
  functions.forEach((f, i) => index.set(f.rva, i));
  const n = functions.length;
  const adj = new Array(n), apis = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = functions[i];
    const callees = new Set(), imports = new Set();
    if (!f.lib) {
      for (const e of edgesFrom(f.rva) ?? []) {
        if (e.kind === 'string_xref') continue;
        const j = e.kind === 'call_import' ? undefined : index.get(e.dstRva);
        if (j !== undefined) callees.add(j);
        else if (e.name?.includes('::')) imports.add(e.name);
      }
    }
    adj[i] = [...callees];
    apis[i] = [...imports];
  }

  const keys = new Array(n), depths = new Array(n), cards = new Array(n);
  const compOf = new Int32Array(n).fill(-1);
  const ownHash = (i) => functions[i].bodyHash || 'rva:' + functions[i].rva;

  tarjan(adj).forEach((comp, c) => {
    for (const i of comp) compOf[i] = c;
    const external = new Set();
    for (const i of comp) {
      const map = new Map();
      for (const api of apis[i]) {
        const cat = categorizeApi(api);
        if (cat) map.set(cat, 0);
      }
      for (const j of adj[i]) {
        if (compOf[j] === c) continue;
        external.add(keys[j]);
        inherit(map, depths[j]);
      }
      depths[i] = map;
    }
    // Döngü içi aktarım: derinlik sınırı kadar tur yeterlidir.
    if (comp.length > 1) {
      for (let pass = 0; pass < MAX_DEPTH; pass++) {
        for (const i of comp) {
          for (const j of adj[i]) if (j !== i && compOf[j] === c) inherit(depths[i], depths[j]);
        }
      }
    }

    const shared = createHash('sha256').update(JSON.stringify(
      [VERSION, comp.map(ownHash).sort(), [...external].sort()]));
    for (const i of comp) {
      const f = functions[i];
      let hash = shared;
      if (f.lib) hash = createHash('sha256').update(JSON.stringify([VERSION, 'lib', ownHash(i), f.lib]));
      else if (comp.length > 1) hash = shared.copy().update(ownHash(i));
      else hash = shared.copy();
      const key = keys[i] = hash.digest('hex').slice(0, 16);

      const callees = adj[i].slice(0, 12).map((j) => ({ rva: functions[j].rva, name: functions[j].name }));
      const evidenceIds = ['fn:' + hex(f.rva), ...callees.map((x) => `edge:${hex(f.rva)}->${hex(x.rva)}`)];
      const cached = cache.get(key);
      if (cached) {
        cards[i] = { ...cached, rva: f.rva, name: f.name, callees, evidenceIds };
        continue;
      }
      const sideEffects = [...depths[i].keys()].sort();
      const strings = f.lib ? [] : [...(stringsOf(f.rva) ?? [])].slice(0, 5).map((s) => String(s).slice(0, 80));
      const card = {
        rva: f.rva, name: f.name, key,
        purpose: f.lib ? `${f.lib} kütüphanesinin parçası.` : purposeOf(sideEffects, depths[i], strings),
        inputs: null, outputs: null, sideEffects,
        apis: apis[i].slice(0, 12), strings, callees,
        library: f.lib ?? null, evidenceIds,
        cycle: comp.length > 1 || adj[i].includes(i),
      };
      cache.set(key, card);
      cards[i] = card;
    }
  });

  const result = new Map();
  for (let i = 0; i < n; i++) result.set(functions[i].rva, cards[i]);
  return result;
}

export function cardText(card) {
  const list = (label, items) => (items?.length ? `${label}: ${items.join(', ')}` : '');
  return [
    card.name,
    card.purpose,
    list('Etkiler', card.sideEffects),
    list('API', card.apis),
    list('Metinler', card.strings),
    list('Çağırdıkları', card.callees?.map((c) => c.name)),
  ].filter(Boolean).join(' | ').replace(/\s+/g, ' ').slice(0, 600);
}

const CARD_CACHE = new Map();

/** İstenen fonksiyonların kartları; yan etkiler için çağrı grafiği yalnızca miras derinliği kadar açılır. */
export function cardsFor(indexStore, moduleId, rvas, { cache = CARD_CACHE, maxNodes = 1500 } = {}) {
  // shortcut: önbellek yalnızca bellekte ve 20 bin kartta sıfırlanır; tüm modül kartlanacaksa diske taşınmalı.
  if (cache.size > 20_000) cache.clear();
  const edges = new Map();
  let frontier = [...new Set(rvas)];
  for (let depth = 0; depth <= MAX_DEPTH && frontier.length; depth++) {
    const next = [];
    for (const rva of frontier) {
      if (edges.has(rva) || edges.size >= maxNodes) continue;
      const out = indexStore.listEdges(moduleId, rva, { direction: 'from', limit: 200 });
      edges.set(rva, out);
      for (const e of out) if (e.kind === 'call_direct' || e.kind === 'tail_call') next.push(e.dstRva);
    }
    frontier = next;
  }
  const libs = indexStore.getLibMatches(moduleId, [...edges.keys()]);
  const functions = [...edges.keys()].flatMap((rva) => {
    const f = indexStore.getFunction(moduleId, rva);
    return f ? [{ rva, name: f.name, size: f.size, bodyHash: f.bodyHash, lib: libs.get(rva)?.lib ?? null }] : [];
  });
  const cards = buildFunctionCards({
    functions,
    edgesFrom: (rva) => edges.get(rva),
    stringsOf: (rva) => indexStore.getFunctionStrings(moduleId, rva, 5).map((s) => s.value),
    cache,
  });
  return new Map(rvas.filter((rva) => cards.has(rva)).map((rva) => [rva, cards.get(rva)]));
}
