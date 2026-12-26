'use strict';
// GPU cutover (block 9 B): the bridge between the app and the native kernel (kcsim).
//
//   - load():          loads kcsim's compile layer (kcsim/js/compile.js) and native wrapper (kcsim/js/native.js). The compile layer reads the engine
//                      modules of THIS repo with in-memory patches (extra exports); they are loaded into an isolated copy so the
//                      modules the app already holds stay untouched (see isolatedLoadEngine).
//   - compile():       loadouts x map -> parameter blocks (kc.compileBatch).
//   - engineFor():     one native engine per map parameter block (keyed by its hash, small LRU); sync and async variants.
//   - records():       per-trial records [loadout][trial][K_OUT] for trials [trial0, trial0 + n).
//   - trialSource():   decodes one loadout's records into the per-sortie objects runMonteCarlo aggregates (the shape of
//                      simulateOneSortie's result -- the former JS per-sortie simulation, deleted in block 9 B -- as far as the
//                      record carries it; see KNOWN GAPS).
//   - runMonteCarloKernel(): runMonteCarlo with the sorties taken from the kernel.
//
// The kernel lives in <repo>/kcsim (KCSIM_DIR overrides). Without it, or on a machine where the native module cannot load,
// every entry throws a clear error: there is no JS fallback (user decision, 2026-12-20).
//
// Two record modes. Report mode (kcsim 9g, the default of runMonteCarloKernel): the main record + the report record, decoded by
// kc.reportDecoder into the complete simulateOneSortie fields (ordered path with revisits, every battle with its sunk enemy types /
// formation / detection, 洋上補給, sunk refunds, the per-sortie LBAS / support records). Main-record mode (the optimizer's bulk
// evaluations): no report record -- the path is the visited set (map order, end node last), one battle entry per node (its last
// battle, no sunk types / formations / detection), no LBAS / support reports, and sunk refunds are "not counted" (null) under a
// partial start. The optimizer uses report mode for the results it reports (and the land-base planner's first look); the bulk of
// its search runs on the main record, plans with land bases / support fleets included (geminireview3 §100).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO = path.resolve(__dirname, '..', '..');
const KCSIM_DIR = process.env.KCSIM_DIR ? path.resolve(process.env.KCSIM_DIR) : path.join(REPO, 'src', 'kcsim'); // (the kernel: src/kcsim since 2026-12-22)

let KC = null, NATIVE = null, LAYOUT = null, loadError = null;

function kernelError(msg, cause) {
  const e = new Error(`模拟内核不可用：${msg}`);
  e.code = 'KERNEL_UNAVAILABLE';
  if (cause) e.cause = cause;
  return e;
}

// The compile layer loads sortie / combat / support / ... of this repo through its own Module hook (patched copies). If the app has already
// loaded those files, require() would hand the compile layer the unpatched cached copies. So: take this repo's src/ entries out of the
// require cache, let the compile layer load its patched copies, then put the app's entries back (the compile layer keeps its own copies by reference;
// files the app had not loaded yet are dropped from the cache again, so the app later loads them unpatched).
function isolatedLoadEngine(kc) {
  const srcDir = path.join(REPO, 'src') + path.sep;
  const saved = new Map();
  for (const k of Object.keys(require.cache)) if (k.startsWith(srcDir)) { saved.set(k, require.cache[k]); delete require.cache[k]; }
  try {
    kc.loadEngine();
  } finally {
    for (const k of Object.keys(require.cache)) if (k.startsWith(srcDir)) delete require.cache[k];
    for (const [k, m] of saved) require.cache[k] = m;
  }
}

function load() {
  if (KC) return { kc: KC, native: NATIVE };
  if (loadError) throw loadError;
  try {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw kernelError(`只支持 Windows x64（当前 ${process.platform} ${process.arch}）`);
    const jsDir = path.join(KCSIM_DIR, 'js');
    const layer = path.join(jsDir, 'compile.js'); // the compile layer
    if (!fs.existsSync(layer)) throw kernelError(`找不到内核目录 ${KCSIM_DIR}（可用环境变量 KCSIM_DIR 指定）`);
    process.env.KC_SIM_DIR = REPO; // the compile layer reads the engine of this repo (read at its load time)
    const kc = require(layer);
    let native;
    try { native = require(path.join(jsDir, 'native.js')); } catch (e) { throw kernelError(`原生模块加载失败（${e.message}）。需要 64 位 Windows、支持 AVX2 的 CPU`, e); }
    isolatedLoadEngine(kc);
    KC = kc; NATIVE = native; LAYOUT = native.layout();
    // Initialise the GPU drivers now, while the JS heap is small (once per process, ~0.2 s; the first engine open does it anyway, a CPU
    // engine's too). V8 scatters its heap over the low 4 TB of the address space: at some 400 ~ 800 MB of heap no free range is left that
    // is large enough for the NVIDIA driver, cuInit fails with OUT_OF_MEMORY (whatever memory is free) and the engine silently fell back
    // to the CPU (late-game ports, user feedback 2026-12-23).
    try { native.devices(); } catch (_) { /* reported by the engine open */ }
    return { kc: KC, native: NATIVE };
  } catch (e) {
    loadError = e.code === 'KERNEL_UNAVAILABLE' ? e : kernelError(e.message, e);
    throw loadError;
  }
}
function layout() { load(); return LAYOUT; }

// ---- options: runMonteCarlo options -> compile options ----
// Every sortie option goes to the compile layer, which rejects what the kernel cannot do (kc.OPTION_TABLE: unknown keys and
// unsupported values throw). Only keys of the run layer (trials / seed / segments / per-trial collection / the trial source)
// and runMonteCarlo's own internal markers stay here: they do not change the compiled blocks.
const HOST_KEYS = new Set(['trials', 'seed', 'collectTrials', 'nodeStreams', 'segFrom', 'segInit', 'segKeep', 'segStateOnly', 'tpLeft', '_trialSource', '_mainRecord']);
function compileOpts(options) {
  load();
  const o = {};
  for (const [k, v] of Object.entries(options)) if (v !== undefined && !HOST_KEYS.has(k)) o[k] = v;
  if (o.hqLevel == null) o.hqLevel = 65; // runMonteCarlo's default (the compile layer's own default is 100): always passed explicitly
  // (9e review, high) the compile layer runs on its own copy of sortie.js / empiricalComps (isolatedLoadEngine), so a table the app has set
  // (computeWorker's setActiveCompTable, live / seed / asOf resolution) is invisible to it: resolve the table here with the
  // app's copy -- the same call runMonteCarlo makes -- and hand it over (NO_COMP_TABLE included).
  if (o.useEmpirical !== false && o.empiricalCompWeights === undefined) o.empiricalCompWeights = require('./sortie').resolveCompTableForOptions(options);
  // the comp model too (resolved by the app's copy: the compile layer's own copy of sortie.js would read KC_COMP_MODEL again and warn twice)
  if (o.useEmpirical !== false) {
    const S = require('./sortie');
    const tbl = o.empiricalCompWeights === S.NO_COMP_TABLE ? null : o.empiricalCompWeights;
    o.compModel = S.resolveCompModel(S.compModelOptsFrom(options), tbl);
    // (the table and the model are resolved: the options they were resolved from are not passed on)
    delete o.compSmooth; delete o.compAsOf; delete o.compSource;
  }
  return o;
}

