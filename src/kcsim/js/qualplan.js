'use strict';
// 资格核对集的「批清单」建议（随包；参考实现，应用可以照它写自己的）。本文件不含任何舰队数据：舰队全部来自调用方（用户的港区），这里只引用、不复制。
//
//   const QP = require('./qualplan');
//   const plan = QP.planQualSet({ fleets, roster, lbas, support, hqLevel });           // 纯函数：只排批，不编译
//   const { batches, skipped } = QP.compileQualPlan(plan);                            // 编译（每个配装单独 try：编译层拒绝的配装跳过，见下）
//   const r = await require('./qualset').buildQualSetAsync(batches, file);           // 算期望值、写核对集
//
// planQualSet(input) -> { batches, practice, skipped, estimate }
//   input.fleets   第 1~4 舰队：[舰定义数组 | null, …]（同出击的 loadouts[].ships：港区的舰对象，例如 portLoader 的 shipByRosterId 取出来的）。
//                  空舰队 / null 跳过；超过 6 艘（遊撃部隊 7 艘）编译层不收，整支跳过（skipped 里写明）。
//   input.roster   可选：港区的全部舰（舰定义数组）。给了就按舰种 / 当前的装备挑几支「能力舰队」（夜间瑞云 / 航空战舰、空母、潜艇、对潜、水面重巡战舰；
//                  各取等级最高的至多 6 艘），让用户拥有、但不在第 1~4 舰队里的机制也进核对集（寻优会从整个港区挑舰）。不给就只用 fleets
//   input.extra    可选：应用另给的舰队（例如寻优的候选），[舰定义数组 …]，排在 roster 的能力舰队之后
//   input.lbas     可选：基地航空队（出击选项 lbas 的格式）。函数 (mapId) => lbas | [lbas…] | null，或 { [mapId]: lbas | [lbas…] }；没有就不带陆航。
//                  给数组 = 几种配置各成一个配装（建议：缺省的集中 Boss 一种 + 分开打两个节点一种：用上输出记录里陆航各目标节点的几个槽）
//                  （有陆航的正式图：LBAS_MAPS。B 侧可以用引擎的 lbas.lbasOptionsFromPort(port, mapDef) 按图从港区的基地生成）
//   input.support  可选：支援舰队（出击选项 support 的格式 { node?: { ships, cond }, boss?: { ships, cond } }），或数组 / 函数 (mapId) => support | [support…] | null；没有就不带
//                  （能派支援的正式图：SUPPORT_MAPS；支援舰与出击舰队有同一艘舰时编译层拒绝，那个配装跳过、照样有不带支援的那个）
//   input.hqLevel  司令部等级（缺省 100）；input.limits 上限（缺省 qualset.js 的 LIMITS）；input.trials（缺省 4096，只用于按场数上限估算）
//   返回
//     batches  [{ name, map, opts, loadouts: [{ fleet, ships, formation, condOverride?, fullHpStart?, lbas?, support? }] }]   出击批（按优先级排好）
//              fleet = 来源的标签（'F1'~'F4' = 第几舰队，'R:空母' 之类 = roster 的能力舰队，'X1'… = extra）；ships 是输入数组本身（引用）
//     practice [{ name, enemy: { fleet, ships }, loadouts: [{ fleet, ships, formation, enemyFormation, night }] }]   演习批（一支对手一批；对手 = 用户自己的另一支舰队）
//     skipped  [{ what, why }]，estimate { batches, loadouts, sorties }（编译前的上限估算：编译层拒绝的配装只会更少）
//
// compileQualPlan(plan, deps?) -> { batches: [{ name, MP, FP, nLoad }], skipped: [{ name, why }], ms }
//   每批 compileMap 一次，配装逐个 compileLoadouts（拒绝的跳过，记进 skipped），按顺序拼起来（与一次编译整批逐字节相同）；没有配装剩下的批整批跳过。
//   deps 可换编译层：{ kc（compile.js）, pvc（pvp_compile.js）, mapDef(mapId) }，缺省 require 本目录的 compile.js / pvp_compile.js（引擎目录照 KC_SIM_DIR）。
//
// 排批的规则（覆盖面依据见 README「资格核对集 / 覆盖面」）：
//   1. 演习：每支可用舰队轮流当对手，其余舰队打它（夜战），第一支另加一个昼战的配装。
//   2. 核心图（CORE_MAPS，按顺序）× 每支舰队：阵型按（图，舰队）轮换 1~6，士气 / 出发状态也轮换；有陆航 / 支援的图另加带陆航 / 支援的配装；
//      标了 nr 的图批选项不撤退（retreatOnTaiha: false，弱舰队也走得深），标了 fin 的另加一批最终阶段（gaugePhase 'final'），标了 gl 的另加一批剩余击沉数 2（gaugeLeft）；
//      KT_TARGETS 里的图批选项带击沉目标（metricTargets：按舰种数击沉）。
//   3. roster 的能力舰队、extra：同样排在核心图上（另成一批：图名 + '~r'；陆航 / 支援只带第一种配置）。
//   4. 第 2 步里 fin / gl 的那几批（同一张图换阶段 / 剩余击沉数）。
//   5. 其余正式图（OTHER_MAPS）× 第 1~4 舰队：上限内能放多少放多少。
//   截：每批最多 limits.maxLoadPerBatch 个配装（按上面的顺序留前面的），批数 / 总场数超过上限的部分按批的顺序去掉（同 qualset.js 的规则；qualset.js 编完之后再按同样的规则截一次）。
// 上限（qualset.js 也用这一份）：目标是首次生成在普通 8 线程 CPU 上 10~20 秒以内（依据见 README）
const LIMITS = Object.freeze({ maxBatches: 64, maxLoadPerBatch: 16, maxSorties: 786432 });
// 核心图：[图, 标记]。覆盖：敌联合舰队 + 夜战点 + 空袭点 + 陆航（6-5）、陆上型三种 + 空袭点 + 陆航（6-4）、陆上型 / PT / 史实补正（7-5-1）、运输 + PT + 史实补正 + 支援（5-6-1）、
// 北方迷彩 / 北方棲姫（3-5）、史实补正 + 潜艇 + 陆航（7-4）、航空战点 + 资源点 + 潜艇（1-6）、夜战点 + 支援（5-3、5-5）、航空战点 + 空袭点 + 支援（5-2）、
// PT（7-3-1）、潜艇（1-5）、涡潮 + 资源点（2-4）、经验编成（4-5，em = 用引擎自带的种子表：结果不随本机记录变）
const CORE_MAPS = [['6-5', 'nr fin gl'], ['6-4', 'nr'], ['7-5-1', 'nr fin'], ['5-6-1', 'nr'], ['3-5', 'nr'], ['7-4', 'nr'], ['1-6', ''], ['5-3', 'nr'], ['5-5', 'nr'],
  ['5-2', ''], ['7-3-1', 'nr'], ['1-5', ''], ['2-4', ''], ['4-5', 'em']];
