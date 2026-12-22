'use strict';

// Wave 20: live, incremental empirical enemy-composition data computed directly from the local poi battle-detail logs.
//
// Replaces the manual `node scripts/build_comp_weights.js` rebuild step:
//   * every <ts>.json.gz log is reduced once to an "observation" {ts, map, cell, ships, hq, form} (or a skip verdict);
//   * per-file results are persisted in a user cache file keyed by file name + mtimeMs + size (versioned, atomic write),
//     so a refresh only gunzips new / changed files;
//   * observations are aggregated in memory into the same table shape as data/empirical_comp_weights.json
//     ({ maps: { mapId: { node: { total, hqMin, hqMax, byHq: { hq: { shipsCsv: n } } } } }, hqRange, nBattles, ... })
//     which src/sim/sortie.js applyEmpiricalCompWeights consumes;
//   * a cut-off time (asOf, ms) keeps results reproducible: only observations with ts <= asOf are aggregated;
//   * without a readable poi directory (or with source = 'seed') the bundled seed table data/empirical_comp_weights.json is used.
//
// Node-letter resolution (POI_NODE_LETTER + exact-composition match + 7-2 phase split) lives here so src/ never requires
// scripts/; scripts/build_comp_weights.js is now a thin export wrapper around this module.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { MAPS, POI_CELLS } = require('./maps');

// Bump when extractObservation() semantics change: every cached per-file verdict is discarded.
// 2 (Phase D, E11): night-start (battle_midnight/sp_midnight) and radar-ambush (ld_shooting) packets are observations too.
const CACHE_VERSION = 2;
const SEED_PATH = path.join(__dirname, '../../data/empirical_comp_weights.json');
const LOG_FILE_RE = /^\d+\.json\.gz$/;
// A log that fails to parse and was modified within this window is treated as "still being written" (retried next refresh,
// never cached). Older unreadable files are cached as 'bad' (keyed by mtime + size, so a rewrite is re-parsed).
const PENDING_GRACE_MS = 10 * 60 * 1000;

// Verified Phase 2 poi edge/node ID -> map letter mapping (matching exact comp pools in MAPS)
const POI_NODE_LETTER = {
  '1-1': { 1: 'A', 2: 'B', 3: 'C' },
  '1-2': { 1: 'A', 3: 'C', 5: 'E' },
  '1-3': { 3: 'C', 5: 'E', 6: 'F', 10: 'J', 11: 'E', 12: 'F', 13: 'J' },
  '1-4': { 2: 'B', 4: 'D', 8: 'H', 10: 'J', 12: 'L', 17: 'L' },
  '1-5': { 1: 'A', 4: 'D', 6: 'F', 9: 'I', 12: 'J' },
  '1-6': { 3: 'E', 12: 'F', 13: 'B' },
  '2-1': { 3: 'C', 4: 'D', 8: 'H', 9: 'D' },
  '2-2': { 2: 'B', 5: 'E', 7: 'G', 11: 'K', 14: 'K' },
  '2-3': { 1: 'A', 5: 'E', 10: 'J', 11: 'K', 14: 'N', 16: 'F', 17: 'F', 19: 'K', 20: 'N' },
  '2-4': { 2: 'B', 5: 'E', 6: 'F', 9: 'I', 13: 'M', 16: 'P', 18: 'L', 19: 'L', 21: 'P' },
  '2-5': { 3: 'C', 5: 'E', 15: 'O' },
  '3-1': { 3: 'C', 6: 'F', 9: 'G' },
  '3-2': { 3: 'C', 12: 'L' },
  '3-3': { 1: 'A', 7: 'G', 13: 'M' },
  '3-4': { 1: 'A', 3: 'C', 7: 'G' },
};
// Phase D: cell -> letter tables of the map modules (src/data/maps_phaseD/*.js poiCells; empty until poi logs exist). The
// unique-composition fallback below is ambiguous on 4-5 E/G and 5-2 C/L (identical pools), so those need real cell ids.
for (const [base, cells] of Object.entries(POI_CELLS || {})) {
  if (!POI_NODE_LETTER[base]) POI_NODE_LETTER[base] = { ...cells };
}

// Phase D (E8): poi logs a multi-gauge map under its base id (7-2, 7-3); the simulator models each gauge as its own map id
// (7-2-1 / 7-2-2 ...). Derived from MAPS[*].baseMapId (was the literal '7-2' -> ['7-2-1', '7-2-2']).
const PHASED_MAPS = {};
for (const [id, m] of Object.entries(MAPS)) {
  if (m && m.baseMapId && m.baseMapId !== id) (PHASED_MAPS[m.baseMapId] || (PHASED_MAPS[m.baseMapId] = [])).push(id);
}

function resolveNodeLetter(mapId, nid, eIdsCsv) {
  const m = MAPS[mapId];
  // (Phase D: a gauge-split map id falls back to the cell table of its poi base map id)
  const mapped = POI_NODE_LETTER[mapId]?.[nid] || (m && m.baseMapId && m.baseMapId !== mapId ? POI_NODE_LETTER[m.baseMapId]?.[nid] : undefined);
  if (!m) return null;
  if (mapped && m.nodes[mapped]?.comps?.some((c) => c.ships.join(',') === eIdsCsv)) return mapped;
  // Fallback: unique node match by ship composition
  const matches = Object.entries(m.nodes)
    .filter(([, nd]) => nd.comps && nd.comps.some((c) => c.ships.join(',') === eIdsCsv))
    .map(([nl]) => nl);
  return matches.length === 1 ? matches[0] : (mapped || null);
}