// ---- compile: map context (cached by the complete compile options) + loadouts ----
// A map context may only be reused for the very same compile options: options that only shape the loadout blocks (night battle,
// retreat, morale, start state, costs...) leave the map block -- and its hash -- unchanged (9e review). The key is the options
// serialised, with the empirical table / comp model counted by object identity (they are large and shared within a run).
const MAPCTX = new Map(); // key -> { ctx, last }
const MAX_MAPCTX = 2;     // each context holds a ship-block cache of tens of MB (9e review)
const objIds = new WeakMap();
let nextObjId = 1;
const idOf = (x) => { if (!objIds.has(x)) objIds.set(x, nextObjId++); return objIds.get(x); };
// (the map definition object itself counts by identity: a derived mapDef with the same id -- tests, library callers -- is another map)
function optsKey(mapDef, o) {
  return `${mapDef.id}#map${idOf(mapDef)}|` + JSON.stringify(o, (k, v) => ((k === 'empiricalCompWeights' || k === 'compModel' || k === 'compTable') && v && typeof v === 'object' ? `#obj${idOf(v)}` : typeof v === 'number' && !Number.isFinite(v) ? `#${v}` : v)); // (JSON writes Infinity / NaN as null)
}
function mapCtxFor(mapDef, o) {
  const key = optsKey(mapDef, o);
  const hit = MAPCTX.get(key);
  if (hit) { hit.last = Date.now(); return hit; }
  const ctx = KC.compileMap(mapDef, o);
  // (9f) mapCtx.MP is a getter that copies the block on every read: read it once per context
  const ent = { ctx, MP: ctx.MP, last: Date.now() };
  MAPCTX.set(key, ent);
  while (MAPCTX.size > MAX_MAPCTX) {
    let old = null;
    for (const [k, v] of MAPCTX) if (!old || v.last < MAPCTX.get(old).last) old = k;
    MAPCTX.delete(old);
  }
  return ent;
}
// loadouts = [{ ships, formation, nodeFormations, lbas?, support?, routeChoices?, condOverride? }] (loadout fields win over options)
function compile(mapDef, loadouts, options) {
  load();
  const o = compileOpts(options);
  const tc0 = nowMs();
  // the compile layer's own copy of sortie.js does not know the app's resolved comp model object and would resolve it again, reading
  // KC_COMP_MODEL (and warning about an invalid value a second time): the model handed over already carries the env's effect,
  // so the env is hidden while the compile layer runs
  const envModel = process.env.KC_COMP_MODEL;
  if (o.compModel && envModel !== undefined) delete process.env.KC_COMP_MODEL;
  let ctx, MP, l;
  try {
    ({ ctx, MP } = mapCtxFor(mapDef, o));
    l = KC.compileLoadouts(ctx, loadouts);
  } finally {
    if (o.compModel && envModel !== undefined) process.env.KC_COMP_MODEL = envModel;
  }
  PROF.compileMs += nowMs() - tc0; PROF.compiles++; PROF.loadouts += loadouts.length;
  const batch = { FP: l.FP, MP, nLoad: l.nLoad, nodeIds: ctx.nodeIds, meta: l.meta, notes: l.notes, mpHash: ctx.mpHash, report: ctx.report || null };
  // (9d review) a partial start must reach the kernel: never let --current-hp run as a full start silently
  if (options.fullHpStart === false) batch.meta.forEach((m, i) => { if (!m || !m.start) throw new Error(`kernelSim: fullHpStart: false 但配装 ${i} 的编译结果没有出发状态 (meta.start)`); });
  return batch;
}

// ---- engines: one per map parameter block (keyed by its hash) ----
const ENGINES = new Map(); // mpHash -> { eng, last }
const MAX_ENGINES = 4;
const mpKey = (batch) => batch.mpHash || crypto.createHash('sha256').update(Buffer.from(batch.MP.buffer, batch.MP.byteOffset, batch.MP.byteLength)).digest('hex');
function engineOpts(batch) {
  const o = { backend: process.env.KCSIM_BACKEND || 'auto', sampleFP: batch.FP, sampleLoad: Math.min(batch.nLoad, 4), ...qualSetOpt() };
  if (process.env.KCSIM_THREADS) {
    const th = Number(process.env.KCSIM_THREADS);
    if (Number.isInteger(th) && th >= 1 && th <= 256) o.threads = th;
  }
  if (process.env.KCSIM_FALLBACK === '0' || process.env.KCSIM_FALLBACK === 'false') o.fallback = false;
  return o;
}

// ---- the GPU qualification set, built on this machine from the user's own port (user decisions 2026-12-21) ----
// Not shipped: on the first start with a given kernel the CLI / server build it once from the port (fleets 1-4 and the whole roster,
// on the maps kcsim's qualplan.js picks), the CPU computes the expected digests (kcsim qualset.js), and every engine opened afterwards
// qualifies its GPU against it (once per device / driver / kernel; cached by native.js). Without the file the qualification is
// "not possible": a discrete GPU is used on its self-test alone, an integrated one is not used. No regeneration while the kernel
// stays the same (resetQualSet = the manual "delete and build again").
let QUALSET = undefined; // undefined: not looked up yet; null: none usable; string: the file
// KCSIM_QUAL_DIR: another directory for the set (tests); default %LOCALAPPDATA%\kcsim
const qualFile = (QS) => QS.qualSetFile(process.env.KCSIM_QUAL_DIR || undefined);
function qualSetLib() { load(); return { QS: require(path.join(KCSIM_DIR, 'js', 'qualset.js')), QP: require(path.join(KCSIM_DIR, 'js', 'qualplan.js')) }; }
function qualSetOpt() {
  if (!QUALSET) { // (re-looked-up while missing: a server's compute workers may start before the set is built)
    try { const { QS } = qualSetLib(); const f = qualFile(QS); QUALSET = QS.checkQualSet(f).ok ? f : null; } catch (_) { QUALSET = null; }
  }
  return QUALSET ? { qualSet: QUALSET } : {};
}
// the batches of the qualification set from a port (portLoader.loadPort result): fleets 1-4 (empty / 7-ship ones skipped by qualplan),
// the whole roster for the "capability fleets", the port's land bases on the maps qualplan asks for
function qualSetBatches(port) {
  const { QP } = qualSetLib();
  const LB = require('../rules/lbas');
  const byId = port.shipByRosterId instanceof Map ? (id) => port.shipByRosterId.get(id) : (id) => port.shipByRosterId[id];
  const fleets = (port.fleets || []).slice(0, 4).map((f) => (f.shipRosterIds || []).map(byId).filter(Boolean));
  const plan = QP.planQualSet({
    fleets,
    roster: port.ships || [],
    lbas: (mapId) => { try { const md = require('../data/maps').MAPS[mapId]; return md ? LB.lbasOptionsFromPort(port, md).lbas : null; } catch (_) { return null; } },
    hqLevel: (port.admiral && port.admiral.level) || 120,
  });
  return QP.compileQualPlan(plan);
}
// Built automatically (CLI / server start) only from the user's own port: not when KC_SNAPSHOT_PATH points the app at another
// snapshot (the tests' fixture), nor with KCSIM_QUAL_BUILD=0.
function autoQualSetAllowed() { return !process.env.KC_SNAPSHOT_PATH && process.env.KCSIM_QUAL_BUILD !== '0'; }
// -> { status: 'ok' (already there) | 'built' | 'none' (nothing compilable) , file, ... }
function ensureQualSet(port) {
  const { QS } = qualSetLib();
  const file = qualFile(QS);
  if (QS.checkQualSet(file).ok) { QUALSET = file; return { status: 'ok', file }; }
  const { batches, skipped } = qualSetBatches(port);
  if (!batches.length) { QUALSET = null; return { status: 'none', file, skipped }; }
  const r = QS.buildQualSet(batches, file);
  QUALSET = QS.checkQualSet(file).ok ? file : null;
  return { status: 'built', file, ms: r.ms, batches: r.batches, loadouts: r.loadouts, sorties: r.sorties, skipped };
}
async function ensureQualSetAsync(port) {
  const { QS } = qualSetLib();
  const file = qualFile(QS);
  if (QS.checkQualSet(file).ok) { QUALSET = file; return { status: 'ok', file }; }
  const { batches, skipped } = qualSetBatches(port);
  if (!batches.length) { QUALSET = null; return { status: 'none', file, skipped }; }
  const r = await QS.buildQualSetAsync(batches, file);
  QUALSET = QS.checkQualSet(file).ok ? file : null;
  return { status: 'built', file, ms: r.ms, batches: r.batches, loadouts: r.loadouts, sorties: r.sorties, skipped };
}
// "delete and build again": removes this kernel's set (the next ensureQualSet builds it from the port as it is now)
function resetQualSet() {
  const { QS } = qualSetLib();
  const file = qualFile(QS);
  QUALSET = undefined;
  if (fs.existsSync(file)) { fs.unlinkSync(file); return { removed: file }; }
  return { removed: null, file };
}
function remember(key, eng) {
  ENGINES.set(key, { eng, last: Date.now() });
  while (ENGINES.size > MAX_ENGINES) {
    let old = null;
    for (const [k, v] of ENGINES) if (!old || v.last < ENGINES.get(old).last) old = k;
    try { ENGINES.get(old).eng.close(); } catch { /* ignore */ }
    ENGINES.delete(old);
  }
  return eng;
}
function engineFor(batch) {
  const { native } = load();
  const key = mpKey(batch);
  const hit = ENGINES.get(key);
  if (hit) { hit.last = Date.now(); return hit.eng; }
  const t0 = nowMs();
  const eng = native.openEngine(batch.MP, engineOpts(batch));
  PROF.openMs += nowMs() - t0; PROF.opens++;
  return remember(key, eng);
}
async function engineForAsync(batch) {
  const { native } = load();
  const key = mpKey(batch);
  const hit = ENGINES.get(key);
  if (hit) { hit.last = Date.now(); return hit.eng; }
  const eng = await native.openEngineAsync(batch.MP, engineOpts(batch));
  if (ENGINES.has(key)) { eng.close(); return ENGINES.get(key).eng; } // opened twice concurrently
  return remember(key, eng);
}
function closeAll() { for (const v of ENGINES.values()) { try { v.eng.close(); } catch { /* ignore */ } } ENGINES.clear(); }
// geminireview3 §101-4: engines still open when the process (or a worker thread) ends on its own or by process.exit() are closed
// first: each device thread gives its CUDA context back while the process is whole, not inside ExitProcess -- with several
// processes on one NVIDIA card the review once saw an exit hang for minutes there. Every entry that simulates is covered (CLI,
// multi-start children, tests, server workers). close() cancels a running call instead of waiting for it (native/backends.h).
process.once('exit', closeAll);