const OTHER_MAPS = ['7-5-3', '5-6-3', '5-4', '7-2-2', '6-1', '6-2', '6-3', '4-2', '4-3', '4-4', '5-1', '2-5', '2-3', '3-4', '7-1', '7-3-2', '7-5-2', '5-6-2', '7-2-1',
  '4-1', '3-1', '3-2', '3-3', '2-1', '2-2', '1-1', '1-2', '1-3', '1-4'];
const LBAS_MAPS = ['6-5', '6-4', '7-4'];
const SUPPORT_MAPS = ['5-1', '5-2', '5-3', '5-4', '5-5', '5-6-1', '5-6-2', '5-6-3'];
const EM_OPTS = { useEmpirical: true, compSource: 'seed' };
// 击沉目标（metricTargets）的舰种：游戏的舰种编号（不是舰队数据）
const KT_TARGETS = { '6-5': [9, 12, 7, 11, 18], '1-5': [13, 14], '4-5': [3, 5], '5-5': [15, 2, 3, 4, 5, 6] };
const COND = [49, 85, 30, 53];   // 士气轮换：普通 / 闪 / 橙（命中 · 回避的士气补正）/ 刚过 50

// 能力舰队（从 roster 按舰种 / 当前的装备挑；只用舰定义的 stype、lv、equips[].type2 这几个字段）
const isSeaplaneBomber = (e) => e && (e.type2 === 11 || e.type2 === 45);   // 水上爆撃機 / 水上戦闘機
const hasType = (s, pred) => (s.equips || []).concat(s.exEquip ? [s.exEquip] : []).some((e) => e && pred(e));
const CAPS = [
  ['航空水上', (s) => (s.stype === 6 || s.stype === 10) && hasType(s, isSeaplaneBomber)],
  ['空母', (s) => s.stype === 7 || s.stype === 11 || s.stype === 18],
  ['潜艇', (s) => s.stype === 13 || s.stype === 14],
  ['对潜', (s) => (s.stype === 1 || s.stype === 2 || s.stype === 3 || s.stype === 21) && hasType(s, (e) => e.type2 === 14 || e.type2 === 15 || e.type2 === 40)],
  ['水面', (s) => s.stype === 5 || s.stype === 6 || s.stype === 8 || s.stype === 9 || s.stype === 10],
];
function capabilityFleets(roster) {
  const out = [];
  for (const [label, pred] of CAPS) {
    const pick = roster.filter((s) => s && pred(s)).slice().sort((a, b) => (Number(b.lv) || 0) - (Number(a.lv) || 0) || (Number(a.rosterId) || 0) - (Number(b.rosterId) || 0)).slice(0, 6);
    if (pick.length) out.push({ fleet: 'R:' + label, ships: pick });
  }
  return out;
}
// 陆航 / 支援的输入 -> 这张图的配置数组（函数 / 按图的对象 / 单个配置 / 配置数组）
const isCfg = (v) => v && typeof v === 'object' && !Array.isArray(v) && ('node' in v || 'boss' in v || 'squadrons' in v);
const pickCfgs = (v, mapId) => { const x = typeof v === 'function' ? v(mapId) : v && typeof v === 'object' && !Array.isArray(v) && !isCfg(v) ? v[mapId] : v; return (Array.isArray(x) ? x : [x]).filter(isCfg); };