// poi logs 7-2 as map [7, 2, node] for BOTH gauge phases; the simulator models them as 7-2-1 (G boss) / 7-2-2 (M boss).
// Resolve against every phase whose node pool contains this exact enemy composition (shared nodes count for both).
function resolveMapPhases(mapId, nid, eIdsCsv) {
  const phaseIds = PHASED_MAPS[mapId] ? PHASED_MAPS[mapId].filter((k) => MAPS[k]) : (MAPS[mapId] ? [mapId] : []);
  const out = [];
  for (const pid of phaseIds) {
    const letter = resolveNodeLetter(pid, nid, eIdsCsv);
    if (!letter) continue;
    // Multi-phase maps: require an exact composition match so a 7-2-1-only boss comp never leaks into 7-2-2 (and vice versa)
    if (phaseIds.length > 1 && !MAPS[pid].nodes[letter]?.comps?.some((c) => c.ships.join(',') === eIdsCsv)) continue;
    out.push({ mapId: pid, nodeLetter: letter });
  }
  return out;
}

// Reduce one parsed poi battle-detail log to an observation. Pure function of the log content (cached per file), so it
// deliberately does NOT consult MAPS: node letters are resolved at aggregation time (MAPS data updates need no re-parse).
// Same filters as the pre-Wave-20 builder: 演習 (empty map), non-abyssal enemies (ids < 1500), combined / escort fleets,
// logs without a day-battle packet or HQ level; plus (Wave 20) 教程战 = tutorial logs with an empty main fleet.
function extractObservation(d, ts) {
  if (!d || typeof d !== 'object') return { kind: 'skip', reason: 'invalid' };
  if (!Array.isArray(d.map) || d.map.length < 3) return { kind: 'skip', reason: 'practice/non-sortie' };
  const mapId = `${d.map[0]}-${d.map[1]}`;
  // Phase D (E11): the first battle packet of the node -- day battle, aerial battle, long-distance air raid, radar ambush
  // (ld_shooting) or night-start node (battle_midnight/sp_midnight; never the night continuation battle_midnight/battle).
  const day = (d.packet || []).find((p) => p && /api_req_(sortie\/(battle|airbattle|ld_airbattle|ld_shooting)|battle_midnight\/sp_midnight)$/.test(String(p.poi_path || '')));
  if (!day || !Array.isArray(day.api_ship_ke)) return { kind: 'skip', reason: 'no-day-battle' };
  if (day.api_ship_ke.some((id) => id > 0 && id < 1500)) return { kind: 'skip', reason: 'non-abyssal (tutorial)' };
  if (d.fleet && (d.fleet.type !== 0 || (d.fleet.escort && d.fleet.escort.length))) return { kind: 'skip', reason: 'combined/escort' };
  // Wave 20: 教程战 (tutorial sortie logged with an empty main fleet, scripted enemy) is not a natural comp draw
  if (d.fleet && Array.isArray(d.fleet.main) && d.fleet.main.length === 0) return { kind: 'skip', reason: 'tutorial (empty fleet)' };
  const ships = day.api_ship_ke.filter((x) => x > 0).join(',');
  const hq = d.admiral?.lv || d.admiral?.api_level || (d.packet || []).find((p) => p && p.api_member_lv)?.api_member_lv;
  if (!hq || !ships) return { kind: 'skip', reason: 'no-hq/no-enemy' };
  const form = Array.isArray(day.api_formation) && day.api_formation.length > 1 ? Number(day.api_formation[1]) : null;
  return { kind: 'obs', obs: { ts, map: mapId, cell: d.map[2], ships, hq: Number(hq), form } };
}

function resolvePoiBattleDir() {
  if (process.env.POI_BATTLE_DIR) return process.env.POI_BATTLE_DIR;
  if (process.env.POI_DATA_DIR) return path.join(process.env.POI_DATA_DIR, 'battle-detail');
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming') : null);
    return appData ? path.join(appData, 'poi', 'battle-detail') : null;
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'poi', 'battle-detail');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'poi', 'battle-detail');
}

function resolveCacheDir() {
  if (process.env.KC_CACHE_DIR) return process.env.KC_CACHE_DIR;
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Local') : os.tmpdir());
    return path.join(local, 'brainoff');
  }
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'brainoff');
}

function cacheFileFor(dir, cacheDir = resolveCacheDir()) {
  const h = crypto.createHash('sha1').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 12);
  return path.join(cacheDir, `comp_obs_${h}.json`);
}

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw err;
  }
}

// ------------------------------------------------------------------------------------------------ observation store
// In-process state per log directory: { files: Map(name -> entry), cacheLoaded, sig, observations, version, lastCheckMs }
// entry = { m: mtimeMs, s: size, k: 'o' | 's' | 'b', o?: obs, r?: reason }   ('b' = unreadable & older than the grace window)
// retryBad: names of 'b' entries loaded from the disk cache; each is re-parsed once per process (audit19 P3-5), so a file that
// was unreadable only transiently (or repaired in place with the same mtime + size) is not excluded forever.
const stores = new Map();
let storeVersionSeq = 0;
const stats0 = () => ({ files: 0, reused: 0, parsed: 0, pending: 0, bad: 0, skipped: 0, observations: 0, cacheWritten: false, elapsedMs: 0 });