function activeEngineInfo() {
  let latest = null;
  for (const v of ENGINES.values()) {
    if (!latest || v.last > latest.last) latest = v;
  }
  if (!latest || !latest.eng) return null;
  const eng = latest.eng;
  let st = null;
  try { st = typeof eng.stats === 'function' ? eng.stats() : null; } catch (_) { st = null; }
  return {
    backend: eng.backend || null,
    kind: eng.kind || null,
    name: eng.name || null,
    threads: eng.threads || 0,
    selfTestStatus: eng.selfTestStatus || null,
    openMs: eng.openMs != null ? Math.round(eng.openMs) : null,
    qualification: eng.qualification ? {
      status: eng.qualification.status || null,
      cached: !!eng.qualification.cached,
      ms: eng.qualification.ms != null ? Math.round(eng.qualification.ms) : null,
      why: eng.qualification.why || '',
    } : null,
    fallback: eng.fallback !== false,
    fallbackActive: !!(st && st.fallbackActive),
    fallbackCount: st ? Number(st.fallbackCount || 0) : 0,
    slotWaitFallbacks: st ? Number(st.slotWaitFallbacks || 0) : 0,
    lastFallbackReason: (st && st.lastFallbackReason) || '',
  };
}

// Probe the native engine with the current KCSIM_* environment settings using a tiny deterministic 1-1 batch
// (does not require a port snapshot). Opens an engine asynchronously, runs a 64-trial sanity check, then closes it.
async function probeEngineAsync() {
  const { native } = load();
  const { MAPS } = require('../data/maps');
  const { loadShipMaster } = require('../data/portLoader');
  const { buildOpponentDef } = require('./pvp');
  const sm = loadShipMaster();
  const ids = [...sm.s2ById.keys()].filter((id) => id < 1500 && sm.s2ById.get(id).api_stype === 2).sort((a, b) => a - b);
  if (!ids.length) throw new Error('主数据里找不到可用于探针测试的驱逐舰');
  const d = buildOpponentDef({ masterId: ids[0], lv: 99 });
  const ship = { ...d, rosterId: 900000 + ids[0], cond: 49, equips: (d.equips || []).map(() => null), exEquip: null, nakedStats: true };
  ship.hp = ship.maxHp;
  const batch = compile(MAPS['1-1'], [{ ships: [ship], formation: 1 }], { hqLevel: 100, useEmpirical: false });
  const eng = await native.openEngineAsync(batch.MP, engineOpts(batch));
  try {
    const tRun = nowMs();
    eng.runSync(batch.FP, batch.nLoad, 20261218, 64, 0, false);
    const sampleRunMs = Math.round((nowMs() - tRun) * 10) / 10;
    const st = eng.stats ? eng.stats() : {};
    return {
      backend: eng.backend,
      kind: eng.kind,
      name: eng.name,
      threads: eng.threads || 0,
      openMs: Math.round(eng.openMs || 0),
      nativeOpenMs: Math.round(eng.nativeOpenMs || 0),
      sampleRunMs,
      selfTestStatus: eng.selfTestStatus || 'skipped',
      qualification: eng.qualification ? {
        status: eng.qualification.status || null,
        cached: !!eng.qualification.cached,
        ms: eng.qualification.ms != null ? Math.round(eng.qualification.ms) : null,
        why: eng.qualification.why || '',
      } : null,
      cache: eng.cache ? { status: eng.cache.status, loadMs: Math.round(eng.cache.loadMs || 0), buildMs: Math.round(eng.cache.buildMs || 0) } : null,
      cudaLoadMs: eng.cudaLoadMs != null ? Math.round(eng.cudaLoadMs) : null,
      fallback: eng.fallback !== false,
      fallbackActive: !!st.fallbackActive,
      fallbackCount: Number(st.fallbackCount || 0),
      lastFallbackReason: st.lastFallbackReason || '',
      timeoutBaseMs: eng.timeoutBaseMs ?? null,
      timeoutPerSortieUs: eng.timeoutPerSortieUs ?? null,
      tried: (eng.tried || []).map((t) => ({
        backend: t.backend,
        kind: t.kind,
        name: t.name,
        ok: !!t.ok,
        chosen: !!t.chosen,
        reason: t.reason || '',
        selfTest: t.selfTest || 'skipped',
        openMs: Math.round(t.openMs || 0),
        selfTestMs: Math.round(t.selfTestMs || 0),
        qual: t.qual ? { status: t.qual.status, cached: !!t.qual.cached, ms: Math.round(t.qual.ms || 0), why: t.qual.why || '' } : null,
      })),
    };
  } finally {
    try { eng.close(); } catch (_) {}
  }
}

