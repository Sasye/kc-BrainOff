'use strict';
// Built-in master data only. No port snapshot, equipment plan or battle log.
const assert = require('node:assert/strict');
const test = require('node:test');
const { buildOpponentDef, resolveItemToken } = require('../src/sim/pvp');
const EA = require('../src/optimizer/equipAssign');
const GO = require('../src/optimizer/globalOptimizer');
const { MAPS, ENEMIES } = require('../src/data/maps');
const KS = require('../src/sim/kernelSim');
const { canEquipInSlot } = require('../src/data/portLoader');

const ship = (masterId, spec = {}) => ({ ...buildOpponentDef({ masterId, lv: 99, ...spec }), rosterId: masterId });
const inventory = (...ids) => ids.map((id, _poolId) => ({ ...resolveItemToken(id).item, alv: 7, lv: 0, _poolId }));
const cand = (masterId, equipIds) => ({ slots: [{ ship: ship(masterId), equipIds }], moves: [], defaultFormation: 1 });
const gear = (c, pool) => c.slots[0].equipIds.map((p) => pool[p].id);

test('use spare experienced strike planes, never a reserved LBAS copy', () => {
  const p = inventory(52, 52, 52, 52, 94, 144, 144);
  const base = cand(545, [0, 1, 2, 3]);
  base.lbas = { shipIds: new Set([5]), sig: 'held' };
  const v = GO.loadoutVariants(base, p, {}).find((x) => x.name === '舰攻择优');
  assert.deepEqual(gear(v.cand, p), [144, 94, 52, 52]);
  assert.equal(v.cand.slots[0].equipIds[0], 6);
  assert.equal(GO.candHasDuplicatePoolIds(v.cand), false);
  assert.deepEqual(gear(base, p), [52, 52, 52, 52]);
});

test('move a carrier night attacker out of a tiny slot without losing recon or the night kit', () => {
  const p = inventory(54, 94, 292, 373);
  const c = cand(545, [0, 1, 2, 3]);
  EA.carrierStrikePlan(c.slots, p, new Set([0, 1, 2, 3]));
  const ids = gear(c, p);
  assert.equal(ids[0], 373);
  assert.equal(ids[3], 54);
  assert.deepEqual(ids.slice().sort(), [54, 94, 292, 373].sort());
});

test('all torpedo bombers can compete with FBA but cannot consume reserved or missing equipment', () => {
  const p = inventory(52, 52, 52, 52, 292, 157);
  const c = cand(545, [0, 1, 2, 3]);
  const v = GO.loadoutVariants(c, p, {}).find((x) => x.name === '战攻爆');
  assert.ok(v);
  assert.deepEqual(gear(v.cand, p).sort(), [52, 52, 292, 157].sort());
  assert.equal(GO.loadoutVariants(c, p.slice(0, 5), {}).some((x) => x.name === '战攻爆'), false);
  assert.equal(GO.loadoutVariants(c, p, { hasEnemySubs: true }).some((x) => x.name === '战攻爆'), false);
});

test('SSV retains the scout baseline and tests bombers, mixed and torpedoes, including a zero-capacity slot', () => {
  const p = inventory(239, 239, 213, 208, 62, 58, 58);
  const base = cand(375, [0, 1, 2]);
  const variants = GO.loadoutVariants(base, p, {});
  assert.deepEqual(gear(base, p), [239, 239, 213]);
  assert.equal(variants.length, 3);
  for (const { cand: c, name } of variants) {
    const { equipIds, ship: sh } = c.slots[0];
    assert.equal(new Set(equipIds).size, 3);
    assert.ok(equipIds.every((id, i) => canEquipInSlot(sh, p[id], i)));
    assert.equal(equipIds.filter((id) => p[id].type2 === 11).length,
      { 潜母水爆: 2, '潜母水爆+鱼雷': 1, 潜母鱼雷: 0 }[name]);
    assert.notEqual(p[equipIds[2]].type2, 11);
  }
  assert.equal(GO.loadoutVariants(base, p, { hasInstallation: true }).length, 0);
  base.slots[0].ship.lv = 9;
  assert.equal(GO.loadoutVariants(base, p, {}).length, 0);
});

test('a single scout and bombers can compete without taking another submarine’s equipment', () => {
  const pool = inventory(239, 239, 213, 58, 62, 208, 79, 80, 15, 15, 309, 15);
  const c = cand(399, [0, 1]);
  c.slots.push({ ship: ship(375), equipIds: [5, 6, 2] });
  const variants = GO.loadoutVariants(c, pool, {});
  const types = (name) => variants.find((v) => v.name === name).cand.slots.flatMap((sl) => sl.equipIds.map((p) => pool[p].type2));
  assert.equal(types('潜母单水侦+水爆').filter((t) => t === 10).length, 1);
  assert.equal(types('潜母水爆').filter((t) => t === 11).length, 4);
  assert.ok(types('潜母鱼雷').every((t) => t === 5 || t === 32));
  const scarce = GO.loadoutVariants(c, pool.slice(0, -1), {}).find((v) => v.name === '潜母鱼雷');
  assert.equal(scarce.cand.slots.flatMap((sl) => sl.equipIds).filter((p) => pool[p].id === 309).length, 1);
  assert.ok(variants.every((v) => !GO.candHasDuplicatePoolIds(v.cand)));
});