function getStore(dir) {
  const key = path.resolve(dir);
  let st = stores.get(key);
  if (!st) {
    st = { dir: key, files: new Map(), retryBad: new Set(), cacheLoaded: false, sig: null, observations: [], version: 0, pendingCount: 0, lastCheckMs: 0, lastStats: null };
    stores.set(key, st);
  }
  return st;
}

function loadDiskCache(st, cacheDir) {
  if (st.cacheLoaded) return;
  st.cacheLoaded = true;
  const file = cacheFileFor(st.dir, cacheDir);
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return; }
  if (!raw || raw.version !== CACHE_VERSION || !raw.files || typeof raw.files !== 'object') return; // version bump: drop all
  // The cache file name is a hash of the lower-cased directory: also require the stored directory to match (audit19 P3-5)
  if (typeof raw.dir !== 'string' || path.resolve(raw.dir).toLowerCase() !== st.dir.toLowerCase()) return;
  for (const [name, e] of Object.entries(raw.files)) {
    if (e && typeof e === 'object' && (e.k === 'o' || e.k === 's' || e.k === 'b')) {
      st.files.set(name, e);
      if (e.k === 'b') st.retryBad.add(name);
    }
  }
}

// prev entry still valid for the file's current stat? ('b' entries from the disk cache are re-tried once per process)
function canReuse(st, name, prev, fst) {
  if (!prev || prev.m !== fst.mtimeMs || prev.s !== fst.size) return false;
  return !(prev.k === 'b' && st.retryBad.has(name));
}

// Store a fresh verdict; returns true when the entry actually changed (a repeated 'b' verdict for the same file is a no-op)
function storeVerdict(st, name, prev, fst, v) {
  st.retryBad.delete(name);
  if (prev && prev.k === 'b' && v.k === 'b' && prev.m === fst.mtimeMs && prev.s === fst.size) return false;
  st.files.set(name, { m: fst.mtimeMs, s: fst.size, ...v });
  return true;
}