function planQualSet(input = {}) {
  const lim = { ...LIMITS, ...(input.limits || {}) }, trials = input.trials || 4096, hq = input.hqLevel || 100;
  const skipped = [];
  const usable = (ships, label) => {
    if (!Array.isArray(ships) || !ships.filter(Boolean).length) { skipped.push({ what: label, why: '空舰队' }); return null; }
    if (ships.filter(Boolean).length > 6) { skipped.push({ what: label, why: `${ships.length} 艘（超过 6 艘的编成编译层不收）` }); return null; }
    if (ships.some((s) => !s)) { skipped.push({ what: label, why: '舰队里有空位（null）' }); return null; }
    return ships;
  };
  const fleets = [];
  (input.fleets || []).forEach((f, i) => { const s = usable(f, `第 ${i + 1} 舰队`); if (s) fleets.push({ fleet: `F${i + 1}`, ships: s }); });
  const extra = [];
  if (Array.isArray(input.roster) && input.roster.length) for (const c of capabilityFleets(input.roster)) extra.push(c);
  (input.extra || []).forEach((f, i) => { const s = usable(f, `extra[${i}]`); if (s) extra.push({ fleet: `X${i + 1}`, ships: s }); });
  const batches = [], practice = [], variants = [];
  const baseOpts = { hqLevel: hq, useEmpirical: false };
  // 1. 演习
  if (fleets.length >= 2) fleets.forEach((enemy, j) => {
    const allies = fleets.filter((_, i) => i !== j);
    const los = allies.map((a, k) => ({ fleet: a.fleet, ships: a.ships, formation: [1, 3, 2][k % 3], enemyFormation: 'auto', night: true }));
    los.push({ fleet: allies[0].fleet, ships: allies[0].ships, formation: 4, enemyFormation: 'auto', night: false });
    practice.push({ name: `PVP-${enemy.fleet}`, enemy: { fleet: enemy.fleet, ships: enemy.ships }, loadouts: los });
  });
  // 2. 核心图 × 舰队
  const loOf = (f, mi, fi, mapId, extraLo = {}) => {
    const lo = { fleet: f.fleet, ships: f.ships, formation: 1 + ((mi + fi) % 6) };
    const c = COND[(mi + fi) % COND.length]; if (c !== 49) lo.condOverride = c;
    return { ...lo, ...extraLo };
  };
  const mapBatch = (mapId, mi, group, tag, opts, into = batches, maxCfg = Infinity) => {
    const los = [];
    group.forEach((f, fi) => {
      los.push(loOf(f, mi, fi, mapId));
      if (LBAS_MAPS.includes(mapId)) pickCfgs(input.lbas, mapId).slice(0, maxCfg).forEach((lb, k) => los.push(loOf(f, mi + 1 + k, fi, mapId, { lbas: lb })));
      if (SUPPORT_MAPS.includes(mapId)) pickCfgs(input.support, mapId).slice(0, maxCfg).forEach((su, k) => los.push(loOf(f, mi + 2 + k, fi, mapId, { support: su })));
    });
    // 出发状态 = 港区的当前状态（HP / 油弹）：第一支舰队一个
    if (group.length && !tag) los.push(loOf(group[0], mi + 3, 0, mapId, { fullHpStart: false }));
    if (los.length) into.push({ name: mapId + tag, map: mapId, opts, loadouts: los });
  };
  if (fleets.length) CORE_MAPS.forEach(([mapId, flags], mi) => {
    const f = flags.split(' ');
    const o = { ...baseOpts, ...(f.includes('em') ? EM_OPTS : {}), ...(f.includes('nr') ? { retreatOnTaiha: false } : {}), ...(KT_TARGETS[mapId] ? { metricTargets: { stypes: KT_TARGETS[mapId], scope: 'all' } } : {}) };
    mapBatch(mapId, mi, fleets, '', o);
    if (f.includes('fin')) mapBatch(mapId, mi + 1, fleets, '~fin', { ...o, gaugePhase: 'final' }, variants);
    if (f.includes('gl')) mapBatch(mapId, mi + 2, fleets, '~gl2', { ...o, gaugeLeft: 2 }, variants);
  });
  // 3. 能力舰队 / extra
  if (extra.length) CORE_MAPS.forEach(([mapId, flags], mi) => {
    const f = flags.split(' ');
    mapBatch(mapId, mi + 2, extra, '~r', { ...baseOpts, ...(f.includes('em') ? EM_OPTS : {}), ...(f.includes('nr') ? { retreatOnTaiha: false } : {}) }, batches, 1);
  });
  batches.push(...variants);
  // 4. 其余正式图
  if (fleets.length) OTHER_MAPS.forEach((mapId, mi) => mapBatch(mapId, mi + 5, fleets, '', { ...baseOpts, retreatOnTaiha: false }));
  // 截（同 qualset.js：每批前 maxLoadPerBatch 个；按顺序累计场数 / 批数）。演习排在前面
  const all = [...practice.map((p) => ({ kind: 'pvp', b: p })), ...batches.map((b) => ({ kind: 'map', b }))];
  let sorties = 0, nb = 0; const keepP = [], keepB = [];
  for (const { kind, b } of all) {
    if (b.loadouts.length > lim.maxLoadPerBatch) { skipped.push({ what: b.name, why: `每批最多 ${lim.maxLoadPerBatch} 个配装：去掉后 ${b.loadouts.length - lim.maxLoadPerBatch} 个` }); b.loadouts = b.loadouts.slice(0, lim.maxLoadPerBatch); }
    if (nb >= lim.maxBatches) { skipped.push({ what: b.name, why: `批数上限 ${lim.maxBatches}` }); continue; }
    const fit = Math.floor((lim.maxSorties - sorties) / trials);
    if (fit < b.loadouts.length) {
      if (fit <= 0) { skipped.push({ what: b.name, why: `总场数上限 ${lim.maxSorties}` }); continue; }
      skipped.push({ what: b.name, why: `总场数上限 ${lim.maxSorties}：只留前 ${fit} 个配装` }); b.loadouts = b.loadouts.slice(0, fit);
    }
    sorties += b.loadouts.length * trials; nb++;
    (kind === 'pvp' ? keepP : keepB).push(b);
  }
  return { batches: keepB, practice: keepP, skipped, estimate: { batches: nb, loadouts: sorties / trials, sorties } };
}

