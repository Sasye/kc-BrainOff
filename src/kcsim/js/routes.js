'use strict';
// 分歧表：把地图的 route(cur, fleet, hq, calcLoS, ctx) 函数（任意 JS 代码）变成内核能查的表。
// 做法是「探测」而不是重写规则：
//   1) 从出击点出发沿所有可能的路径展开；每到一处，把 Math.random 换成给定的 u，二分出各出口对应的 u 区间（= 概率）。
//      ctx.visited 传真实的已走路径，所以「经过 X 之后走 Y」这类依赖历史的分歧（4-5、5-5、5-6、7-4）也能探到。
//   2) 自底向上合并「所在节点相同、之后的走法也完全相同」的状态，得到最小的状态表。没有历史依赖的图，状态数 = 节点数。
// 前提（不满足就抛出 unsupported，由调用方决定退回 JS 引擎）：随机数只用于顺序的阈值判断；分歧只依赖编成 / 索敌 / 已走路径，
// 不依赖战斗中才变的东西。舰被击沉后的编成变化（只在不撤退时）：第 9 块之二起由 buildRouteTableMasks 按「可能的幸存舰集合」另外展开（见文件末尾）。
const { loadEngine, withRandom } = require('./compile');

const unsupported = (msg) => Object.assign(new Error('内核不支持: ' + msg), { unsupported: true });

// 在 (cur, visited) 处探测：返回 [{ next, p }]（同一去向已合并）。
// 一次 route() 可能依次取多个随机数（如 3-4 的 F：「47% 去 J，否则 35% 去 G，否则……」）。按取数顺序逐层探测：
// 固定前面几个随机数（各取所在区间的中点），扫第 k 个，把 [0,1) 切成「直接得出去向」和「还要再取一个」的区间，后者递归。
// 假定同一区间内后续的走法不依赖这个随机数的具体值（顺序阈值判断都满足）。
function probeAt(E, mapDef, cur, fleet, hq, visited, choices, gaugePhase) {
  const ctx = E.routeKit.makeRouteCtx(mapDef, visited.slice(), choices, gaugePhase);
  const MORE = Symbol('more');
  const call = (seq) => {
    let n = 0;
    const r = withRandom(() => { const u = n < seq.length ? seq[n] : 0.5; n++; return u; }, () => mapDef.route(cur, fleet, hq, E.combat.calcFleetLoS33, ctx));
    return { r: r || null, n };
  };
  const out = new Map();   // 去向 -> 概率
  const add = (next, p) => out.set(next, (out.get(next) || 0) + p);
  const level = (prefix, weight) => {
    if (prefix.length > 6) throw unsupported(`${mapDef.id} 分歧 ${cur} 连续取了 6 个以上随机数`);
    const k = prefix.length;
    const at = (u) => { const c = call(prefix.concat([u])); return c.n > k + 1 ? MORE : c.r; };
    const G = 64; const pts = []; for (let i = 0; i <= G; i++) pts.push(Math.min(i / G, 1 - 2 ** -40));
    const vals = pts.map(at);
    const segs = []; let start = 0, curVal = vals[0];
    for (let i = 1; i <= G; i++) {
      if (vals[i] !== curVal) {
        let lo = pts[i - 1], hi = pts[i];
        for (let j = 0; j < 44; j++) { const mid = (lo + hi) / 2; if (at(mid) === curVal) lo = mid; else hi = mid; }
        segs.push({ v: curVal, lo: start, hi }); start = hi; curVal = vals[i];
      }
    }
    segs.push({ v: curVal, lo: start, hi: 1 });
    for (const sg of segs) {
      if (!(sg.hi > sg.lo)) continue;
      if (sg.v === MORE) level(prefix.concat([(sg.lo + sg.hi) / 2]), weight * (sg.hi - sg.lo));
      else add(sg.v, weight * (sg.hi - sg.lo));
    }
  };
  if (call([]).n === 0) return [{ next: call([]).r, p: 1 }];   // 不取随机数：确定的去向
  level([], 1);
  return [...out.entries()].map(([next, p]) => ({ next, p })).filter((e) => e.p > 0);
}

// 节点走到这里出击就结束（不再问分歧）
function isTerminal(node) { return !node || node.type === 'boss' || !!node.isDeadEnd || !!node.isGoal || !!node.unsupported; }

