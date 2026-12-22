'use strict';
const { srcFile } = require('./srcpath'); // (the app's src/rules / src/sim, or the old src/engine)
// 成本表（编译层的一部分，第 2 块）：把 sortie.js 结尾那段「逐场成本」拆成对一个配装不变的查表。
// 一场出击的成本对各舰可加，而每艘舰的修理部分只取决于它结束时的 HP：
//   修理油 = floor(损伤 × 燃料上限 × 0.032)，修理钢 = floor(损伤 × 燃料上限 × 0.06)，修理时间 = calcRepairSeconds，
//   用桶 / 自然入渠的判定与折合桶数由桶规则决定（时间规则 + 曲线 / 时间规则 + 直线 / 旧规则）。
// 所以给每艘舰做一张「HP -> 修理资源、综合成本里的修理部分、是否用桶、折合桶数」的表，内核按结束时的 HP 查表求和；
// 油弹消耗是整数（每战按整数单位扣），已婚舰补给打 85 折，也在内核里用整数算。
// 定价规则本身不在这里重写：resolveTimeRule / naturalBucketFraction / classifyRepair / calcRepairSeconds 直接调用引擎的函数。
// （发布目录 kcsim-dist）开发目录里的 cost.js 直接运行 = 与 JS 引擎逐场成本的自检；它要 JS 的逐场模拟（对拍参照），发布目录里删掉了。
const path = require('path');
const { loadEngine, SIM_DIR } = require('./compile');

let CM0 = null;   // （第 9 块之五：只解析一次——编译配装的热路径上每个配装都要用）
function costModel() { return CM0 || (CM0 = require(srcFile(SIM_DIR, 'engine/costModel.js'))); }

// fleet = cloneShipForSortie 的结果；opts = 传给 runMonteCarlo / simulateOneSortie 的成本选项
function buildCostTables(fleet, opts = {}) {
  const E = loadEngine(); const CM = costModel(); const C = E.combat; const S = E.sortie;
  const legacy = opts.bucketRule === 'legacy';
  const time = legacy ? null : (opts._timeRule || CM.resolveTimeRule(opts));
  const curve = !!(time && time.curve);
  const timeT = legacy ? 0 : (opts.bucketMinutes != null && opts.bucketMinutes !== '' ? Number(opts.bucketMinutes) : CM.DEFAULT_BUCKET_MINUTES);
  const legacyRule = legacy && opts.bucketMinMinutes > 0 ? { minMinutes: Number(opts.bucketMinMinutes), cvChuuha: !!opts.bucketCvChuuha } : null;
  const rwIn = opts.resourceWeights;
  const rw = rwIn ? CM.fillResourceWeights(rwIn) : { fuel: 1, ammo: 1, steel: 1, bauxite: 3 };
  const bucketWeight = time ? time.bucketCost : (opts.bucketCost != null ? Number(opts.bucketCost) : CM.DEFAULT_BUCKET_COST);
  const minuteWeight = time ? time.perMinute : (opts.repairMinuteCost != null ? Number(opts.repairMinuteCost) : CM.DEFAULT_REPAIR_MINUTE_COST);
  const ships = fleet.map((s) => {
    const n = s.maxHp + 1, fMax = s.fuelMax || 25, aMax = s.ammoMax || 25;
    const t = { maxHp: s.maxHp, fMax, aMax, married: (s.lv || 1) >= 100, repFuel: new Int32Array(n), repSteel: new Int32Array(n), repSec: new Int32Array(n),
      bucket: new Uint8Array(n), natural: new Float64Array(n), res: new Float64Array(n), comp: new Float64Array(n) };
    for (let hp = 1; hp < s.maxHp; hp++) {   // hp = 0（击沉）与满血：全 0
      const dmg = s.maxHp - hp, probe = { ...s, hp };
      const sec = S.calcRepairSeconds(probe);
      t.repFuel[hp] = Math.floor(dmg * fMax * 0.032); t.repSteel[hp] = Math.floor(dmg * fMax * 0.06); t.repSec[hp] = sec;
      let unbucketedSec = 0;
      if (!legacy) {
        if (curve ? sec >= timeT * 60 : sec > timeT * 60) t.bucket[hp] = 1;
        else { unbucketedSec = sec; if (curve) t.natural[hp] = CM.naturalBucketFraction(sec / 60, time); }
      } else if (legacyRule) {
        const kind = CM.classifyRepair(probe, sec, legacyRule);
        if (kind === 'bucketTaiha' || kind === 'bucketChuuha') t.bucket[hp] = 1; else unbucketedSec = sec;
      } else if (C.isChuuhaOrWorse(probe)) t.bucket[hp] = 1;
      else unbucketedSec = sec;
      t.res[hp] = rw.fuel * t.repFuel[hp] + rw.steel * t.repSteel[hp];
      t.comp[hp] = curve ? (t.bucket[hp] + t.natural[hp]) * bucketWeight : t.bucket[hp] * bucketWeight + (unbucketedSec / 60) * minuteWeight;
    }
    return t;
  });
  return { ships, rw, bucketWeight, minuteWeight, curve };
}