// Timing counters (wall ms in this process): compile, kernel calls (incl. readback), engine opens. KCSIM_PROFILE=1 prints them at exit.
const PROF = { compileMs: 0, compiles: 0, loadouts: 0, runMs: 0, runs: 0, sorties: 0, openMs: 0, opens: 0 };
const nowMs = () => Number(process.hrtime.bigint()) / 1e6;
if (process.env.KCSIM_PROFILE === '1') process.on('exit', () => console.error('[kcsim profile]', JSON.stringify(PROF, (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v))));
// report = true: report mode (kcsim 9g) -- per trial K_OUT + K_REP words, the first K_OUT identical to the full record
function records(batch, seed, nTrials, trial0 = 0, report = false, flagsOnly = false) {
  const eng = engineFor(batch);
  const t0 = nowMs();
  const out = eng.runSync(batch.FP, batch.nLoad, seed >>> 0, nTrials, trial0, report ? 'report' : !flagsOnly);
  PROF.runMs += nowMs() - t0; PROF.runs++; PROF.sorties += nTrials * batch.nLoad;
  return out;
}
async function recordsAsync(batch, seed, nTrials, trial0 = 0, report = false) {
  return (await engineForAsync(batch)).run(batch.FP, batch.nLoad, seed >>> 0, nTrials, trial0, report ? 'report' : true);
}

// ---- record -> per-sortie object ----
const RANKS = ['SS', 'S', 'A', 'B', 'C', 'D', 'E'];
const s16 = (v) => (v << 16) >> 16;

// Static per run: node table, boss flags, special-attack kind names, per-ship repair classification by end HP (memoised).
function decodeContext(batch, li, shipDefs, mapDef, options) {
  const { kc } = load();
  const S = require('./sortie');
  const CB = require('../rules/combat');
  const CM = require('./costModel');
  const nodeIds = batch.nodeIds;
  const isBossNode = nodeIds.map((id) => !!(mapDef.nodes[id] && mapDef.nodes[id].type === 'boss'));
  const spKind = Object.fromEntries(Object.entries(kc.SP_KIND).map(([name, k]) => [k, name]));
  const meta = batch.meta[li] || {};
  // gaugeLeft resolved like runMonteCarlo (1 -> final, >= 2 -> pre; an explicit phase must agree), so the phase used below for
  // resource rewards and the comp pools is the run's
  const glRun = options.gaugeLeft != null && options.gaugeLeft !== '' ? S.resolveGaugeLeft(mapDef, options.gaugeLeft, options.gaugePhase) : null;
  if (glRun) options = { ...options, gaugeLeft: glRun.gaugeLeft, gaugePhase: glRun.gaugePhase };
  else if (options.gaugeLeft != null) { options = { ...options }; delete options.gaugeLeft; }
  // repair / bucket split of one ship at end HP h (same rules as simulateOneSortie, lines "Sunk ships ... bucket cost")
  const legacyRule = options.bucketRule === 'legacy';
  const timeRule = legacyRule ? null : (options._timeRule || CM.resolveTimeRule(options));
  const timeT = legacyRule ? 0 : (options.bucketMinutes != null && options.bucketMinutes !== '' ? Number(options.bucketMinutes) : CM.DEFAULT_BUCKET_MINUTES);
  const curve = !!(timeRule && timeRule.curve);
  const bucketRule = legacyRule && options.bucketMinMinutes > 0 ? { minMinutes: Number(options.bucketMinMinutes), cvChuuha: !!options.bucketCvChuuha } : null;
  const ships = shipDefs.map((d) => CB.cloneShipForSortie(d, false));
  const memo = ships.map(() => new Map());
  function repairOf(i, h) {
    let m = memo[i].get(h);
    if (m) return m;
    const s = { ...ships[i], hp: h };
    m = { sec: 0, unb: 0, bt: 0, bc: 0, bs: 0, nat: 0, natB: 0, nc: 0, ncSec: 0, bSec: 0 };
    const dmg = Math.max(0, s.maxHp - h);
    if (h > 0 && dmg > 0) {
      const sec = S.calcRepairSeconds(s);
      m.sec = sec;
      if (!legacyRule) {
        if (curve ? sec >= timeT * 60 : sec > timeT * 60) {
          m.bSec = sec;
          if (CB.isTaiha(s)) m.bt = 1; else if (CB.isChuuhaOrWorse(s)) m.bc = 1; else m.bs = 1;
        } else {
          m.unb = sec; m.nat = 1;
          if (curve) m.natB = CM.naturalBucketFraction(sec / 60, timeRule);
          if (CB.isChuuhaOrWorse(s)) { m.nc = 1; m.ncSec = sec; }
        }
      } else if (bucketRule) {
        const kind = CM.classifyRepair(s, sec, bucketRule);
        if (kind === 'bucketTaiha') m.bt = 1;
        else if (kind === 'bucketChuuha') m.bc = 1;
        else { m.unb = sec; if (kind === 'naturalChuuha') { m.nc = 1; m.ncSec = sec; } }
      } else if (!CB.isChuuhaOrWorse(s)) m.unb = sec;
    }
    memo[i].set(h, m);
    return m;
  }
  // resource nodes: gain per visit (static per fleet; same function simulateOneSortie uses)
  const gainOf = {};
  for (const id of nodeIds) {
    const g = mapDef.nodes[id];
    if (g && g.type === 'resource') { const y = S.resourceGainOf(mapDef, id, ships, options.gaugePhase || 'pre'); if (y) gainOf[id] = y; }
  }
  const rw = options.resourceWeights || null;
  // Empirical comp notes (which battle nodes drew with local records / fell back / used the gauge-left pool, window levels,
  // effective sample sizes...). They depend on the node and the run's options only, so they are computed once per node with the
  // app's own nodeDrawPool -- the same call simulateOneSortie makes, with the table / model resolved like runMonteCarlo does --
  // and attached per trial for the battle nodes the trial visited (memoised by the visited bitmap).
  const useEmp = options.useEmpirical !== false;
  const hq = options.hqLevel || 65, phase = options.gaugePhase || 'pre';
  let empNode = null;
  if (useEmp) {
    const raw = S.resolveCompTableForOptions(options);
    const tbl = raw === S.NO_COMP_TABLE ? null : raw;
    const runOpts = { ...options, empiricalCompWeights: tbl || S.NO_COMP_TABLE, compModel: S.resolveCompModel(S.compModelOptsFrom(options), tbl) };
    const custom = S.resolveCompTableForOptions(runOpts);
    const model = S.resolveCompModel(S.compModelOptsFrom(runOpts), custom);
    empNode = nodeIds.map((id) => {
      const node = mapDef.nodes[id];
      if (!node || !['battle', 'boss', 'air_raid', 'aerial_battle', 'night_start'].includes(node.type)) return null;
      const d = S.nodeDrawPool(mapDef.id, id, node.comps || [], hq, phase, runOpts, true, custom, model, node);
      const multi = d.filteredPool.length > 1 && !d.glNode;
      return { gl: !!d.glNode, emp: !d.glNode && !!d.usedEmpirical, fb: !d.glNode && !d.usedEmpirical && d.filteredPool.length > 1, level: d.windowLevel,
        multi, effN: d.effN || 0, priorShare: d.priorShare, tau: d.tau != null && d.tau !== model.tau && d.effN > 0 ? d.tau : null, bandExcluded: d.bandExcluded > 0 ? d.bandExcluded : 0 };
    });
  }
  const empMemo = new Map();
  function empFields(v0, v1) {
    if (!empNode) return null;
    const key = v0 + ':' + v1;
    let e = empMemo.get(key);
    if (e) return e;
    e = { empiricalCompNodes: [], fallbackCompNodes: [], empiricalCompLevels: {}, empiricalCompEffN: {}, empiricalCompPriorShare: {} };
    if (options.gaugeLeft != null) e.gaugeLeftCompNodes = [];
    for (let k = 0; k < nodeIds.length; k++) {
      const x = empNode[k];
      if (!x || !((k < 32 ? (v0 >>> k) : (v1 >>> (k - 32))) & 1)) continue;
      const id = nodeIds[k];
      if (x.gl) { if (e.gaugeLeftCompNodes) e.gaugeLeftCompNodes.push(id); }
      else if (x.emp) { e.empiricalCompNodes.push(id); e.empiricalCompLevels[id] = x.level; }
      else if (x.fb) e.fallbackCompNodes.push(id);
      if (x.multi) {
        e.empiricalCompEffN[id] = x.effN;
        if (x.priorShare != null) e.empiricalCompPriorShare[id] = x.priorShare;
        if (x.tau != null) (e.empiricalCompTau || (e.empiricalCompTau = {}))[id] = x.tau;
        if (x.bandExcluded) (e.empiricalCompBandExcluded || (e.empiricalCompBandExcluded = {}))[id] = x.bandExcluded;
      }
    }
    empMemo.set(key, e);
    return e;
  }
  return { empFields, nodeIds, isBossNode, spKind, meta, repairOf, gainOf, rw, legacyRule, curve, tpTab: meta.tpTab || null, tpDelivered: kc.tpDelivered };
}

