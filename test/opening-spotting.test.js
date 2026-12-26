'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildOpponentDef, resolveItemToken } = require('../src/sim/pvp');
const { canEquipInSlot } = require('../src/data/portLoader');
const { MAPS } = require('../src/data/maps');
const { POLISH_SIDE_GROUPS, candHasDuplicatePoolIds } = require('../src/optimizer/globalOptimizer');
const group = POLISH_SIDE_GROUPS.find(g => g.key === 'openingSpotting');

// Master data only. Each copy gets its own pool index even when the item IDs match.
const ship = masterId => ({ ...buildOpponentDef({ masterId, lv: 99 }), rosterId: masterId });
const item = (id, _poolId) => ({ ...resolveItemToken(id).item, _poolId });
function fixture() {
  const pool = [129, 41, 309, 58, 15, 50, 50, 128, 246, 237, 239, 239, 36].map(item);
  const cand = { slots: [
    { ship: ship(200), equipIds: [0, 1, 2] }, // Abukuma Kai Ni: lookout + two midgets
    { ship: ship(911), equipIds: [7, 8, 9, 10, 11] }, // Yamato Kai Ni: guns, bomber, two scouts
  ] };
  return { cand, ctx: { pool, features: {}, mapDef: {}, hqLevel: 120 } };
}

test('B181 on 2-5 compares complete opening kits and a spotting kit without changing the incumbent', () => {
  const { cand, ctx } = fixture();
  ctx.mapDef = MAPS['2-5'];
  cand.slots.reverse(); // Yamato flagship
  for (const [masterId, ids] of [
    [188, [50, 50, 239, 239]], [189, [50, 50, 239, 239]],
    [144, [122, 122, 315]], [961, [122, 122, 315, 315]],
  ]) {
    const equipIds = ids.map(id => ctx.pool.push(item(id, ctx.pool.length)) - 1);
    cand.slots.push({ ship: ship(masterId), equipIds });
  }
  const saved = JSON.stringify(cand);
  const moves = group.gen(cand, ctx);
  const kits = moves.map(m => m.cand.slots[1].equipIds);
  assert.ok(kits.some(ids => ids.includes(3) && ids.includes(4)));
  assert.ok(kits.some(ids => ids.includes(5) && ids.includes(6)));
  assert.ok(kits.every(ids => ids.includes(2)));
  assert.ok(moves.some(m => m.cand.slots[0].equipIds[4] === 12));
  for (const m of moves) {
    assert.equal(candHasDuplicatePoolIds(m.cand), false);
    assert.deepEqual(m.cand.slots.map(s => s.ship.masterId), cand.slots.map(s => s.ship.masterId));
    for (const { ship: sh, equipIds } of m.cand.slots) {
      assert.ok(equipIds.every((p, k) => canEquipInSlot(sh, ctx.pool[p], k)));
    }
  }
  assert.equal(JSON.stringify(cand), saved);
});

test('a torpedo cruiser keeps the stronger midget irrespective of slot order and uses only free gear', () => {
  const { cand, ctx } = fixture();
  cand.slots[0] = { ship: ship(146), equipIds: [2, 0, 1] }; // Kiso Kai Ni
  ctx.pool[0] = item(412, 0);
  cand.slots.push({ ship: ship(144), equipIds: [3, null, null] });
  const moves = group.gen(cand, ctx);
  const kits = moves.map(m => m.cand.slots[0].equipIds);
  assert.ok(kits.some(ids => ids.includes(4)));
  assert.ok(kits.some(ids => ids.includes(5) && ids.includes(6)));
  assert.ok(kits.every(ids => ids[0] === 2 && !ids.includes(3)));
  assert.ok(moves.every(m => !candHasDuplicatePoolIds(m.cand)));
});

test('a complete pair can compete in either direction without moving the expansion lookout', () => {
  const { cand, ctx } = fixture();
  cand.slots = [{ ship: ship(200), equipIds: [5, 2, 6], exEquipPoolId: 0 }];
  const next = c => {
    const moves = group.gen(c, ctx);
    assert.equal(moves.length, 1);
    const result = moves[0].cand;
    assert.ok(!candHasDuplicatePoolIds(result));
    assert.equal(result.slots[0].exEquipPoolId, 0);
    assert.equal(result.slots[0].equipIds[1], 2);
    return result;
  };
  const torps = next(cand);
  assert.deepEqual(torps.slots[0].equipIds, [3, 2, 4]);
  assert.deepEqual(next(torps).slots[0].equipIds, [5, 2, 6]);
  cand.slots.push({ ship: ship(144), equipIds: [3, null, null] });
  assert.deepEqual(group.gen(cand, ctx), []);
});

test('leave utility slots alone when a cruiser has only one midget and no complete pair', () => {
  const { cand, ctx } = fixture();
  ctx.pool.push(item(315, 13));
  cand.slots = [{ ship: ship(200), equipIds: [5, 13, 2] }];
  assert.deepEqual(group.gen(cand, ctx), []);
});

test('only replace a spare daytime scout and preserve the bomber, night scout and sole live scout', () => {
  const { cand, ctx } = fixture();
  const swaps = () => group.gen(cand, ctx).filter(m => m.cand.slots[1].equipIds.includes(12));
  assert.deepEqual(swaps().map(m => m.cand.slots[1].equipIds), [[7, 8, 9, 10, 12]]);
  ctx.pool[11] = item(102, 11);
  assert.deepEqual(swaps().map(m => m.cand.slots[1].equipIds), [[7, 8, 9, 12, 11]]);
  ctx.pool[10] = item(102, 10);
  assert.equal(swaps().length, 0);
  ctx.pool[10] = item(239, 10);
  cand.slots[1].ship.slotPlanes[4] = 0;
  assert.equal(swaps().length, 0);
  cand.slots[1].equipIds[4] = null;
  assert.equal(swaps().length, 0);
});

test('do not propose a second AP shell when one is already fitted', () => {
  const { cand, ctx } = fixture();
  ctx.pool.push(item(36, 13));
  cand.slots = [cand.slots[1]];
  cand.slots[0].equipIds[2] = 13;
  assert.deepEqual(group.gen(cand, ctx), []);
});

test('respect reserved gear, loadout requirements, line of sight, pure ASW maps and opt-out', () => {
  const { cand, ctx } = fixture();
  cand.lbas = { shipIds: [3] };
  cand.slots[1].exEquipPoolId = 12;
  const moves = group.gen(cand, ctx);
  assert.ok(moves.length);
  assert.ok(moves.every(m => !m.cand.slots[0].equipIds.includes(3) && !m.cand.slots[1].equipIds.includes(12)));
  assert.deepEqual(group.gen(cand, { ...ctx, rulesGate: () => false }), []);
  assert.equal(group.on({}, ctx), true);
  assert.equal(group.on({ polishOpeningSpotting: false }, ctx), false);
  assert.equal(group.on({}, { features: { isPureASWMap: true } }), false);
  assert.deepEqual(group.gen(cand, { ...ctx, mapDef: { losCn: 1, losReq: 100 } }), []);
});