test('high-luck gun alternative preserves special maps and never invents equipment', () => {
  const p = inventory(15, 15, 15, 315, 122, 122, 129);
  const c = cand(961, [0, 1, 2, 3]);
  const [alt] = GO.loadoutVariants(c, p, {});
  assert.equal(gear(alt.cand, p).filter((id) => id === 122).length, 2);
  assert.ok(!GO.candHasDuplicatePoolIds(alt.cand));
  assert.equal(GO.loadoutVariants(c, p.slice(0, 5), {}).length, 0);
  assert.equal(GO.loadoutVariants(c, p, { bossHasSubs: true }).length, 0);
  assert.equal(GO.loadoutVariants(c, p, { bossHasInstallation: true }).length, 0);
  c.slots[0].ship.luck = 39;
  assert.equal(GO.loadoutVariants(c, p, {}).length, 0);
});

test('day S breaks a tie but cannot buy a loss of final S or reach; submarines ignore cost', () => {
  const bits = (n) => new Uint8Array(1000).fill(1, 0, n);
  const a = { bossS: bits(800), bossReach: bits(900), bossDayS: bits(400), compositeCost: bits(900) };
  const b = { ...a, bossDayS: bits(650) };
  assert.equal(GO.loadoutGain(a, b, false, false).key, 'bossDayS');
  assert.equal(GO.loadoutGain(a, { ...b, bossS: bits(790) }, true, false), null);
  assert.equal(GO.loadoutGain(a, { ...b, bossReach: bits(850) }, true, false), null);
  assert.equal(GO.loadoutGain(a, { ...a, bossS: bits(850), bossDayS: bits(0) }, false, false).key, 'bossS');
  assert.equal(GO.loadoutGain(a, { ...a, compositeCost: bits(200) }, false, true), null);
  assert.equal(GO.loadoutGain(a, { ...a, compositeCost: bits(200) }, false, false).key, 'cost');
});

test('multiple search starts rank final S, reach, then day S only for the Boss S objective', () => {
  const row = (i, scalar, bossReach, bossDayS) => ({ i, scalar, rates: { bossS: scalar, bossA: 90, bossReach, bossDayS } });
  const lead = row(0, 80, 92, 50);
  const day = row(1, 80, 92, 70);
  assert.equal(GO._test.pickStart([lead, day], 'bossS'), 1);
  assert.equal(GO._test.pickStart([lead, day], 'bossA'), 0);
  assert.equal(GO._test.pickStart([lead, day, row(2, 80, 94, 20)], 'bossS'), 2);
  assert.equal(GO._test.pickStart([lead, day, row(2, 81, 90, 20)], 'bossS'), 2);
});

test('main, report and resumed day S match the no-night control on every sortie', () => {
  const fleet = [961, 144, 578, 537].map((id) => ship(id, { equips: inventory(122, 122, 315) }));
  const run = (o, report = false) => KS.runMonteCarloKernel(fleet, MAPS['1-2'], ENEMIES,
    { trials: 1024, seed: 4461, hqLevel: 100, useEmpirical: false, collectTrials: true, nightOnBoss: true, ...o }, { report });
  try {
    const day = run({ nightOnBoss: false });
    const main = run({});
    const report = run({}, true);
    const prefix = run({ trials: 333, segKeep: true });
    const resumed = run({ segFrom: 333, segInit: prefix._seg });
    assert.ok(main.trialMetrics.bossDayS.some(Boolean));
    assert.ok(main.trialMetrics.bossS.some((x, i) => x && !main.trialMetrics.bossDayS[i]));
    for (const r of [main, report, resumed]) {
      assert.deepEqual(r.trialMetrics.bossDayS, day.trialMetrics.bossS);
      assert.equal(r.rates.bossDayS, day.rates.bossS);
    }
  } finally { KS.closeAll(); }
});

test('lean final comparisons match the normal kernel for every candidate and trial', () => {
  const fleet = [961, 144, 578, 537].map((id) => ship(id, { equips: inventory(122, 122, 315) }));
  const opts = { trials: 2048, seed: 71242, hqLevel: 100, useEmpirical: false, collectTrials: true,
    nightOnBoss: true, fullHpStart: true, condOverride: 49, retreatOnTaiha: true };
  const jobs = [1, 4].map((formation) => ({ equipped: fleet, opts: { ...opts, formation } }));
  const run = (bossSample) => KS.runManyKernel(jobs, MAPS['1-2'], ENEMIES, { report: false, bossSample });
  try {
    const ref = run();
    for (const mode of ['rates', 'paired', 'pairedCost']) {
      run(mode).forEach((r, i) => {
        if (mode === 'rates') {
          for (const k of ['bossReach', 'bossS', 'bossA', 'bossDayS']) assert.equal(r.rates[k], ref[i].rates[k]);
        } else {
          for (const k of ['bossReach', 'bossS', 'bossDayS']) assert.deepEqual(r.trialMetrics[k], ref[i].trialMetrics[k]);
          if (mode === 'pairedCost') assert.deepEqual(r.trialMetrics.compositeCost, ref[i].trialMetrics.compositeCost);
          else assert.equal(r.trialMetrics.compositeCost, undefined);
        }
      });
    }
  } finally { KS.closeAll(); }
});

test('partial starts capture the original HP and supplies before a ship is reset', () => {
  const d = ship(961, { equips: inventory(122, 122, 315) });
  d.hp -= 4;
  d.fuelPct = 60;
  d.ammoPct = 80;
  const compile = (fullHpStart) => KS.compile(MAPS['1-2'], [{ ships: [d], formation: 1 }],
    { fullHpStart, hqLevel: 100, useEmpirical: false }).meta[0].start;
  assert.equal(compile(true), null);
  const [st] = compile(false);
  assert.equal(st.hp, d.maxHp - 4);
  assert.equal(st.hp, d.hp);
  assert.equal(st.fuel, Math.round(st.fuelMax * 0.6));
  assert.equal(st.ammo, Math.round(st.ammoMax * 0.8));
});