// 返回 { states: [{ node: 节点 id 或 'START', edges: [{ p, to: 状态下标 或 -1 }] }], start: 0, paths: 展开的路径数 }
function buildRouteTable(mapDef, fleet, opts = {}) {
  const E = loadEngine();
  const hq = opts.hqLevel || 100, gaugePhase = opts.gaugePhase || 'pre';
  const choices = (mapDef.choices || opts.routeChoices != null) ? E.routeKit.resolveRouteChoices(mapDef, opts.routeChoices) : null;
  const maxSteps = opts.maxSteps || 14;
  let paths = 0;
  const sigIds = new Map(); const states = [];
  // 展开：返回该（节点，已走路径）之下的状态下标（已按签名去重）
  const expand = (cur, visited) => {
    if (++paths > 20000) throw unsupported(`${mapDef.id} 的路径数过多`);
    let edges = [];
    const node = cur === 'START' ? null : mapDef.nodes[cur];
    if (cur !== 'START' && !node) throw unsupported(`${mapDef.id} 分歧走到了不存在的节点 ${cur}`);
    if ((cur === 'START' || !isTerminal(node)) && visited.length < maxSteps) {
      const byTo = new Map();   // 去向状态相同的出口合并
      for (const sg of probeAt(E, mapDef, cur, fleet, hq, visited, choices, gaugePhase)) {
        const to = sg.next == null ? -1 : expand(sg.next, visited.concat([sg.next]));
        byTo.set(to, (byTo.get(to) || 0) + sg.p);
      }
      edges = [...byTo.entries()].map(([to, p]) => ({ p, to })).sort((x, y) => x.to - y.to);
    }
    const sig = cur + '>' + edges.map((e) => e.to + ':' + e.p.toFixed(12)).join(',');
    if (!sigIds.has(sig)) { sigIds.set(sig, states.length); states.push({ node: cur, edges }); }
    return sigIds.get(sig);
  };
  const start = expand('START', []);
  // 把出击点挪到 0 号
  const order = [start, ...states.map((_, i) => i).filter((i) => i !== start)];
  const pos = new Map(order.map((old, i) => [old, i]));
  return { states: order.map((old) => ({ node: states[old].node, edges: states[old].edges.map((e) => ({ p: e.p, to: e.to < 0 ? -1 : pos.get(e.to) })) })), start: 0, paths };
}