// Resource nodes of a path: the summed gain and its weighted value (one per trial in sortieOf, one per path in aggregateMain)
function pathGain(X, visited) {
  let gain = { fuel: 0, ammo: 0, steel: 0, bauxite: 0 }, gainV = 0;
  for (const v of visited) {
    const g = X.gainOf[v];
    if (!g) continue;
    gain = { fuel: gain.fuel + (g.fuel || 0), ammo: gain.ammo + (g.ammo || 0), steel: gain.steel + (g.steel || 0), bauxite: gain.bauxite + (g.bauxite || 0) };
  }
  if (gain.fuel || gain.ammo || gain.steel || gain.bauxite) {
    gainV = X.rw ? X.rw.fuel * gain.fuel + X.rw.ammo * gain.ammo + X.rw.steel * gain.steel + X.rw.bauxite * gain.bauxite
      : gain.fuel + gain.ammo + gain.steel + gain.bauxite * 3;
  }
  return { gain, gainV };
}

// Returns t -> sortie object for trial t (records hold trials [trial0, trial0 + n) of loadout li, stride K_OUT).
// report = true: rec holds report-mode records (stride K_OUT + K_REP); the report decoder (kc.reportDecoder) then supplies the
// ordered path, every battle (sunk enemy types, formations, detection), 洋上補給, sunk refunds and the per-sortie LBAS / support
// records -- the exact simulateOneSortie fields (runMonteCarlo's aggregators take them as they are).
function trialSource(rec, batch, li, nTrials, trial0, shipDefs, mapDef, options, report = false) {
  const K = layout().K_OUT;
  const STRIDE = report ? K + layout().K_REP : K;
  const X = decodeContext(batch, li, shipDefs, mapDef, options);
  const dec = report ? KC.reportDecoder(batch.report, batch.meta[li]) : null;
  const base = li * nTrials * STRIDE;
  const nShips = shipDefs.length;
  const maxHp = shipDefs.map((d) => d.maxHp);
  // (seenNodes, runMonteCarlo's loop: { lo, hi } = the nodes whose comp notes it has -- only new ones are decoded; without it, e.g. as
  // a callback of map(), every trial carries the notes of all its nodes)
  function sortieOf(t, seenNodes) {
    const p = base + (t - trial0) * STRIDE;
    const a = rec[p], b = rec[p + 1], c = rec[p + 2];
    const reachedBoss = !!(a & 1);
    const endIdx = (a >>> 12) & 63;
    const endNode = endIdx === 63 ? 'START' : X.nodeIds[endIdx];
    const hp = [b & 255, (b >>> 8) & 255, (b >>> 16) & 255, b >>> 24, c & 255, (c >>> 8) & 255];
    // visited (main record: a bitmap, ordered by the map's node order; report mode replaces it with the real path below)
    const visited = [];
    const v0 = rec[p + 3], v1 = rec[p + 4];
    for (let k = 0; k < X.nodeIds.length; k++) if ((k < 32 ? (v0 >>> k) : (v1 >>> (k - 32))) & 1) visited.push(X.nodeIds[k]);
    // the node the sortie ended at goes last (route keys and "ends at the boss" tests read the last node of the path)
    if (endIdx !== 63) { const e = visited.indexOf(endNode); if (e >= 0 && e !== visited.length - 1) { visited.splice(e, 1); visited.push(endNode); } }
    // battle log (main record): the last battle per node (words 5-8); report mode replaces it with every battle below
    const battleLog = [];
    for (let k = 0; k < X.nodeIds.length; k++) {
      const code = (rec[p + 5 + ((k / 10) | 0)] >>> (3 * (k % 10))) & 7;
      if (code) battleLog.push({ node: X.nodeIds[k], rank: RANKS[code - 1], boss: X.isBossNode[k], sunk: [] });
    }
    const taihaShips = [], sunkShips = [];
    for (let i = 0; i < nShips; i++) {
      if (hp[i] <= 0) sunkShips.push(i); else if (4 * hp[i] <= maxHp[i]) taihaShips.push(i);
    }
    // repair split by end HP
    let repSec = 0, unbSec = 0, bt = 0, bc = 0, bs = 0, nat = 0, natB = 0, nc = 0, ncSec = 0, bSec = 0;
    for (let i = 0; i < nShips; i++) {
      const m = X.repairOf(i, hp[i]);
      repSec += m.sec; unbSec += m.unb; bt += m.bt; bc += m.bc; bs += m.bs; nat += m.nat; natB += m.natB; nc += m.nc; ncSec += m.ncSec; bSec += m.bSec;
    }
    const w14 = rec[p + 14], w17 = rec[p + 17], w18 = rec[p + 18], w19 = rec[p + 19];
    const rankIdx = (a >>> 4) & 7;
    const airState = (w14 >>> 12) & 7;
    const bossResult = reachedBoss ? { rank: RANKS[rankIdx], enemyFlagSunk: !!(a & 8), didNight: !!(a & 128), airState: airState || null } : null;
    // resource nodes visited
    const { gain, gainV } = pathGain(X, visited);
    const kd = w19 & 15;
    const r = {
      visited,
      battleCount: (a >>> 8) & 15,
      reachedBoss,
      offRoute: !!(a & 4),
      retreatedAt: (a & 2) ? endNode : null,
      taihaShips,
      sunkShips,
      bossResult,
      fuelCost: s16(rec[p + 9] & 0xFFFF),
      ammoCost: s16(rec[p + 9] >>> 16),
      repairFuel: rec[p + 10] & 0xFFFF,
      repairSteel: rec[p + 10] >>> 16,
      jetSteel: w18 & 4095,
      repairMinutes: repSec / 60,
      unbucketedRepairMinutes: unbSec / 60,
      bauxCost: (w14 & 4095) * 5,
      resourceCost: (rec[p + 11] | 0) / 64,
      resourceGain: gain,
      resourceGainValue: gainV,
      compositeCost: (rec[p + 12] | 0) / 64,
      bucketsUsed: rec[p + 13] & 15,
      bucketsTaiha: bt, bucketsChuuha: bc, naturalChuuha: nc, naturalChuuhaMinutes: ncSec / 60,
      bucketsShouhai: bs, naturalShips: nat, bucketedMinutes: bSec / 60,
      naturalBuckets: (rec[p + 13] >>> 4) / 1048576,
      damconUsed: (c >>> 27) & 15,
      touchFired: kd ? { kind: X.spKind[kd], node: X.nodeIds[(w19 >>> 4) & 63], atBoss: !!((w19 >>> 10) & 1) } : null,
      kongouTouches: (w19 >>> 11) & 3,
      kongouAtBoss: !!((w19 >>> 13) & 1),
      subSuppliesUsed: (w19 >>> 14) & 15,
      battleLog,
      _kernel: true,
    };
    if (X.tpTab) {
      const landed = !!(w17 & 1);
      r.tpLoad = landed ? X.tpTab[(w17 >>> 1) & 63] : null;
      r.tpDelivered = landed && reachedBoss ? X.tpDelivered(r.tpLoad, rankIdx) : 0;
    }
    if (K > 27) { const q = rec[p + 27]; r._kt = { route: q & 1023, boss: (q >>> 10) & 31 }; } // (9d) metricTargets kills
    let ef;
    if (seenNodes && typeof seenNodes === 'object') {
      const new0 = v0 & ~seenNodes.lo, new1 = v1 & ~seenNodes.hi;
      if (new0 || new1) {
        seenNodes.lo |= v0;
        seenNodes.hi |= v1;
        ef = X.empFields(new0, new1);
      }
    } else ef = X.empFields(v0, v1);
    if (ef) Object.assign(r, ef);
    if (dec) {
      const d = dec(rec, p);
      r.visited = d.visited;
      r.battleLog = d.battleLog;
      if (d.underwayReplenishmentUsed) r.underwayReplenishmentUsed = d.underwayReplenishmentUsed;
      if (d.sunkRefund) r.sunkRefund = d.sunkRefund;
      if (d.lbas) { r.lbas = d.lbas; r.lbasCost = d.lbasCost; }
      if (d.support) { r.support = d.support; r.supportCost = d.supportCost; }
      // resource rewards per visit (9g review: a revisited resource node pays again, like simulateOneSortie)
      let g2 = { fuel: 0, ammo: 0, steel: 0, bauxite: 0 }, any = false;
      for (const v of d.visited) { const g = X.gainOf[v]; if (!g) continue; any = true; g2 = { fuel: g2.fuel + (g.fuel || 0), ammo: g2.ammo + (g.ammo || 0), steel: g2.steel + (g.steel || 0), bauxite: g2.bauxite + (g.bauxite || 0) }; }
      r.resourceGain = g2;
      r.resourceGainValue = !any ? 0 : X.rw ? X.rw.fuel * g2.fuel + X.rw.ammo * g2.ammo + X.rw.steel * g2.steel + X.rw.bauxite * g2.bauxite : g2.fuel + g2.ammo + g2.steel + g2.bauxite * 3;
    }
    return r;
  }
  // Wave 125: the search's main record (35 words: the layout aggregateMain reads) can be summed without sortie objects; reports keep
  // the decoder above. (rec is the whole batch: the reader must not outlive the evaluation, never cache it)
  if (!report && K === 35) {
    sortieOf.aggregateMain = (from, to, state) =>
      aggregateMain(rec, base + (from - trial0) * K, from, to, X, maxHp, state);
  }
  return sortieOf;
}

