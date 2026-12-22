'use strict';
// Block 9 B (seed sensitivity, user decision 2026-12-21): one extra start of the global optimizer's multi-start search
// (globalOptimizer.optimizeGlobalForMap, MULTI_START), run in a CHILD PROCESS:
//   node multiStartWorker.js <inFile> <outFile>
// inFile = v8.serialize({ mapId, port, constraints }); the result (or the error) is written with v8.serialize to <outFile>.tmp and
// renamed to <outFile> when complete, so the parent -- blocked synchronously -- only ever reads a whole file.
// (Worker threads in the parent's process were tried first: two starts in one process ran 144 s on big 4-5 against 68~71 s for the
// same two searches in two processes -- the in-process sharing of the kernel / runtime slowed both; processes do not.)
const fs = require('fs');
const v8 = require('v8');

const [inFile, outFile] = process.argv.slice(2);
let msg;
try {
  const { mapId, port, constraints } = v8.deserialize(fs.readFileSync(inFile));
  const GO = require('./globalOptimizer');
  msg = { ok: true, res: GO.optimizeGlobalForMap(mapId, port, constraints) };
} catch (e) {
  msg = { ok: false, error: String((e && e.stack) || e), message: e && e.message, statusCode: e && e.statusCode, code: e && e.code };
}
let buf;
try { buf = v8.serialize(msg); } catch (e) { buf = v8.serialize({ ok: false, error: `multiStartWorker: result not serialisable: ${String((e && e.message) || e)}` }); }
fs.writeFileSync(`${outFile}.tmp`, buf);
fs.renameSync(`${outFile}.tmp`, outFile);
