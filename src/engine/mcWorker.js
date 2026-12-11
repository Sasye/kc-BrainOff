'use strict';
// Monte Carlo worker for src/engine/mcPool.js: synchronous request/response over a dedicated MessagePort, with a
// SharedArrayBuffer doorbell so the (synchronous) optimizer thread can block in Atomics.wait instead of awaiting.
// Results are bit-identical to an in-thread runMonteCarlo with the same options: every trial seeds its own RNG streams
// (rng.js createTrialRngs) and the remaining module caches (AACI, comp-weight memo) are content-keyed and pure.
const { workerData } = require('worker_threads');
const sortie = require('./sortie');
const { MAPS, ENEMIES } = require('../data/maps');

const { port, sab } = workerData;
delete process.env.KC_COMP_MODEL; // worker env is a private copy; the main thread already resolved (and warned about) it
const ctr = new Int32Array(sab);
// JIT warm-up before the first job (cold workers made the first batches 3-5x slower, which inflated the optimizer's
// per-sortie time estimate and over-shrank short wall-clock budgets). Abyssal defs stand in for a mixed fleet (CV/BB/CL/DD:
// air, shelling, torpedo, night paths); no empirical data, all module caches are content-keyed, so results are unaffected.
try {
  const pick = (stype, n) => Object.keys(ENEMIES).filter((k) => ENEMIES[k].stype === stype && !ENEMIES[k].isInstallation).slice(0, n).map((k) => ({ ...ENEMIES[k] }));
  const fleet = [...pick(11, 1), ...pick(9, 1), ...pick(3, 1), ...pick(2, 3)];
  for (const m of ['1-1', '2-2', '3-1', '1-5']) if (MAPS[m] && fleet.length) sortie.runMonteCarlo(fleet, MAPS[m], ENEMIES, { trials: 40, hqLevel: 65, seed: 1, useEmpirical: false, nightOnBoss: true, fullHpStart: true });
} catch (_) { /* warm-up is best effort */ }
let ctxTbl;     // per-run empirical comp table (identity sentinel restored), set by a 'ctx' message
let ctxModel;   // per-run resolved comp model (re-resolved here: the resolved-model WeakMap does not cross threads)

port.on('message', (job) => {
  if (job && job.type === 'exit') { port.close(); return; } // graceful pool close: empty event loop -> thread exits (code 0)
  let msg;
  try {
    if (job.type === 'ctx') {
      ctxTbl = job.compTbl && job.compTbl.noCompTable === true ? sortie.NO_COMP_TABLE : (job.compTbl || undefined);
      ctxModel = job.compModel ? sortie.resolveCompModel(job.compModel, ctxTbl === sortie.NO_COMP_TABLE ? null : ctxTbl) : undefined;
      msg = { id: job.id, ok: true };
    } else if (job.type === 'bench') {
      // Wave 71b: the frozen speed-calibration kernel (optimizer/speedScale.js), no simulation
      msg = { id: job.id, ok: true, res: require('../optimizer/speedScale').benchKernel(job.iters, job.seed) };
    } else if (job.type === 'route') {
      // Wave 67: a chunk of the Stage 1 pure-route census (same function as the in-thread census -> same numbers)
      const mapDef = MAPS[job.spec && job.spec.mapId];
      if (!mapDef) throw new Error(`unknown map ${job.spec && job.spec.mapId}`);
      msg = { id: job.id, ok: true, res: require('../optimizer/routeCensus').censusChunk(mapDef, job.spec, job.items) };
    } else {
      const mapDef = MAPS[job.mapId];
      if (!mapDef) throw new Error(`unknown map ${job.mapId}`);
      const opts = { ...job.opts };
      if (job.useCtxComp) { opts.empiricalCompWeights = ctxTbl; opts.compModel = ctxModel; }
      msg = { id: job.id, ok: true, res: sortie.runMonteCarlo(job.ships, mapDef, ENEMIES, opts) };
    }
  } catch (e) {
    msg = { id: job.id, ok: false, error: String((e && e.stack) || e) };
  }
  port.postMessage(msg);
  Atomics.add(ctr, 0, 1);
  Atomics.notify(ctr, 0);
});