function saveDiskCache(st, cacheDir) {
  const files = {};
  for (const [name, e] of [...st.files.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) files[name] = e;
  const payload = { version: CACHE_VERSION, dir: st.dir, updatedAt: new Date().toISOString(), files };
  writeFileAtomic(cacheFileFor(st.dir, cacheDir), JSON.stringify(payload));
}

function verdictFromBuffer(buf, ts, mtimeMs, now) {
  let d = null;
  try { d = JSON.parse(zlib.gunzipSync(buf)); } catch (_) { d = null; }
  if (!d) return (now - mtimeMs) < PENDING_GRACE_MS ? null : { k: 'b', r: 'corrupt gzip/json' }; // null = pending, retry later
  const v = extractObservation(d, ts);
  return v.kind === 'obs' ? { k: 'o', o: v.obs } : { k: 's', r: v.reason };
}

function dirSignature(dir) {
  const dst = fs.statSync(dir);
  const names = fs.readdirSync(dir).filter((f) => LOG_FILE_RE.test(f));
  return { sig: `${dst.mtimeMs}|${names.length}`, names };
}

function finalizeStore(st, names, changed, stats, cacheDir, t0) {
  // Drop entries of deleted files
  const live = new Set(names);
  for (const name of [...st.files.keys()]) {
    if (!live.has(name)) { st.files.delete(name); changed = true; }
  }
  if (changed || !st.version) {
    const obs = [];
    for (const name of names) {
      const e = st.files.get(name);
      if (e && e.k === 'o' && e.o) obs.push(e.o);
    }
    obs.sort((a, b) => a.ts - b.ts || (a.cell - b.cell));
    st.observations = obs;
    st.version = ++storeVersionSeq;
    if (changed) {
      try { saveDiskCache(st, cacheDir); stats.cacheWritten = true; } catch (_) { /* read-only cache dir: in-memory only */ }
    }
  }
  stats.observations = st.observations.length;
  stats.elapsedMs = Date.now() - t0;
  st.lastStats = stats;
  return stats;
}

// Synchronous incremental refresh (CLI / library / worker fallback). Returns stats; throws if the directory is unreadable.
function refreshStoreSync(dir, { cacheDir = resolveCacheDir() } = {}) {
  const t0 = Date.now();
  const st = getStore(dir);
  loadDiskCache(st, cacheDir);
  const { sig, names } = dirSignature(dir);
  const stats = stats0();
  stats.files = names.length;
  let changed = false;
  let pending = 0;
  const now = Date.now();
  for (const name of names) {
    const full = path.join(dir, name);
    let fst;
    try { fst = fs.statSync(full); } catch (_) { pending++; continue; }
    const prev = st.files.get(name);
    if (canReuse(st, name, prev, fst)) {
      stats.reused++;
      if (prev.k === 'b') stats.bad++; else if (prev.k === 's') stats.skipped++;
      continue;
    }
    let buf;
    try { buf = fs.readFileSync(full); } catch (_) { pending++; continue; }
    stats.parsed++;
    const v = verdictFromBuffer(buf, Number(name.slice(0, -8)), fst.mtimeMs, now);
    if (!v) {
      pending++;
      if (prev) { st.files.delete(name); changed = true; }
      continue;
    }
    if (v.k === 'b') stats.bad++; else if (v.k === 's') stats.skipped++;
    if (storeVerdict(st, name, prev, fst, v)) changed = true;
  }
  stats.pending = pending;
  st.pendingCount = pending;
  st.sig = pending ? null : sig; // pending files force a re-check on the next refresh
  st.lastCheckMs = Date.now();
  return finalizeStore(st, names, changed, stats, cacheDir, t0);
}

// Asynchronous variant for the HTTP server main thread (gunzip off the event loop thread pool; no long sync stall).
async function refreshStoreAsync(dir, { cacheDir = resolveCacheDir() } = {}) {
  const t0 = Date.now();
  const st = getStore(dir);
  loadDiskCache(st, cacheDir);
  const fsp = fs.promises;
  const dst = await fsp.stat(dir);
  const names = (await fsp.readdir(dir)).filter((f) => LOG_FILE_RE.test(f));
  const sig = `${dst.mtimeMs}|${names.length}`;
  const stats = stats0();
  stats.files = names.length;
  let changed = false;
  let pending = 0;
  const now = Date.now();
  const gunzip = (buf) => new Promise((resolve) => zlib.gunzip(buf, (err, out) => resolve(err ? null : out)));
  for (const name of names) {
    const full = path.join(dir, name);
    let fst;
    try { fst = await fsp.stat(full); } catch (_) { pending++; continue; }
    const prev = st.files.get(name);
    if (canReuse(st, name, prev, fst)) {
      stats.reused++;
      if (prev.k === 'b') stats.bad++; else if (prev.k === 's') stats.skipped++;
      continue;
    }
    let buf;
    try { buf = await fsp.readFile(full); } catch (_) { pending++; continue; }
    stats.parsed++;
    const ts = Number(name.slice(0, -8));
    const out = await gunzip(buf);
    let v;
    if (!out) {
      v = (now - fst.mtimeMs) < PENDING_GRACE_MS ? null : { k: 'b', r: 'corrupt gzip/json' };
    } else {
      let d = null;
      try { d = JSON.parse(out); } catch (_) { d = null; }
      if (!d) v = (now - fst.mtimeMs) < PENDING_GRACE_MS ? null : { k: 'b', r: 'corrupt gzip/json' };
      else { const x = extractObservation(d, ts); v = x.kind === 'obs' ? { k: 'o', o: x.obs } : { k: 's', r: x.reason }; }
    }
    if (!v) {
      pending++;
      if (prev) { st.files.delete(name); changed = true; }
      continue;
    }
    if (v.k === 'b') stats.bad++; else if (v.k === 's') stats.skipped++;
    if (storeVerdict(st, name, prev, fst, v)) changed = true;
  }
  stats.pending = pending;
  st.pendingCount = pending;
  st.sig = pending ? null : sig;
  st.lastCheckMs = Date.now();
  return finalizeStore(st, names, changed, stats, cacheDir, t0);
}

// ------------------------------------------------------------------------------------------------ aggregation
function stableHash(obsList) {
  const h = crypto.createHash('sha1');
  for (const o of obsList) h.update(`${o.ts}|${o.map}|${o.cell}|${o.ships}|${o.hq}\n`);
  return h.digest('hex').slice(0, 12);
}

// Aggregate observations (ts <= asOf when asOf != null) into the table shape consumed by applyEmpiricalCompWeights.
// scannedMaxTs = newest log file (any kind, excluding files still being written) with ts <= asOf.
function aggregateObservations(observations, { asOf = null, scannedTs = null, source = 'live' } = {}) {
  const maps = {};
  let nBattles = 0;
  let minHq = Infinity;
  let maxHq = 0;
  let minTs = Infinity;
  let maxTs = 0;
  const counted = [];
  for (const o of observations) {
    if (asOf != null && o.ts > asOf) continue;
    const targets = resolveMapPhases(o.map, o.cell, o.ships);
    if (!targets.length) continue;
    nBattles++;
    counted.push(o);
    if (o.ts > 0) { if (o.ts < minTs) minTs = o.ts; if (o.ts > maxTs) maxTs = o.ts; }
    if (o.hq < minHq) minHq = o.hq;
    if (o.hq > maxHq) maxHq = o.hq;
    for (const { mapId, nodeLetter } of targets) {
      if (!maps[mapId]) maps[mapId] = {};
      if (!maps[mapId][nodeLetter]) maps[mapId][nodeLetter] = { total: 0, hqMin: o.hq, hqMax: o.hq, byHq: {} };
      const rec = maps[mapId][nodeLetter];
      rec.total++;
      if (o.hq < rec.hqMin) rec.hqMin = o.hq;
      if (o.hq > rec.hqMax) rec.hqMax = o.hq;
      const hk = String(o.hq);
      if (!rec.byHq[hk]) rec.byHq[hk] = {};
      rec.byHq[hk][o.ships] = (rec.byHq[hk][o.ships] || 0) + 1;
    }
  }
  let scannedMaxTs = 0;
  if (Array.isArray(scannedTs)) {
    for (const ts of scannedTs) if ((asOf == null || ts <= asOf) && ts > scannedMaxTs) scannedMaxTs = ts;
  } else {
    scannedMaxTs = maxTs;
  }
  const iso = (ts) => new Date(ts).toISOString();
  const tbl = {
    source: 'local poi battle-detail, not wiki',
    generatedAt: new Date().toISOString().slice(0, 10),
    nBattles,
    hqRange: nBattles > 0 ? [minHq, maxHq] : [0, 0],
    dateRange: nBattles > 0 && Number.isFinite(minTs) ? [iso(minTs).slice(0, 10), iso(maxTs).slice(0, 10)] : null,
    scannedMaxDate: scannedMaxTs > 0 ? iso(scannedMaxTs).slice(0, 10) : null,
    scannedMaxTs: scannedMaxTs > 0 ? scannedMaxTs : null,
    // Legacy hard-window model parameters (model 'window'; see src/sim/sortie.js applyEmpiricalCompWeights)
    alpha: 0.5,
    hqWindow: [-10, 5],
    minSamples: 10,
    maps,
  };
  tbl.fingerprint = {
    source,
    nBattles,
    asOf: asOf != null ? asOf : null,
    asOfIso: asOf != null ? iso(asOf) : null,
    scannedMaxTs: tbl.scannedMaxTs,
    hash: stableHash(counted),
  };
  return tbl;
}

// ------------------------------------------------------------------------------------------------ seed table
let seedCache;
function loadSeedTable(filePath = SEED_PATH) {
  if (filePath === SEED_PATH && seedCache !== undefined) return seedCache;
  let tbl = null;
  if (fs.existsSync(filePath)) {
    try {
      tbl = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      console.warn(`[empiricalComps] Failed to parse seed comp table (${filePath}), falling back to wiki equal weights: ${err.message}`);
      tbl = null;
    }
  }
  if (tbl) {
    const obs = Array.isArray(tbl.observations) ? tbl.observations : null;
    const counted = obs ? obs.filter((o) => resolveMapPhases(o.map, o.cell, o.ships).length) : [];
    // audit19 P3-6: the seed is itself a table cut at its export cut-off -> report that as asOf (not "实时(无截止)"), so the
    // fingerprint matches a live run with compAsOf = seed asOf (same hash, same asOf).
    const seedAsOf = Number.isFinite(Number(tbl.asOf)) && Number(tbl.asOf) > 0 ? Number(tbl.asOf)
      : (Number.isFinite(Number(tbl.scannedMaxTs)) && Number(tbl.scannedMaxTs) > 0 ? Number(tbl.scannedMaxTs) : null);
    tbl.fingerprint = {
      source: 'seed',
      nBattles: tbl.nBattles || 0,
      asOf: seedAsOf,
      asOfIso: seedAsOf != null ? new Date(seedAsOf).toISOString() : null,
      seedAsOf,
      scannedMaxTs: tbl.scannedMaxTs || null,
      hash: obs ? stableHash(counted) : crypto.createHash('sha1').update(JSON.stringify(tbl.maps || {})).digest('hex').slice(0, 12),
    };
  }
  if (filePath === SEED_PATH) seedCache = tbl;
  return tbl;
}

// ------------------------------------------------------------------------------------------------ resolution API
// Cut-off time parsing (CLI --comp-asof / HTTP compAsOf / KC_COMP_ASOF). Accepted:
//   * millisecond epoch timestamps (number or digit string) >= 1e11 (1973-03-03); smaller values are rejected (audit19 P3-3:
//     "20261120" or a seconds timestamp would otherwise silently become a 1970 cut-off and exclude every battle);
//   * ISO dates / date-times. Date-only = end of that UTC day (inclusive). A date-time WITHOUT zone is read as UTC (not local
//     time) so the same string reproduces the same table on every machine; an explicit zone (Z / +09:00 / +0900) is honoured.
//   Calendar / clock fields are range-checked (2026-02-30, 24:00, +25:00 are rejected instead of rolled over by Date.parse).
const ASOF_MIN_MS = 1e11;
const ASOF_MAX_MS = 8.64e15;
const ASOF_HINT = '需为毫秒时间戳（≥1e11，如 1795934234683）或 ISO 日期/时间，如 2026-11-20、2026-11-20T12:00:00（无时区按 UTC）、2026-11-20T21:00:00+09:00';
function parseAsOf(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  const checkMs = (v, shown) => {
    if (!Number.isFinite(v) || !Number.isInteger(v) || v <= 0 || v >= ASOF_MAX_MS) return { ok: false, error: `无效 compAsOf 时间戳: ${shown}（${ASOF_HINT}）` };
    if (v < ASOF_MIN_MS) return { ok: false, error: `无效 compAsOf 时间戳: ${shown}（数值过小，不像毫秒时间戳；${ASOF_HINT}）` };
    return { ok: true, value: v };
  };
  if (typeof raw === 'number') return checkMs(raw, raw);
  if (typeof raw !== 'string') return { ok: false, error: `compAsOf 必须为 ISO 时间字符串或毫秒时间戳（${ASOF_HINT}）` };
  const s = raw.trim();
  if (/^\d+$/.test(s)) return checkMs(Number(s), raw);
  // ISO 8601 date or date-time only (rejects free-form strings Date.parse would accept)
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|([+-])(\d{2}):?(\d{2}))?)?$/i.exec(s);
  if (!m) return { ok: false, error: `无效 compAsOf 时间: "${raw}"（${ASOF_HINT}）` };
  const [, Y, Mo, D, h, mi, sec, frac, zone, sign, zh, zm] = m;
  const y = Number(Y), mo = Number(Mo), d = Number(D);
  // Round-trip check: Date.UTC rolls 2026-02-30 over to 03-02, so compare the fields back (years < 1973 fail checkMs anyway)
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (mo < 1 || mo > 12 || d < 1 || probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    return { ok: false, error: `无效 compAsOf 日期: "${raw}"（${Y}-${Mo}-${D} 不是有效日期）` };
  }
  let v;
  if (h === undefined) {
    v = Date.UTC(y, mo - 1, d, 23, 59, 59, 999); // date-only -> end of that UTC day (inclusive cut-off)
  } else {
    const H = Number(h), Mi = Number(mi), Sc = sec !== undefined ? Number(sec) : 0;
    if (H > 23 || Mi > 59 || Sc > 59) return { ok: false, error: `无效 compAsOf 时间: "${raw}"（时/分/秒超出范围）` };
    const ms = frac ? Math.round(Number(frac) * 1000) : 0;
    let off = 0;
    if (zone && zone.toUpperCase() !== 'Z') {
      const ZH = Number(zh), ZM = Number(zm);
      if (ZH > 14 || ZM > 59) return { ok: false, error: `无效 compAsOf 时区偏移: "${raw}"` };
      off = (sign === '-' ? -1 : 1) * (ZH * 60 + ZM) * 60000;
    }
    v = Date.UTC(y, mo - 1, d, H, Mi, Sc, ms) - off; // no zone -> UTC (off = 0)
  }
  return checkMs(v, `"${raw}"`);
}