// ---- 编译（应用也可以自己编：每个配装单独 try，拒绝的跳过）----
function compileQualPlan(plan, deps = {}) {
  const t0 = Date.now();
  const kc = deps.kc || require('./compile');
  const pvc = deps.pvc || require('./pvp_compile');
  const mapDefOf = deps.mapDef || ((id) => kc.loadEngine().maps.MAPS[id]);
  const out = [], skipped = [];
  const L_N = kc.K.L_N;
  const cat = (parts) => { const f = new Float32Array(parts.length * L_N); parts.forEach((p, i) => f.set(p, i * L_N)); return f; };
  // 演习：compilePractice 一次只编一个配装（对手相同），MP 取第一个成功的（同一支对手的 MP 相同：不同就单独成批）
  for (const p of plan.practice || []) {
    const groups = new Map();
    for (const [i, lo] of p.loadouts.entries()) {
      try {
        const b = pvc.compilePractice([{ ships: lo.ships, formation: lo.formation, enemyFormation: lo.enemyFormation, night: lo.night, fullHp: true }], p.enemy.ships, {});
        const key = Buffer.from(b.MP.buffer, b.MP.byteOffset, b.MP.byteLength).toString('base64');
        if (!groups.has(key)) groups.set(key, { MP: b.MP, parts: [] });
        groups.get(key).parts.push(b.FP);
      } catch (e) { skipped.push({ name: `${p.name}#${i}（${lo.fleet}）`, why: e.message }); }
    }
    let g = 0;
    for (const { MP, parts } of groups.values()) out.push({ name: groups.size > 1 ? `${p.name}.${++g}` : p.name, MP, FP: cat(parts), nLoad: parts.length });
  }
  for (const b of plan.batches || []) {
    const mapDef = mapDefOf(b.map);
    if (!mapDef) { skipped.push({ name: b.name, why: `没有地图 ${b.map}` }); continue; }
    let ctx;
    try { ctx = kc.compileMap(mapDef, b.opts); } catch (e) { skipped.push({ name: b.name, why: e.message }); continue; }
    const parts = [];
    for (const [i, lo] of b.loadouts.entries()) {
      const { fleet, ...l } = lo;
      try { parts.push(kc.compileLoadouts(ctx, [l]).FP); } catch (e) { skipped.push({ name: `${b.name}#${i}（${fleet}）`, why: e.message }); }
    }
    if (parts.length) out.push({ name: b.name, MP: ctx.MP, FP: cat(parts), nLoad: parts.length });
    else skipped.push({ name: b.name, why: '没有能编译的配装' });
  }
  return { batches: out, skipped, ms: Date.now() - t0 };
}

module.exports = { planQualSet, compileQualPlan, capabilityFleets, CORE_MAPS, OTHER_MAPS, LBAS_MAPS, SUPPORT_MAPS, KT_TARGETS, LIMITS };