// ---- 第 9 块之二（9b）：不撤退时按幸存舰重判分歧 ----
// JS 引擎（sortie.js 的出击循环开头）：有舰被击沉（hp <= 0，只在 retreatOnTaiha = false 时会发生）之后，route() 拿到的是幸存舰（allyFleet.filter(hp > 0)），
// 分歧的舰种计数 / 速度 / 电探 / 编成、索敌 33 式（2 × (6 − 舰数) 与各装备项）都只看幸存舰。旗舰不会沉（旗舰大破必撤，带应急修理进击时下一战开始就发动）。
// 这里对每个「可能的幸存舰集合」（存活位图 m，旗舰的位必须在：n 艘的舰队 2^(n-1) 种）探测，在同一套状态编号上给出每个 m 的出口：
//   展开仍按路径（cur, visited）走，每处对所有 m 探测，去向取所有 m 的并集；状态的签名 = 节点 + 每个 m 的出口（去向状态 + 概率），
//   所以同一个状态在任何幸存舰集合下之后的走法都相同（比满编的表细分，不会更粗）。随后把「全部状态上出口都相同」的 m 并成一类（= 一张分歧表）。
// 返回 { states: [{ node, em: [每个 m 的出口] , rep: 第一次走到它的路径 }], masks: [m...], classOf: Map(m -> 类), classes: [[m...]], fullMask, paths }
function buildRouteTableMasks(mapDef, fleet, opts = {}) {
  const E = loadEngine();
  const hq = opts.hqLevel || 100, gaugePhase = opts.gaugePhase || 'pre';
  const choices = (mapDef.choices || opts.routeChoices != null) ? E.routeKit.resolveRouteChoices(mapDef, opts.routeChoices) : null;
  const maxSteps = opts.maxSteps || 14;
  const n = fleet.length, fullMask = (1 << n) - 1;
  const masks = []; for (let m = 1; m <= fullMask; m++) if (m & 1) masks.push(m);   // 旗舰（0 号）总在
  const subs = masks.map((m) => fleet.filter((_, i) => (m >> i) & 1));
  let paths = 0, probes = 0;
  const sigIds = new Map(); const states = [];
  const expand = (cur, visited) => {
    if (++paths > 20000) throw unsupported(`${mapDef.id} 的路径数过多（按幸存舰展开）`);
    let em = masks.map(() => []);
    const node = cur === 'START' ? null : mapDef.nodes[cur];
    if (cur !== 'START' && !node) throw unsupported(`${mapDef.id} 分歧走到了不存在的节点 ${cur}`);
    if ((cur === 'START' || !isTerminal(node)) && visited.length < maxSteps) {
      // 每个 m 都探一次（route() 是任意代码，看不出它用了编成的哪一部分；相同的结果到最后按类合并）
      const pr = subs.map((f) => { probes++; return probeAt(E, mapDef, cur, f, hq, visited, choices, gaugePhase); });
      const kids = new Map();
      for (const p of pr) for (const sg of p) if (sg.next != null && !kids.has(sg.next)) kids.set(sg.next, -1);
      for (const k of [...kids.keys()]) kids.set(k, expand(k, visited.concat([k])));
      em = pr.map((p) => {
        const byTo = new Map();
        for (const sg of p) { const to = sg.next == null ? -1 : kids.get(sg.next); byTo.set(to, (byTo.get(to) || 0) + sg.p); }
        return [...byTo.entries()].map(([to, q]) => ({ p: q, to })).sort((x, y) => x.to - y.to);
      });
    }
    const sig = cur + '>' + em.map((ed) => ed.map((e) => e.to + ':' + e.p.toFixed(12)).join(',')).join('|');
    if (!sigIds.has(sig)) { sigIds.set(sig, states.length); states.push({ node: cur, em, rep: visited.slice() }); }
    return sigIds.get(sig);
  };
  const start = expand('START', []);
  const order = [start, ...states.map((_, i) => i).filter((i) => i !== start)];
  const pos = new Map(order.map((old, i) => [old, i]));
  const out = order.map((old) => ({ node: states[old].node, rep: states[old].rep, em: states[old].em.map((ed) => ed.map((e) => ({ p: e.p, to: e.to < 0 ? -1 : pos.get(e.to) }))) }));
  // 类：全部状态上出口（去向 + 概率到 1e-12）都相同的 m
  const classes = [], classOf = new Map(), keyOf = new Map();
  masks.forEach((m, k) => {
    const key = out.map((st) => st.em[k].map((e) => e.to + ':' + e.p.toFixed(12)).join(',')).join('|');
    if (!keyOf.has(key)) { keyOf.set(key, classes.length); classes.push([]); }
    const c = keyOf.get(key); classes[c].push(m); classOf.set(m, c);
  });
  return { states: out, masks, classOf, classes, fullMask, paths, probes };
}

module.exports = { buildRouteTable, buildRouteTableMasks, probeAt, isTerminal };

// 直接运行：对所有地图做一次普查（用 qual/fleets.js 的几支合成测试舰队），看哪些图的分歧能做成表、状态数多少
if (require.main === module) {
  const E = loadEngine();
  const { loadFleets } = require('../qual/fleets');   // （发布目录：测试舰队在 qual/）
  const fleets = loadFleets();
  for (const id of Object.keys(E.maps.MAPS)) {
    const mapDef = E.maps.MAPS[id]; const nodes = Object.keys(mapDef.nodes).length; const row = [];
    for (const name of ['mixed', 'dd6', 'bbca']) {
      const fleet = fleets[name].map((d) => E.combat.cloneShipForSortie(d, false));
      try { const t = buildRouteTable(mapDef, fleet, {}); const maxOut = Math.max(...t.states.map((s) => s.edges.length)); row.push(`${name}: ${t.states.length} 状态 / ${t.paths} 路径 / 最多 ${maxOut} 出口`); }
      catch (e) { row.push(`${name}: ${e.unsupported ? e.message : 'ERROR ' + e.message}`); }
    }
    console.log(`${id}（${nodes} 节点） ${row.join(' | ')}`);
  }
}