function parseSource(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: 'auto' };
  const s = String(raw).trim().toLowerCase();
  if (s === 'auto' || s === 'live' || s === 'seed') return { ok: true, value: s };
  return { ok: false, error: `无效 compSource: "${raw}"（可选: auto, live, seed）` };
}

// Process-default cut-off / source from KC_COMP_ASOF / KC_COMP_SOURCE. An invalid value is ignored with ONE warning per
// distinct value (audit19 P3-6: getCompTable() runs per request / run, the warning used to repeat every time).
const warnedEnv = new Set();
function warnEnvOnce(name, raw, error) {
  const k = `${name}=${raw}`;
  if (warnedEnv.has(k)) return;
  warnedEnv.add(k);
  console.warn(`[empiricalComps] 忽略无效环境变量 ${name}: ${error}`);
}
function envDefaults() {
  const a = parseAsOf(process.env.KC_COMP_ASOF);
  const s = parseSource(process.env.KC_COMP_SOURCE);
  if (!a.ok) warnEnvOnce('KC_COMP_ASOF', process.env.KC_COMP_ASOF, a.error);
  if (!s.ok) warnEnvOnce('KC_COMP_SOURCE', process.env.KC_COMP_SOURCE, s.error);
  return { asOf: a.ok ? a.value : null, source: s.ok ? s.value : 'auto' };
}