// Wave 125 (from a user's fork of 1.1.0): runMonteCarlo's loop over the trials from .. to - 1, read straight from the main records
// (kernel.h K_OUT) that start at rec[p] -- sortieOf + the loop there, without an object per sortie. state: the loop's totals (v) and
// collections (o), the per-trial columns (tm), its bucket / time rules, addEmpirical, the target metrics (mt, with the value of each
// rank) and the transport totals (tp) or null. The floating-point sums add the same terms in the same order, so the results are
// identical (tests/verify_wave125_fork.js); node notes, path names and gains are per path.
function aggregateMain(rec, p, from, to, X, maxHp, state) {
  const { v, o, tm, timeRule, splitRepair, addEmpirical, mt, rankValue, tp } = state;
  const { nodeIds, isBossNode, spKind, repairOf } = X;
  const paths = new Map(), nodes = nodeIds.map(id => o.nodeAgg[id]);
  const repairs = maxHp.map(() => []);
  // target metrics: how many of the rank codes (1 = SS .. 7 = E, best first) count at each node; 0 = no target there
  const wins = mt && nodeIds.map((id) => {
    const req = mt.nodes[id] != null ? mt.nodes[id] : (mt.hasReach && mt.reach[id] ? null : mt.any);
    return req == null ? 0 : RANKS.filter((r) => rankValue[r] >= req).length;
  });
  let seen0 = 0, seen1 = 0;
  for (let t = from; t < to; t++, p += 35) {
    const a = rec[p], b = rec[p + 1], c = rec[p + 2];
    const reached = a & 1, rank = (a >>> 4) & 7, end = (a >>> 12) & 63;
    const endNode = end === 63 ? 'START' : nodeIds[end];
    const isS = reached && rank <= 1, isA = reached && rank <= 2;
    const kill = reached && (a & 8), retreat = !reached && (a & 2) && endNode;
    const air = (rec[p + 14] >>> 12) & 7;
    if (reached) {
      v.bossReached++;
      if (isS) {
        v.bossS++;
        if (!(a & 128)) v.bossDayS++; // Boss didNight bit, independent of night nodes en route.
      }
      if (isA) v.bossA++;
      if (rank <= 3) v.bossB++;
      if (kill) v.bossFlagKill++;
      if (air) { v.bossAirBattles++; o.bossAirStates[air]++; }
    } else if (retreat) {
      v.retreats++;
      o.retreatByNode[endNode] = (o.retreatByNode[endNode] || 0) + 1;
    } else if (a & 4) v.offRoutes++;

    const resource = (rec[p + 11] | 0) / 64, cost = (rec[p + 12] | 0) / 64;
    const buckets = rec[p + 13] & 15;
    v.totalResCost += resource;
    v.totalCompositeCost += cost;
    v.sumCompCostSq += cost * cost;
    if (isS) v.sumCompCostS += cost;
    v.totalBuckets += buckets;
    if (tm) {
      tm.bossReach[t] = reached;
      tm.bossS[t] = +isS;
      tm.bossDayS[t] = +(isS && !(a & 128));
      tm.bossA[t] = +isA;
      tm.bossFlagKill[t] = kill ? 1 : 0;
      tm.resourceCost[t] = resource;
      tm.compositeCost[t] = cost;
      tm.buckets[t] = buckets;
      tm.retreat[t] = retreat ? 1 : 0;
    }
    v.totalFuel += s16(rec[p + 9] & 65535);
    v.totalAmmo += s16(rec[p + 9] >>> 16);
    v.totalRepFuel += rec[p + 10] & 65535;
    v.totalRepSteel += rec[p + 10] >>> 16;
    v.totalJetSteel += rec[p + 18] & 4095;
    v.totalBaux += (rec[p + 14] & 4095) * 5;
    v.totalDamcon += (c >>> 27) & 15;

    let sec = 0, unb = 0, ncSec = 0, bSec = 0, sunk = 0;
    for (let i = 0; i < maxHp.length; i++) {
      const hp = ((i < 4 ? b : c) >>> ((i & 3) * 8)) & 255;
      if (!hp) { sunk++; o.sunkByShip[i]++; continue; }
      if (4 * hp <= maxHp[i]) o.taihaByShip[i]++;
      const m = repairs[i][hp] || (repairs[i][hp] = repairOf(i, hp));
      sec += m.sec;
      if (splitRepair) {
        v.totalBucketsTaiha += m.bt;
        v.totalBucketsChuuha += m.bc;
        v.totalNaturalChuuha += m.nc;
        unb += m.unb;
        ncSec += m.ncSec;
        if (timeRule) {
          v.totalBucketsShouhai += m.bs;
          v.totalNaturalShips += m.nat;
          bSec += m.bSec;
        }
      }
    }
    if (sunk) { v.sunkSorties++; v.totalSunkShips += sunk; }
    v.totalRepMin += sec / 60;
    v.totalUnbucketedMin += unb / 60;
    v.totalNaturalChuuhaMin += ncSec / 60;
    if (timeRule) {
      v.totalBucketedMin += bSec / 60;
      v.totalNaturalBuckets += (rec[p + 13] >>> 4) / 1048576;
    }

    const w = rec[p + 19], kind = w & 15, supplies = (w >>> 14) & 15;
    if (kind) {
      const key = spKind[kind], node = nodeIds[(w >>> 4) & 63];
      const tk = o.touchByKind[key] || (o.touchByKind[key] = { sorties: 0, boss: 0, nodes: {} });
      tk.sorties++; v.touchSorties++;
      if (w & 1024) { tk.boss++; v.touchBossSorties++; }
      tk.nodes[node] = (tk.nodes[node] || 0) + 1;
    }
    if (supplies) { v.subSuppliesTotal += supplies; v.subFleetSorties++; }
    const kongou = (w >>> 11) & 3;
    if (kongou) {
      v.kongouUsesTotal += kongou;
      if (w & 8192) { v.kongouBossUses++; v.kongouBossSorties++; }
    }

    // The last rank at each node is stored in 3 bits, 10 ranks per word.
    let nW = 0;
    for (let k = 0; k < nodeIds.length; k += 10) {
      let ranks = rec[p + 5 + k / 10];
      for (let i = k; ranks && i < nodeIds.length; i++, ranks >>>= 3) {
        const code = ranks & 7;
        if (!code) continue;
        const ag = nodes[i] || (nodes[i] = o.nodeAgg[nodeIds[i]] = { n: 0, s: 0, a: 0, boss: isBossNode[i] });
        ag.n++;
        if (code <= 2) ag.s++;
        if (code <= 3) ag.a++;
        if (wins && code <= wins[i]) { nW++; o.nwByNode[nodeIds[i]] = (o.nwByNode[nodeIds[i]] || 0) + 1; }
      }
    }
    const lo = rec[p + 3], hi = rec[p + 4];
    const key = hi ? lo + ':' + hi + ':' + end : lo + end * 4294967296;
    let entry = paths.get(key);
    if (!entry) {
      const visited = [];
      for (let i = 0; i < nodeIds.length; i++) {
        if ((i < 32 ? lo >>> i : hi >>> (i - 32)) & 1) visited.push(nodeIds[i]);
      }
      const e = visited.indexOf(endNode);
      if (end !== 63 && e >= 0 && e !== visited.length - 1) { visited.splice(e, 1); visited.push(endNode); }
      paths.set(key, entry = { name: visited.join('-'), count: 0, ...pathGain(X, visited), reach: mt && mt.hasReach ? visited.filter((id) => mt.reach[id]) : null });
      const ef = X.empFields(lo & ~seen0, hi & ~seen1);
      if (ef) addEmpirical(ef);
      seen0 |= lo; seen1 |= hi;
    }
    entry.count++;
    if (entry.gainV || entry.gain.fuel || entry.gain.ammo || entry.gain.steel || entry.gain.bauxite) {
      v.totalGainFuel += entry.gain.fuel;
      v.totalGainAmmo += entry.gain.ammo;
      v.totalGainSteel += entry.gain.steel;
      v.totalGainBaux += entry.gain.bauxite;
      v.totalGainVal += entry.gainV || 0;
    }
    if (mt) {
      if (entry.reach) for (const id of entry.reach) {
        nW++;
        o.nwByNode[id] = (o.nwByNode[id] || 0) + 1;
        if (!o.nodeAgg[id]) o.reachAgg[id] = (o.reachAgg[id] || 0) + 1;
      }
      const q = mt.hasKills ? rec[p + 27] : 0; // (the kernel counts the target kills: en route / at the boss)
      const kr = mt.scope === 'boss' ? 0 : q & 1023, nK = kr + (mt.scope === 'route' ? 0 : (q >>> 10) & 31);
      v.sumNW += nW; v.sumNW2 += nW * nW;
      v.sumNK += nK; v.sumNK2 += nK * nK; v.sumNKRoute += kr; v.sumNKBoss += nK - kr;
      v.sumCNW += cost * nW; v.sumCNK += cost * nK;
      if (tm && tm.nodeWins) tm.nodeWins[t] = nW;
      if (tm && tm.kills) tm.kills[t] = nK;
    }
    if (tp) {
      const w17 = rec[p + 17], load = X.tpTab && (w17 & 1) ? X.tpTab[(w17 >>> 1) & 63] : null;
      const d = (load != null && reached && X.tpDelivered(load, rank)) || 0;
      tp.hist.set(d, (tp.hist.get(d) || 0) + 1);
      tp.costBy.set(d, (tp.costBy.get(d) || 0) + cost);
      tp.sum += d;
      tp.sum2 += d * d;
      if (load != null) { tp.landed++; tp.loadHist.set(load, (tp.loadHist.get(load) || 0) + 1); }
      if (d > 0) { if (isS) tp.sRuns++; else tp.aRuns++; }
      if (tm) tm.tp[t] = Math.min(65535, d);
    }
  }
  for (const { name, count } of paths.values()) o.pathCounts[name] = (o.pathCounts[name] || 0) + count;
}