// 一场出击的成本。state = 每艘舰 { hp, fuelLost, ammoLost（整数单位）, urFuel, urAmmo, refundFuel, refundAmmo }；extra = { jetSteel, bauxCost }
function sortieCost(T, state, extra = {}) {
  let fuel = 0, ammo = 0, repFuel = 0, repSteel = 0, buckets = 0, natural = 0, comp = 0;
  state.forEach((st, i) => {
    const t = T.ships[i];
    if (!(st.hp > 0)) { fuel += (st.urFuel || 0) - (st.refundFuel || 0); ammo += (st.urAmmo || 0) - (st.refundAmmo || 0); return; }
    const resupply = (lost) => (t.married && lost > 1 ? Math.floor((lost * 85) / 100) : lost);
    // （第 9 块之五（9e）：用户 2026-12-20 定洋上补给一律照扣——max(0, 补给(消耗)) + 洋上补给，同 sortie.js 的新口径；满状态出发时消耗 >= 0，与原来的式子相同）
    fuel += Math.max(0, resupply(st.fuelLost)) + (st.urFuel || 0);
    ammo += Math.max(0, resupply(st.ammoLost)) + (st.urAmmo || 0);
    repFuel += t.repFuel[st.hp]; repSteel += t.repSteel[st.hp]; buckets += t.bucket[st.hp]; natural += t.natural[st.hp]; comp += t.comp[st.hp];
  });
  const jetSteel = extra.jetSteel || 0, baux = extra.bauxCost || 0;
  let resourceCost = T.rw.fuel * (fuel + repFuel) + T.rw.ammo * ammo + T.rw.steel * (repSteel + jetSteel) + T.rw.bauxite * baux;
  // 第 8 块（上）：基地航空队的成本（extra.lbas = 引擎逐场结果的 lbasCost：出击消耗 + 补充 + 噴式钢 + 空袭的资源损失），按资源权重加在后面（同 sortie.js）
  const lc = extra.lbas;
  if (lc) resourceCost += T.rw.fuel * lc.fuel + T.rw.ammo * lc.ammo + T.rw.steel * lc.steel + T.rw.bauxite * lc.bauxite;
  // 第 8 块（下之一）：支援舰队的成本（extra.support = 引擎逐场结果的 supportCost：每次出击的消耗 + 被击坠的飞机 5 铝 / 架），加在陆航之后（同 sortie.js）
  const sc = extra.support;
  if (sc) resourceCost += T.rw.fuel * sc.fuel + T.rw.ammo * sc.ammo + T.rw.bauxite * sc.bauxite;
  return { fuelCost: fuel, ammoCost: ammo, repairFuel: repFuel, repairSteel: repSteel, bucketsUsed: buckets, naturalBuckets: natural, resourceCost, compositeCost: resourceCost + comp };
}

module.exports = { buildCostTables, sortieCost };