const tableMemo = new Map(); // `${source}|${asOf}|${storeVersion}` -> table
let installedTable = null;   // set by computeWorker (table resolved by the server main thread) or setActiveCompTable()

function liveAvailable(dir) {
  try { return !!dir && fs.existsSync(dir) && fs.statSync(dir).isDirectory(); } catch (_) { return false; }
}

// Why the live directory is not usable (for the "使用内置种子表" notice): distinguishes "no APPDATA/USERPROFILE", "does not
// exist" (ENOENT) and "exists but access denied" (EPERM / EACCES — e.g. an agent terminal or sandbox that can read the
// claude-bridge snapshot but not the battle-detail folder). Pure diagnosis, never throws.
function poiDirStatus(dir) {
  if (!dir) return { dir: null, code: 'NO_APPDATA' };
  try {
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return { dir, code: 'NOT_A_DIR' };
    fs.readdirSync(dir);
    return { dir, code: 'OK' };
  } catch (err) {
    return { dir, code: (err && err.code) || 'ERROR' };
  }
}

function seedWithNotice(asOf, reason, detail) {
  const seed = loadSeedTable();
  if (!seed) return null;
  if (asOf == null) {
    if (reason) seed.fingerprint.reason = reason;
    if (detail) seed.fingerprint.reasonDetail = detail; else delete seed.fingerprint.reasonDetail;
    return seed;
  }
  // Seed carries per-battle observations (Wave 20 export) -> the cut-off still applies
  const key = `seed|${asOf}`;
  let tbl = tableMemo.get(key);
  if (!tbl) {
    if (Array.isArray(seed.observations)) {
      tbl = aggregateObservations(seed.observations, { asOf, source: 'seed' });
      tbl.scannedMaxTs = tbl.scannedMaxTs != null ? Math.min(tbl.scannedMaxTs, seed.scannedMaxTs || Infinity) : null;
      tbl.fingerprint.seedAsOf = seed.fingerprint.seedAsOf;
    } else {
      tbl = seed;
    }
    tableMemo.set(key, tbl);
  }
  if (reason) tbl.fingerprint.reason = reason; // (of this request: the notice names it)
  if (detail) tbl.fingerprint.reasonDetail = detail; else delete tbl.fingerprint.reasonDetail;
  return tbl;
}

