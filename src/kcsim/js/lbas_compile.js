'use strict';
const { srcFile } = require('./srcpath'); // (the app's src/rules / src/sim, or the old src/engine)
// 第 8 块（上）：基地航空队的编译层（compile.js 的 compileBatch 调用）。
// 规则都在引擎的 lbas.js / lbasData.js 里：这里能直接调引擎的函数就直接调（prepareLbas、lbasSortieSlotFP、lbasSortieFP、lbasDefenseFP、
// antiShipPower、installationPower、aswPower、jetAssaultPower、lbasHitRates、slotProf、modAswRange、bossModSpec、instModSpec、aarOf、createSortieState），
// 引擎没有导出的几个常数（ROTOR_K、陆偵的补正、陆攻补正、对爆击机的击坠范围）照引擎写一份，再与引擎的函数逐个核对（对不上就拒绝）。
//   地图级（与配装无关）：createLbasMap —— 地图参数块的 M_LB*（制空补正的取整表、旋翼机系数、空袭的资源损失表、基地空袭的敌编成与路线系数）、
//     敌舰的目标类别 / 伤害类别 / 上限后的随机补正（S_LB_*）与陆航看到的制空值表（PS_LBFP）；
//   配装级：compileLbasLoadout —— 配装参数块的 L_LB 区（中队、各格的表、命中率表、防空 / 其它基地、空袭的发生率、出击消耗）。
const path = require('path');

const DCLS = ['DD', 'CL', 'AV', 'CA', 'BB', 'CV', 'AP', 'OTHER'];   // S_LB_DC 0~7；8 = 陆上型，9 = 潜艇（反潜）
const AAR_SHIP = [1, 0.6, 0.5, 0.4], AAR_FLEET = [1, 0.7, 0.5, 0.4];
// lbas.js 没有导出的常数（照引擎写，下面逐个与引擎的函数核对）
const ROTOR_K = { 5: [0.85, 0.95], 4: [0.5, 0.5], 3: [0.2, 0.35], 2: [0.2, 0.35], 1: [0.2, 0.35] };
const lbrFpIdx = (p) => (p.type2 === 49 ? ((p.los || 0) >= 9 ? 2 : 1) : 0);          // 1 = × 1.15，2 = × 1.18（lbrFpOf）
const lbrAtkIdx = (p) => (p.type2 === 49 ? (Number(p.id) === 312 ? 2 : 1) : 0);       // 1 = × 1.125，2 = × 1.15（lbrAtkOf）
const LBR_ATK = [1, 1.125, 1.15];
const CONTACT_TRIG = new Set([9, 94, 10, 41, 49]);
// antiBomberRange（基地空袭：防空基地第 k 格对敌方第 k 个攻击机格的击坠范围 %）：[确保 / 优势]、[均势]；没有 = null
function antiBomberRanges(p) {
  if (!p) return null;
  if (p.type2 === 48) { const ab = p.antiBomber || 0; return [[80 + 3.5 * ab, 108 + 7 * ab], [60 + 3.5 * ab, 81 + 7 * ab]]; }
  if (p.type2 === 6 || p.type2 === 45) return [[52, 80], [6, 60]];
  return null;
}

// 编译层与引擎的逐项核对（制空值走遍全部机数组合：四格满编 19^4 种，约 12 毫秒；触接的脚本化随机数）只取决于中队的飞机与机数，
// 与配装的舰队无关：同一支中队核对过一次就不再核对（寻优时几千个候选用的是同几支中队，核对原来占了陆航寻优一半以上的时间）。
// 只跳过核对，写进参数块的内容照旧每次算
const SQ_CHECKED = new Set(), SQ_CHECKED_MAX = 5000;
const sqKey = (sq) => JSON.stringify([sq.planes, sq.startCounts]);

