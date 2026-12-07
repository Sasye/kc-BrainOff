'use strict';
// Wave 28 (Phase C, C5b): single practice battle (演習) against a custom opponent fleet.
// Practice rules (wikiwiki 演習 / en Exercises / zh 演习, design_C §5.1):
// - nothing really sinks: the engine's hp <= 0 is the 撃沈判定 (MVP / rank as usual); the player's sinking protection stays,
//   opponents have none (otherwise a full-HP opponent could never get the 撃沈判定 and S would be impossible);
// - damage control never triggers and is not consumed (ally ships carry _practice, see combat.js applyDamage);
// - ship special attacks (Nelson / Nagato / Mutsu / Colorado / Yamato / Richelieu / QE / Kongou touches, submarine fleet attack) never
//   fire (zh 舰娘特殊攻击「演习中不发动」, en Special_Attacks): simulateBattle option practice: true (combat.js bctx.practice);
// - night contact: our side follows the sortie rules (none at air parity); at parity only the OPPONENT may get it (Wave 62 audit62
//   S4: ww 演習 / ww 九八式水上偵察機(夜偵), x.com/CainRavenK 2019-04-27) — the opponent's night contact is not modelled;
// - opponents: full HP, full supply, plane proficiency 0, morale 49, no fatigue / no sparkle; player ships keep the snapshot HP
//   unless --full-hp (a taiha flagship cannot do practice battles -> 400);
// - opponent formation chosen by the practice rules (pvpEnemyFormation), overridable;
// - fuel / ammo cost like a normal battle (day 20%, +10% ammo with night battle) — reported, not charged anywhere.
// Opponents are player ships on the enemy side: isEnemy (faction) + isPlayerShip (so combat.js isAbyssal() is false and the
// player formulas / AACI rows / OASW rules apply to them).
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { STYPE, FORMATIONS } = require('./constants');
const { cloneShipForSortie, simulateBattle, isTaiha, isSub } = require('./combat');
const { withRng, createTrialRngs, pairedCompare, binomialCI95BoundsPct } = require('./rng');
const { createSortieSpecialState } = require('./specialAttacks');
const { loadShipMaster, loadWctfItems, normName } = require('../data/portLoader');
const { getRemodelRootId } = require('../data/equipBonuses');

const NOT_MODELLED = [
  '对手索敌失败导致其空母不参加航空战',
  '对手的夜间触接（夜侦；引擎只计算我方夜侦。演习中制空均势时只有对手可触接，我方按出击规则不可触接）',
  '对手对空计算按玩家公式（三站均未写明演习对手用哪一个，假设）',
  '经验值与战后士气',
];
// Modelling assumptions printed with every result
const ASSUMPTIONS = [
  '我方按满补给计算（演习不受当前油弹影响）',
  '对手满血、满补给、熟练度 0、士气 49，不反映红疲劳/闪光',
  '不进夜战且 S 胜时全员（未疲劳的）闪光：即「不进夜战」一侧的 S 率',
];

function badInput(msg) {
  const err = new Error(msg);
  err.statusCode = 400;
  err.code = 'INVALID_PVP_INPUT';
  return err;
}
const stripWs = (s) => String(s || '').replace(/\s+/g, '');

// Married HP bonus (ケッコンカッコカリ, wikiwiki「ケッコンカッコカリ」耐久上昇表): by base HP, capped at the max HP of the form
function marriedHpBonus(baseHp) {
  if (baseHp >= 91) return 9;
  if (baseHp >= 70) return 8;
  if (baseHp >= 50) return 7;
  if (baseHp >= 40) return 6;
  if (baseHp >= 30) return 5;
  return 4;
}

