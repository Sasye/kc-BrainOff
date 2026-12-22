'use strict';

const { parentPort, workerData } = require('worker_threads');
const { runMonteCarlo } = require('./sim/sortie');
const { loadPort } = require('./data/portLoader');
const { MAPS, ENEMIES } = require('./data/maps');
const { optimizeForMap } = require('./optimizer/optimizer');
const { optimizeGlobalForMap } = require('./optimizer/globalOptimizer');
const { setActiveCompTable } = require('./data/empiricalComps');
const { runPvp } = require('./sim/pvp'); // Wave 28 (C5b)
const KS = require('./sim/kernelSim');

(async () => {
try {
  const job = workerData || {};
  // Wave 20: the server main thread resolves the empirical comp table (live incremental / seed / compAsOf) once per request
  // and hands it over, so this worker never rescans the poi logs and keeps using the version it started with even if the
  // main thread swaps in a newer table meanwhile. Without it (e.g. a direct worker run) getCompTable() resolves lazily.
  if (job.compTable) setActiveCompTable(job.compTable);
  if (job.type === 'gpu_probe') {
    const t0 = Date.now();
    const probe = await KS.probeEngineAsync();
    parentPort.postMessage({ ok: true, elapsedMs: Date.now() - t0, probe });
  } else if (job.type === 'sim') {
    const mapDef = MAPS[job.mapId];
    if (!mapDef) throw new Error(`Unknown map: ${String(job.mapId)}`);
    const t0 = Date.now();
    const result = runMonteCarlo(job.ships, mapDef, ENEMIES, job.simOpts || {}); // (Block 9 B: on the native kernel)
    parentPort.postMessage({ ok: true, elapsedMs: Date.now() - t0, result, engineInfo: KS.activeEngineInfo() });
  } else if (job.type === 'pvp') {
    const t0 = Date.now();
    const result = runPvp(job.allyDefs, job.enemyDefs, job.pvpOpts || {}); // (Block 9 B: on the native kernel)
    parentPort.postMessage({ ok: true, elapsedMs: Date.now() - t0, result, engineInfo: KS.activeEngineInfo() });
  } else if (job.type === 'optimize') {
    const tJobStart = Date.now();
    const port = loadPort();
    const opts = { ...(job.commonOpts || {}) };
    if (job._deadlineEpochMs != null) {
      // Absolute wall deadline computed AFTER queue wait & worker boot; loadPort() time is automatically deducted!
      const dl = Number(job._deadlineEpochMs);
      opts.deadlineMs = opts.deadlineMs != null ? Math.min(Number(opts.deadlineMs), dl) : dl;
    }
    if (job.mode === 'global') {
      const gRes = optimizeGlobalForMap(job.mapId, port, opts);
      parentPort.postMessage({ ok: true, elapsedMs: Date.now() - tJobStart, gRes, engineInfo: KS.activeEngineInfo() });
    } else {
      // Wave 36: a deadline that leaves < 4 s shrinks the final re-check to 400 trials; the cut is recorded
      // (stats.finalTrialsReduced + a warning on every entry), never silent. No cut -> options / results unchanged.
      let finalTrialsReduced = null;
      if (opts.deadlineMs != null) {
        const rem = opts.deadlineMs - Date.now();
        if (rem < 4000) {
          const from = opts.finalTrials || 2000;
          opts.finalTrials = Math.min(from, 400);
          if (opts.finalTrials < from) {
            finalTrialsReduced = {
              from,
              to: opts.finalTrials,
              remainingMs: Math.max(0, Math.round(rem)),
              notice: `排队后剩余时间不足（约 ${(Math.max(0, rem) / 1000).toFixed(1)} 秒），最终复验场次由 ${from} 压缩到 ${opts.finalTrials}，TOP 方案间排序差异不可靠；请在机器空闲时重试。`,
            };
          }
        }
      }
      const top = optimizeForMap(job.mapId, port, opts);
      // top.stats is a non-enumerable array property (lost by structured clone) -> forward it explicitly (Wave 19 P3)
      let topStats = null;
      try { topStats = top && top.stats ? JSON.parse(JSON.stringify(top.stats)) : null; } catch (_) { topStats = null; }
      if (finalTrialsReduced) {
        topStats = { ...(topStats || {}), finalTrialsReduced };
        if (Array.isArray(top)) for (const t of top) if (t && Array.isArray(t.warnings)) t.warnings.push(finalTrialsReduced.notice);
      }
      parentPort.postMessage({ ok: true, elapsedMs: Date.now() - tJobStart, top, topStats, engineInfo: KS.activeEngineInfo() });
    }
  } else {
    throw new Error(`Unknown worker job type: ${String(job.type)}`);
  }
} catch (err) {
  // Forward statusCode / code / details so the server can answer e.g. optimizer 422「无可用舰 / 无可行编成」as 4xx JSON
  const msg = { ok: false, error: err && err.message ? err.message : String(err) };
  if (err && Number.isInteger(err.statusCode)) msg.statusCode = err.statusCode;
  if (err && err.code != null) msg.code = String(err.code);
  if (err && err.details !== undefined) {
    try { msg.details = JSON.parse(JSON.stringify(err.details)); } catch (_) { /* non-cloneable details dropped */ }
  }
  parentPort.postMessage(msg);
}
})();