let cache = null;
function engineLbas(SIM_DIR) {
  if (!cache) cache = { LB: require(srcFile(SIM_DIR, 'engine/lbas.js')), LD: require(srcFile(SIM_DIR, 'data/lbasData.js')) };
  return cache;
}

// 地图级。MP = 地图参数块（双精度），epool = 敌舰的表池（地图参数块末尾）。没有 mapDef.lbas 的图返回 null（内核里陆航的分支都不走）
function createLbasMap(E, K, SIM_DIR, mapDef, opts, MP, epool, unsupported) {
  if (!mapDef.lbas) return null;
  const { LB } = engineLbas(SIM_DIR);
  const C = E.combat;
  // floor(和 × 陆偵的制空补正)：照 lbasSortieFP 的 Math.floor(sum * lbr)
  [1.15, 1.18].forEach((m, r) => { for (let s = 0; s < K.K_LBFPMAX; s++) MP[K.M_LBFPM + r * K.K_LBFPMAX + s] = Math.floor(s * m); });
  for (let st = 1; st <= 5; st++) { MP[K.M_LBROT + (st - 1) * 2] = ROTOR_K[st][0]; MP[K.M_LBROT + (st - 1) * 2 + 1] = ROTOR_K[st][1]; }
  const I = LB._internal;
  for (let d = 0; d < 200; d++) MP[K.M_LBRL + d] = Math.round(0.9 * d + 0.1);
  if (I.RAID_BASE_DMG_CAP !== 199 || I.RAID_MAX_RESOURCE_LOSS !== 179) throw unsupported(`基地空袭的上限与内核的写法不同（${I.RAID_BASE_DMG_CAP} / ${I.RAID_MAX_RESOURCE_LOSS}）`);
  checkConstants(E, LB, unsupported);
  // 敌联合舰队：陆航的舰队防空补正 / 旗舰庇护率取 ENEMY_CF_FORMATIONS 的整条（makeNodeCtx 的 cf.fleetAA / cf.flagProtect），内核用阵型表里主力那一行——核对相同
  for (const [f, cf] of Object.entries(E.constants.ENEMY_CF_FORMATIONS)) {
    if (cf.fleetAA !== cf.main.fleetAA || cf.flagProtect !== C.getFlagshipProtectionRate(cf.main)) throw unsupported(`敌联合舰队阵型 ${f} 的陆航舰队防空 / 旗舰庇护与主力舰队的不同`);
  }
  // 基地空袭：这个海域阶段能出现的敌编成（prepareLbas 的筛法）与路线系数
  const gp = opts.gaugePhase || 'pre';
  const spec = mapDef.lbas.raid || null;
  const comps = spec ? (spec.comps || []).filter((c) => c && Array.isArray(c.ships) && c.ships.length && (gp === 'all' || !Array.isArray(c.phases) || !c.phases.length || c.phases.includes(gp))) : [];
  if (comps.length > K.K_LBRC) throw unsupported(`基地空袭的敌编成 ${comps.length} > ${K.K_LBRC}`);
  const nodeIds = Object.keys(mapDef.nodes), nodeIdx = Object.fromEntries(nodeIds.map((id, i) => [id, i]));
  const rf = spec && Array.isArray(spec.routeFactors) ? spec.routeFactors : [];
  if (rf.length > K.K_LBRF) throw unsupported(`基地空袭的路线系数 ${rf.length} 条 > ${K.K_LBRF}`);
  rf.forEach((f, r) => {
    const b = K.M_LBRF + 5 * r, nodes = (f.anyVisited || []);
    if (nodes.length > 4 || nodes.some((n) => !(n in nodeIdx))) throw unsupported('基地空袭的路线系数的节点超过 4 个或不在地图里');
    if (!(Number(f.factor) > 0)) throw unsupported(`基地空袭的路线系数 ${f.factor} 不是正数`);
    MP[b] = Number(f.factor); for (let k = 0; k < 4; k++) MP[b + 1 + k] = k < nodes.length ? nodeIdx[nodes[k]] : -1;
  });
  let cum = 0;
  comps.forEach((comp, ci) => {
    const b = K.M_LBRC + ci * K.RC_N;
    cum += comp.weight != null ? comp.weight : 1; MP[b + K.RC_CUMW] = cum;
    const raiders = comp.ships.map((id) => C.cloneShipForSortie(E.maps.ENEMIES[id] || (() => { throw unsupported(`空袭的敌舰 ${id} 无数据`); })(), true));
    const eSlots = [];
    for (const s of raiders) for (let i = 0; i < s.equips.length; i++) if (C.isAnyPlane(s.equips[i]) && (s.planes[i] || 0) > 0) eSlots.push({ s, i, e: s.equips[i] });
    if (eSlots.length > K.K_LBRS) throw unsupported(`基地空袭的攻击机格 ${eSlots.length} > ${K.K_LBRS}`);
    MP[b + K.RC_EFP] = eSlots.reduce((a, x) => a + Math.floor((x.e.aa || 0) * Math.sqrt(x.s.planes[x.i])), 0);
    MP[b + K.RC_NS] = eSlots.length;
    eSlots.forEach((x, j) => {
      const n0 = x.s.planes[x.i], S = Math.max(x.e.bomb || 0, x.e.torp || 0), sb = b + K.RC_SL + j * K.RQ_N;
      MP[sb + K.RQ_N0] = n0; MP[sb + K.RQ_S] = S;
      const tab = []; for (let n = 0; n <= n0; n++) tab.push(Math.floor(S * Math.sqrt(n) + 25));
      MP[sb + K.RQ_TAB] = epool.put(tab, `lbraid|${x.s.masterId}|${x.i}|${S}`);
    });
  });
  MP[K.M_LBRCN] = comps.length;
  // 目标类别：（敌舰 id，单舰队 / 联合舰队主力 / 护卫）——命中率（回避补正 0.86 / 0.68、Boss 的命中补正、Acc_Sp 都只取决于它）
  const classes = [], classIdx = new Map(), dcUsed = new Set(), untracked = new Set();
  return {
    comps, routeFactors: rf, nodeIdx, classes, dcUsed, untracked,
    // 敌舰的参数块：S_LB_* 与各飞机格的 PS_LBFP。info = shipBlock 的返回值；nodeId = 所在节点（有引擎跟踪不到的飞机格时记下）
    enemy(ship, role, out, off, info, nodeId) {
      const key = `${ship.masterId}|${role || ''}`;
      let ci = classIdx.get(key);
      if (ci == null) { ci = classes.length; classIdx.set(key, ci); classes.push({ ship, isCF: !!role, key }); }
      out[off + K.S_LB_T] = ci;
      const dc = ship.isInstallation ? 8 : (C.isSub(ship) ? 9 : DCLS.indexOf(LB.targetCat(ship)));
      if (dc < 0) throw unsupported(`敌方 ${ship.name}: 陆航的目标类别 ${LB.targetCat(ship)}`);
      out[off + K.S_LB_DC] = dc; dcUsed.add(dc);
      const sp = ship.isInstallation ? LB.instModSpec(ship) : (C.isSub(ship) ? null : LB.bossModSpec(ship));
      out[off + K.S_LB_M0] = sp ? sp[0] : 1; out[off + K.S_LB_M1] = sp ? sp[1] : 1; out[off + K.S_LB_MP] = sp ? sp[2] : 0;
      info.planeSlots.forEach((p, k) => {
        const tab = []; for (let n = 0; n <= p.max; n++) tab.push(Math.floor((p.e.aa || 0) * Math.sqrt(n)));
        out[off + K.S_PS + k * K.PS_N + K.PS_LBFP] = epool.put(tab, `lbfp|${ship.masterId}|${p.i}`);
      });
      // 陆航看到的是全部飞机格（旋翼机等也算）；内核只跟踪参加航空战的格。跟踪不到的格有飞机 = 这个节点不能当陆航的目标
      if ((ship.equips || []).some((e, i) => C.isAnyPlane(e) && (ship.planes[i] || 0) > 0 && !info.planeSlots.some((p) => p.i === i))) untracked.add(nodeId);
    },
  };
}

