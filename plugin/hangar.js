'use strict'
// Wave 79 (geminireview2 §56): hangar expansion (格納庫増設, 2026-06-26) raises a carrier slot's plane capacity above the master
// api_maxeq. The game sends no per-ship capacity field: the expanded count only shows in api_onslot once the ship is resupplied.
// So the per-slot increment (onslot - api_maxeq) is read whenever the ship shows planes above api_maxeq and remembered per ship.
// Wave 80 (geminireview2 §67): the expansion is permanent, so the remembered increment never goes down -- full fuel and ammo do
// not mean full planes (a supply short of bauxite, a remodel: fuel / ammo at max with the planes at the master count until the
// next bauxite supply), so the old reading of a fully supplied ship cleared it. It is carried over a remodel; while the ship is
// in a non-carrier form (鈴谷航改二 <-> 鈴谷改二 style conversions) the export shows no increment and the cache entry stays, for
// when she is a carrier again. Entries are only removed when the ship leaves the port (plugin/index.js).
// Wave 81 (geminireview2 §74): the remembered increments (stored) are kept per slot index for every slot -- also a slot the
// current form has at 0 planes (鳳翔改二 [20,14,14,2] <-> 鳳翔改二戦 [24,14,14,0] cleared slot 4's +1) -- and the exported increment
// of a slot is capped by the official per-slot limit of the current form (KanColle_STAFF, 2026-06-26: 軽空母 base 1~2 planes +1,
// 3+ planes +2; 正規空母 / 装甲空母 1~2 +1, 3~4 +2, 5+ +4), never below what is on board.
// cache: rosterId -> { masterId, inc: [stored increment per slot] } (mutated); returns { inc (exported), changed }.
const CARRIER_STYPES = new Set([7, 11, 18]) // 軽空母 / 正規空母 / 装甲空母
const hangarCap = (stype, m) => (m <= 0 ? 0 : m <= 2 ? 1 : stype === 7 ? 2 : m <= 4 ? 2 : 4)

function hangarIncrements(cache, ship, master, maxeq, onslot) {
  const rid = String(ship.api_id)
  const prev = cache[rid]
  if (!CARRIER_STYPES.has(master.api_stype)) return { inc: maxeq.map(() => 0), changed: false }
  const carry = prev ? (prev.inc || []) : []
  const seen = (i) => ((maxeq[i] || 0) > 0 ? Math.max(0, (onslot[i] || 0) - maxeq[i]) : 0)
  const stored = []
  for (let i = 0; i < Math.max(maxeq.length, carry.length); i++) stored.push(Math.max(carry[i] || 0, seen(i)))
  const inc = maxeq.map((m, i) => (m > 0 ? Math.max(Math.min(stored[i], hangarCap(master.api_stype, m)), seen(i)) : 0))
  let changed = false
  if (stored.some((x) => x > 0)) {
    const next = { masterId: ship.api_ship_id, inc: stored }
    if (JSON.stringify(prev) !== JSON.stringify(next)) { cache[rid] = next; changed = true }
  }
  return { inc, changed }
}

module.exports = { hangarIncrements, hangarCap, CARRIER_STYPES }
