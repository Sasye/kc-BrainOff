'use strict';

// poi battle-detail log helpers shared by the runtime staleness check (src/engine/sortie.js checkEmpiricalCompStaleness)
// and the offline table builder (scripts/build_comp_weights.js). Moved here from scripts/ (audit18 P3-5) so src/ never
// requires a script at runtime.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// True for a normal sortie battle log (excludes 演習 / practice logs, which have an empty map array and
// api_req_practice packets). Used so staleness checks count only NEW SORTIE battles (not exercises).
function isSortieBattleLog(d) {
  if (!d || !Array.isArray(d.map) || d.map.length < 3) return false;
  if (String(d.type || '').toLowerCase().startsWith('prat') || String(d.type || '').toLowerCase().startsWith('pract')) return false;
  return (d.packet || []).some((p) => p && /api_req_(sortie|battle_midnight|combined_battle)\//.test(String(p.poi_path || '')));
}

// Cache (audit18 P3-5): /api/port and the CLI call the staleness check on every request, which used to gunzip every newer
// log synchronously each time.
// * Directory level: keyed by (dir, cutoffTs); reused while the directory mtime is unchanged (poi adds one file per
//   battle, which bumps the directory mtime). The shortcut is only stored when every candidate file parsed, so a log that
//   is still being written (corrupt / partial gzip) is retried on the next call instead of being cached as "not a sortie".
// * File level: per-file verdict keyed by path + mtimeMs + size, so a rescan only gunzips new or changed files.
// Wave 61b: the directory shortcut also checks the entry count -- under load two files created within one directory-timestamp
// tick could leave the mtime unchanged (verify_fixes_b flaked once in a full parallel run); readdir is cheap, the gunzip is not.
const dirCache = new Map();  // `${dir}|${cutoffTs}` -> { dirMtimeMs, entries, result }
const fileCache = new Map(); // full path -> { mtimeMs, size, isSortie }
const FILE_CACHE_MAX = 50000;

function countNewerSortieLogs(logDir, cutoffTs) {
  if (!logDir || !fs.existsSync(logDir)) return { newerSortieFiles: 0, latestSortieTs: null };
  let dirMtimeMs = null;
  try { dirMtimeMs = fs.statSync(logDir).mtimeMs; } catch (_) { dirMtimeMs = null; }
  const key = `${path.resolve(logDir)}|${cutoffTs}`;
  const hit = dirCache.get(key);
  const names = fs.readdirSync(logDir);
  if (hit && dirMtimeMs != null && hit.dirMtimeMs === dirMtimeMs && hit.entries === names.length) return { ...hit.result };

  let n = 0;
  let latestTs = 0;
  let allParsed = true;
  for (const f of names) {
    if (!/^\d+\.json\.gz$/.test(f)) continue;
    const ts = Number(f.slice(0, -8));
    if (!Number.isFinite(ts) || ts <= cutoffTs) continue;
    const full = path.join(logDir, f);
    let st = null;
    try { st = fs.statSync(full); } catch (_) { allParsed = false; continue; }
    let isSortie;
    const fc = fileCache.get(full);
    if (fc && fc.mtimeMs === st.mtimeMs && fc.size === st.size) {
      isSortie = fc.isSortie;
      if (isSortie == null) { allParsed = false; continue; } // previously unreadable and unchanged since
    } else {
      let d = null;
      try { d = JSON.parse(zlib.gunzipSync(fs.readFileSync(full))); } catch (_) { d = null; }
      isSortie = d ? isSortieBattleLog(d) : null; // null = corrupt / partial (skipped, never cached as final)
      if (fileCache.size >= FILE_CACHE_MAX) fileCache.clear();
      fileCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, isSortie });
      if (isSortie == null) { allParsed = false; continue; }
    }
    if (!isSortie) continue;
    n++;
    if (ts > latestTs) latestTs = ts;
  }
  const result = { newerSortieFiles: n, latestSortieTs: latestTs || null };
  if (allParsed && dirMtimeMs != null) dirCache.set(key, { dirMtimeMs, entries: names.length, result });
  else dirCache.delete(key);
  return { ...result };
}

function clearBattleLogCache() {
  dirCache.clear();
  fileCache.clear();
}

module.exports = { isSortieBattleLog, countNewerSortieLogs, clearBattleLogCache };
