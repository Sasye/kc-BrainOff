'use strict';
// The app repo's source file the compile layer reads: srcFile(SIM_DIR, 'engine/combat.js') -> the absolute path.
// The app split its old src/engine/ into src/rules/ (game rules: combat, special attacks, LBAS, support, AACI, transport, constants,
// rng) and src/sim/ (the host side: sortie aggregation, PvP, cost model, kernel bridge) on 2026-12-22; a repo of the old layout
// (src/engine/) still works -- the first existing of src/rules/, src/sim/, src/engine/ is taken. Other paths ('data/maps.js') as given.
const fs = require('fs');
const path = require('path');
const memo = new Map();
function srcFile(simDir, rel) {
  const key = `${simDir}|${rel}`;
  if (memo.has(key)) return memo.get(key);
  let p = path.join(simDir, 'src', rel);
  const m = /^engine\/(.+)$/.exec(rel);
  if (m) {
    for (const d of ['rules', 'sim', 'engine']) {
      const q = path.join(simDir, 'src', d, m[1]);
      if (fs.existsSync(q)) { p = q; break; }
    }
  }
  memo.set(key, p);
  return p;
}
module.exports = { srcFile };