// 引擎没有导出的常数与引擎的函数核对：旋翼机的 ROTOR_K（ownStage1Loss）、敌方第一阶段的整数式（enemyStage1Loss）
let constChecked = false;
function checkConstants(E, LB, unsupported) {
  if (constChecked) return;
  const AS = E.constants.AIR_STATES;
  const rotor = { type2: 25, id: 69 }, normal = { type2: 47, id: 168 }, jet = { type2: 57, id: 200 };
  for (let st = 1; st <= 5; st++) for (const u of [0, 0.13, 0.5, 0.77, 0.999]) for (let n = 1; n <= 18; n++) {
    const Cst = AS[st].C, at = (fn) => { const prev = Math.random; Math.random = () => u; try { return fn(); } finally { Math.random = prev; } };
    const [k1, k2] = ROTOR_K[st];
    const want = { r: Math.floor(n * (k1 * (u * (Cst / 3)) + k2 * Cst / 4) / 10), n: Math.floor(n * (u * (Cst / 3) + Cst / 4) / 10), j: Math.floor(n * (u * (Cst / 3) + Cst / 4) / 10 * 0.6) };
    if (at(() => LB.ownStage1Loss(rotor, n, st)) !== want.r || at(() => LB.ownStage1Loss(normal, n, st)) !== want.n || at(() => LB.ownStage1Loss(jet, n, st)) !== want.j) throw unsupported(`陆航第一阶段的击坠与编译层的写法不一致（状态 ${st}，机数 ${n}）`);
    const a = Math.floor(u * (12 - Cst));
    if (at(() => LB.enemyStage1Loss(n * 10, st)) !== Math.floor((n * 10 * (7 * a + 13 * a)) / 200)) throw unsupported('陆航对敌方第一阶段击坠的整数式与引擎不一致');
  }
  constChecked = true;
}