function resolveShipMasterIdByName(name) {
  const m = loadShipMaster();
  const t = String(name || '').trim();
  const mm = /^#(\d+)$/.exec(t);
  if (mm) return m.s2ById.has(Number(mm[1])) ? Number(mm[1]) : null;
  return m.idByNormName.get(stripWs(t)) || m.idByNormName.get(normName(t)) || null;
}
// "名", "名@10", "名★10", "#id@10" -> { item, lv }
function resolveItemToken(tok) {
  if (typeof tok === 'number' && Number.isInteger(tok)) tok = `#${tok}`; // P3-k: numeric gear ids (enemy JSON)
  const t = String(tok == null ? '' : tok).trim();
  const m = /^(.+?)(?:[@★☆](\d+))?$/.exec(t);
  if (!m) return null;
  const items = loadWctfItems();
  let it = null;
  const idm = /^#(\d+)$/.exec(m[1].trim());
  if (idm) it = items.byId.get(Number(idm[1])) || null;
  else it = items.byNorm.get(normName(m[1].trim())) || null;
  if (!it) return null;
  const lv = m[2] != null ? Math.min(10, Number(m[2])) : 0;
  return { item: it, lv };
}
const itemInstance = (it, lv = 0) => ({ fp: 0, torp: 0, aa: 0, asw: 0, bomb: 0, acc: 0, los: 0, eva: 0, armor: 0, ...it, lv, alv: 0 });

// Opponent ship definition (portLoader-like shape) from master data.
// spec = { masterId, lv, equips: [item|null], ex: item|null, eParam: [fp, torp, aa, armor] (naked, from the practice log),
//          maxHp, luck }
function buildOpponentDef(spec) {
  const m = loadShipMaster();
  const s2 = m.s2ById.get(spec.masterId);
  if (!s2) throw badInput(`未知舰娘 #${spec.masterId}`);
  const w = m.wById.get(spec.masterId);
  const lv = Math.max(1, Math.min(185, Number(spec.lv) || 99));
  let stype = s2.api_stype;
  if (stype === 9 && (s2.api_soku || 0) >= 10) stype = 8; // same fast-battleship rule as portLoader
  const slotNum = s2.api_slot_num || 0;
  const slotPlanes = (s2.api_maxeq || []).slice(0, slotNum);
  while (slotPlanes.length < slotNum) slotPlanes.push(0);
  const equips = new Array(slotNum).fill(null);
  (spec.equips || []).slice(0, slotNum).forEach((e, i) => { equips[i] = e || null; });
  const scale = (a, b) => (a != null && b != null ? Math.floor(a + ((b - a) * lv) / 99) : 0);
  const st = (w && w.stat) || {};
  const ep = Array.isArray(spec.eParam) ? spec.eParam : null;
  const baseHp = Array.isArray(s2.api_taik) ? s2.api_taik[0] : 15;
  const capHp = Array.isArray(s2.api_taik) ? s2.api_taik[1] : baseHp;
  const maxHp = spec.maxHp != null ? Number(spec.maxHp) : Math.min(capHp, baseHp + (lv >= 100 ? marriedHpBonus(baseHp) : 0));
  return {
    rosterId: 0,
    masterId: spec.masterId,
    rootId: getRemodelRootId(spec.masterId),
    ctype: s2.api_ctype || 0,
    nakedStats: true,
    name: s2.api_name,
    typeName: m.stypeNameById.get(s2.api_stype) || '',
    stype,
    lv,
    hp: maxHp,
    maxHp,
    fuelMax: s2.api_fuel_max || 25,
    ammoMax: s2.api_bull_max || 25,
    fuelPct: 100,
    ammoPct: 100,
    cond: 49,
    baseSpeed: s2.api_soku != null ? s2.api_soku : 10,
    speed: s2.api_soku != null ? s2.api_soku : 10,
    range: s2.api_leng != null ? s2.api_leng : 1,
    slotCount: slotNum,
    slotPlanes,
    // naked fp / torp / aa / armor: the practice log's api_eParam when available (assumed naked incl. modernization, see
    // verify_wave28_pvp), else the master max (= fully modernized)
    baseFp: ep ? ep[0] : (s2.api_houg ? s2.api_houg[1] : 0),
    baseTorp: ep ? ep[1] : (s2.api_raig ? s2.api_raig[1] : 0),
    baseAa: ep ? ep[2] : (s2.api_tyku ? s2.api_tyku[1] : 0),
    baseArmor: ep ? ep[3] : (s2.api_souk ? s2.api_souk[1] : 0),
    baseEva: scale(st.evasion, st.evasion_max),
    baseAsw: scale(st.asw, st.asw_max),
    baseLos: scale(st.los, st.los_max),
    luck: spec.luck != null ? Number(spec.luck) : (Array.isArray(s2.api_luck) ? s2.api_luck[0] : 12),
    equips,
    exEquip: spec.ex || null,
  };
}

