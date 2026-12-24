// Decompile Studio — kalıcı Ghidra süreci: hedef başına en fazla bir JVM, satır başına bir JSON.
// Süreç `rea-core.exe guard --stdin` altında çalışır; koruyucu ölünce tüm ağaç kapanır.

import { spawnGuardedProcess } from "./workerGuard.js";

export const IDLE_SHUTDOWN_MS = 10 * 60_000;
const PREFIX = "@@REA ";
const LOG_TAIL = 4000;

const servers = new Map();

class GhidraServer {
  busy = false;
  log = "";
  #stdin = null;
  #abort = new AbortController();
  #nextId = 1;
  #onMessage = () => {};
  #idle;
  #isReady;

  constructor(command, args, options) {
    let pending = "";
    const decoder = new TextDecoder();
    this.ready = new Promise((resolve) => (this.#isReady = resolve));
    this.exited = spawnGuardedProcess(command, args, {
      ...options,
      timeoutMs: 0,
      signal: this.#abort.signal,
      onStdin: (stream) => (this.#stdin = stream),
      onStdout: (chunk) => {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
        pending = lines.pop();
        for (const line of lines) this.#line(line);
      },
    });
  }

  #line(line) {
    if (!line.startsWith(PREFIX)) {
      this.log = `${this.log}${line}\n`.slice(-LOG_TAIL);
      return;
    }
    const message = JSON.parse(line.slice(PREFIX.length));
    if (message.ready) this.#isReady();
    else this.#onMessage(message);
  }

  /** `items` zaman aşımında veya iptalde de o ana kadar biten fonksiyonları içerir. */
  async request({ rvas, force = false, timeoutMs, signal = null }) {
    clearTimeout(this.#idle);
    this.busy = true;
    const id = this.#nextId++;
    const items = new Map();
    let timer;
    let onAbort;
    const outcome = await Promise.race([
      new Promise((resolve) => (timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs))),
      new Promise((resolve) => {
        onAbort = () => resolve({ aborted: true });
        if (signal?.aborted) onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
      this.exited.then((exit) => ({ exit })),
      this.ready.then(
        () =>
          new Promise((resolve) => {
            this.#onMessage = (message) => {
              if (message.id !== id) return;
              if (message.done) resolve({});
              else items.set(message.rva, message);
            };
            this.#stdin.write(`${JSON.stringify({ id, rvas, force })}\n`);
          }),
      ),
    ]);
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    this.busy = false;
    // Takılan JVM kurtarılmaz: öldürülür, sonraki istek temiz bir süreç başlatır.
    if (outcome.timedOut || outcome.aborted) await this.kill();
    else if (!outcome.exit) this.#idle = setTimeout(() => this.kill(), IDLE_SHUTDOWN_MS).unref();
    return { items, ...outcome };
  }

  /** Girdiyi kapatır; betik biter ve içe aktarma modunda Ghidra projeyi kaydeder. */
  async finish() {
    clearTimeout(this.#idle);
    this.#stdin?.end();
    return await this.exited;
  }

  async kill() {
    clearTimeout(this.#idle);
    this.#abort.abort();
    return await this.exited;
  }
}

/** Var olan süreci döndürür veya yenisini başlatır. Boştaki diğer hedeflerin JVM'i belleği bırakır. */
export function getGhidraServer(key, launch) {
  const live = servers.get(key);
  if (live) return live;
  for (const other of servers.values()) if (!other.busy) other.kill();
  const { command, args, options } = launch();
  const server = new GhidraServer(command, args, options);
  servers.set(key, server);
  server.exited.then(() => {
    if (servers.get(key) === server) servers.delete(key);
  });
  return server;
}

export async function closeGhidraServers() {
  await Promise.all([...servers.values()].map((server) => server.kill()));
}