// Resolve the empirical comp table for { asOf, source, refresh }.
//   source 'auto' (default): live poi logs when the directory is readable and holds at least one sortie observation,
//                            otherwise the bundled seed table; 'live': live only (seed if unavailable, with reason);
//                            'seed': always the seed table.
//   refresh: true -> incremental re-scan of the log directory first (CLI start, server throttled checks).
// Without refresh the in-process observation store is reused (lazily loaded once per process).
function getCompTable(opts = {}) {
  const env = envDefaults();
  const explicitAsOf = opts.asOf !== undefined && opts.asOf !== null;
  const explicitSource = opts.source !== undefined && opts.source !== null && opts.source !== 'auto';
  if (installedTable && !explicitAsOf && !explicitSource && !opts.refresh) return installedTable;
  const asOf = explicitAsOf ? opts.asOf : env.asOf;
  const source = explicitSource ? opts.source : env.source;
  if (source === 'seed') return seedWithNotice(asOf, 'forced');
  const dir = opts.dir || resolvePoiBattleDir();
  if (!liveAvailable(dir)) return seedWithNotice(asOf, 'no-poi-dir', poiDirStatus(dir));
  const st = getStore(dir);
  try {
    if (opts.refresh || !st.version) refreshStoreSync(dir, { cacheDir: opts.cacheDir });
  } catch (err) {
    if (!st.version) return seedWithNotice(asOf, 'poi-dir-unreadable', { dir, code: (err && err.code) || 'ERROR' });
  }
  if (!st.observations.length) return seedWithNotice(asOf, 'no-sortie-logs');
  return liveTableFromStore(st, asOf);
}

function liveTableFromStore(st, asOf) {
  const key = `live|${st.dir}|${asOf}|${st.version}`;
  if (tableMemo.has(key)) return tableMemo.get(key);
  if (tableMemo.size > 64) tableMemo.clear();
  const scannedTs = [];
  for (const [name, e] of st.files) if (e) scannedTs.push(Number(name.slice(0, -8)));
  const tbl = aggregateObservations(st.observations, { asOf, scannedTs, source: 'live' });
  tbl.fingerprint.pendingFiles = st.pendingCount || 0;
  tableMemo.set(key, tbl);
  return tbl;
}

