// Decompile Studio — arka plan iş kuyruğu.
//
// Ghidra, OCR, web çekme gibi uzun işler arayüzü kilitlemeden burada çalışır.
// Her iş ilerleme, süre, hata ve iptal bilgisi taşır; iptal edilen işin sonucu
// asla kaydedilmez. Olaylar mevcut aktivite zaman çizelgesine aktarılabilir.

function nowMs() {
  return Date.now();
}

let jobCounter = 0;

function nextJobId() {
  jobCounter += 1;
  return `job_${Date.now()}_${jobCounter}`;
}

function clampProgress(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function snapshot(job) {
  return {
    id: job.id,
    type: job.type,
    label: job.label,
    status: job.status,
    progress: job.progress,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    durationMs: job.durationMs,
    error: job.error,
    meta: job.meta,
  };
}

export class JobQueue {
  constructor({ concurrency = 2, onEvent = null } = {}) {
    this.concurrency = Math.max(1, Number(concurrency) || 1);
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    this.jobs = new Map(); // id -> { job, run, controller, result }
    this.queue = [];
    this.running = 0;
    this._idleWaiters = [];
  }

  _emit(type, job) {
    if (!this.onEvent) return;
    try {
      this.onEvent({ type, job: snapshot(job) });
    } catch {
      // Olay dinleyicisi hata verirse iş akışı durmaz.
    }
  }

  _resolveIdleIfNeeded() {
    if (this.running > 0 || this.queue.length > 0) return;
    const waiters = this._idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  add({ type = "generic", label = "", run, meta = {} } = {}) {
    if (typeof run !== "function") {
      throw new Error("İş için çalıştırılabilir bir fonksiyon gerekli.");
    }
    const job = {
      id: nextJobId(),
      type,
      label: String(label || type || "İş"),
      status: "queued",
      progress: 0,
      createdAt: new Date(nowMs()).toISOString(),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      error: null,
      meta: meta || {},
    };
    this.jobs.set(job.id, { job, run, controller: null, result: undefined });
    this.queue.push(job.id);
    this._emit("job_added", job);
    this._pump();
    return job.id;
  }

  getJob(id) {
    const entry = this.jobs.get(id);
    return entry ? snapshot(entry.job) : null;
  }

  getResult(id) {
    const entry = this.jobs.get(id);
    if (!entry || entry.job.status !== "ok") return undefined;
    return entry.result;
  }

  list({ status = null } = {}) {
    const all = [...this.jobs.values()].map((entry) => snapshot(entry.job));
    return status ? all.filter((job) => job.status === status) : all;
  }

  stats() {
    const jobs = this.list();
    return {
      total: jobs.length,
      queued: jobs.filter((j) => j.status === "queued").length,
      running: jobs.filter((j) => j.status === "running").length,
      ok: jobs.filter((j) => j.status === "ok").length,
      fail: jobs.filter((j) => j.status === "fail").length,
      canceled: jobs.filter((j) => j.status === "canceled").length,
    };
  }

  cancel(id) {
    const entry = this.jobs.get(id);
    if (!entry) return false;
    const job = entry.job;
    if (job.status !== "queued" && job.status !== "running") return false;

    const wasRunning = job.status === "running";
    if (!wasRunning) {
      this.queue = this.queue.filter((queuedId) => queuedId !== id);
    } else {
      try {
        entry.controller?.abort();
      } catch {
        // ignore
      }
    }

    job.status = "canceled";
    job.error = null;
    job.finishedAt = new Date(nowMs()).toISOString();
    job.durationMs = job.startedAt ? nowMs() - Date.parse(job.startedAt) : 0;
    entry.result = undefined;
    this._emit("job_canceled", job);
    this._resolveIdleIfNeeded();
    return true;
  }

  cancelAll() {
    for (const id of [...this.jobs.keys()]) this.cancel(id);
  }

  whenIdle() {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this._idleWaiters.push(resolve));
  }

  _pump() {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const id = this.queue.shift();
      const entry = this.jobs.get(id);
      if (!entry || entry.job.status !== "queued") continue;
      this._start(entry);
    }
    this._resolveIdleIfNeeded();
  }

  _start(entry) {
    const job = entry.job;
    const controller = new AbortController();
    entry.controller = controller;
    job.status = "running";
    job.startedAt = new Date(nowMs()).toISOString();
    this.running += 1;
    this._emit("job_start", job);

    const progress = (value) => {
      if (job.status !== "running") return;
      const next = clampProgress(value);
      if (next == null) return;
      job.progress = next;
      this._emit("job_progress", job);
    };

    let work;
    try {
      work = Promise.resolve(
        entry.run({ signal: controller.signal, progress, job: snapshot(job) }),
      );
    } catch (err) {
      work = Promise.reject(err);
    }

    work
      .then((result) => {
        if (job.status === "canceled") return;
        entry.result = result;
        job.status = "ok";
        job.progress = 100;
        job.finishedAt = new Date(nowMs()).toISOString();
        job.durationMs = nowMs() - Date.parse(job.startedAt);
        this._emit("job_done", job);
      })
      .catch((err) => {
        if (job.status === "canceled" || controller.signal.aborted) {
          entry.result = undefined;
          return;
        }
        job.status = "fail";
        job.error = err?.message || String(err);
        job.finishedAt = new Date(nowMs()).toISOString();
        job.durationMs = nowMs() - Date.parse(job.startedAt);
        this._emit("job_failed", job);
      })
      .finally(() => {
        this.running = Math.max(0, this.running - 1);
        this._pump();
      });
  }
}

export { snapshot as snapshotJob };