// --enemy "鈴谷改二@146[20.3cm(3号)連装砲@10,零式水上偵察機,+探照灯],加賀改二@155" ('+' marks the reinforcement slot)
function splitTopLevel(str) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of String(str)) {
    if (ch === '[') depth++;
    if (ch === ']') depth = Math.max(0, depth - 1);
    if ((ch === ',' || ch === '，') && depth === 0) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function parseEnemySpec(str) {
  const entries = splitTopLevel(str);
  if (!entries.length) throw badInput('--enemy 不能为空（例: "鈴谷改二@146[20.3cm(3号)連装砲,零式水上偵察機]"）');
  if (entries.length > 6) throw badInput(`--enemy 最多 6 艘（收到 ${entries.length} 艘）`);
  const warnings = [];
  const specs = entries.map((ent) => {
    const m = /^([^@[\]]+?)\s*(?:@\s*(\d+))?\s*(?:\[(.*)\])?$/.exec(ent);
    if (!m) throw badInput(`--enemy 无法解析 "${ent}"（格式: 舰名@Lv[装备1,装备2,+增设]）`);
    const masterId = resolveShipMasterIdByName(m[1]);
    if (!masterId) throw badInput(`--enemy 未知舰名 "${m[1].trim()}"（请写全名，如 鈴谷改二 / 加賀改二，或 #舰船ID）`);
    const lv = m[2] != null ? Number(m[2]) : 99;
    if (!(lv >= 1 && lv <= 185)) throw badInput(`--enemy "${ent}" 的等级需为 1~185`);
    const equips = [];
    let ex = null;
    if (m[3] == null) warnings.push(`对手 ${m[1].trim()} 装备未指定，按空装备模拟，结果会偏乐观`);
    for (const tok of (m[3] != null ? m[3].split(/[,，]/) : []).map((x) => x.trim())) {
      if (!tok) { equips.push(null); continue; }
      const isEx = tok.startsWith('+');
      const r = resolveItemToken(isEx ? tok.slice(1) : tok);
      if (!r) throw badInput(`--enemy 未知装备 "${tok}"（${m[1].trim()}）`);
      if (isEx) ex = itemInstance(r.item, r.lv);
      else equips.push(itemInstance(r.item, r.lv));
    }
    return { masterId, lv, equips, ex };
  });
  return { defs: specs.map(buildOpponentDef), warnings };
}
// --enemy-json [{ name | masterId, lv, equips: ["名@★", ...], ex, luck, hp }]
function parseEnemyJson(file) {
  let arr;
  try { arr = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { throw badInput(`--enemy-json 读取失败: ${err.message}`); }
  if (!Array.isArray(arr) || !arr.length || arr.length > 6) throw badInput('--enemy-json 应为 1~6 艘舰的数组');
  const warnings = [];
  const defs = arr.map((o, i) => {
    if (!o || typeof o !== 'object') throw badInput(`--enemy-json 第 ${i + 1} 项不是对象`);
    const masterId = o.masterId != null ? Number(o.masterId) : resolveShipMasterIdByName(o.name);
    if (!masterId) throw badInput(`--enemy-json 第 ${i + 1} 项未知舰名 ${JSON.stringify(o.name)}`);
    const eqTok = Array.isArray(o.equips) ? o.equips : [];
    if (!eqTok.length) warnings.push(`对手 ${o.name || '#' + masterId} 装备未指定，按空装备模拟，结果会偏乐观`);
    const equips = eqTok.map((t) => {
      if (t == null || t === '') return null;
      const r = resolveItemToken(t);
      if (!r) throw badInput(`--enemy-json 未知装备 ${JSON.stringify(t)}`);
      return itemInstance(r.item, r.lv);
    });
    let ex = null;
    if (o.ex) { const r = resolveItemToken(o.ex); if (!r) throw badInput(`--enemy-json 未知增设装备 ${JSON.stringify(o.ex)}`); ex = itemInstance(r.item, r.lv); }
    return buildOpponentDef({ masterId, lv: o.lv, equips, ex, luck: o.luck, maxHp: o.hp });
  });
  return { defs, warnings };
}

// poi practice logs (battle-detail/<ts>.json.gz with an api_req_practice/battle packet). Wave 62: same resolver as the
// empirical comp data (POI_BATTLE_DIR > POI_DATA_DIR/battle-detail > platform poi folder; used to ignore POI_DATA_DIR / macOS / Linux)
function resolvePoiBattleDir() {
  return require('../data/empiricalComps').resolvePoiBattleDir();
}
function readPracticePacket(full) {
  let d;
  try { d = JSON.parse(zlib.gunzipSync(fs.readFileSync(full))); } catch (_) { return null; }
  const p = (d.packet || []).find((x) => x && /api_req_practice\/battle$/.test(String(x.poi_path || '')));
  if (!p || !Array.isArray(p.api_ship_ke)) return null;
  return { d, p };
}
// which: 'latest' | file name -> { file, time, specs, formation: [ally, enemy, engagement] }; maxScan bounds the search
function loadPracticeLog(which = 'latest', dir = resolvePoiBattleDir(), maxScan = 400) {
  if (!dir || !fs.existsSync(dir)) throw badInput(`找不到 poi 战斗记录目录（${dir || '未设置 APPDATA'}；可用 POI_BATTLE_DIR 指定）`);
  let hit = null;
  let file = null;
  if (which && which !== 'latest') {
    file = path.basename(String(which));
    hit = readPracticePacket(path.join(dir, file));
    if (!hit) throw badInput(`${file} 不是演习战斗记录（或无法读取）`);
  } else {
    const files = fs.readdirSync(dir).filter((f) => /^\d+\.json\.gz$/.test(f)).sort((a, b) => Number(b.slice(0, -8)) - Number(a.slice(0, -8)));
    for (const f of files.slice(0, maxScan)) {
      hit = readPracticePacket(path.join(dir, f));
      if (hit) { file = f; break; }
    }
    if (!hit) throw badInput(`最近 ${Math.min(maxScan, files.length)} 条战斗记录中没有演习（api_req_practice/battle）`);
  }
  const { d, p } = hit;
  const specs = [];
  p.api_ship_ke.forEach((id, i) => {
    if (!(id > 0)) return;
    const items = loadWctfItems();
    const slots = (p.api_eSlot && p.api_eSlot[i]) || [];
    specs.push({
      masterId: id,
      lv: (p.api_ship_lv || [])[i],
      equips: slots.filter((x) => x !== -1 && x != null).map((x) => (x > 0 && items.byId.get(x) ? itemInstance(items.byId.get(x), 0) : null)),
      eParam: p.api_eParam ? p.api_eParam[i] : null,
      maxHp: p.api_e_maxhps ? p.api_e_maxhps[i] : null,
    });
  });
  return { file, time: d.time || Number(file.slice(0, -8)), specs, formation: Array.isArray(p.api_formation) ? p.api_formation.slice() : null, defs: specs.map(buildOpponentDef) };
}

// Practice formation rule (wikiwiki / en / zh agree): <= 3 ships -> 単縦; player flagship sub + >= 1 more player sub and >= 4
// opponents -> 単横; >= 4 opponents with a sub flagship -> 梯形; >= 5 opponents with a carrier-type flagship -> 輪形; else 単縦.
// Priority 単横 > 梯形 = 輪形 > 単縦. Carrier type per wikiwiki / zh: CV / CVL / CVB / AV, except あきつ丸 and 速吸 (en lists only
// CV / CVL — divergence noted).
const isCarrierTypeForPvp = (s) => [STYPE.CV, STYPE.CVL, STYPE.CVB, STYPE.AV].includes(s.stype) && !/あきつ丸|速吸|秋津丸/.test(String(s.name || ''));
function pvpEnemyFormation(ally, enemy) {
  const n = enemy.length;
  if (n <= 3) return { formation: 1, rule: '对手 ≤3 艘：单纵' };
  const subFlag = (f) => f.length && (f[0].stype === STYPE.SS || f[0].stype === STYPE.SSV);
  if (subFlag(ally) && ally.slice(1).some((s) => s.stype === STYPE.SS || s.stype === STYPE.SSV)) return { formation: 5, rule: '我方旗舰潜艇且随伴有潜艇：单横' };
  if (subFlag(enemy)) return { formation: 4, rule: '对手旗舰潜艇：梯形' };
  if (n >= 5 && isCarrierTypeForPvp(enemy[0])) return { formation: 3, rule: '对手 ≥5 艘且旗舰为空母系：轮形' };
  return { formation: 1, rule: '其余：单纵' };
}

function prepOpponent(def) {
  // proficiency 0 must be explicit: cloneShipForSortie defaults player planes to alv 7
  const c = cloneShipForSortie({ ...def, equips: (def.equips || []).map((e) => (e ? { ...e, alv: 0 } : null)), exEquip: def.exEquip ? { ...def.exEquip, alv: 0 } : null }, false);
  c.isEnemy = true;
  c.isPlayerShip = true;
  c.enemyFlags = null;
  c.hp = c.maxHp;
  c.cond = 49;
  c.fuelPct = 100;
  c.ammoPct = 100;
  return c;
}
function prepAlly(def, opts) {
  const c = cloneShipForSortie(def, false);
  c._practice = true;
  if (opts.fullHp) c.hp = c.maxHp;
  c.fuelPct = 100; // practice battles do not depend on the current supply (full supply assumed)
  c.ammoPct = 100;
  if (opts.cond != null) c.cond = opts.cond;
  return c;
}

const RANKS = ['S', 'A', 'B', 'C', 'D', 'E'];
function oneSide(allyDefs, enemyDefs, opts, enterNight) {
  const trials = opts.trials;
  const counts = { S: 0, A: 0, B: 0, C: 0, D: 0, E: 0 };
  let flagSunk = 0, allyTaiha = 0, damcon = 0, didNight = 0;
  const sArr = new Uint8Array(trials);
  for (let t = 0; t < trials; t++) {
    const { envRng, combatRng } = createTrialRngs(opts.seed, t);
    const ally = allyDefs.map((d) => prepAlly(d, opts));
    const enemy = enemyDefs.map(prepOpponent);
    const startTaiha = ally.map((s) => s.hp <= 0 || isTaiha(s)); // P3-l: already taiha before the battle -> not counted
    const res = withRng(combatRng, () => simulateBattle(ally, enemy, {
      allyFormation: opts.formation,
      enemyFormation: opts.enemyFormation,
      enterNight,
      normalCost: true,
      practice: true, // no ship special attacks; night contact also at air parity
      envRng,
      sortieState: createSortieSpecialState({}),
    }));
    const rk = res.rank === 'SS' ? 'S' : res.rank;
    counts[rk] = (counts[rk] || 0) + 1;
    if (rk === 'S') sArr[t] = 1;
    if (res.enemyFlagSunk) flagSunk++;
    if (ally.some((s, i) => !startTaiha[i] && (s.hp <= 0 || isTaiha(s)))) allyTaiha++;
    damcon += ally.reduce((a, s) => a + (s.damconConsumed || 0), 0);
    if (res.didNight) didNight++;
  }
  const pct = (x) => Number(((x / trials) * 100).toFixed(1));
  return {
    ranks: Object.fromEntries(RANKS.map((k) => [k, pct(counts[k] || 0)])),
    sCi95: binomialCI95BoundsPct(counts.S, trials),
    winRate: pct(counts.S + counts.A + counts.B),
    enemyFlagSunk: pct(flagSunk),
    allyTaihaOrSunkJudged: pct(allyTaiha),
    nightRate: pct(didNight),
    damconConsumed: damcon,
    _s: sArr,
  };
}

// allyDefs: port ship objects (current gear); enemyDefs: buildOpponentDef results.
// opts: { trials, seed, formation, enemyFormation ('auto' | 1..6), night: 'on' | 'off' | 'both', fullHp, cond (number | null) }
function runPvp(allyDefs, enemyDefs, opts = {}) {
  if (!Array.isArray(allyDefs) || !allyDefs.length) throw badInput('我方舰队为空');
  if (!Array.isArray(enemyDefs) || !enemyDefs.length) throw badInput('对手舰队为空');
  const trials = Math.max(1, Math.min(100000, Number(opts.trials) || 5000));
  const seed = opts.seed != null ? (Number(opts.seed) >>> 0) : ((Math.random() * 4294967296) >>> 0);
  const night = opts.night || 'both';
  if (!['on', 'off', 'both'].includes(night)) throw badInput(`night 无效: ${night}（可选 on / off / both）`);
  const formation = opts.formation != null ? Number(opts.formation) : 1;
  if (!FORMATIONS[formation]) throw badInput(`我方阵型无效: ${opts.formation}`);
  // a taiha flagship cannot take part in practice (only checked on the snapshot HP)
  if (!opts.fullHp) {
    const f = cloneShipForSortie(allyDefs[0], false);
    if (isTaiha(f) || f.hp <= 0) throw badInput(`旗舰 ${allyDefs[0].name} 大破，无法演习（可用 --full-hp 按满血模拟）`);
  }
  const allyPreview = allyDefs.map((d) => cloneShipForSortie(d, false));
  const enemyPreview = enemyDefs.map(prepOpponent);
  const auto = pvpEnemyFormation(allyPreview, enemyPreview);
  let enemyFormation = auto.formation;
  let enemyFormationRule = `${auto.rule}（自动）`;
  if (opts.enemyFormation != null && opts.enemyFormation !== 'auto') {
    enemyFormation = Number(opts.enemyFormation);
    if (!FORMATIONS[enemyFormation]) throw badInput(`敌阵型无效: ${opts.enemyFormation}`);
    enemyFormationRule = '手动指定';
  }
  const allyN = allyDefs.length;
  const formNote = allyN <= 3 && formation !== 1 ? `我方只有 ${allyN} 艘，无法选择阵形，按单纵计算` : null;
  const effForm = allyN <= 3 ? 1 : (formation === 3 && allyN < 5 ? 1 : formation);
  const o = { trials, seed, formation: effForm, enemyFormation, fullHp: !!opts.fullHp, cond: opts.cond != null ? Number(opts.cond) : null };
  const out = {
    trials,
    seed,
    allyFormation: effForm,
    enemyFormation,
    enemyFormationRule,
    formationNotice: formNote,
    night,
    allyShips: allyDefs.map((d) => ({ name: d.name, lv: d.lv })),
    opponents: enemyPreview.map((s) => ({ name: s.name, lv: s.lv, maxHp: s.maxHp, equips: s.equips.map((e) => `${e.name}${e.lv ? '★' + e.lv : ''}`) })),
    supplyCost: { fuelPct: 20, ammoPctDay: 20, ammoPctNight: 30 },
    notModelled: NOT_MODELLED.slice(),
    assumptions: ASSUMPTIONS.slice(),
  };
  const strip = (r) => { const x = { ...r }; delete x._s; return x; };
  if (night === 'off' || night === 'both') out.dayOnly = oneSide(allyDefs, enemyDefs, o, false);
  if (night === 'on' || night === 'both') out.withNight = oneSide(allyDefs, enemyDefs, o, true);
  if (night === 'both') {
    // same seed (CRN): the day part of every trial is identical, so the paired difference isolates the night battle
    const c = pairedCompare(out.dayOnly._s, out.withNight._s, true);
    out.nightCompare = { deltaSPct: Number((c.meanDiff * 100).toFixed(1)), ci95SPct: Number((c.ci95 * 100).toFixed(1)), z: Number(c.z.toFixed(2)) };
  }
  if (out.dayOnly) out.dayOnly = strip(out.dayOnly);
  if (out.withNight) out.withNight = strip(out.withNight);
  return out;
}

module.exports = {
  NOT_MODELLED,
  ASSUMPTIONS,
  marriedHpBonus,
  resolveShipMasterIdByName,
  resolveItemToken,
  buildOpponentDef,
  parseEnemySpec,
  parseEnemyJson,
  loadPracticeLog,
  resolvePoiBattleDir,
  pvpEnemyFormation,
  prepOpponent,
  prepAlly,
  runPvp,
};