// Server helper: throttled async refresh. Resolves once the store is current (concurrent callers share one refresh).
const inflight = new Map();
async function refreshLiveThrottled({ minIntervalMs = 30000, dir = resolvePoiBattleDir(), cacheDir } = {}) {
  if (!liveAvailable(dir)) return { refreshed: false, available: false };
  const st = getStore(dir);
  const key = st.dir;
  if (inflight.has(key)) return inflight.get(key);
  const now = Date.now();
  if (st.version && now - st.lastCheckMs < minIntervalMs) return { refreshed: false, available: true, throttled: true };
  const p = (async () => {
    try {
      if (st.version && st.sig) {
        // Cheap signature check (directory mtime + file count) before stat-ing every file
        let sig = null;
        try {
          const dst = await fs.promises.stat(dir);
          const n = (await fs.promises.readdir(dir)).filter((f) => LOG_FILE_RE.test(f)).length;
          sig = `${dst.mtimeMs}|${n}`;
        } catch (_) { sig = null; }
        if (sig && sig === st.sig) { st.lastCheckMs = Date.now(); return { refreshed: false, available: true, unchanged: true }; }
      }
      const stats = await refreshStoreAsync(dir, { cacheDir });
      return { refreshed: true, available: true, stats };
    } catch (err) {
      return { refreshed: false, available: !!st.version, error: err.message };
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

function setActiveCompTable(tbl) { installedTable = tbl || null; }
function getInstalledCompTable() { return installedTable; }

function getStoreStats(dir = resolvePoiBattleDir()) {
  if (!dir) return null;
  const st = stores.get(path.resolve(dir));
  return st ? { ...st.lastStats, version: st.version, observations: st.observations.length } : null;
}

function clearEmpiricalCompState() {
  stores.clear();
  tableMemo.clear();
  inflight.clear();
  installedTable = null;
  seedCache = undefined;
}

// Test switch (audit19 P3-8): KC_COMP_NO_LIVE_COUNT=1 disables the "N newer live battles not included" count entirely, so test
// suites running on the seed (KC_COMP_SOURCE=seed) never even read-only scan the user's real poi log directory.
function liveCountDisabled() { return process.env.KC_COMP_NO_LIVE_COUNT === '1'; }

// Count live sortie observations newer than a timestamp (used for the seed / asOf notices). Returns null when there is no
// readable poi directory (or counting is disabled).
//   sync: true  (CLI / library, one-shot): a cold store is refreshed synchronously first (incremental, disk-cached);
//   sync: false (HTTP server main thread, audit19 P3-4): never blocks the event loop and never duplicates the async warm-up
//               scan: while the store is not loaded yet the result is { pending: true } ("统计中"); the server keeps the store
//               current with refreshLiveThrottled() and describeCompData() is memoized per store version, so the count follows.
function countLiveNewerThan(ts, dir = resolvePoiBattleDir(), { sync = true } = {}) {
  if (liveCountDisabled()) return null;
  if (!dir) return null;
  const known = stores.get(path.resolve(dir));
  if (!sync && !(known && known.version)) return liveAvailable(dir) ? { pending: true, newer: null, latestTs: null } : null;
  if (!liveAvailable(dir)) return null;
  const st = getStore(dir);
  if (!st.version) { try { refreshStoreSync(dir); } catch (_) { return null; } }
  let n = 0;
  let latest = 0;
  for (const o of st.observations) {
    if (o.ts > ts && resolveMapPhases(o.map, o.cell, o.ships).length) { n++; if (o.ts > latest) latest = o.ts; }
  }
  return { newer: n, latestTs: latest || null };
}

// Live-store state stamp for describeCompData's memo: the "另有 N 场未纳入" count must follow store refreshes (audit19 P3-4).
function liveCountStamp() {
  if (liveCountDisabled()) return 'off';
  const dir = resolvePoiBattleDir();
  const st = dir ? stores.get(path.resolve(dir)) : null;
  return `${dir || ''}#${st ? st.version : 0}`;
}

// Human-readable data-source notice: only for the seed table or an explicit cut-off (live mode is never "stale").
// checkLive: also count live poi sortie battles newer than the seed / cut-off. Used by the CLI fingerprint line and the HTTP
// server (status / sim / optimize). NOTE: this still READS the real poi directory even when the table itself is the seed
// (KC_COMP_SOURCE=seed / --comp-source seed): a read-only, disk-cached incremental scan for the count; it never affects the
// table or the results. Set KC_COMP_NO_LIVE_COUNT=1 to skip it completely (the test suites do). runMonteCarlo always calls
// with checkLive: false. sync: false (server) = never scan on the calling thread (see countLiveNewerThan).
// Memoized per table object + reason + live-store version.
const describeMemo = new WeakMap();
function describeCompData(tbl, { checkLive = true, sync = true } = {}) {
  const fp = tbl && tbl.fingerprint;
  if (!fp) return { notice: null, fingerprint: null };
  const memoKey = `${checkLive ? (sync ? 'live-sync' : 'live-async') : 'plain'}|${fp.reason || ''}|${fp.reasonDetail ? `${fp.reasonDetail.code}|${fp.reasonDetail.dir}` : ''}`; // seed reason can change
  const stampOf = () => (checkLive ? liveCountStamp() : '');
  const memo = describeMemo.get(tbl);
  const hit = memo && memo[memoKey];
  if (hit && hit.stamp === stampOf()) return hit.out;
  const day = (ts) => (ts ? new Date(ts).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '-');
  let notice = null;
  if (fp.source === 'seed') {
    const rd = fp.reasonDetail || null;
    const denied = rd && (rd.code === 'EPERM' || rd.code === 'EACCES');
    const why = fp.reason === 'forced' ? '（已指定 --comp-source seed / KC_COMP_SOURCE=seed）'
      : fp.reason === 'no-sortie-logs' ? '（poi 战斗记录目录中没有可用的出击记录）'
        : rd && rd.code === 'NO_APPDATA' ? '（未找到本地 poi 战斗记录目录：环境变量 APPDATA / USERPROFILE 均未设置，可用 POI_BATTLE_DIR 指定）'
          : rd && rd.dir ? `（${denied ? '无权访问' : fp.reason === 'poi-dir-unreadable' ? '读取失败' : '找不到'}本地 poi 战斗记录目录 ${rd.dir}：${rd.code}`
            + `${denied ? '；若在受限终端 / 沙箱中运行，请放行该目录或用 POI_BATTLE_DIR 指定可读路径' : ''}）`
            : '（未找到可读的本地 poi 战斗记录目录）';
    notice = `使用内置种子表${why}：${fp.nBattles} 场出击，截至 ${day(tbl.scannedMaxTs)}`;
    if (fp.asOf != null && fp.asOf !== fp.seedAsOf) notice += `，并按截止时间 ${day(fp.asOf)} 过滤`;
    if (checkLive && fp.reason === 'forced') {
      const nw = countLiveNewerThan(Math.max(tbl.scannedMaxTs || 0, fp.asOf || 0), undefined, { sync });
      if (nw && nw.pending) notice += '；本地 poi 新记录统计中';
      else if (nw && nw.newer > 0) notice += `；本地 poi 记录在其后另有 ${nw.newer} 场出击未纳入`;
    }
    notice += '。';
  } else if (fp.asOf != null) {
    const nw = checkLive ? countLiveNewerThan(fp.asOf, undefined, { sync }) : null;
    const extra = nw && nw.pending ? '（其后新增场数统计中）' : (nw && nw.newer > 0 ? `，其后 ${nw.newer} 场出击未纳入` : '');
    notice = `经验编成按截止时间 ${day(fp.asOf)} 复现：纳入 ${fp.nBattles} 场出击${extra}。`;
  }
  const out = { notice, fingerprint: fp };
  describeMemo.set(tbl, { ...(memo || {}), [memoKey]: { stamp: stampOf(), out } }); // latest store version only
  return out;
}

function formatFingerprint(fp) {
  if (!fp) return '-';
  const t = (ts) => (ts ? new Date(ts).toISOString().slice(0, 19).replace('T', ' ') + 'Z' : '-');
  const seedCut = fp.source === 'seed' && fp.asOf != null && fp.asOf === fp.seedAsOf ? '(种子表截止)' : '';
  return `source=${fp.source} | ${fp.nBattles}场 | asOf=${fp.asOf != null ? t(fp.asOf) + seedCut : '实时(无截止)'} | 数据截至=${t(fp.scannedMaxTs)} | hash=${fp.hash || '-'}${fp.model ? ` | 模型=${fp.model}` : ''}`;
}

module.exports = {
  CACHE_VERSION,
  SEED_PATH,
  POI_NODE_LETTER,
  PHASED_MAPS,
  PENDING_GRACE_MS,
  resolveNodeLetter,
  resolveMapPhases,
  extractObservation,
  resolvePoiBattleDir,
  resolveCacheDir,
  cacheFileFor,
  refreshStoreSync,
  refreshStoreAsync,
  refreshLiveThrottled,
  aggregateObservations,
  stableHash,
  loadSeedTable,
  parseAsOf,
  parseSource,
  getCompTable,
  setActiveCompTable,
  getInstalledCompTable,
  getStoreStats,
  describeCompData,
  formatFingerprint,
  countLiveNewerThan,
  envDefaults,
  clearEmpiricalCompState,
  writeFileAtomic,
};
