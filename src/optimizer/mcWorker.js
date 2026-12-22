'use strict';
// Worker for src/optimizer/mcPool.js: synchronous request/response over a dedicated MessagePort, with a SharedArrayBuffer doorbell
// so the (synchronous) optimizer thread can block in Atomics.wait instead of awaiting.
// Block 9 B: sorties are simulated by the native kernel (kernelSim.js) in the calling thread; the pool runs the optimizer's Stage 1
// pure-route census ('route'), auto-equip runs ('equip', Wave 125) and the speed calibration ('bench'). 'ctx' is still accepted
// (and ignored) for callers that set a comp-table context.
const { workerData } = require('worker_threads');
const { MAPS } = require('../data/maps');

const { port, sab } = workerData;
delete process.env.KC_COMP_MODEL; // worker env is a private copy; the main thread already resolved (and warned about) it
const ctr = new Int32Array(sab);
let inventory; // (the pool of the running search, 'equipInventory')

port.on('message', (job) => {
  if (job && job.type === 'exit') { port.close(); return; } // graceful pool close: empty event loop -> thread exits (code 0)
  let msg;
  try {
    if (job.type === 'ctx') {
      msg = { id: job.id, ok: true };
    } else if (job.type === 'equipInventory') {
      inventory = job.inventory;
      msg = { id: job.id, ok: true };
    } else if (job.type === 'equip') {
      const map = MAPS[job.mapId];
      if (!map || !inventory) throw new Error('Missing auto-equip context');
      const { autoEquipIds } = require('./optimizer');
      const res = job.requests.map(r => autoEquipIds(r.ships, map, inventory, job.hqLevel, r.profile));
      msg = { id: job.id, ok: true, res };
    } else if (job.type === 'bench') {
      // Wave 71b: the frozen speed-calibration kernel (optimizer/speedScale.js), no simulation
      msg = { id: job.id, ok: true, res: require('./speedScale').benchKernel(job.iters, job.seed) };
    } else if (job.type === 'route') {
      // Wave 67: a chunk of the Stage 1 pure-route census (same function as the in-thread census -> same numbers)
      const mapDef = MAPS[job.spec && job.spec.mapId];
      if (!mapDef) throw new Error(`unknown map ${job.spec && job.spec.mapId}`);
      msg = { id: job.id, ok: true, res: require('./routeCensus').censusChunk(mapDef, job.spec, job.items) };
    } else {
      throw new Error(`mcWorker: unknown job type ${job && job.type} (sorties run on the kernel, kernelSim.js)`);
    }
  } catch (e) {
    msg = { id: job.id, ok: false, error: String((e && e.stack) || e) };
  }
  port.postMessage(msg);
  Atomics.add(ctr, 0, 1);
  Atomics.notify(ctr, 0);
});