// runMonteCarlo with the sorties from the kernel. Same options and result as runMonteCarlo (see KNOWN GAPS).
// kopts.report (default true): report mode -- the complete result (as runMonteCarlo's); false = the main record only (the bulk
// evaluations of the optimizer: no per-battle details, no LBAS / support reports, see the decoder's gaps)
function runMonteCarloKernel(shipDefs, mapDef, enemyMaster, options = {}, kopts = {}) {
  const report = kopts.report !== false;
  const S = require('./sortie');
  // (9c review, for B) the kernel simulates single fleets of 1-6 ships: say so instead of passing the compile layer's message on
  if (!Array.isArray(shipDefs) || shipDefs.length < 1 || shipDefs.length > 6) {
    throw Object.assign(new Error(`模拟内核只支持 1~6 艘的单舰队（当前 ${Array.isArray(shipDefs) ? shipDefs.length : 0} 艘）；7 艘的遊撃部隊与联合舰队不支持`), { statusCode: 400 });
  }
  const trials = options.trials || 2000;
  const segFrom = options.segFrom ? (options.segFrom >>> 0) : 0;
  const seed = options.seed != null ? (options.seed >>> 0) : crypto.randomBytes(4).readUInt32LE(0);
  const batch = compile(mapDef, [{ ships: shipDefs, formation: options.formation || 1, nodeFormations: options.nodeFormations || {} }], options);
  const n = trials - segFrom;
  const rec = n > 0 ? records(batch, seed, n, segFrom, report) : new Uint32Array(0);
  const src = trialSource(rec, batch, 0, n, segFrom, shipDefs, mapDef, options, report);
  const out = S.runMonteCarlo(shipDefs, mapDef, enemyMaster, { ...options, _trialSource: src, ...(report ? {} : { _mainRecord: true }) });
  // the main record carries no sunk refunds: a partial-start result without the report says "not counted" (null), not 0
  if (!report && options.fullHpStart === false && out && out.avgCost) out.avgCost.sunkRefund = null;
  return out;
}

