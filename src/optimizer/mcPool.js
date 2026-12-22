'use strict';
// Synchronous worker-thread pool for the optimizer's parallel side jobs (optimizer throughput, 2026-11-30). Block 9 B: sorties
// are simulated by the native kernel in the calling thread (kernelSim.js); the workers (mcWorker.js) run only these jobs:
// - Wave 67: { type: 'route', spec, items } = a chunk of the optimizer's Stage 1 pure-route census
//   (src/optimizer/routeCensus.js censusChunk; spec.mapId names the map: mapDef objects carry route functions and cannot be
//   structured-cloned, so workers look maps up by id).
// - Wave 71b: { type: 'bench', iters, seed } = the optimizer's speed-calibration kernel (speedScale.benchKernel)
// - Wave 125: { type: 'equip', mapId, hqLevel, requests: [{ ships, profile }] } = auto-equip runs (optimizer.autoEquipIds) on the item
//   pool sent before ({ type: 'equipInventory', inventory }); only pool ids come back, in the order of the requests (equipBatch)
// - runBatch(jobs) blocks the caller (Atomics.wait on a SharedArrayBuffer doorbell + receiveMessageOnPort), so the
//   synchronous optimizers need no async refactor; results come back in job order and are bit-identical to in-thread runs.
// - setContext() still sends one 'ctx' message per worker (the workers ignore its payload; tests use it as a round trip).
// - Any worker failure / timeout marks the pool broken and throws; callers fall back to in-thread evaluation, which yields
//   the same numbers, so a broken pool only costs speed.
// - Size: constraints.workers / CLI --workers / env KC_WORKERS; default min(12, cpus - 2). < 2 = no pool (in-thread).
const os = require('os');
const path = require('path');
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const sortie = require('../sim/sortie');

const DEFAULT_MAX_WORKERS = 12; // i9-class desktop: in-process MC scaling flattens past ~12 threads (allocation-bound)
const MAX_WORKERS = 64;
// Wave 125: auto-equip jobs go to the first few workers only, and a worker's young generation stays small. A worker that has loaded the
// optimizer and its data holds 200 ~ 270 MB, and more of them hardly end sooner (480 loadouts of a late-game port: in-thread 5.1 s, 4
// workers 1.6 s, 12 workers 1.3 s); a search with 12 of them peaked at 2.6 GB, with these limits at 1.55 GB, in the same time.
const EQUIP_WORKERS = 4;
const WORKER_LIMITS = { maxYoungGenerationSizeMb: 16 };
// The optimizers are synchronous, so worker 'error' / 'exit' events cannot fire while a batch blocks; a dead worker is
// detected as a stall instead: no reply for STALL_MIN_MS (opts.stallMinMs).
const STALL_MIN_MS = 15000;
// close(): a worker that has not exited KILL_GRACE_MS after the 'exit' message (hung job) is terminated as a last resort
const KILL_GRACE_MS = 60000;

function cpuCount() {
  try { if (typeof os.availableParallelism === 'function') return os.availableParallelism(); } catch (_) { /* fall through */ }
  return (os.cpus() || []).length;
}
function defaultWorkerCount() {
  const env = process.env.KC_WORKERS;
  if (env != null && env !== '' && Number.isFinite(Number(env))) return Math.max(0, Math.min(MAX_WORKERS, Math.floor(Number(env))));
  return Math.max(0, Math.min(DEFAULT_MAX_WORKERS, cpuCount() - 2));
}

class McPool {
  constructor(n, opts = {}) {
    this.stallMinMs = opts.stallMinMs != null ? Number(opts.stallMinMs) : STALL_MIN_MS;
    this.sab = new SharedArrayBuffer(4);
    this.ctr = new Int32Array(this.sab);
    this.workers = [];
    this.broken = false;
    for (let i = 0; i < n; i++) {
      const { port1, port2 } = new MessageChannel();
      const w = new Worker(path.join(__dirname, 'mcWorker.js'), { workerData: { port: port2, sab: this.sab }, transferList: [port2], resourceLimits: WORKER_LIMITS });
      w.unref();
      w.on('error', () => { this.broken = true; });
      w.on('exit', (code) => { if (code !== 0 && !this.closed) this.broken = true; });
      this.workers.push({ w, port: port1, busy: false });
    }
  }

  get size() { return this.workers.length; }

  // (size: only the first `size` workers take jobs)
  _run(jobs, size = this.workers.length) {
    if (this.broken || this.closed) throw new Error('mcPool unavailable');
    try {
      return this._runUnsafe(jobs, size);
    } catch (e) {
      // Any failure (post / clone error, failed job, stall) can leave replies in flight: never reuse the pool afterwards
      this.broken = true;
      throw e;
    }
  }