// 配装级：把 lo.lbas（出击选项，同 sortie.js 的 options.lbas）编进 FP[base + L_LB ...]。返回 meta（null = 不带陆航）
function compileLbasLoadout(E, K, SIM_DIR, mapDef, lbasOpt, opts, FP, base, pool, lbMap, unsupported) {
  const B = base + K.L_LB;
  FP[B + K.LB_ON] = 0;
  if (lbasOpt == null || lbasOpt === false) return null;
  const { LB, LD } = engineLbas(SIM_DIR);
  // 第 9 块之六（9f，F1）：剩余击沉数照 runMonteCarlo 传给 prepareLbas（sortie.js:1848：{ gaugePhase, gaugeLeft }）——只影响基地空袭的发生率（lbas.js raidProbability：
  // 'pre' 阶段有 raid.byGaugeLeft[剩余击沉数] 时用它代替 phases.pre；6-5 = { 2: 1, 3: 1, 4: 1, 5: 0, 6: 0 }）。opts 是 compileMap 解析过的（gaugeLeft 是整数、gaugePhase 跟着它）
  const prep = LB.prepareLbas(mapDef, lbasOpt, { gaugePhase: opts.gaugePhase || 'pre', ...(opts.gaugeLeft != null ? { gaugeLeft: opts.gaugeLeft } : {}) });
  if (!prep) return null;
  if (!lbMap) throw new Error('有陆航的地图没有建地图级的陆航数据');
  const C = E.combat;
  if (prep.squadrons.length > K.K_LBSQ) throw unsupported(`出击的中队 ${prep.squadrons.length} > ${K.K_LBSQ}`);
  const xb = [...prep.defense.map((b) => ({ ...b, kind: 1, action: 2 })), ...prep.otherBases.map((b) => ({ ...b, kind: 2 }))];
  if (xb.length > K.K_LBXB) throw unsupported(`防空 / 其它基地 ${xb.length} > ${K.K_LBXB}`);
  if (lbMap.classes.length > K.K_LBT) throw unsupported(`陆航的目标类别 ${lbMap.classes.length} > ${K.K_LBT}`);
  const nodeIdx = lbMap.nodeIdx;
  // 第 9 块之六（9f，F2）：目标槽 = 各中队的目标按（中队，波）的顺序去重（内核 k_lb_node 同样数），输出记录第 29 + j 个字 = 第 j 个节点打之前 / 之后的敌方制空值
  const fpNodes = [];
  for (const sq of prep.squadrons) for (const nd of sq.targets) if (!fpNodes.includes(nd)) fpNodes.push(nd);
  if (fpNodes.length > K.K_LBND) throw unsupported(`陆航的目标节点 ${fpNodes.length} 个 > ${K.K_LBND}`);   // （第 9 块之七，9f 审查 R5：原来抛普通 Error）
  for (const nd of fpNodes) if ((lbMap.maxEfp[nd] || 0) > 32767) throw unsupported(`陆航的目标 ${nd} 上敌方制空值可能到 ${lbMap.maxEfp[nd]}（输出记录每个值 15 位，上限 32767）`);
  FP[B + K.LB_ON] = 1; FP[B + K.LB_NSQ] = prep.squadrons.length; FP[B + K.LB_NX] = xb.length;
  // 出击消耗：createSortieState（出击开始时的机数）
  const st0 = LB.createSortieState(prep);
  FP[B + K.LB_SFUEL] = st0.sortieFuel; FP[B + K.LB_SAMMO] = st0.sortieAmmo;
  // 基地空袭：发生率（这个海域阶段 / 模式）、路线系数、防空基地的制空值（空袭时防空基地的机数总是出击开始时的机数）
  const rs = prep.raidSpec;
  if (rs) {
    if (rs.comps.length !== lbMap.comps.length || rs.comps.some((c, i) => c !== lbMap.comps[i])) throw new Error('基地空袭的敌编成与地图级的不一致');
    if (rs.routeFactors && rs.routeFactors !== lbMap.routeFactors) throw new Error('基地空袭的路线系数与地图级的不一致');
  }
  FP[B + K.LB_RP] = rs ? rs.p : 0; FP[B + K.LB_RRF] = rs && rs.routeFactors ? 1 : 0;
  FP[B + K.LB_DFP] = prep.defense.reduce((a, b) => a + LB.lbasDefenseFP(b.planes, b.startCounts), 0);
  const dsl = []; prep.defense.forEach((b, bi) => b.planes.forEach((p, i) => { if (p) dsl.push(bi * 4 + i); }));
  if (dsl.length > 16) throw new Error('防空基地的格超过 16');
  FP[B + K.LB_NDSL] = dsl.length; dsl.forEach((d, k) => { FP[B + K.LB_DSL + k] = d; });
  const flagsOf = (p) => {
    if (!p) return 0;
    let f = K.LSF_ON;
    if (p.isAswCapable) f |= K.LSF_ASW;
    if (p.isAttacker) f |= K.LSF_ATK;
    if (p.type2 === 57 || p.type2 === 58) f |= K.LSF_JA;
    if (p.type2 === 57) f |= K.LSF_JETB;
    if ((p.type2 === 25 || p.type2 === 26) && !LD.HAYABUSA_20TH_IDS.has(Number(p.id))) f |= K.LSF_ROTOR;
    if (CONTACT_TRIG.has(p.type2)) f |= K.LSF_CTRIG | K.LSF_CCAND;
    if (p.type2 === 8) f |= K.LSF_CCAND;
    if (p.isRecon) f |= K.LSF_RECON;
    if (p.type2 === 49) f |= K.LSF_LBR;
    return f;
  };
  xb.forEach((b, bi) => {
    const xbb = B + K.LB_XB + bi * K.LX_N;
    FP[xbb + K.LX_KIND] = b.kind; FP[xbb + K.LX_ACT] = Number(b.action) || 0;
    for (let k = 0; k < 4; k++) {
      const p = b.planes[k], s = xbb + K.LX_SL + k * K.LXS_N;
      FP[s + K.LXS_N0] = p ? b.startCounts[k] : 0; FP[s + K.LXS_FL] = flagsOf(p) & (K.LSF_ON | K.LSF_JETB | K.LSF_ROTOR | K.LSF_RECON);
      const ab = b.kind === 1 ? antiBomberRanges(p) : null;
      for (let q = 0; q < 4; q++) FP[s + K.LXS_AB + q] = ab ? ab[q >> 1][q & 1] : 0;
    }
  });
  // 中队与各格
  const metaSq = [];
  prep.squadrons.forEach((sq, si) => {
    const qb = B + K.LB_SQ + si * K.LQ_N;
    sq.targets.forEach((nd, w) => { FP[qb + K.LQ_T0 + w] = nd in nodeIdx ? nodeIdx[nd] : -1; });
    FP[qb + K.LQ_FOCUS] = sq.focus ? 1 : 0;
    // 触接的候选顺序：命中高的在前（Array.prototype.sort 是稳定的：同命中按格位）
    [0, 1, 2, 3].sort((a, b) => ((sq.planes[b] ? sq.planes[b].acc || 0 : -1) - (sq.planes[a] ? sq.planes[a].acc || 0 : -1))).forEach((k, j) => { FP[qb + K.LQ_CORD + j] = k; });
    for (const nd of sq.targets) if (lbMap.untracked.includes(nd)) throw unsupported(`陆航的目标 ${nd} 有带着内核不跟踪的飞机格（旋翼机等）的敌舰`);
    const hasLbr = sq.planes.some((p) => p && p.type2 === 49);
    // 出击制空值：各格的表 + 陆偵补正的取整表，在全部机数组合上与引擎的 lbasSortieFP 核对
    const fpTabs = sq.planes.map((p, k) => (p ? Array.from({ length: sq.startCounts[k] + 1 }, (_, n) => LD.lbasSortieSlotFP(p, n)) : null));
    const ck = sqKey(sq), checked = SQ_CHECKED.has(ck);
    if (!checked) {
      const n0 = sq.startCounts, cnt = [0, 0, 0, 0];
      const walk = (k) => {
        if (k === 4) {
          let sum = 0, lb = 0;
          for (let q = 0; q < 4; q++) if (sq.planes[q] && cnt[q] > 0) { sum += fpTabs[q][cnt[q]]; lb = Math.max(lb, lbrFpIdx(sq.planes[q])); }
          if (sum >= K.K_LBFPMAX) throw unsupported(`中队 ${si + 1} 的制空值之和 ${sum} 超过 ${K.K_LBFPMAX - 1}`);
          const mine = lb === 0 ? sum : Math.floor(sum * [1, 1.15, 1.18][lb]);
          if (mine !== LB.lbasSortieFP(sq.planes, cnt)) throw unsupported(`陆航的制空值与引擎不一致（中队 ${si + 1}，机数 ${cnt.join('/')}）`);
          return;
        }
        for (let n = 0; n <= n0[k]; n++) { cnt[k] = n; walk(k + 1); }
        cnt[k] = 0;
      };
      walk(0);
    }
    const slots = [];
    sq.planes.forEach((p, k) => {
      const g = si * 4 + k, s = B + K.LB_SL + g * K.LS_N;
      FP[s + K.LS_FL] = flagsOf(p);
      for (let q = 0; q < 10; q++) FP[s + K.LS_DT + q] = -1;
      FP[s + K.LS_FPT] = -1; FP[s + K.LS_CTT] = -1; FP[s + K.LS_JAT] = -1;
      if (!p) return;
      const n0 = sq.startCounts[k], max = n0;
      FP[s + K.LS_N0] = n0; FP[s + K.LS_MAX] = max;
      FP[s + K.LS_FPT] = pool.put(fpTabs[k], null);
      FP[s + K.LS_LBRF] = lbrFpIdx(p); FP[s + K.LS_LBRA] = lbrAtkIdx(p);
      const k10 = LB.JET_STEEL_X10[Number(p.id)];
      FP[s + K.LS_STEEL] = k10 ? Math.ceil((18 * k10) / 10) : 0;
      const [aS, aF] = LB.aarOf(p.id), ai = AAR_SHIP.indexOf(aS), af = AAR_FLEET.indexOf(aF);
      if (ai < 0 || af < 0) throw unsupported(`陆航 ${p.name} 的对空射击回避 ${aS} / ${aF} 不在表里`);
      FP[s + K.LS_AAR] = ai + 4 * af;
      if (CONTACT_TRIG.has(p.type2)) FP[s + K.LS_CTT] = pool.put(Array.from({ length: max + 1 }, (_, n) => Math.floor(Math.sqrt(n) * (p.los || 0))), null);
      FP[s + K.LS_LOS] = p.los || 0;
      FP[s + K.LS_CTM] = (p.acc || 0) >= 3 ? 1.20 : (p.acc || 0) === 2 ? 1.17 : 1.12;
      const prof = LB.slotProf(p);
      FP[s + K.LS_CRIT] = prof.crit + 1; FP[s + K.LS_CDMG] = prof.critDmg; FP[s + K.LS_PACC] = prof.acc;
      const [lo, hi] = LB.modAswRange(p); FP[s + K.LS_ASWLO] = lo; FP[s + K.LS_ASWHI] = hi;
      const rows = hasLbr ? 3 : 1; FP[s + K.LS_DTR] = rows;
      // 陆攻补正（上限后）：引擎没有导出 lbbOf，从 antiShipPower 的 post / floor(capped) 读出来（只能是 1 或 1.8）
      let lbb = 1;
      if (p.isAttacker) {
        const r = LB.antiShipPower(p, Math.max(1, max), 'DD', {}); lbb = r.post / Math.floor(r.capped);
        if (!(Math.abs(lbb - 1) < 1e-12 || Math.abs(lbb - 1.8) < 1e-12)) throw unsupported(`陆航 ${p.name} 的上限后补正 ${lbb}`);
        lbb = Math.abs(lbb - 1) < 1e-12 ? 1 : 1.8;
      }
      FP[s + K.LS_LBB] = lbb;
      if (p.isAswCapable) {
        const lv = Math.max(0, Number(p.lv) || 0);
        const X = Array.from({ length: max + 1 }, (_, n) => ((p.asw || 0) + 0.66 * Math.sqrt(lv)) * Math.sqrt(1.8 * n) + 25);
        for (let n = 1; n <= max; n++) for (const m of [0.35, 0.5379, 0.7, 0.8123, 1]) for (const lr of LBR_ATK) {
          if (LB.aswPower(p, n, { modAsw: m, lbr: lr }).pre !== Math.floor(X[n] * m * lr)) throw unsupported(`陆航 ${p.name} 的反潜攻击力与编译层的写法不一致`);
        }
        FP[s + K.LS_DT + 9] = pool.put(X, null);
      }
      if (p.isAttacker) for (const dc of lbMap.dcUsed) {
        if (dc === 9) continue;
        const tab = [];
        for (let r = 0; r < rows; r++) for (let n = 0; n <= max; n++) {
          const o = { lbr: LBR_ATK[r] };
          tab.push(Math.floor((dc === 8 ? LB.installationPower(p, n, o) : LB.antiShipPower(p, n, DCLS[dc], o)).capped));
        }
        FP[s + K.LS_DT + dc] = pool.put(tab, null);
      }
      if (p.type2 === 57 || p.type2 === 58) FP[s + K.LS_JAT] = pool.put(Array.from({ length: max + 1 }, (_, n) => LB.jetAssaultPower(p, n, false)), null);
      // 命中率表：每个目标类别问引擎的 lbasHitRates
      lbMap.classes.forEach((c, ci) => {
        const h = LB.lbasHitRates(p, c.ship, c.isCF);
        if (h.critPct !== prof.crit + 1) throw new Error('陆航的暴击率与 slotProf 不一致');
        FP[B + K.LB_HIT + g * K.K_LBT + ci] = h.hitPct;
      });
      slots.push(`${p.name}${p.lv ? '★' + p.lv : ''}${p.alv ? '>>' + p.alv : ''}×${n0}`);
    });
    // 触接：开始率的分子与倍率的选择顺序，用脚本化的随机数问引擎的 rollLbasContact（满载与各格单独）
    const cnts = checked ? [] : [sq.startCounts.slice(), ...sq.startCounts.map((n, k) => sq.startCounts.map((m, q) => (q === k ? n : 0)))];
    for (const cnt of cnts) for (const eff of [1, 2, 4]) {
      let sum = 0, nc = 0; const order = [0, 1, 2, 3].map((j) => FP[qb + K.LQ_CORD + j]);
      sq.planes.forEach((p, k) => { if (!p || !(cnt[k] > 0)) return; const f = flagsOf(p); if (f & K.LSF_CCAND) { nc++; if (f & K.LSF_CTRIG) sum += Math.floor(Math.sqrt(cnt[k]) * (p.los || 0)); } });
      if (!nc) { if (LB.rollLbasContact(sq.planes, cnt, eff) !== 1) throw unsupported('陆航的触接：没有候选时引擎仍然判定'); continue; }
      const trig = eff === 1 ? 25 : eff === 2 ? 40 : 55;
      let want = 1; for (const k of order) { const p = sq.planes[k]; if (p && cnt[k] > 0 && (flagsOf(p) & K.LSF_CCAND) && (p.los || 0) > 0) { want = FP[B + K.LB_SL + (si * 4 + k) * K.LS_N + K.LS_CTM]; break; } }
      const seq = (first) => { let i = 0; return () => (i++ === 0 ? first : 0); };
      const run = (rnd) => { const prev = Math.random; Math.random = rnd; try { return LB.rollLbasContact(sq.planes, cnt, eff); } finally { Math.random = prev; } };
      const below = (1 + sum) / trig - 1e-9;
      if ((below < 1 && run(seq(Math.max(0, below))) !== want) || ((1 + sum) / trig < 1 && run(seq((1 + sum) / trig)) !== 1)) throw unsupported(`陆航的触接与编译层的写法不一致（中队 ${si + 1}，状态 ${eff}）`);
    }
    if (!checked) { if (SQ_CHECKED.size >= SQ_CHECKED_MAX) SQ_CHECKED.clear(); SQ_CHECKED.add(ck); }
    metaSq.push({ targets: sq.targets, focus: sq.focus, slots, fp: sq.fpSortie, nPlanes: sq.planes.length });   // （nPlanes：第 9 块之七，报告的 returnCounts / wiped 每个中队的格数）
  });
  return { squadrons: metaSq, defense: prep.defense.length, other: prep.otherBases.length, raidP: rs ? rs.p : 0, sortieFuel: st0.sortieFuel, sortieAmmo: st0.sortieAmmo, warnings: prep.warnings,
    fpNodes, ...(opts.gaugeLeft != null ? { gaugeLeft: opts.gaugeLeft } : {}) };
}

module.exports = { createLbasMap, compileLbasLoadout, engineLbas, DCLS };