// Independent final comparisons do not consume path, repair or node reports.
// The native flags record is the first word of the full record. Only a
// cost tie-break needs the other words. Keep this outside the segment cache.
function bossSample(rec, li, trials, mode) {
  const cost = mode === 'pairedCost';
  const stride = cost ? layout().K_OUT : 1;
  const tm = mode === 'rates' ? null : {
    bossReach: new Uint8Array(trials), bossS: new Uint8Array(trials), bossDayS: new Uint8Array(trials),
    ...(cost ? { compositeCost: new Float32Array(trials) } : {}),
  };
  let reach = 0, s = 0, day = 0, a = 0;
  for (let i = 0, p = li * trials * stride; i < trials; i++, p += stride) {
    const flags = rec[p], hit = flags & 1, rank = (flags >>> 4) & 7;
    const ok = hit && rank <= 1, daylight = ok && !(flags & 128);
    if (tm) {
      tm.bossReach[i] = hit;
      tm.bossS[i] = +ok;
      tm.bossDayS[i] = +daylight;
      if (cost) tm.compositeCost[i] = (rec[p + 12] | 0) / 64;
    } else {
      reach += hit;
      s += +ok;
      day += +daylight;
      if (hit && rank <= 2) a++;
    }
  }
  if (tm) return { trialMetrics: tm };
  const pct = (x) => Number(((x / trials) * 100).toFixed(1));
  return { rates: { bossReach: pct(reach), bossS: pct(s), bossDayS: pct(day), bossA: pct(a) } };
}

// Many runMonteCarlo runs of one map at once: items = [{ equipped (ship definitions), opts (runMonteCarlo options) }] -> results in
// the same order. Runs that share everything but the loadout fields (formation, node formations, LBAS, support, branch choices,
// morale override) go into one compiled batch / kernel call (up to MANY_BATCH loadouts). A run without a seed draws one random
// seed for its group. kopts.report as in runMonteCarloKernel (default true).
const LOADOUT_OPT_KEYS = ['formation', 'nodeFormations', 'lbas', 'support', 'routeChoices', 'condOverride'];
const MANY_BATCH = 64;
function runManyKernel(items, mapDef, enemyMaster, kopts = {}) {
  const S = require('./sortie');
  const report = kopts.report !== false;
  const mode = !report && kopts.bossSample;
  if (mode && !['rates', 'paired', 'pairedCost'].includes(mode)) throw new Error('Unknown Boss sample mode');
  const out = new Array(items.length);
  const groups = new Map();
  items.forEach((it, idx) => {
    const o = it.opts || {};
    const ships = it.equipped;
    if (!Array.isArray(ships) || ships.length < 1 || ships.length > 6) {
      throw Object.assign(new Error(`模拟内核只支持 1~6 艘的单舰队（当前 ${Array.isArray(ships) ? ships.length : 0} 艘）；7 艘的遊撃部隊与联合舰队不支持`), { statusCode: 400 });
    }
    if (o.segFrom || o.segInit || o.segStateOnly) throw new Error('runManyKernel: no trial segments here (use runMonteCarloKernel)');
    const shared = {};
    for (const [k, v] of Object.entries(o)) if (v !== undefined && !LOADOUT_OPT_KEYS.includes(k) && k !== 'collectTrials' && k !== 'empiricalCompWeights' && k !== 'compModel') shared[k] = v;
    const byId = (v) => (v && typeof v === 'object' ? `#obj${idOf(v)}` : String(v)); // (large shared tables: by identity, as optsKey)
    const key = `${byId(o.empiricalCompWeights)}|${byId(o.compModel)}|${JSON.stringify(shared)}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { opts: o, seed: o.seed != null ? (o.seed >>> 0) : crypto.randomBytes(4).readUInt32LE(0), trials: o.trials || 2000, items: [] }));
    g.items.push({ idx, ships, o });
  });
  for (const g of groups.values()) {
    const common = {};
    for (const [k, v] of Object.entries(g.opts)) if (!LOADOUT_OPT_KEYS.includes(k)) common[k] = v;
    for (let i0 = 0; i0 < g.items.length; i0 += MANY_BATCH) {
      const part = g.items.slice(i0, i0 + MANY_BATCH);
      const batch = compile(mapDef, part.map((it) => ({ ships: it.ships, formation: it.o.formation || 1, nodeFormations: it.o.nodeFormations || {}, lbas: it.o.lbas || null, support: it.o.support || null,
        ...(it.o.routeChoices !== undefined ? { routeChoices: it.o.routeChoices } : {}), ...(it.o.condOverride !== undefined ? { condOverride: it.o.condOverride } : {}) })), common);
      const rec = records(batch, g.seed, g.trials, 0, report, !!mode && mode !== 'pairedCost');
      part.forEach((it, li) => {
        if (mode) { out[it.idx] = bossSample(rec, li, g.trials, mode); return; }
        const src = trialSource(rec, batch, li, g.trials, 0, it.ships, mapDef, it.o, report);
        const res = S.runMonteCarlo(it.ships, mapDef, enemyMaster, { ...it.o, _trialSource: src, ...(report ? {} : { _mainRecord: true }) });
        if (!report && it.o.fullHpStart === false && res && res.avgCost) res.avgCost.sunkRefund = null;
        out[it.idx] = res;
      });
    }
  }
  return out;
}

// Practice (演习) on the kernel: runPvp's validation, formations and result shape (pvp.js runPvp with a side runner), each side one
// compiled practice batch (kcsim pvp_compile.compilePractice: one loadout vs the opponent) and one kernel call on the same seed
// (the day part of a trial is identical with and without the night battle, so nightCompare stays paired).
function runPvpKernel(allyDefs, enemyDefs, opts = {}) {
  load();
  const PVC = require(path.join(KCSIM_DIR, 'js', 'pvp_compile.js'));
  const PV = require('./pvp');
  const { binomialCI95BoundsPct } = require('../rules/rng');
  const side = (ally, enemy, o, enterNight) => {
    const batch = PVC.compilePractice([{ ships: ally, formation: opts.formation != null ? Number(opts.formation) : 1, enemyFormation: o.enemyFormation, night: enterNight, fullHp: o.fullHp, cond: o.cond }], enemy, {});
    const K = layout().K_OUT;
    const rec = records(batch, o.seed, o.trials, 0, false);
    const counts = { S: 0, A: 0, B: 0, C: 0, D: 0, E: 0 };
    let flagSunk = 0, allyTaiha = 0, damcon = 0, didNight = 0;
    const sArr = new Uint8Array(o.trials);
    for (let t = 0; t < o.trials; t++) {
      const p = t * K, a = rec[p], c = rec[p + 2], w20 = rec[p + 20];
      const rk = RANKS[(a >>> 4) & 7];
      const k = rk === 'SS' ? 'S' : rk;
      counts[k] = (counts[k] || 0) + 1;
      if (k === 'S') sArr[t] = 1;
      if (a & 8) flagSunk++;
      if ((w20 >>> 24) & 63) allyTaiha++;
      damcon += (c >>> 27) & 15;
      if (a & 128) didNight++;
    }
    const pct = (x) => Number(((x / o.trials) * 100).toFixed(1));
    return {
      ranks: Object.fromEntries(['S', 'A', 'B', 'C', 'D', 'E'].map((x) => [x, pct(counts[x] || 0)])),
      sCi95: binomialCI95BoundsPct(counts.S, o.trials),
      winRate: pct(counts.S + counts.A + counts.B),
      enemyFlagSunk: pct(flagSunk),
      allyTaihaOrSunkJudged: pct(allyTaiha),
      nightRate: pct(didNight),
      damconConsumed: damcon,
      _s: sArr,
    };
  };
  return PV.runPvp(allyDefs, enemyDefs, opts, side);
}

module.exports = { PROF, runManyKernel, runPvpKernel, ensureQualSet, ensureQualSetAsync, resetQualSet, autoQualSetAllowed, qualSetBatches, load, layout, compile, compileOpts, engineFor, engineForAsync, records, recordsAsync, trialSource, runMonteCarloKernel, closeAll, activeEngineInfo, probeEngineAsync, KCSIM_DIR };