  _runUnsafe(jobs, size) {
    const out = new Array(jobs.length);
    let next = 0, done = 0;
    const feed = (wi) => {
      if (next >= jobs.length) return;
      const ji = next++;
      this.workers[wi].busy = true;
      this.workers[wi].port.postMessage({ ...jobs[ji], id: ji });
    };
    for (let wi = 0; wi < size; wi++) feed(wi);
    let lastProgress = Date.now();
    while (done < jobs.length) {
      const seen = Atomics.load(this.ctr, 0);
      let got = false;
      for (let wi = 0; wi < this.workers.length; wi++) {
        if (!this.workers[wi].busy) continue;
        const m = receiveMessageOnPort(this.workers[wi].port);
        if (!m) continue;
        got = true;
        const msg = m.message;
        if (!msg.ok) { this.broken = true; throw new Error(`mcPool job failed: ${msg.error}`); }
        out[msg.id] = msg.res;
        done++;
        this.workers[wi].busy = false;
        lastProgress = Date.now();
        feed(wi);
      }
      if (!got && done < jobs.length) {
        if (this.broken) throw new Error('mcPool worker died');
        if (Date.now() - lastProgress > this.stallMinMs) throw new Error('mcPool stalled (worker died or hung)');
        Atomics.wait(this.ctr, 0, seen, 50);
      }
    }
    return out;
  }

  // Per-run context: empirical comp table (NO_COMP_TABLE sentinel is sent as a marker) and the resolved comp model. Block 9 B: the
  // workers no longer simulate and ignore it; no caller in src/ (tests/verify_pool_close.js uses it as a message round trip).
  setContext({ compTbl, compModel }) {
    const tbl = compTbl === sortie.NO_COMP_TABLE ? { noCompTable: true } : (compTbl || null);
    const model = compModel && typeof compModel === 'object' ? { ...compModel } : (compModel || null);
    this._run(this.workers.map(() => ({ type: 'ctx', compTbl: tbl, compModel: model })));
  }

  // Run jobs; returns the job results in job order. Throws (and marks the pool broken) on any failure.
  runBatch(jobs) {
    return this._run(jobs);
  }

  // Wave 125: auto-equip runs for `requests` ({ ships, profile }), see optimizer.autoEquipIds. inventory = the item pool of the search:
  // never changed while it runs, so every worker gets it once (_run hands its first `size` jobs to one worker each). A caller that
  // changed it between two calls (items added or replaced, another ★ or proficiency) has it sent again (geminireview3 §105).
  equipBatch(mapId, hqLevel, inventory, requests) {
    const size = Math.min(this.workers.length, EQUIP_WORKERS);
    const sent = this.inventory; // (per item: the object and its fields that do not follow from the item id)
    if (!sent || sent.length !== inventory.length || !inventory.every((e, i) => { const x = sent[i]; return x.e === e && x.id === e.id && x.lv === e.lv && x.alv === e.alv; })) {
      this._run(this.workers.slice(0, size).map(() => ({ type: 'equipInventory', inventory })), size);
      this.inventory = inventory.map((e) => ({ e, id: e.id, lv: e.lv, alv: e.alv }));
    }
    // (two per job: a carrier fleet takes several times as long as the others)
    const jobs = [];
    for (let i = 0; i < requests.length; i += 2) {
      jobs.push({ type: 'equip', mapId, hqLevel, requests: requests.slice(i, i + 2) });
    }
    return this._run(jobs, size).flat();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const x of this.workers) {
      // No worker.terminate() on a normal close: on Node 24 (win32) terminating a worker that has just exchanged
      // MessagePort messages intermittently segfaults the whole process (exit 139; a V8 isolate-teardown race with
      // concurrent GC, reproducible in plain Node). The worker closes its port on 'exit' and its thread ends on its own
      // (code 0). The message is queued even while the worker is still warming up. terminate() is only a last resort.
      try { x.port.postMessage({ type: 'exit' }); } catch (_) { /* ignore */ }
      const t = setTimeout(() => { try { x.w.terminate(); } catch (_) { /* ignore */ } }, KILL_GRACE_MS);
      if (t.unref) t.unref();
      try { x.w.once('exit', () => clearTimeout(t)); } catch (_) { /* ignore */ }
    }
  }
}

// Create a pool of n workers (n < 2 -> null = in-thread). Never throws: a failing worker start returns null.
function createMcPool(n, opts = {}) {
  const k = Math.min(MAX_WORKERS, Math.floor(Number(n)));
  if (!(k >= 2)) return null;
  try { return new McPool(k, opts); } catch (_) { return null; }
}

module.exports = { createMcPool, defaultWorkerCount, McPool };
