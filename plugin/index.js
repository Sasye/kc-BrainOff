'use strict'

// 关闭大脑 (poi-plugin-brainoff) v1.0.0：
// 1. 游戏数据变化时，自动导出本地快照 JSON（brainoff/snapshot.json）供离线模拟器与 AI 助手读取；
// 2. 监听本地配队方案文件（brainoff/plan.json），在 POI 面板显示实时配队/配装完成度，
//    并在游戏内编成选船 / 改装选装备界面提供一键筛选按钮（兼容原版与 kancolle-chs，纯 UI 过滤，不发网络请求、不操作游戏）；
// 3. 集成离线模拟器 Web UI 一键启停与 AI Skill（brainoff）一键安装/更新。

const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn } = require('child_process')
const React = require('react')
const { executeInAllGameFrames, queryAllGameFrames } = require('./webview-exec')
const { RUNTIME_VERSION, generatePlanFilterRuntimeScript } = require('./plan-filter-runtime')
const {
  parsePlanFileObject,
  serializePlanFileObject,
  mergePlansIntoBundle,
  describeEquipMismatch,
  doesEquipMatchSpec,
  diagnoseSortieMatch,
  buildSortieAdvice,
  buildWrongMapSortieAdvice,
  buildSallyGuidePayload,
} = require('./sortie-matcher')
const Hangar = require('./hangar') // Wave 79 (geminireview2 §56)

const PKG_ROOT = path.resolve(__dirname, '..')
const PLUGIN_VERSION = (() => {
  try {
    return String(require(path.join(PKG_ROOT, 'package.json')).version || '0.0.0')
  } catch (_) {
    return '0.0.0'
  }
})()
const SIM_SERVER_FILE = path.join(PKG_ROOT, 'src', 'server.js')
const SIM_CLI_FILE = path.join(PKG_ROOT, 'src', 'cli.js')
const SKILL_INSTALLER_FILE = path.join(PKG_ROOT, 'src', 'skillInstaller.js')
const HAS_BUNDLED_SIM = fs.existsSync(SIM_SERVER_FILE)
let skillInstaller = null
try {
  if (fs.existsSync(SKILL_INSTALLER_FILE)) skillInstaller = require(SKILL_INSTALLER_FILE)
} catch (_) {
  skillInstaller = null
}
const POLL_MS = 5000
const PLAN_POLL_MS = 1500
const DEBOUNCE_MS = 400
const OUT_DIR = path.join(window.APPDATA_PATH, 'brainoff')
const LEGACY_OUT_DIR = path.join(window.APPDATA_PATH, 'claude-bridge')
const OUT_FILE = path.join(OUT_DIR, 'snapshot.json')
const QUEST_CACHE_FILE = path.join(OUT_DIR, 'quests-cache.json')
const LEGACY_QUEST_CACHE_FILE = path.join(LEGACY_OUT_DIR, 'quests-cache.json')
// Wave 79 (geminireview2 §56): per-ship hangar expansion (格納庫増設) increments, see hangarIncrements
const HANGAR_CACHE_FILE = path.join(OUT_DIR, 'hangar-cache.json')
const PLAN_FILE = path.join(OUT_DIR, 'plan.json')

const RANKS = {
  1: '元帅', 2: '大将', 3: '中将', 4: '少将', 5: '大佐',
  6: '中佐', 7: '新米中佐', 8: '少佐', 9: '中坚少佐', 10: '新米少佐',
}
const SPEED = { 0: '陆上', 5: '低速', 10: '高速', 15: '高速+', 20: '最速' }
const RANGE = { 0: '无', 1: '短', 2: '中', 3: '长', 4: '超长', 5: '超长+' }
const QUEST_CATEGORY = {
  1: '编成', 2: '出击', 3: '演习', 4: '远征', 5: '补给/入渠', 6: '工厂', 7: '改装',
  8: '出击', 9: '出击', 10: '出击', 11: '工厂',
}
const QUEST_TYPE = {
  1: '日常', 2: '周常', 3: '月常', 4: '一次性', 5: '其他',
}
const QUEST_STATE = { 1: '未接受', 2: '进行中', 3: '可领奖' }
const QUEST_PROGRESS = { 0: '', 1: '50%以上', 2: '80%以上' }
// 基地航空队行动（api_action_kind）
const ACTION_KIND = { 0: '待機', 1: '出撃', 2: '防空', 3: '退避', 4: '休息' }

// 制空计算常量（与 poi 保持一致）
const FIGHTER_BONUS = [0, 0, 2, 5, 9, 14, 14, 22]
const SEAPLANE_BOMBER_BONUS = [0, 0, 1, 1, 1, 3, 3, 6]
const ZERO_BONUS = [0, 0, 0, 0, 0, 0, 0, 0]
const PROF_MIN = [0, 10, 25, 40, 55, 70, 85, 100]
const PROF_MAX = [9, 24, 39, 54, 69, 84, 99, 120]
const AIR_COMBAT_TYPES = new Set([6, 7, 8, 11, 45, 56, 57, 58])
// 2022/01/21 更新起，消耗型装备不计入游戏内装备保有数上限（api_max_slotitem）：
// 23 应急修理要员/女神、43 战斗粮食/秋刀鱼罐头/特别饭团、44 洋上补给
const NON_SLOT_CAP_EQUIP_TYPES = new Set([23, 43, 44])

// 33 式索敌系数（Cn=1）
const LOS_WEIGHT = {
  7: 0.6, 8: 0.8, 9: 1.0, 10: 1.2, 11: 1.1,
  12: 0.6, 13: 0.6, 41: 0.6, 94: 1.0,
}

const TRIGGER_PATHS = new Set([
  '/kcsapi/api_port/port',
  '/kcsapi/api_get_member/questlist',
  '/kcsapi/api_req_quest/start',
  '/kcsapi/api_req_quest/stop',
  '/kcsapi/api_req_quest/clearitemget',
  '/kcsapi/api_req_hensei/change',
  '/kcsapi/api_req_hensei/preset_select',
  '/kcsapi/api_req_hensei/combined',
  '/kcsapi/api_req_kaisou/slotset',
  '/kcsapi/api_req_kaisou/slotset_ex',
  '/kcsapi/api_req_kaisou/unsetslot_all',
  '/kcsapi/api_req_kaisou/slot_exchange_index',
  '/kcsapi/api_req_kaisou/powerup',
  '/kcsapi/api_req_kaisou/remodeling',
  '/kcsapi/api_req_kousyou/destroyitem2',
  '/kcsapi/api_req_kousyou/destroyship',
  '/kcsapi/api_req_kousyou/createitem',
  '/kcsapi/api_req_kousyou/createship',
  '/kcsapi/api_req_kousyou/getship',
  '/kcsapi/api_req_nyukyo/start',
  '/kcsapi/api_req_nyukyo/speedchange',
  '/kcsapi/api_req_hokyu/charge',
  '/kcsapi/api_req_mission/start',
  '/kcsapi/api_req_mission/result',
  '/kcsapi/api_req_map/start',
  '/kcsapi/api_req_map/next',
  '/kcsapi/api_req_sortie/battleresult',
  '/kcsapi/api_req_combined_battle/battleresult',
  '/kcsapi/api_get_member/base_air_corps',
  '/kcsapi/api_req_air_corps/set_plane',
  '/kcsapi/api_req_air_corps/set_action',
  '/kcsapi/api_req_air_corps/supply',
  '/kcsapi/api_req_air_corps/change_name',
  '/kcsapi/api_req_air_corps/expand_base',
  '/kcsapi/api_req_air_corps/expand_maintenance_level',
  '/kcsapi/api_req_air_corps/change_deployment_base',
])

const PLAN_SYNC_PATHS = new Set([
  '/kcsapi/api_port/port',
  '/kcsapi/api_get_member/ship2',
  '/kcsapi/api_get_member/ship3',
  '/kcsapi/api_get_member/deck',
  '/kcsapi/api_req_hensei/change',
  '/kcsapi/api_req_hensei/preset_select',
  '/kcsapi/api_req_hensei/combined',
  '/kcsapi/api_req_kaisou/slotset',
  '/kcsapi/api_req_kaisou/slotset_ex',
  '/kcsapi/api_req_kaisou/unsetslot_all',
  '/kcsapi/api_req_kaisou/slot_exchange_index',
])

let timer = null
let planTimer = null
let debounceTimer = null
let planSyncTimer = null
let lastInfo = null
let lastConst = null
let lastQuestRev = -1
let questRev = 0
let seenQuests = {}
let questsUpdatedAt = null
let questsFromFullTab = false
let lastJson = ''
let lastWriteAt = null
let lastError = null
let lastStats = { activeQuests: 0, availableQuests: 0 }

// 一键筛选多方案集与出击阵型提示状态
let rawPlans = []
let resolvedPlans = []
let activePlanIndex = 0
let resolvedPlan = null
let planFileMtime = -1
let planError = null
let filterEnabled = false
let equipMode = 'slot' // 'slot' | 'ship'
const CONFIG_SORTIE_HINTS_KEY = 'plugin.brainoff.sortieHintsEnabled'
const CONFIG_SHOW_MISMATCH_HINTS_KEY = 'plugin.brainoff.showMismatchHints'
function readPoiBoolConfig(key, defaultVal) {
  try {
    if (typeof window !== 'undefined' && window.config && typeof window.config.get === 'function') {
      return Boolean(window.config.get(key, defaultVal))
    }
  } catch (_) {}
  return defaultVal
}
function writePoiBoolConfig(key, val) {
  try {
    if (typeof window !== 'undefined' && window.config && typeof window.config.set === 'function') {
      window.config.set(key, Boolean(val))
    }
  } catch (_) {}
}
let sortieHintsEnabled = readPoiBoolConfig(CONFIG_SORTIE_HINTS_KEY, true)
let showMismatchHints = readPoiBoolConfig(CONFIG_SHOW_MISMATCH_HINTS_KEY, true)
let lastPushedPlanSig = ''
let frameInjectTimer = null
let activeSortie = null // { mapStr, deckId }
let sortieAdvice = null
let sortieDiag = null // { mapStr, matched, advice, reason, wrongMap, expectedMap, expectedTitle }
let sallyGuide = null
let sortieRetryTimer = null
let cachedFallbackCells = null

function getFallbackPoiCells() {
  if (cachedFallbackCells !== null) return cachedFallbackCells
  const merged = {}
  try {
    const mapsPath = path.join(PKG_ROOT, 'src', 'data', 'maps.js')
    if (fs.existsSync(mapsPath)) {
      const m = require(mapsPath)
      if (m && m.POI_CELLS) {
        Object.keys(m.POI_CELLS).forEach((k) => { merged[k] = { ...m.POI_CELLS[k] } })
      }
    }
  } catch (_) {}
  try {
    const empPath = path.join(PKG_ROOT, 'src', 'data', 'empiricalComps.js')
    if (fs.existsSync(empPath)) {
      const e = require(empPath)
      if (e && e.POI_NODE_LETTER) {
        Object.keys(e.POI_NODE_LETTER).forEach((k) => {
          merged[k] = { ...(merged[k] || {}), ...e.POI_NODE_LETTER[k] }
        })
      }
    }
  } catch (_) {}
  cachedFallbackCells = merged
  return cachedFallbackCells
}

// 内置模拟器 Web UI 子进程状态（仅 poi-plugin-brainoff 一体包启用）
const SIM_PORT = Number(process.env.BRAINOFF_PORT || process.env.KC_SIM_PORT || 3456)
const SIM_URL = `http://127.0.0.1:${SIM_PORT}`
let simProc = null
let simState = 'stopped' // 'stopped' | 'starting' | 'running' | 'external' | 'error'
let simError = null
let simTailLog = ''

function openExternalUrl(url) {
  try {
    const electron = require('electron')
    if (electron && electron.shell && typeof electron.shell.openExternal === 'function') {
      electron.shell.openExternal(url)
      return
    }
  } catch (_) {}
  try { window.open(url, '_blank') } catch (_) {}
}

function probeSimServer(port = SIM_PORT, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const req = http.get({ hostname: '127.0.0.1', port, path: '/api/plan', timeout: timeoutMs }, (res) => {
        res.resume()
        done(res.statusCode >= 200 && res.statusCode < 500)
      })
      req.on('error', () => done(false))
      req.on('timeout', () => { req.destroy(); done(false) })
    } catch (_) {
      done(false)
    }
  })
}

async function startOrOpenSimServer() {
  if (!HAS_BUNDLED_SIM) return
  if (simProc && simState === 'running') {
    openExternalUrl(SIM_URL)
    return
  }
  const alreadyUp = await probeSimServer(SIM_PORT, 700)
  if (alreadyUp) {
    simState = simProc ? 'running' : 'external'
    simError = null
    notifyListeners()
    openExternalUrl(SIM_URL)
    return
  }
  if (simProc) return

  simState = 'starting'
  simError = null
  simTailLog = ''
  notifyListeners()

  let opened = false
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    PORT: String(SIM_PORT),
    BRAINOFF_PORT: String(SIM_PORT), // server.js: BRAINOFF_PORT > PORT (Wave 62)
  }
  if (window.APPDATA_PATH) env.POI_DATA_DIR = window.APPDATA_PATH

  try {
    const child = spawn(process.execPath, [SIM_SERVER_FILE], {
      cwd: PKG_ROOT,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    simProc = child

    const appendLog = (chunk) => {
      const text = String(chunk || '')
      simTailLog = (simTailLog + text).slice(-600)
      if (!opened && text.includes('listening at http://127.0.0.1:')) {
        opened = true
        simState = 'running'
        simError = null
        notifyListeners()
        openExternalUrl(SIM_URL)
      }
    }
    if (child.stdout) child.stdout.on('data', appendLog)
    if (child.stderr) child.stderr.on('data', appendLog)

    child.on('error', (err) => {
      if (simProc === child) simProc = null
      simState = 'error'
      simError = `启动模拟器失败: ${(err && err.message) || err}`
      notifyListeners()
    })

    child.on('exit', (code, signal) => {
      const wasStopping = Boolean(child._cbStopping)
      if (simProc === child) simProc = null
      if (wasStopping) {
        simState = 'stopped'
        simError = null
      } else {
        simState = 'error'
        const tail = simTailLog.trim().split(/\r?\n/).slice(-2).join(' | ')
        simError = `模拟器服务已退出 (code=${code ?? signal ?? '?'})${tail ? `: ${tail}` : ''}`
      }
      notifyListeners()
    })

    // 兜底探测：防止 stdout 缓冲延迟导致未自动打开浏览器
    setTimeout(async () => {
      if (opened || simProc !== child) return
      const ok = await probeSimServer(SIM_PORT, 1000)
      if (ok && simProc === child) {
        opened = true
        simState = 'running'
        simError = null
        notifyListeners()
        openExternalUrl(SIM_URL)
      }
    }, 1500)
  } catch (err) {
    simProc = null
    simState = 'error'
    simError = `无法拉起模拟器进程: ${(err && err.message) || err}`
    notifyListeners()
  }
}

function stopSimServer() {
  if (!simProc) {
    if (simState === 'external') {
      simState = 'stopped'
      notifyListeners()
    }
    return
  }
  const child = simProc
  child._cbStopping = true
  simProc = null
  simState = 'stopped'
  simError = null
  try { child.kill() } catch (_) {}
  notifyListeners()
}

const listeners = new Set()
function notifyListeners() {
  listeners.forEach((fn) => {
    try { fn() } catch (_) {}
  })
}

const tr = (name) => {
  if (!name) return name
  try {
    const t = window.i18n && window.i18n.resources && window.i18n.resources.__
    return t ? t.call(window.i18n.resources, name) : name
  } catch (e) {
    return name
  }
}

const iso = (ms) => (ms && ms > 0 ? new Date(ms).toISOString() : null)
const minutesLeft = (ms, now) => (ms && ms > 0 ? Math.max(0, Math.round((ms - now) / 60000)) : null)
const first = (v) => (Array.isArray(v) ? v[0] : v)
const cleanHtml = (s) => (typeof s === 'string' ? s.replace(/<br\s*\/?>/gi, ' ').replace(/\s+/g, ' ').trim() : s)
const normName = (s) => String(s || '')
  .trim()
  .toLowerCase()
  .replace(/[\s　]+/g, '')
  .replace(/（/g, '(')
  .replace(/）/g, ')')
  .replace(/＋/g, '+')

function safeWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const text = JSON.stringify(data, null, 1)
  const tmp = `${filePath}.tmp`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, filePath)
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch (_) {}
    fs.writeFileSync(filePath, text, 'utf8')
  }
}

function loadQuestCache() {
  try {
    const src = fs.existsSync(QUEST_CACHE_FILE)
      ? QUEST_CACHE_FILE
      : (fs.existsSync(LEGACY_QUEST_CACHE_FILE) ? LEGACY_QUEST_CACHE_FILE : null)
    if (!src) return
    const raw = JSON.parse(fs.readFileSync(src, 'utf8'))
    if (raw && raw.quests && typeof raw.quests === 'object') {
      seenQuests = raw.quests
      questsUpdatedAt = raw.updatedAt || null
      questsFromFullTab = !!raw.fromFullTab
      questRev += 1
    }
  } catch (_) {}
}

// Wave 79 (geminireview2 §56): hangar expansion increments per ship (plugin/hangar.js), persisted in hangar-cache.json
let hangarCache = {}
let hangarDirty = false
function loadHangarCache() {
  try {
    if (!fs.existsSync(HANGAR_CACHE_FILE)) return
    const raw = JSON.parse(fs.readFileSync(HANGAR_CACHE_FILE, 'utf8'))
    if (raw && raw.ships && typeof raw.ships === 'object') hangarCache = raw.ships
  } catch (_) {}
}
function saveHangarCache() {
  if (!hangarDirty) return
  hangarDirty = false
  try { safeWriteJson(HANGAR_CACHE_FILE, { updatedAt: new Date().toISOString(), ships: hangarCache }) } catch (_) {}
}

function saveQuestCache() {
  try {
    safeWriteJson(QUEST_CACHE_FILE, {
      updatedAt: questsUpdatedAt,
      fromFullTab: questsFromFullTab,
      quests: seenQuests,
    })
  } catch (_) {}
}

function questTypeLabel(q) {
  if (!q) return ''
  const label = q.api_label_type
  if (label >= 101 && label <= 112) return `年常(${label - 100}月)`
  if (label === 7) return '季常'
  return QUEST_TYPE[q.api_type] || String(q.api_type || '')
}

function formatQuest(q, records) {
  const rec = (records && records[q.api_no]) || null
  const out = {
    id: q.api_no,
    title: q.api_title,
    detail: cleanHtml(q.api_detail),
    category: QUEST_CATEGORY[q.api_category] || q.api_category,
    type: questTypeLabel(q),
    state: QUEST_STATE[q.api_state] || q.api_state,
    progress: QUEST_PROGRESS[q.api_progress_flag] || '',
  }
  if (Array.isArray(q.api_get_material) && q.api_get_material.some((n) => n > 0)) {
    out.materials = q.api_get_material
  }
  if (rec) out.tracking = rec
  return out
}

function equipLabel(equip, $equips) {
  if (!equip) return null
  const master = $equips[equip.api_slotitem_id] || {}
  let label = tr(master.api_name) || `#${equip.api_slotitem_id}`
  if (equip.api_level > 0) label += ` ★${equip.api_level}`
  if (equip.api_alv > 0) label += ` 熟练${equip.api_alv}`
  return label
}

function slotAirPower(equip, master, onslot) {
  if (!equip || !master || !onslot || onslot <= 0) return [0, 0]
  const type2 = (master.api_type || [])[2]
  if (!AIR_COMBAT_TYPES.has(type2)) return [0, 0]
  const alv = Math.max(0, Math.min(7, equip.api_alv || 0))
  const lv = equip.api_level || 0
  let impBonus = 0
  let rankBonus = ZERO_BONUS
  if (type2 === 6 || type2 === 45) {
    impBonus = 0.2 * lv
    rankBonus = FIGHTER_BONUS
  } else if (type2 === 11) {
    rankBonus = SEAPLANE_BOMBER_BONUS
  } else if ((type2 === 7 || type2 === 57) && (master.api_tyku || 0) > 0) {
    impBonus = 0.25 * lv
  }
  const aa = (master.api_tyku || 0) + impBonus
  const base = aa * Math.sqrt(onslot)
  const min = Math.floor(base + Math.sqrt(PROF_MIN[alv] / 10) + rankBonus[alv])
  const max = Math.floor(base + Math.sqrt(PROF_MAX[alv] / 10) + rankBonus[alv])
  return [min, max]
}

function calcFleetStats(shipObjs, admiralLv, ctx) {
  const { $ships, $equips, equips } = ctx
  let minAir = 0
  let maxAir = 0
  let minSpeed = Infinity
  let totalLv = 0
  let shipLosTerm = 0
  let equipLosTerm = 0

  shipObjs.forEach((ship) => {
    totalLv += ship.api_lv || 0
    if (ship.api_soku > 0 && ship.api_soku < minSpeed) minSpeed = ship.api_soku
    const slotIds = (ship.api_slot || []).slice(0, ship.api_slotnum || (ship.api_slot || []).length)
    const onslot = ship.api_onslot || []
    let eqLosSum = 0

    slotIds.forEach((eid, idx) => {
      if (!(eid > 0) || !equips[eid]) return
      const eq = equips[eid]
      const m = $equips[eq.api_slotitem_id] || {}
      const [sMin, sMax] = slotAirPower(eq, m, onslot[idx])
      minAir += sMin
      maxAir += sMax

      const saku = m.api_saku || 0
      eqLosSum += saku
      const type2 = (m.api_type || [])[2]
      const w = LOS_WEIGHT[type2] || 0.6
      const lv = eq.api_level || 0
      let impLos = 0
      if (type2 === 10 || type2 === 9 || type2 === 94) impLos = 1.2 * Math.sqrt(lv)
      else if (type2 === 11) impLos = 1.15 * Math.sqrt(lv)
      else if (type2 === 12) impLos = 1.25 * Math.sqrt(lv)
      else if (type2 === 13) impLos = 1.4 * Math.sqrt(lv)
      equipLosTerm += w * (saku + impLos)
    })

    if (ship.api_slot_ex > 0 && equips[ship.api_slot_ex]) {
      const eq = equips[ship.api_slot_ex]
      const m = $equips[eq.api_slotitem_id] || {}
      const saku = m.api_saku || 0
      eqLosSum += saku
      if (saku > 0) equipLosTerm += 0.6 * saku
    }

    const totalShipLos = first(ship.api_sakuteki) || 0
    const baseLos = Math.max(0, totalShipLos - eqLosSum)
    shipLosTerm += Math.sqrt(baseLos)
  })

  const los33 = shipObjs.length > 0 && admiralLv > 0
    ? Math.round((shipLosTerm + equipLosTerm - Math.ceil(0.4 * admiralLv) + 2 * (6 - shipObjs.length)) * 10) / 10
    : null

  return {
    totalLv,
    speed: minSpeed < Infinity ? (SPEED[minSpeed] || minSpeed) : null,
    airPower: minAir === maxAir ? minAir : { min: minAir, max: maxAir },
    los33Cn1: los33,
  }
}

function shipSummary(ship, ctx) {
  const { $ships, $shipTypes, $equips, equips } = ctx
  const master = $ships[ship.api_ship_id] || {}
  const stype = $shipTypes[master.api_stype] || {}
  const slotCount = ship.api_slotnum || (ship.api_slot || []).length
  const slots = (ship.api_slot || [])
    .slice(0, slotCount)
    .map((id) => (id > 0 ? equipLabel(equips[id], $equips) : '空'))
  const ex = ship.api_slot_ex

  const maxeq = (master.api_maxeq || []).slice(0, slotCount)
  const onslot = (ship.api_onslot || []).slice(0, slotCount)
  const hasPlanes = maxeq.some((n) => n > 0)
  let hangarInc = [] // (Wave 79 §56)
  if (hasPlanes) {
    const h = Hangar.hangarIncrements(hangarCache, ship, master, maxeq, onslot)
    hangarInc = h.inc
    if (h.changed) hangarDirty = true
  }

  const kyouka = ship.api_kyouka || []
  const left = {}
  const checkMod = (key, rangeArr, idx) => {
    if (!Array.isArray(rangeArr) || rangeArr.length < 2) return
    const remain = (rangeArr[1] - rangeArr[0]) - (kyouka[idx] || 0)
    if (remain > 0) left[key] = remain
  }
  checkMod('fp', master.api_houg, 0)
  checkMod('torp', master.api_raig, 1)
  checkMod('aa', master.api_tyku, 2)
  checkMod('armor', master.api_souk, 3)

  const summary = {
    rosterId: ship.api_id,
    // exact master id: the simulator resolves ships by it before any (translated) name (Wave 62 / audit62 O7: 丸输, 岛根丸)
    masterId: ship.api_ship_id,
    name: tr(master.api_name),
    type: tr(stype.api_name),
    lv: ship.api_lv,
    expToNext: Array.isArray(ship.api_exp) ? ship.api_exp[1] : null,
    remodelLv: master.api_afterlv > 0 ? master.api_afterlv : null,
    hp: `${ship.api_nowhp}/${ship.api_maxhp}`,
    cond: ship.api_cond,
    fuel: master.api_fuel_max ? `${ship.api_fuel}/${master.api_fuel_max}` : ship.api_fuel,
    ammo: master.api_bull_max ? `${ship.api_bull}/${master.api_bull_max}` : ship.api_bull,
    speed: SPEED[ship.api_soku] || ship.api_soku,
    range: RANGE[ship.api_leng] || ship.api_leng,
    stats: {
      firepower: first(ship.api_karyoku),
      torpedo: first(ship.api_raisou),
      aa: first(ship.api_taiku),
      armor: first(ship.api_soukou),
      evasion: first(ship.api_kaihi),
      asw: first(ship.api_taisen),
      los: first(ship.api_sakuteki),
      luck: first(ship.api_lucky),
    },
    slots,
    exSlot: ex > 0 ? equipLabel(equips[ex], $equips) : ex === -1 ? '已开未装' : null,
    locked: !!ship.api_locked,
    repairMinutes: ship.api_ndock_time > 0 ? Math.round(ship.api_ndock_time / 60000) : 0,
    eventTag: ship.api_sally_area || 0,
  }
  if (hasPlanes) {
    summary.slotPlanes = maxeq.map((m, i) => `${onslot[i] != null ? onslot[i] : 0}/${m + (hangarInc[i] || 0)}`) // (capacity incl. hangar expansion)
  }
  if (Object.keys(left).length > 0) {
    summary.modernizationLeft = left
  } else {
    summary.modernizedMax = true
  }
  return summary
}

function buildSnapshot(state) {
  const info = state.info || {}
  const c = state.const || {}
  const now = Date.now()
  const ctx = {
    $ships: c.$ships || {},
    $shipTypes: c.$shipTypes || {},
    $equips: c.$equips || {},
    $equipTypes: c.$equipTypes || {},
    equips: info.equips || {},
  }
  const ships = info.ships || {}
  const basic = info.basic || {}
  const lv = basic.api_level || 0
  const res = info.resources || []
  const shipName = (id) => (ships[id] ? tr((ctx.$ships[ships[id].api_ship_id] || {}).api_name) : null)

  const fleets = (info.fleets || []).filter(Boolean).map((f) => {
    const mission = f.api_mission || []
    const missionMaster = (c.$missions || {})[mission[1]] || {}
    const shipObjs = (f.api_ship || []).filter((id) => id > 0 && ships[id]).map((id) => ships[id])
    const fleetStats = calcFleetStats(shipObjs, lv, ctx)
    return {
      id: f.api_id,
      name: f.api_name,
      ...fleetStats,
      expedition: mission[0] > 0
        ? {
            id: mission[1],
            code: missionMaster.api_disp_no || null,
            name: tr(missionMaster.api_name) || null,
            returnAt: iso(mission[2]),
            minutesLeft: minutesLeft(mission[2], now),
            returned: mission[0] === 2,
          }
        : null,
      ships: shipObjs.map((s) => shipSummary(s, ctx)),
    }
  })

  const repairDocks = (info.repairs || []).filter(Boolean).map((d) => ({
    id: d.api_id,
    state: d.api_state === -1 ? '未解锁' : d.api_ship_id > 0 ? '修理中' : '空闲',
    ship: d.api_ship_id > 0 ? shipName(d.api_ship_id) : null,
    doneAt: iso(d.api_complete_time),
    minutesLeft: minutesLeft(d.api_complete_time, now),
  }))

  const constructionDocks = (info.constructions || []).filter(Boolean).map((d) => ({
    id: d.api_id,
    state: d.api_state === -1 ? '未解锁' : d.api_state === 0 ? '空闲' : d.api_state === 2 ? '建造中' : d.api_state === 3 ? '已完成' : d.api_state,
    ship: d.api_created_ship_id > 0 ? tr((ctx.$ships[d.api_created_ship_id] || {}).api_name) : null,
    recipe: d.api_state > 0 ? [d.api_item1, d.api_item2, d.api_item3, d.api_item4, d.api_item5] : null,
    doneAt: iso(d.api_complete_time),
  }))

  const holder = {}
  Object.values(ships).forEach((s) => {
    const n = shipName(s.api_id)
    ;(s.api_slot || []).forEach((eid) => { if (eid > 0) holder[eid] = `${n} Lv${s.api_lv}` })
    if (s.api_slot_ex > 0) holder[s.api_slot_ex] = `${n} Lv${s.api_lv}(补强)`
  })
  const airbaseRaw = Array.isArray(info.airbase) ? info.airbase.filter((b) => b && typeof b === 'object') : []
  airbaseRaw.forEach((base) => (base.api_plane_info || []).forEach((p, i) => {
    if (p && p.api_slotid > 0) holder[p.api_slotid] = `基地航空队 ${base.api_area_id}-${base.api_rid}#${p.api_squadron_id || i + 1}`
  }))

  let equipSlotCount = 0
  const equipGroups = {}
  Object.values(ctx.equips).forEach((e) => {
    const m = ctx.$equips[e.api_slotitem_id] || {}
    if (!NON_SLOT_CAP_EQUIP_TYPES.has((m.api_type || [])[2])) equipSlotCount += 1
    let g = equipGroups[e.api_slotitem_id]
    if (!g) {
      g = equipGroups[e.api_slotitem_id] = {
        id: e.api_slotitem_id,
        name: tr(m.api_name),
        type: tr((ctx.$equipTypes[(m.api_type || [])[2]] || {}).api_name),
        total: 0,
        free: 0,
        locked: 0,
        equippedOn: [],
      }
      if (m.api_tyku > 0) g.aa = m.api_tyku
    }
    g.total += 1
    if (e.api_locked) g.locked += 1
    if (holder[e.api_id]) {
      let tag = holder[e.api_id]
      if (e.api_level > 0) tag += ` ★${e.api_level}`
      if (e.api_alv > 0) tag += ` 熟练${e.api_alv}`
      g.equippedOn.push(tag)
    } else {
      g.free += 1
    }
    if (e.api_level > 0) {
      if (!g.stars) g.stars = {}
      g.stars[e.api_level] = (g.stars[e.api_level] || 0) + 1
    }
    if (e.api_alv > 0) {
      if (!g.alvs) g.alvs = {}
      g.alvs[e.api_alv] = (g.alvs[e.api_alv] || 0) + 1
    }
    if (!holder[e.api_id] && (e.api_level > 0 || e.api_alv > 0)) {
      if (!g.freeStarAlv) g.freeStarAlv = {}
      const k = `${e.api_level || 0},${e.api_alv || 0}`
      g.freeStarAlv[k] = (g.freeStarAlv[k] || 0) + 1
    }
  })

  const quests = info.quests || {}
  const records = quests.records || {}
  const mergedMap = {}

  try {
    const qi2 = state.ext && state.ext['poi-plugin-quest-info-2'] && state.ext['poi-plugin-quest-info-2']._
    if (qi2 && Array.isArray(qi2.questList)) {
      qi2.questList.forEach((q) => {
        if (q && typeof q === 'object' && q.api_no) mergedMap[q.api_no] = q
      })
    }
  } catch (_) {}

  Object.values(seenQuests).forEach((q) => {
    if (q && typeof q === 'object' && q.api_no) mergedMap[q.api_no] = q
  })

  const activeIds = new Set()
  const activeQuests = Object.values(quests.activeQuests || {})
    .map((q) => q && q.detail)
    .filter(Boolean)
    .sort((a, b) => a.api_no - b.api_no)
    .map((q) => {
      activeIds.add(q.api_no)
      mergedMap[q.api_no] = q
      return formatQuest(q, records)
    })

  const availableQuests = Object.values(mergedMap)
    .filter((q) => q && !activeIds.has(q.api_no) && q.api_state === 1)
    .sort((a, b) => a.api_no - b.api_no)
    .map((q) => formatQuest(q, records))

  lastStats = {
    activeQuests: activeQuests.length,
    availableQuests: availableQuests.length,
  }

  const $useitems = c.$useitems || {}
  const useitems = Object.values(info.useitems || {})
    .filter((u) => u && u.api_count > 0)
    .map((u) => ({ name: tr(($useitems[u.api_id] || {}).api_name) || `#${u.api_id}`, count: u.api_count }))

  const maps = Object.values(info.maps || {}).filter(Boolean).map((m) => ({
    id: `${Math.floor(m.api_id / 10)}-${m.api_id % 10}`,
    cleared: !!m.api_cleared,
    defeatCount: m.api_defeat_count != null ? m.api_defeat_count : undefined,
    requiredDefeat: m.api_required_defeat_count != null ? m.api_required_defeat_count : undefined,
    gauge: m.api_eventmap
      ? { now: m.api_eventmap.api_now_maphp, max: m.api_eventmap.api_max_maphp, rank: m.api_eventmap.api_selected_rank }
      : undefined,
    lbasDecks: m.api_air_base_decks > 0 ? m.api_air_base_decks : undefined,
  }))

  const snapshot = {
    meta: {
      exportedAt: new Date(now).toISOString(),
      plugin: `poi-plugin-brainoff ${PLUGIN_VERSION}`,
      equipFreeStarAlv: true,
      poi: window.POI_VERSION,
    },
    admiral: {
      nickname: basic.api_nickname,
      level: lv,
      rank: RANKS[basic.api_rank] || basic.api_rank,
      ships: `${Object.keys(ships).length}/${basic.api_max_chara}`,
      equipment: `${equipSlotCount}/${basic.api_max_slotitem}`,
      fleetsUnlocked: basic.api_count_deck,
      repairDocksUnlocked: basic.api_count_ndock,
      constructionDocksUnlocked: basic.api_count_kdock,
    },
    resources: {
      fuel: res[0], ammo: res[1], steel: res[2], bauxite: res[3],
      instantBuild: res[4], bucket: res[5], devMaterial: res[6], improveMaterial: res[7],
      naturalRegenCap: lv ? 750 + 250 * lv : null,
    },
    fleets,
    repairDocks,
    constructionDocks,
    quests: {
      activeNum: quests.activeNum,
      capacity: quests.activeCapacity,
      availableCount: availableQuests.length,
      listUpdatedAt: questsUpdatedAt,
      listComplete: questsFromFullTab,
      active: activeQuests,
      available: availableQuests,
    },
    useitems,
    maps,
  }

  if (airbaseRaw.length > 0) {
    snapshot.airbase = airbaseRaw.map((b) => ({
      area: b.api_area_id,
      rid: b.api_rid,
      name: b.api_name,
      action: b.api_action_kind,
      actionName: ACTION_KIND[b.api_action_kind] || null,
      distance: b.api_distance && b.api_distance.api_base != null
        ? b.api_distance.api_base + (b.api_distance.api_bonus || 0)
        : b.api_distance,
      distanceDetail: b.api_distance && b.api_distance.api_base != null
        ? { base: b.api_distance.api_base, bonus: b.api_distance.api_bonus || 0 }
        : typeof b.api_distance === 'number' ? { base: b.api_distance, bonus: 0 } : null,
      planes: (b.api_plane_info || []).map((p) => (
        p && p.api_slotid > 0
          ? `${equipLabel(ctx.equips[p.api_slotid], ctx.$equips)} (${p.api_count}/${p.api_max_count})`
          : '空'
      )),
      planeInfo: (b.api_plane_info || []).map((p0, i) => {
        const p = p0 || {}
        const e = p.api_slotid > 0 ? ctx.equips[p.api_slotid] : null
        const m = e ? ctx.$equips[e.api_slotitem_id] || {} : null
        return {
          squadronId: p.api_squadron_id || i + 1,
          state: p.api_state != null ? p.api_state : (p.api_slotid > 0 ? 1 : 0),
          slotId: p.api_slotid > 0 ? p.api_slotid : 0,
          masterId: e ? e.api_slotitem_id : 0,
          name: e ? (tr(m.api_name) || `#${e.api_slotitem_id}`) : null,
          lv: e ? e.api_level || 0 : 0,
          alv: e ? e.api_alv || 0 : 0,
          count: p.api_count || 0,
          max: p.api_max_count || 0,
          cond: p.api_cond || 1,
        }
      }),
    }))
  }

  const sortie = state.sortie
  if (sortie && Array.isArray(sortie.sortieStatus) && sortie.sortieStatus.some(Boolean)) {
    snapshot.sortie = {
      mapId: sortie.sortieMapId ? `${Math.floor(sortie.sortieMapId / 10)}-${sortie.sortieMapId % 10}` : null,
      spot: sortie.currentNode,
      combinedFlag: sortie.combinedFlag || 0,
    }
  }

  snapshot.ships = Object.values(ships)
    .sort((a, b) => b.api_lv - a.api_lv || a.api_id - b.api_id)
    .map((s) => shipSummary(s, ctx))

  snapshot.equipment = Object.values(equipGroups)
    .sort((a, b) => (a.type || '').localeCompare(b.type || '') || b.total - a.total)

  return snapshot
}

// ============ 配队/配装方案解析与游戏内一键筛选同步 ============

function resolveEquipMasterId(spec, $equips) {
  if (!spec) return 0
  if (typeof spec === 'number') return spec
  if (typeof spec === 'object') {
    const id = Number(spec.masterId || spec.id || 0)
    if (id > 0) return id
  }
  const rawName = typeof spec === 'string' ? spec : (spec.name || '')
  const target = normName(rawName)
  if (!target) return 0
  for (const k of Object.keys($equips)) {
    const m = $equips[k]
    if (!m) continue
    if (normName(tr(m.api_name)) === target || normName(m.api_name) === target) {
      return Number(m.api_id || k)
    }
  }
  return 0
}

function resolveShipObj(spec, ships, $ships) {
  if (!spec) return null
  if (typeof spec === 'object' && Number(spec.rosterId) > 0 && ships[spec.rosterId]) {
    return ships[spec.rosterId]
  }
  const all = Object.values(ships)
  if (typeof spec === 'object' && Number(spec.masterId) > 0) {
    const hits = all.filter((s) => Number(s.api_ship_id) === Number(spec.masterId))
    if (hits.length) {
      hits.sort((a, b) => (b.api_lv || 0) - (a.api_lv || 0))
      return hits[0]
    }
  }
  const targetName = normName(typeof spec === 'string' ? spec : (spec.name || ''))
  if (targetName) {
    const hits = all.filter((s) => {
      const m = $ships[s.api_ship_id] || {}
      return normName(tr(m.api_name)) === targetName || normName(m.api_name) === targetName
    })
    if (hits.length) {
      hits.sort((a, b) => (b.api_lv || 0) - (a.api_lv || 0))
      return hits[0]
    }
  }
  return null
}

function buildEquipSpecObj(slotSpec, $equips) {
  const mstId = resolveEquipMasterId(slotSpec, $equips)
  const objSpec = typeof slotSpec === 'object' ? slotSpec : { name: String(slotSpec) }
  const mst = $equips[mstId] || {}
  const displayName = tr(mst.api_name) || objSpec.name || (mstId > 0 ? `#${mstId}` : '?')
  const reqLv = Math.max(0, Number(objSpec.minLv) || 0, Number(objSpec.lv) || 0)
  const reqAlv = Math.max(0, Number(objSpec.minAlv) || 0, Number(objSpec.alv) || 0)
  let label = displayName
  if (reqLv >= 10) label += ` ★${reqLv}`
  else if (reqLv > 0) label += ` ★≥${reqLv}`
  if (reqAlv >= 7) label += ` 熟练${reqAlv}`
  else if (reqAlv > 0) label += ` 熟练≥${reqAlv}`
  const memId = Number(objSpec.memId || 0)
  const specObj = {
    masterId: mstId,
    memId: memId || undefined,
    minLv: reqLv > 0 ? reqLv : undefined,
    minAlv: reqAlv > 0 ? reqAlv : undefined,
  }
  return { mstId, memId, displayName, label, specObj }
}

function isStricterEquipSpec(wanted, existing) {
  if (!wanted || !existing) return false
  if (Number(wanted.memId || 0) > 0 && !(Number(existing.memId || 0) > 0)) return true
  const wLv = Math.max(0, Number(wanted.minLv) || 0, Number(wanted.lv) || 0)
  const eLv = Math.max(0, Number(existing.minLv) || 0, Number(existing.lv) || 0)
  if (wLv > 0 && wLv > eLv) return true
  const wAlv = Math.max(0, Number(wanted.minAlv) || 0, Number(wanted.alv) || 0)
  const eAlv = Math.max(0, Number(existing.minAlv) || 0, Number(existing.alv) || 0)
  if (wAlv > 0 && wAlv > eAlv) return true
  return false
}

function resolvePlanAgainstStore(planInput, state) {
  if (!planInput || !Array.isArray(planInput.ships) || planInput.ships.length === 0) return null
  const info = (state && state.info) || {}
  const c = (state && state.const) || {}
  const ships = info.ships || {}
  const equips = info.equips || {}
  const $ships = c.$ships || {}
  const $equips = c.$equips || {}
  const fleets = Array.isArray(info.fleets) ? info.fleets : []

  // 构建装备持有者索引：equipMemId -> { shipId, shipLabel, isEx, slotIndex }
  const eqHolder = {}
  Object.values(ships).forEach((s) => {
    const m = $ships[s.api_ship_id] || {}
    const lbl = `${tr(m.api_name) || '#' + s.api_ship_id} Lv${s.api_lv}`
    ;(s.api_slot || []).forEach((eid, si) => {
      if (eid > 0) eqHolder[eid] = { shipId: s.api_id, shipLabel: lbl, isEx: false, slotIndex: si }
    })
    if (s.api_slot_ex > 0) {
      eqHolder[s.api_slot_ex] = { shipId: s.api_id, shipLabel: `${lbl}(增设)`, isEx: true, slotIndex: -1 }
    }
  })
  const airbaseRaw = Array.isArray(info.airbase) ? info.airbase.filter((b) => b && typeof b === 'object') : []
  airbaseRaw.forEach((base) => (base.api_plane_info || []).forEach((p, i) => {
    if (p && p.api_slotid > 0) eqHolder[p.api_slotid] = { shipId: -1, shipLabel: `基地 ${base.api_area_id}-${base.api_rid}#${p.api_squadron_id || i + 1}`, isEx: false, slotIndex: -2 }
  }))

  // 舰队成员索引
  const targetFleetIdx = Math.max(1, Number(planInput.fleetIndex || 1))
  const targetFleetObj = fleets.find((f) => f && Number(f.api_id) === targetFleetIdx) || fleets[targetFleetIdx - 1]
  const targetFleetIds = targetFleetObj && Array.isArray(targetFleetObj.api_ship)
    ? targetFleetObj.api_ship.filter((id) => id > 0)
    : []

  // 先解析全部方案舰与已就位槽位：精确区分“已锁定的队友槽位” vs “队友错位/闲置槽位” vs “本舰错位槽位”
  const prelim = planInput.ships.map((spec) => {
    const obj = resolveShipObj(spec, ships, $ships)
    return { spec, obj }
  })
  const planShipIdSet = new Set(prelim.map((x) => (x.obj ? x.obj.api_id : Number(x.spec.rosterId || 0))).filter((id) => id > 0))
  const satisfiedByEquipId = {}
  const protectedEquips = {}
  prelim.forEach(({ spec, obj }) => {
    if (!obj) return
    const rosterId = obj.api_id
    const mst = $ships[obj.api_ship_id] || {}
    const shipLabel = `${tr(mst.api_name) || spec.name || '#' + obj.api_ship_id} Lv${obj.api_lv}`
    const curSlots = Array.isArray(obj.api_slot) ? obj.api_slot : []
    const rawSlots = Array.isArray(spec.slots) ? spec.slots : []
    rawSlots.forEach((slotSpec, si) => {
      const eid = curSlots[si] || 0
      if (!slotSpec || !(eid > 0)) return
      const curEq = equips[eid]
      const parsed = buildEquipSpecObj(slotSpec, $equips)
      if (curEq && doesEquipMatchSpec(curEq, parsed.specObj)) {
        const entry = {
          shipId: rosterId,
          shipLabel,
          slotIndex: si,
          isEx: false,
          slotLabel: `格${si + 1}`,
          spec: parsed.specObj,
        }
        satisfiedByEquipId[eid] = entry
        protectedEquips[String(eid)] = entry
      }
    })
    const curEx = obj.api_slot_ex > 0 ? obj.api_slot_ex : 0
    if (spec.exSlot && curEx > 0) {
      const curEq = equips[curEx]
      const parsed = buildEquipSpecObj(spec.exSlot, $equips)
      if (curEq && doesEquipMatchSpec(curEq, parsed.specObj)) {
        const entry = {
          shipId: rosterId,
          shipLabel,
          slotIndex: -1,
          isEx: true,
          slotLabel: '增设',
          spec: parsed.specObj,
        }
        satisfiedByEquipId[curEx] = entry
        protectedEquips[String(curEx)] = entry
      }
    }
  })

  // 按 masterId 分组库存，方便快速算空闲数 & 持有者
  const eqByMst = {}
  Object.values(equips).forEach((e) => {
    const mid = Number(e.api_slotitem_id || 0)
    if (!mid) return
    if (!eqByMst[mid]) eqByMst[mid] = []
    eqByMst[mid].push(e)
  })

  function resolveOneSlot(slotSpec, curEquipId, selfShipId, curSlotIndex) {
    if (!slotSpec) return null
    const { mstId, memId, displayName, label, specObj } = buildEquipSpecObj(slotSpec, $equips)
    const curEq = curEquipId > 0 ? equips[curEquipId] : null
    const equipped = Boolean(curEq && doesEquipMatchSpec(curEq, specObj))
    const sameMstUnderSpec = Boolean(
      !equipped && curEq && memId === 0 && mstId > 0 && Number(curEq.api_slotitem_id) === mstId
    )
    const mismatchDetail = sameMstUnderSpec ? describeEquipMismatch(curEq, specObj) : ''

    const copies = mstId > 0 ? (eqByMst[mstId] || []) : []
    const qualCopies = copies.filter((e) => doesEquipMatchSpec(e, specObj))
    const freeCopies = qualCopies.filter((e) => !eqHolder[e.api_id])
    const sameShipWrongSlots = []
    const seenSelfSlots = new Set()
    const nonPlanHolders = []
    const wrongSlotPlanHolders = []
    const stricterPlanHolders = []
    const lockedPlanHolders = []
    const seenNonPlan = new Set()
    const seenWrongPlan = new Set()
    const seenStricterPlan = new Set()
    const seenLockedPlan = new Set()
    qualCopies.forEach((e) => {
      const h = eqHolder[e.api_id]
      if (!h) return
      const sat = satisfiedByEquipId[e.api_id] || null
      if (h.shipId === selfShipId) {
        if (h.slotIndex === curSlotIndex) return
        if (!sat || isStricterEquipSpec(specObj, sat.spec)) {
          if (!seenSelfSlots.has(h.slotIndex)) {
            seenSelfSlots.add(h.slotIndex)
            sameShipWrongSlots.push({
              slotIndex: h.slotIndex,
              isEx: Boolean(h.isEx),
              label: h.isEx ? '增设' : `格${h.slotIndex + 1}`,
              memId: e.api_id,
            })
          }
        }
        return
      }
      if (planShipIdSet.has(h.shipId)) {
        if (!sat) {
          if (!seenWrongPlan.has(h.shipLabel)) { seenWrongPlan.add(h.shipLabel); wrongSlotPlanHolders.push(h.shipLabel) }
        } else if (isStricterEquipSpec(specObj, sat.spec)) {
          if (!seenStricterPlan.has(h.shipLabel)) { seenStricterPlan.add(h.shipLabel); stricterPlanHolders.push(h.shipLabel) }
        } else {
          const lockLbl = `${sat.shipLabel} ${sat.slotLabel}`
          if (!seenLockedPlan.has(lockLbl)) { seenLockedPlan.add(lockLbl); lockedPlanHolders.push(lockLbl) }
        }
      } else {
        if (!seenNonPlan.has(h.shipLabel)) { seenNonPlan.add(h.shipLabel); nonPlanHolders.push(h.shipLabel) }
      }
    })
    sameShipWrongSlots.sort((a, b) => (a.isEx === b.isEx ? a.slotIndex - b.slotIndex : (a.isEx ? 1 : -1)))

    const actionableHolders = nonPlanHolders.length > 0
      ? nonPlanHolders.concat(wrongSlotPlanHolders)
      : (wrongSlotPlanHolders.length > 0 ? wrongSlotPlanHolders : stricterPlanHolders)

    let status = 'missing'
    if (equipped) status = 'equipped'
    else if (freeCopies.length > 0) status = 'free'
    else if (sameShipWrongSlots.length > 0) status = 'sameShip'
    else if (nonPlanHolders.length > 0 || wrongSlotPlanHolders.length > 0) status = 'otherShip'
    else if (stricterPlanHolders.length > 0) status = 'planShip'
    else if (lockedPlanHolders.length > 0) status = 'lockedOnPlan'

    return {
      masterId: mstId,
      memId: memId || undefined,
      name: displayName,
      label,
      minLv: specObj.minLv,
      minAlv: specObj.minAlv,
      status,
      mismatchDetail: mismatchDetail || undefined,
      freeCount: freeCopies.length,
      holders: actionableHolders,
      sameShipSlots: sameShipWrongSlots.length > 0 ? sameShipWrongSlots : undefined,
      lockedHolders: lockedPlanHolders.length > 0 ? lockedPlanHolders : undefined,
    }
  }

  const resolvedShips = prelim.map(({ spec, obj }, idx) => {
    const rosterId = obj ? obj.api_id : Number(spec.rosterId || 0)
    const masterId = obj ? obj.api_ship_id : Number(spec.masterId || 0)
    const mst = $ships[masterId] || {}
    const name = tr(mst.api_name) || spec.name || `#${rosterId || masterId}`
    const lv = obj ? obj.api_lv : null
    const posInTarget = rosterId > 0 ? targetFleetIds.indexOf(rosterId) : -1
    const inTargetFleet = posInTarget !== -1
    const inExactPos = posInTarget === idx
    const curSlots = (obj && Array.isArray(obj.api_slot)) ? obj.api_slot : []
    const curEx = (obj && obj.api_slot_ex > 0) ? obj.api_slot_ex : 0

    const rawSlots = Array.isArray(spec.slots) ? spec.slots : []
    const slots = rawSlots.map((slotSpec, si) => resolveOneSlot(slotSpec, curSlots[si] || 0, rosterId, si))
    const exSlot = spec.exSlot ? resolveOneSlot(spec.exSlot, curEx, rosterId, -1) : null

    return {
      rosterId,
      masterId,
      name,
      lv,
      inTargetFleet,
      inExactPos,
      slots,
      exSlot,
    }
  })

  return {
    version: planInput.version || 1,
    id: planInput.id || undefined,
    title: planInput.title || planInput.map || '推荐方案',
    map: planInput.map || '',
    note: planInput.note || '',
    fleetIndex: targetFleetIdx,
    updatedAt: planInput.updatedAt || null,
    formations: planInput.formations || undefined,
    routeChoices: planInput.routeChoices || undefined,
    nightNodes: planInput.nightNodes || undefined,
    bossNight: typeof planInput.bossNight === 'boolean' ? planInput.bossNight : undefined,
    nodeNotes: planInput.nodeNotes || undefined,
    mapRules: planInput.mapRules || undefined,
    // Wave 104 M3: the main / support plans of one group (support fleets; plugin/sortie-matcher.js isSupportPlan)
    group: planInput.group || undefined,
    role: planInput.role || undefined,
    supportKind: planInput.supportKind || undefined,
    protectedEquips,
    ships: resolvedShips,
  }
}

function pushFilterToGameFrames(opts = {}) {
  const { includeToggle = false, forceInject = false, skipDedup = false } = opts
  const payload = { plan: resolvedPlan, sortieAdvice, sallyGuide, hintsEnabled: sortieHintsEnabled, showMismatchHints }
  if (includeToggle) {
    payload.enabled = filterEnabled
    payload.equipMode = equipMode
  }
  const sig = JSON.stringify(payload)
  if (!forceInject && !includeToggle && !skipDedup && sig === lastPushedPlanSig) return
  lastPushedPlanSig = sig

  const initPayload = { enabled: filterEnabled, equipMode, hintsEnabled: sortieHintsEnabled, showMismatchHints, plan: resolvedPlan, sortieAdvice, sallyGuide }
  const runtimeScript = generatePlanFilterRuntimeScript(initPayload)
  const updateScript = `(function(){
    if (window.__cb_plan_filter_ver === ${JSON.stringify(RUNTIME_VERSION)} && typeof window.__cb_update_plan_filter === 'function') {
      window.__cb_update_plan_filter(${JSON.stringify(payload)});
      return;
    }
    ${runtimeScript}
  })();`
  executeInAllGameFrames(forceInject ? runtimeScript : updateScript)
}

async function pullToggleStateFromGameFrames() {
  try {
    const res = await queryAllGameFrames(
      'window.__cb_plan_filter_state ? { enabled: !!window.__cb_plan_filter_state.enabled, equipMode: window.__cb_plan_filter_state.equipMode } : null'
    )
    if (!Array.isArray(res) || res.length === 0) return
    const st = res[0]
    if (!st || typeof st !== 'object') return
    let changed = false
    if (typeof st.enabled === 'boolean' && st.enabled !== filterEnabled) {
      filterEnabled = st.enabled
      changed = true
    }
    if ((st.equipMode === 'slot' || st.equipMode === 'ship') && st.equipMode !== equipMode) {
      equipMode = st.equipMode
      changed = true
    }
    if (changed) notifyListeners()
  } catch (_) {}
}

function refreshResolvedPlan(opts = {}) {
  try {
    const state = window.getStore ? window.getStore() : null
    resolvedPlans = rawPlans.map((p) => resolvePlanAgainstStore(p, state)).filter(Boolean)
    if (resolvedPlans.length === 0) {
      activePlanIndex = 0
      resolvedPlan = null
      sallyGuide = null
    } else {
      activePlanIndex = Math.max(0, Math.min(resolvedPlans.length - 1, activePlanIndex))
      resolvedPlan = resolvedPlans[activePlanIndex]
      sallyGuide = buildSallyGuidePayload(resolvedPlans, activePlanIndex, state)
    }
    pushFilterToGameFrames(opts)
  } catch (e) {
    planError = String((e && e.message) || e)
  }
  notifyListeners()
}

function persistRawPlansToDisk() {
  if (!rawPlans.length) {
    try { if (fs.existsSync(PLAN_FILE)) fs.unlinkSync(PLAN_FILE) } catch (_) {}
    planFileMtime = 0
    return
  }
  const serialized = serializePlanFileObject(rawPlans, activePlanIndex)
  safeWriteJson(PLAN_FILE, serialized)
  try {
    planFileMtime = fs.statSync(PLAN_FILE).mtimeMs
  } catch (_) {
    planFileMtime = -1
  }
}

function checkPlanFile(isInitial) {
  try {
    if (!fs.existsSync(PLAN_FILE)) {
      if (rawPlans.length > 0 || planFileMtime !== 0) {
        rawPlans = []
        resolvedPlans = []
        activePlanIndex = 0
        resolvedPlan = null
        sortieAdvice = null
        sortieDiag = null
        sallyGuide = null
        planFileMtime = 0
        planError = null
        filterEnabled = false
        pushFilterToGameFrames({ includeToggle: true })
        notifyListeners()
      }
      return
    }
    const st = fs.statSync(PLAN_FILE)
    if (st.mtimeMs === planFileMtime) return
    planFileMtime = st.mtimeMs
    const parsed = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf8'))
    const bundle = parsePlanFileObject(parsed)
    if (bundle.plans.length > 0) {
      rawPlans = bundle.plans
      activePlanIndex = bundle.activeIndex
      planError = null
      // 收到新方案自动开启游戏内筛选（用户随时可在游戏内或面板一键关闭）
      filterEnabled = true
      refreshResolvedPlan({ includeToggle: true, forceInject: Boolean(isInitial) })
    } else {
      rawPlans = []
      resolvedPlans = []
      activePlanIndex = 0
      resolvedPlan = null
      sortieAdvice = null
      sortieDiag = null
      sallyGuide = null
      planError = null
      filterEnabled = false
      pushFilterToGameFrames({ includeToggle: true })
      notifyListeners()
    }
  } catch (e) {
    planError = `读取 plan.json 失败: ${e && e.message ? e.message : e}`
    notifyListeners()
  }
}

function selectPlanIndexFromPanel(idx) {
  if (!rawPlans.length) return
  const next = Math.max(0, Math.min(rawPlans.length - 1, Number(idx) || 0))
  if (next === activePlanIndex && resolvedPlan) return
  activePlanIndex = next
  persistRawPlansToDisk()
  refreshResolvedPlan({ includeToggle: false })
}

function removePlanFromPanel(idx) {
  if (!rawPlans.length) return
  const i = Number(idx)
  if (!Number.isInteger(i) || i < 0 || i >= rawPlans.length) return
  rawPlans = rawPlans.filter((_, pos) => pos !== i)
  if (!rawPlans.length) {
    clearPlanFile()
    return
  }
  if (i < activePlanIndex) activePlanIndex -= 1
  if (activePlanIndex >= rawPlans.length) activePlanIndex = rawPlans.length - 1
  persistRawPlansToDisk()
  refreshResolvedPlan({ includeToggle: false })
}

function setFilterEnabledFromPanel(nextVal) {
  filterEnabled = Boolean(nextVal)
  pushFilterToGameFrames({ includeToggle: true })
  notifyListeners()
}

function setEquipModeFromPanel(nextMode) {
  equipMode = nextMode === 'ship' ? 'ship' : 'slot'
  pushFilterToGameFrames({ includeToggle: true })
  notifyListeners()
}

function setSortieHintsEnabledFromPanel(nextVal) {
  sortieHintsEnabled = Boolean(nextVal)
  writePoiBoolConfig(CONFIG_SORTIE_HINTS_KEY, sortieHintsEnabled)
  pushFilterToGameFrames({ includeToggle: true })
  notifyListeners()
}

function setShowMismatchHintsFromPanel(nextVal) {
  showMismatchHints = Boolean(nextVal)
  writePoiBoolConfig(CONFIG_SHOW_MISMATCH_HINTS_KEY, showMismatchHints)
  pushFilterToGameFrames({ includeToggle: true })
  notifyListeners()
}

function clearPlanFile() {
  try {
    if (fs.existsSync(PLAN_FILE)) fs.unlinkSync(PLAN_FILE)
  } catch (_) {}
  rawPlans = []
  resolvedPlans = []
  activePlanIndex = 0
  resolvedPlan = null
  sortieAdvice = null
  sortieDiag = null
  sallyGuide = null
  planFileMtime = 0
  planError = null
  filterEnabled = false
  pushFilterToGameFrames({ includeToggle: true })
  notifyListeners()
}

function savePlanJsonFromPanel(text, mode = 'replace') {
  const parsed = JSON.parse(text)
  const bundle = parsePlanFileObject(parsed)
  if (!bundle.plans.length) {
    throw new Error('JSON 缺少非空 ships 数组或 plans 列表')
  }
  const merged = mergePlansIntoBundle(rawPlans, bundle.plans, mode === 'append')
  rawPlans = merged.plans
  activePlanIndex = mode === 'append' ? merged.activeIndex : bundle.activeIndex
  filterEnabled = true
  planError = null
  persistRawPlansToDisk()
  refreshResolvedPlan({ includeToggle: true })
}

function resolveActiveSortieContext(postBody, body, state) {
  let mapStr = ''
  const area = Number((postBody && postBody.api_maparea_id) || (body && body.api_maparea_id) || 0)
  const no = Number((postBody && postBody.api_mapinfo_no) || (body && body.api_mapinfo_no) || 0)
  if (area > 0 && no > 0) {
    mapStr = `${area}-${no}`
  } else if (activeSortie && activeSortie.mapStr) {
    mapStr = activeSortie.mapStr
  } else if (state && state.sortie && state.sortie.sortieMapId) {
    const sm = Number(state.sortie.sortieMapId)
    if (sm > 10) mapStr = `${Math.floor(sm / 10)}-${sm % 10}`
  }

  let deckId = Number((postBody && postBody.api_deck_id) || 0)
  if (!(deckId > 0) && activeSortie && activeSortie.deckId > 0) {
    deckId = activeSortie.deckId
  }
  if (!(deckId > 0) && state && state.sortie && Array.isArray(state.sortie.sortieStatus)) {
    const idx = state.sortie.sortieStatus.findIndex(Boolean)
    if (idx >= 0) deckId = idx + 1
  }
  return { mapStr, deckId }
}

function evaluateAndPushSortieNode(body, postBody, isRetry = false) {
  try {
    if (sortieRetryTimer) {
      clearTimeout(sortieRetryTimer)
      sortieRetryTimer = null
    }
    const state = window.getStore ? window.getStore() : null
    const ctx = resolveActiveSortieContext(postBody, body, state)
    if (!ctx.mapStr || !(ctx.deckId > 0)) {
      sortieDiag = null
      if (sortieAdvice) {
        sortieAdvice = null
        pushFilterToGameFrames({ includeToggle: false })
      }
      notifyListeners()
      return
    }
    activeSortie = ctx
    if (rawPlans.length > 0) {
      resolvedPlans = rawPlans.map((p) => resolvePlanAgainstStore(p, state)).filter(Boolean)
      if (resolvedPlans.length > 0) {
        activePlanIndex = Math.max(0, Math.min(resolvedPlans.length - 1, activePlanIndex))
        resolvedPlan = resolvedPlans[activePlanIndex]
        sallyGuide = buildSallyGuidePayload(resolvedPlans, activePlanIndex, state)
      } else {
        sallyGuide = null
      }
    }
    const cellId = body && body.api_no != null ? Number(body.api_no) : null
    const diag = diagnoseSortieMatch(ctx.mapStr, ctx.deckId, resolvedPlans, activePlanIndex, state)
    if (!diag.matched) {
      if (diag.wrongMapMatch && (showMismatchHints || diag.wrongMapMatch.isStrict)) {
        sortieAdvice = buildWrongMapSortieAdvice({
          mapStr: ctx.mapStr,
          cellId,
          wrongMapMatch: diag.wrongMapMatch,
          reason: diag.reason,
          state,
          fallbackCells: getFallbackPoiCells(),
        })
        sortieDiag = {
          mapStr: ctx.mapStr,
          matched: false,
          wrongMap: true,
          expectedMap: diag.wrongMapMatch.expectedMap,
          expectedTitle: (diag.wrongMapMatch.plan && diag.wrongMapMatch.plan.title) || diag.wrongMapMatch.expectedMap,
          advice: sortieAdvice,
          reason: diag.reason || '疑似进错图',
        }
        pushFilterToGameFrames({ includeToggle: false })
        notifyListeners()
        return
      }
      sortieDiag = { mapStr: ctx.mapStr, matched: false, wrongMap: false, advice: null, reason: diag.reason || '未匹配当前方案' }
      if (sortieAdvice) {
        sortieAdvice = null
        pushFilterToGameFrames({ includeToggle: false })
      }
      notifyListeners()
      if (!isRetry && rawPlans.length > 0 && diag.reason && diag.reason.includes('未读取到')) {
        sortieRetryTimer = setTimeout(() => {
          sortieRetryTimer = null
          if (activeSortie && activeSortie.mapStr === ctx.mapStr) {
            evaluateAndPushSortieNode(body, postBody, true)
          }
        }, 80)
      }
      return
    }
    sortieAdvice = buildSortieAdvice({
      mapStr: ctx.mapStr,
      cellId,
      apiBody: body,
      matched: diag.matched,
      state,
      fallbackCells: getFallbackPoiCells(),
    })
    sortieDiag = {
      mapStr: ctx.mapStr,
      matched: true,
      advice: sortieAdvice,
      reason: null,
      planTitle: diag.matched.plan && diag.matched.plan.title ? diag.matched.plan.title : '',
    }
    pushFilterToGameFrames({ includeToggle: false })
    notifyListeners()
  } catch (err) {
    console.error('[brainoff] evaluateAndPushSortieNode error:', err)
  }
}

const SORTIE_DAY_BATTLE_PATHS = new Set([
  '/kcsapi/api_req_sortie/battle',
  '/kcsapi/api_req_sortie/airbattle',
  '/kcsapi/api_req_sortie/ld_airbattle',
  '/kcsapi/api_req_sortie/ld_shooting',
  '/kcsapi/api_req_battle_midnight/sp_midnight',
])

const SORTIE_CLEAR_ADVICE_PATHS = new Set([
  '/kcsapi/api_req_battle_midnight/battle',
  '/kcsapi/api_req_sortie/battleresult',
  '/kcsapi/api_req_combined_battle/battleresult',
])

function writeSnapshot(force) {
  try {
    const state = window.getStore()
    if (!state || !state.info || !state.info.basic || !state.info.basic.api_level) return
    if (!force && state.info === lastInfo && state.const === lastConst && questRev === lastQuestRev) return
    lastInfo = state.info
    lastConst = state.const
    lastQuestRev = questRev
    const snapshot = buildSnapshot(state)
    // (Wave 79 §56: forget ships no longer in the port, then persist the hangar increments)
    // (Wave 80 §67: not while the port's ship list is still empty -- a login transition would forget every ship)
    const portShips = state.info.ships || {}
    if (Object.keys(portShips).length > 0) for (const rid of Object.keys(hangarCache)) if (!portShips[rid]) { delete hangarCache[rid]; hangarDirty = true }
    saveHangarCache()
    const body = JSON.stringify({ ...snapshot, meta: undefined })
    if (!force && body === lastJson) return
    lastJson = body
    safeWriteJson(OUT_FILE, snapshot)
    lastWriteAt = Date.now()
    lastError = null
    if (rawPlans.length > 0) refreshResolvedPlan({ includeToggle: false })
  } catch (e) {
    lastError = String((e && e.stack) || e)
    console.error('[brainoff]', e)
  }
  notifyListeners()
}

function scheduleWrite() {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    writeSnapshot(false)
  }, DEBOUNCE_MS)
}

function schedulePlanSync() {
  if (planSyncTimer) clearTimeout(planSyncTimer)
  planSyncTimer = setTimeout(() => {
    planSyncTimer = null
    if (rawPlans.length > 0) refreshResolvedPlan({ includeToggle: false })
  }, 250)
}

function onGameResponse(e) {
  try {
    const detail = e && e.detail
    if (!detail || !detail.path) return
    const { path: apiPath, body, postBody } = detail

    if (apiPath === '/kcsapi/api_get_member/questlist' && body) {
      const list = Array.isArray(body.api_list)
        ? body.api_list.filter((q) => q && typeof q === 'object' && q.api_no)
        : []
      const tabId = String((postBody && postBody.api_tab_id != null) ? postBody.api_tab_id : '')
      if (tabId === '0') {
        const next = {}
        list.forEach((q) => { next[q.api_no] = q })
        seenQuests = next
        questsFromFullTab = true
      } else {
        list.forEach((q) => { seenQuests[q.api_no] = q })
      }
      questsUpdatedAt = new Date().toISOString()
      questRev += 1
      saveQuestCache()
      scheduleWrite()
      return
    }

    if (apiPath === '/kcsapi/api_req_quest/start' && postBody && postBody.api_quest_id) {
      const qid = Number(postBody.api_quest_id)
      if (seenQuests[qid]) {
        seenQuests[qid] = { ...seenQuests[qid], api_state: 2 }
        questRev += 1
        saveQuestCache()
      }
      scheduleWrite()
      return
    }

    if (apiPath === '/kcsapi/api_req_quest/stop' && postBody && postBody.api_quest_id) {
      const qid = Number(postBody.api_quest_id)
      if (seenQuests[qid]) {
        seenQuests[qid] = { ...seenQuests[qid], api_state: 1 }
        questRev += 1
        saveQuestCache()
      }
      scheduleWrite()
      return
    }

    if (apiPath === '/kcsapi/api_req_quest/clearitemget' && postBody && postBody.api_quest_id) {
      const qid = Number(postBody.api_quest_id)
      if (seenQuests[qid]) {
        delete seenQuests[qid]
        questRev += 1
        saveQuestCache()
      }
      scheduleWrite()
      return
    }

    if (apiPath === '/kcsapi/api_req_map/start') {
      activeSortie = null
      evaluateAndPushSortieNode(body, postBody)
    } else if (apiPath === '/kcsapi/api_req_map/next') {
      evaluateAndPushSortieNode(body, postBody)
    } else if (SORTIE_DAY_BATTLE_PATHS.has(apiPath)) {
      if (sortieAdvice && sortieAdvice.phase === 'wrong-map') {
        // 保持进错图醒目提示直至战斗结束或回港，不误改为夜战提示
      } else if (sortieAdvice && sortieAdvice.nightHint && Number(body && body.api_midnight_flag) === 1) {
        sortieAdvice = {
          ...sortieAdvice,
          phase: 'night',
          actionLabel: sortieAdvice.isBoss ? 'Boss 夜战判断' : '夜战判断',
          primaryText: sortieAdvice.nightHint,
          nightHint: '',
        }
        if (sortieDiag && sortieDiag.matched) sortieDiag = { ...sortieDiag, advice: sortieAdvice }
        pushFilterToGameFrames({ includeToggle: false })
        notifyListeners()
      } else if (sortieAdvice) {
        sortieAdvice = null
        if (sortieDiag && sortieDiag.matched) sortieDiag = { ...sortieDiag, advice: null }
        pushFilterToGameFrames({ includeToggle: false })
        notifyListeners()
      }
    } else if (SORTIE_CLEAR_ADVICE_PATHS.has(apiPath)) {
      if (sortieAdvice) {
        sortieAdvice = null
        if (sortieDiag && sortieDiag.matched) sortieDiag = { ...sortieDiag, advice: null }
        pushFilterToGameFrames({ includeToggle: false })
        notifyListeners()
      }
    } else if (apiPath === '/kcsapi/api_port/port') {
      activeSortie = null
      if (sortieRetryTimer) { clearTimeout(sortieRetryTimer); sortieRetryTimer = null }
      const hadSortie = Boolean(sortieAdvice || sortieDiag)
      sortieDiag = null
      if (sortieAdvice) {
        sortieAdvice = null
        pushFilterToGameFrames({ includeToggle: false })
      }
      if (hadSortie) notifyListeners()
    }

    if (TRIGGER_PATHS.has(apiPath)) {
      scheduleWrite()
    }
    if (PLAN_SYNC_PATHS.has(apiPath)) {
      schedulePlanSync()
    }
  } catch (err) {
    console.error('[brainoff] onGameResponse error:', err)
  }
}

function pluginDidLoad() {
  sortieHintsEnabled = readPoiBoolConfig(CONFIG_SORTIE_HINTS_KEY, true)
  showMismatchHints = readPoiBoolConfig(CONFIG_SHOW_MISMATCH_HINTS_KEY, true)
  loadQuestCache()
  loadHangarCache()
  window.addEventListener('game.response', onGameResponse)
  writeSnapshot(true)
  checkPlanFile(true)
  timer = setInterval(() => writeSnapshot(false), POLL_MS)
  planTimer = setInterval(() => {
    checkPlanFile(false)
    if (rawPlans.length > 0) pullToggleStateFromGameFrames()
  }, PLAN_POLL_MS)
  // 兜底：若游戏页面在插件加载之后才打开或刷新，定期确保运行期脚本已注入（已注入且方案未变时帧内为无开销空操作）
  frameInjectTimer = setInterval(() => {
    if (resolvedPlan || sortieAdvice) pushFilterToGameFrames({ includeToggle: false, forceInject: false, skipDedup: true })
  }, 4500)
}

function pluginWillUnload() {
  window.removeEventListener('game.response', onGameResponse)
  if (timer) clearInterval(timer)
  if (planTimer) clearInterval(planTimer)
  if (frameInjectTimer) clearInterval(frameInjectTimer)
  if (debounceTimer) clearTimeout(debounceTimer)
  if (planSyncTimer) clearTimeout(planSyncTimer)
  if (sortieRetryTimer) clearTimeout(sortieRetryTimer)
  timer = null
  planTimer = null
  frameInjectTimer = null
  debounceTimer = null
  planSyncTimer = null
  sortieRetryTimer = null
  try {
    executeInAllGameFrames('if (typeof window.__cb_dispose_plan_filter === "function") window.__cb_dispose_plan_filter();')
  } catch (_) {}
  stopSimServer()
}

// ============ POI 面板 UI（现代卡片风格，自动检测 POI 浅色/深色主题） ============

const PANEL_STYLE_ID = '__bo_panel_styles'

const PANEL_CSS = `
.bo-root {
  --bo-bg: transparent;
  --bo-surface: #ffffff;
  --bo-surface-subtle: #f8fafc;
  --bo-border: #e2e8f0;
  --bo-border-soft: #eef2f6;
  --bo-shadow: 0 1px 2px rgba(15, 23, 42, 0.045), 0 1px 1px rgba(15, 23, 42, 0.02);
  --bo-text: #0f172a;
  --bo-text-2: #475569;
  --bo-muted: #64748b;
  --bo-accent: #2563eb;
  --bo-accent-hover: #1d4ed8;
  --bo-accent-bg: #eff6ff;
  --bo-accent-border: #bfdbfe;
  --bo-accent-text: #1d4ed8;
  --bo-ok-bg: #ecfdf5;
  --bo-ok-border: #a7f3d0;
  --bo-ok-text: #047857;
  --bo-ok-dot: #10b981;
  --bo-warn-bg: #fffbeb;
  --bo-warn-border: #fde68a;
  --bo-warn-text: #b45309;
  --bo-warn-dot: #f59e0b;
  --bo-err-bg: #fff1f2;
  --bo-err-border: #fecdd3;
  --bo-err-text: #be123c;
  --bo-err-dot: #f43f5e;
  --bo-chip-bg: #f1f5f9;
  --bo-chip-border: #e2e8f0;
  --bo-chip-text: #475569;
  --bo-btn-bg: #ffffff;
  --bo-btn-hover: #f8fafc;
  --bo-btn-border: #cbd5e1;
  --bo-seg-bg: #f1f5f9;
  --bo-seg-active: #ffffff;
  --bo-track: #e2e8f0;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--bo-text);
  max-width: 820px;
  box-sizing: border-box;
}
.bo-root.bo-dark {
  --bo-surface: #1b2029;
  --bo-surface-subtle: #232936;
  --bo-border: rgba(255, 255, 255, 0.09);
  --bo-border-soft: rgba(255, 255, 255, 0.06);
  --bo-shadow: 0 2px 6px rgba(0, 0, 0, 0.25);
  --bo-text: #f1f5f9;
  --bo-text-2: #cbd5e1;
  --bo-muted: #94a3b8;
  --bo-accent: #3b82f6;
  --bo-accent-hover: #2563eb;
  --bo-accent-bg: rgba(59, 130, 246, 0.16);
  --bo-accent-border: rgba(96, 165, 250, 0.34);
  --bo-accent-text: #93c5fd;
  --bo-ok-bg: rgba(16, 185, 129, 0.14);
  --bo-ok-border: rgba(52, 211, 153, 0.3);
  --bo-ok-text: #6ee7b7;
  --bo-ok-dot: #34d399;
  --bo-warn-bg: rgba(245, 158, 11, 0.15);
  --bo-warn-border: rgba(251, 191, 36, 0.32);
  --bo-warn-text: #fcd34d;
  --bo-warn-dot: #fbbf24;
  --bo-err-bg: rgba(244, 63, 94, 0.15);
  --bo-err-border: rgba(251, 113, 133, 0.32);
  --bo-err-text: #fda4af;
  --bo-err-dot: #fb7185;
  --bo-chip-bg: rgba(255, 255, 255, 0.06);
  --bo-chip-border: rgba(255, 255, 255, 0.1);
  --bo-chip-text: #cbd5e1;
  --bo-btn-bg: rgba(255, 255, 255, 0.05);
  --bo-btn-hover: rgba(255, 255, 255, 0.1);
  --bo-btn-border: rgba(255, 255, 255, 0.13);
  --bo-seg-bg: rgba(0, 0, 0, 0.25);
  --bo-seg-active: rgba(255, 255, 255, 0.12);
  --bo-track: rgba(255, 255, 255, 0.1);
}
.bo-root * { box-sizing: border-box; }
.bo-card {
  background: var(--bo-surface);
  border: 1px solid var(--bo-border);
  border-radius: 10px;
  padding: 12px 14px;
  box-shadow: var(--bo-shadow);
}
.bo-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.bo-inline {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.bo-title {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--bo-text);
}
.bo-plan-name {
  margin-top: 8px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--bo-text);
  word-break: break-word;
  line-height: 1.4;
}
.bo-plan-picker {
  position: relative;
  margin-top: 8px;
}
.bo-plan-trigger {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  margin: 0 -8px;
  width: calc(100% + 16px);
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--bo-text);
  text-align: left;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}
.bo-plan-trigger:hover,
.bo-plan-trigger.bo-open {
  background: var(--bo-surface-subtle);
  border-color: var(--bo-border);
}
.bo-plan-trigger-title {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.4;
  word-break: break-word;
  flex: 1;
  min-width: 0;
}
.bo-plan-caret {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: var(--bo-chip-bg);
  border: 1px solid var(--bo-chip-border);
  color: var(--bo-text-2);
  flex-shrink: 0;
}
.bo-plan-trigger.bo-multi .bo-plan-caret {
  background: var(--bo-accent-bg);
  border-color: var(--bo-accent-border);
  color: var(--bo-accent-text);
}
.bo-plan-menu {
  margin-top: 4px;
  padding: 5px;
  border-radius: 9px;
  background: var(--bo-surface);
  border: 1px solid var(--bo-border);
  box-shadow: 0 8px 24px rgba(15, 23, 42, 0.11);
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 260px;
  overflow-y: auto;
}
.bo-root.bo-dark .bo-plan-menu {
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
}
.bo-plan-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease;
}
.bo-plan-opt:hover {
  background: var(--bo-surface-subtle);
}
.bo-plan-opt.bo-active {
  background: var(--bo-accent-bg);
  border-color: var(--bo-accent-border);
}
.bo-plan-opt-main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.bo-plan-opt-title {
  font-size: 12px;
  font-weight: 500;
  color: var(--bo-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.bo-plan-opt.bo-active .bo-plan-opt-title {
  font-weight: 600;
  color: var(--bo-accent-text);
}
.bo-plan-del {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--bo-muted);
  width: 20px;
  height: 20px;
  border-radius: 5px;
  font-size: 13px;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  flex-shrink: 0;
}
.bo-plan-del:hover {
  background: var(--bo-err-bg);
  color: var(--bo-err-text);
}
.bo-muted {
  color: var(--bo-muted);
  font-size: 11.5px;
}
.bo-btn {
  appearance: none;
  border: 1px solid var(--bo-btn-border);
  background: var(--bo-btn-bg);
  color: var(--bo-text-2);
  border-radius: 7px;
  padding: 4px 10px;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.35;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
  white-space: nowrap;
}
.bo-btn:hover:not(:disabled) {
  background: var(--bo-btn-hover);
  color: var(--bo-text);
}
.bo-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.bo-btn-primary {
  background: var(--bo-accent);
  border-color: var(--bo-accent);
  color: #ffffff;
}
.bo-btn-primary:hover:not(:disabled) {
  background: var(--bo-accent-hover);
  border-color: var(--bo-accent-hover);
  color: #ffffff;
}
.bo-btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--bo-muted);
  padding: 4px 7px;
}
.bo-btn-ghost:hover:not(:disabled) {
  background: var(--bo-chip-bg);
  color: var(--bo-text);
}
.bo-btn-danger-ghost:hover:not(:disabled) {
  background: var(--bo-err-bg);
  color: var(--bo-err-text);
}
.bo-btn-warn {
  background: var(--bo-warn-bg);
  border-color: var(--bo-warn-border);
  color: var(--bo-warn-text);
}
.bo-switch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px 3px 6px;
  border-radius: 999px;
  border: 1px solid var(--bo-btn-border);
  background: var(--bo-btn-bg);
  color: var(--bo-text-2);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.16s ease;
}
.bo-switch.bo-on {
  background: var(--bo-accent-bg);
  border-color: var(--bo-accent-border);
  color: var(--bo-accent-text);
}
.bo-switch:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.bo-switch-track {
  position: relative;
  width: 26px;
  height: 15px;
  border-radius: 999px;
  background: var(--bo-track);
  transition: background 0.16s ease;
  flex-shrink: 0;
}
.bo-switch.bo-on .bo-switch-track {
  background: var(--bo-accent);
}
.bo-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
  transition: transform 0.16s ease;
}
.bo-switch.bo-on .bo-switch-thumb {
  transform: translateX(11px);
}
.bo-seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 7px;
  background: var(--bo-seg-bg);
  border: 1px solid var(--bo-border-soft);
}
.bo-seg-item {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--bo-muted);
  font-size: 11px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 5px;
  cursor: pointer;
  transition: all 0.14s ease;
}
.bo-seg-item.bo-active {
  background: var(--bo-seg-active);
  color: var(--bo-text);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}
.bo-seg-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.bo-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  line-height: 1.5;
  background: var(--bo-chip-bg);
  border: 1px solid var(--bo-chip-border);
  color: var(--bo-chip-text);
  white-space: nowrap;
}
.bo-badge.bo-ok { background: var(--bo-ok-bg); border-color: var(--bo-ok-border); color: var(--bo-ok-text); }
.bo-badge.bo-info { background: var(--bo-accent-bg); border-color: var(--bo-accent-border); color: var(--bo-accent-text); }
.bo-badge.bo-warn { background: var(--bo-warn-bg); border-color: var(--bo-warn-border); color: var(--bo-warn-text); }
.bo-badge.bo-err { background: var(--bo-err-bg); border-color: var(--bo-err-border); color: var(--bo-err-text); }
.bo-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--bo-muted);
  flex-shrink: 0;
}
.bo-dot.bo-ok { background: var(--bo-ok-dot); }
.bo-dot.bo-info { background: var(--bo-accent); }
.bo-dot.bo-warn { background: var(--bo-warn-dot); }
.bo-dot.bo-err { background: var(--bo-err-dot); }
.bo-note {
  margin-top: 8px;
  padding: 7px 10px;
  border-radius: 7px;
  background: var(--bo-surface-subtle);
  border: 1px solid var(--bo-border-soft);
  border-left: 3px solid var(--bo-accent);
  color: var(--bo-text-2);
  font-size: 11.5px;
  line-height: 1.5;
  word-break: break-word;
}
.bo-alert {
  margin-top: 8px;
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 11.5px;
  line-height: 1.45;
  word-break: break-all;
}
.bo-alert-err { background: var(--bo-err-bg); border: 1px solid var(--bo-err-border); color: var(--bo-err-text); }
.bo-alert-info { background: var(--bo-accent-bg); border: 1px solid var(--bo-accent-border); color: var(--bo-accent-text); }
.bo-sortie-bar {
  margin-top: 8px;
  padding: 6px 9px;
  border-radius: 7px;
  font-size: 11.5px;
  line-height: 1.4;
  display: flex;
  align-items: center;
  gap: 6px;
  word-break: break-word;
  background: var(--bo-surface-subtle);
  border: 1px solid var(--bo-border-soft);
  color: var(--bo-text-2);
}
.bo-sortie-bar.bo-ok { background: var(--bo-ok-bg); border-color: var(--bo-ok-border); color: var(--bo-ok-text); }
.bo-sortie-bar.bo-warn { background: var(--bo-warn-bg); border-color: var(--bo-warn-border); color: var(--bo-warn-text); }
.bo-sortie-bar.bo-err { background: var(--bo-err-bg); border-color: var(--bo-err-border); color: var(--bo-err-text); font-weight: 600; }
.bo-prog-wrap {
  margin-top: 8px;
  display: flex;
  align-items: center;
  gap: 8px;
}
.bo-prog-bar {
  flex: 1;
  height: 5px;
  border-radius: 999px;
  background: var(--bo-track);
  overflow: hidden;
}
.bo-prog-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--bo-accent);
  transition: width 0.25s ease, background 0.25s ease;
}
.bo-prog-fill.bo-complete {
  background: var(--bo-ok-dot);
}
.bo-ships {
  margin-top: 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.bo-ship {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bo-surface-subtle);
  border: 1px solid var(--bo-border-soft);
}
.bo-ship-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 6px;
}
.bo-ship-num {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  font-size: 11px;
  font-weight: 700;
  background: var(--bo-chip-bg);
  color: var(--bo-text-2);
  flex-shrink: 0;
}
.bo-ship-num.bo-ok {
  background: var(--bo-ok-bg);
  color: var(--bo-ok-text);
  border: 1px solid var(--bo-ok-border);
}
.bo-ship-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--bo-text);
}
.bo-ship-lv {
  font-size: 11px;
  color: var(--bo-muted);
  font-variant-numeric: tabular-nums;
}
.bo-eq-list {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.bo-eq {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 11px;
  line-height: 1.4;
  border: 1px solid var(--bo-chip-border);
  background: var(--bo-chip-bg);
  color: var(--bo-chip-text);
}
.bo-eq.bo-ok { background: var(--bo-ok-bg); border-color: var(--bo-ok-border); color: var(--bo-ok-text); }
.bo-eq.bo-info { background: var(--bo-accent-bg); border-color: var(--bo-accent-border); color: var(--bo-accent-text); }
.bo-eq.bo-warn { background: var(--bo-warn-bg); border-color: var(--bo-warn-border); color: var(--bo-warn-text); }
.bo-eq.bo-err { background: var(--bo-err-bg); border-color: var(--bo-err-border); color: var(--bo-err-text); }
.bo-eq-slot {
  opacity: 0.72;
  font-size: 10.5px;
}
.bo-divider {
  margin: 10px 0;
  border: none;
  border-top: 1px solid var(--bo-border-soft);
}
.bo-skill-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 7px;
  background: var(--bo-surface-subtle);
  border: 1px solid var(--bo-border-soft);
  flex-wrap: wrap;
}
.bo-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  user-select: text;
  word-break: break-all;
  padding: 2px 6px;
  border-radius: 5px;
  background: var(--bo-surface-subtle);
  border: 1px solid var(--bo-border-soft);
  color: var(--bo-text-2);
}
.bo-textarea {
  width: 100%;
  padding: 8px 10px;
  border-radius: 7px;
  border: 1px solid var(--bo-btn-border);
  background: var(--bo-surface-subtle);
  color: var(--bo-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.45;
  resize: vertical;
  outline: none;
}
.bo-textarea:focus {
  border-color: var(--bo-accent);
  box-shadow: 0 0 0 2px var(--bo-accent-bg);
}
.bo-kv-grid {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 10px;
  margin-top: 8px;
  font-size: 11.5px;
  align-items: baseline;
}
.bo-kv-k { color: var(--bo-muted); white-space: nowrap; }
.bo-kv-v { color: var(--bo-text-2); word-break: break-word; }
`

const PANEL_STYLE_VER = `${PLUGIN_VERSION}-${crypto.createHash('sha1').update(PANEL_CSS).digest('hex').slice(0, 8)}`

function ensurePanelStyles() {
  if (typeof document === 'undefined' || !document.head) return
  let styleEl = document.getElementById(PANEL_STYLE_ID)
  if (styleEl && styleEl.getAttribute('data-ver') === PANEL_STYLE_VER) return
  if (!styleEl) {
    styleEl = document.createElement('style')
    styleEl.id = PANEL_STYLE_ID
    document.head.appendChild(styleEl)
  }
  styleEl.setAttribute('data-ver', PANEL_STYLE_VER)
  styleEl.textContent = PANEL_CSS
}

function detectPoiDarkTheme() {
  try {
    if (typeof window.isDarkTheme === 'boolean') return window.isDarkTheme
    if (typeof document !== 'undefined' && document.body) {
      if (/\b(bp[345]-dark|dark)\b/i.test(document.body.className || '')) return true
      const bg = window.getComputedStyle(document.body).backgroundColor
      const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg || '')
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])
        return lum < 128
      }
    }
  } catch (_) {}
  return false
}

function slotStatusBadge(h, slot, idxLabel) {
  if (!slot) return null
  let tone = ''
  let tag = ''
  let extra = ''
  if (slot.status === 'equipped') {
    tone = 'bo-ok'
    tag = '✓'
  } else if (slot.status === 'free') {
    tone = 'bo-info'
    tag = `仓×${slot.freeCount}`
  } else if (slot.status === 'sameShip') {
    tone = 'bo-warn'
    tag = '移'
    extra = slot.sameShipSlots && slot.sameShipSlots.length ? ` · 本舰${slot.sameShipSlots[0].label}` : ' · 本舰他槽'
  } else if (slot.status === 'otherShip' || slot.status === 'planShip') {
    tone = 'bo-warn'
    tag = '换'
    extra = slot.holders && slot.holders.length ? ` · ${slot.holders[0]}` : ''
  } else if (slot.status === 'lockedOnPlan') {
    tone = 'bo-warn'
    tag = '占'
    extra = slot.lockedHolders && slot.lockedHolders.length ? ` · ${slot.lockedHolders[0]}` : ' · 方案占用'
  } else {
    tone = 'bo-err'
    tag = '缺'
  }
  const diffTag = slot.mismatchDetail ? ` (${slot.mismatchDetail})` : ''
  return h('span', {
    key: idxLabel,
    className: `bo-eq ${tone}`,
  },
    h('span', { className: 'bo-eq-slot' }, idxLabel),
    h('span', null, `${tag} ${slot.label}${diffTag}${extra}`)
  )
}

function reactClass() {
  const [, setTick] = React.useState(0)
  const [showPaste, setShowPaste] = React.useState(false)
  const [pasteText, setPasteText] = React.useState('')
  const [pasteErr, setPasteErr] = React.useState(null)
  const [planMenuOpen, setPlanMenuOpen] = React.useState(false)
  const [showSkills, setShowSkills] = React.useState(false)
  // same poiDataDir as the install call below, so "needs update" compares against what an install would write (Wave 62)
  const [skillList, setSkillList] = React.useState(() => (skillInstaller ? skillInstaller.listSkillStatuses(undefined, { poiDataDir: window.APPDATA_PATH }) : []))
  const [skillNotice, setSkillNotice] = React.useState(null)

  const refreshSkills = () => {
    if (!skillInstaller) return
    try { setSkillList(skillInstaller.listSkillStatuses(undefined, { poiDataDir: window.APPDATA_PATH })) } catch (_) {}
  }

  React.useEffect(() => {
    ensurePanelStyles()
    const fn = () => setTick((t) => t + 1)
    listeners.add(fn)
    const id = setInterval(fn, 5000)
    return () => { listeners.delete(fn); clearInterval(id) }
  }, [])

  const h = React.createElement
  const isDark = detectPoiDarkTheme()
  const plan = resolvedPlan
  const plans = resolvedPlans
  const hasMultiPlans = plans.length > 1
  const anySkillUpdate = skillList.some((s) => s.needsUpdate)

  // 计算实时完成度（舰船入队数 + 装备就位数）
  let shipReady = 0
  let slotTotal = 0
  let slotReady = 0
  if (plan && Array.isArray(plan.ships)) {
    plan.ships.forEach((s) => {
      if (s.inTargetFleet) shipReady += 1
      ;(s.slots || []).forEach((sl) => {
        if (!sl) return
        slotTotal += 1
        if (sl.status === 'equipped') slotReady += 1
      })
      if (s.exSlot) {
        slotTotal += 1
        if (s.exSlot.status === 'equipped') slotReady += 1
      }
    })
  }
  const totalItems = (plan ? plan.ships.length : 0) + slotTotal
  const readyItems = shipReady + slotReady
  const readyPct = totalItems > 0 ? Math.round((readyItems / totalItems) * 100) : 0

  const simStatus = (() => {
    if (simState === 'running') return { tone: 'bo-ok', text: `运行中 :${SIM_PORT}` }
    if (simState === 'external') return { tone: 'bo-ok', text: `已连接 :${SIM_PORT}` }
    if (simState === 'starting') return { tone: 'bo-info', text: '启动中...' }
    if (simState === 'error') return { tone: 'bo-err', text: '启动失败' }
    return { tone: '', text: '未启动' }
  })()

  return h('div', { className: `bo-root${isDark ? ' bo-dark' : ''}` },
    // 1. 配队方案与游戏内一键筛选卡
    h('div', { className: 'bo-card' },
      h('div', { className: 'bo-row' },
        h('div', { className: 'bo-inline' },
          h('span', { className: 'bo-title' }, plan ? '当前配队方案' : '游戏内一键筛选'),
          h('button', {
            type: 'button',
            className: `bo-switch${plan && filterEnabled ? ' bo-on' : ''}`,
            disabled: !plan,
            title: '控制游戏内编成选船与改装选装备一键筛选',
            onClick: () => setFilterEnabledFromPanel(!filterEnabled),
          },
            h('span', { className: 'bo-switch-track' }, h('span', { className: 'bo-switch-thumb' })),
            h('span', null, plan && filterEnabled ? '筛选已开' : '筛选已关')
          ),
          h('button', {
            type: 'button',
            className: `bo-switch${sortieHintsEnabled ? ' bo-on' : ''}`,
            title: '控制游戏内出击选图高亮、防进错图弹窗与战中阵型/选路提示',
            onClick: () => setSortieHintsEnabledFromPanel(!sortieHintsEnabled),
          },
            h('span', { className: 'bo-switch-track' }, h('span', { className: 'bo-switch-thumb' })),
            h('span', null, sortieHintsEnabled ? '提示已开' : '提示已关')
          ),
          h('button', {
            type: 'button',
            className: `bo-switch${showMismatchHints ? ' bo-on' : ''}`,
            title: '关闭后，配置不符合方案时直接不显示黄色提示（选图页黄色高亮、选队不符黄条/黄窗、面板未触发黄条均隐藏），仅在完全匹配方案时提示',
            onClick: () => setShowMismatchHintsFromPanel(!showMismatchHints),
          },
            h('span', { className: 'bo-switch-track' }, h('span', { className: 'bo-switch-thumb' })),
            h('span', null, showMismatchHints ? '不符提示开' : '不符提示关')
          )
        ),
        h('div', { className: 'bo-inline' },
          h('div', { className: 'bo-seg' },
            h('button', {
              type: 'button',
              className: `bo-seg-item${equipMode === 'slot' ? ' bo-active' : ''}`,
              disabled: !plan,
              onClick: () => setEquipModeFromPanel('slot'),
            }, '按槽位'),
            h('button', {
              type: 'button',
              className: `bo-seg-item${equipMode === 'ship' ? ' bo-active' : ''}`,
              disabled: !plan,
              onClick: () => setEquipModeFromPanel('ship'),
            }, '按整舰')
          ),
          h('button', {
            type: 'button',
            className: 'bo-btn bo-btn-ghost',
            onClick: () => { planFileMtime = -1; checkPlanFile(true) },
          }, '刷新'),
          h('button', {
            type: 'button',
            className: 'bo-btn bo-btn-ghost',
            onClick: () => { setShowPaste((v) => !v); setPasteErr(null) },
          }, showPaste ? '收起' : '导入'),
          plan ? h('button', {
            type: 'button',
            className: 'bo-btn bo-btn-ghost bo-btn-danger-ghost',
            onClick: () => clearPlanFile(),
          }, '清空') : null,
        )
      ),
      plan ? h('div', { className: 'bo-plan-picker' },
        h('button', {
          type: 'button',
          className: `bo-plan-trigger${hasMultiPlans ? ' bo-multi' : ''}${planMenuOpen ? ' bo-open' : ''}`,
          title: hasMultiPlans ? '点击切换方案（当前共 ' + plans.length + ' 套）' : '点击查看方案列表或导入更多方案',
          onClick: () => setPlanMenuOpen((v) => !v),
        },
          h('span', { className: 'bo-plan-trigger-title' }, plan.title),
          h('span', { className: 'bo-plan-caret' },
            hasMultiPlans ? `${activePlanIndex + 1}/${plans.length}` : (plan.map || '方案'),
            h('span', { style: { fontSize: 10, opacity: 0.8 } }, planMenuOpen ? '▲' : '▼')
          )
        ),
        planMenuOpen ? h('div', { className: 'bo-plan-menu' },
          plans.map((pItem, pIdx) => {
            const isCur = pIdx === activePlanIndex
            const pShips = Array.isArray(pItem.ships) ? pItem.ships : []
            const pReady = pShips.filter((x) => x.inTargetFleet).length
            return h('div', {
              key: `${pItem.id || pItem.title}_${pIdx}`,
              className: `bo-plan-opt${isCur ? ' bo-active' : ''}`,
              onClick: () => {
                selectPlanIndexFromPanel(pIdx)
                setPlanMenuOpen(false)
              },
            },
              h('div', { className: 'bo-plan-opt-main' },
                h('span', { className: `bo-dot${isCur ? ' bo-info' : ''}` }),
                pItem.map ? h('span', { className: 'bo-badge', style: { fontSize: 10.5, padding: '0 5px' } }, pItem.map) : null,
                h('span', { className: 'bo-plan-opt-title', title: pItem.title }, pItem.title)
              ),
              h('div', { className: 'bo-inline', style: { gap: 4, flexShrink: 0 } },
                h('span', { className: 'bo-muted', style: { fontSize: 10.5, fontVariantNumeric: 'tabular-nums' } }, `${pReady}/${pShips.length}`),
                h('button', {
                  type: 'button',
                  className: 'bo-plan-del',
                  title: '移除此方案',
                  onClick: (e) => {
                    e.stopPropagation()
                    removePlanFromPanel(pIdx)
                    if (plans.length <= 1) setPlanMenuOpen(false)
                  },
                }, '×')
              )
            )
          }),
          h('div', {
            style: {
              marginTop: 3,
              paddingTop: 4,
              borderTop: '1px solid var(--bo-border-soft)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            },
          },
            h('button', {
              type: 'button',
              className: 'bo-btn bo-btn-ghost',
              onClick: () => { setPlanMenuOpen(false); setShowPaste(true); setPasteErr(null) },
            }, '+ 导入 / 追加方案'),
            hasMultiPlans ? h('button', {
              type: 'button',
              className: 'bo-btn bo-btn-ghost bo-btn-danger-ghost',
              onClick: () => { setPlanMenuOpen(false); clearPlanFile() },
            }, '清空全部') : null
          )
        ) : null
      ) : null,
      plan ? h('div', { className: 'bo-prog-wrap' },
        h('div', { className: 'bo-prog-bar' },
          h('div', {
            className: `bo-prog-fill${readyPct === 100 ? ' bo-complete' : ''}`,
            style: { width: `${readyPct}%` },
          })
        ),
        h('span', { className: 'bo-muted', style: { fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } },
          `舰船 ${shipReady}/${plan.ships.length} · 装备 ${slotReady}/${slotTotal}`
        )
      ) : null,
      (sortieDiag && (sortieDiag.matched || sortieDiag.wrongMap || showMismatchHints)) ? h('div', {
        className: `bo-sortie-bar${sortieDiag.matched ? (sortieDiag.advice ? ' bo-ok' : '') : (sortieDiag.wrongMap ? ' bo-err' : ' bo-warn')}`,
      },
        h('span', { className: `bo-dot${sortieDiag.matched ? (sortieDiag.advice ? ' bo-ok' : ' bo-info') : (sortieDiag.wrongMap ? ' bo-err' : ' bo-warn')}` }),
        h('span', null,
          sortieDiag.matched
            ? (sortieDiag.advice
              ? `出击提示 · ${sortieDiag.advice.map} ${sortieDiag.advice.node}点 → ${sortieDiag.advice.primaryText}${sortieDiag.advice.nightHint ? ' · ' + sortieDiag.advice.nightHint : ''}`
              : `出击中 · ${sortieDiag.mapStr}（已匹配方案，当前非阵型/分歧点）`)
            : (sortieDiag.wrongMap
              ? `⚠ 疑似进错图（${sortieDiag.mapStr}）：本队匹配 ${sortieDiag.expectedMap} 方案（${sortieDiag.expectedTitle}）`
              : `出击提示未触发（${sortieDiag.mapStr}）：${sortieDiag.reason}`)
        )
      ) : null,
      plan && plan.note ? h('div', { className: 'bo-note' }, plan.note) : null,
      planError ? h('div', { className: 'bo-alert bo-alert-err' }, planError) : null,
      !plan
        ? h('div', { className: 'bo-muted', style: { marginTop: 8, lineHeight: 1.6 } },
            HAS_BUNDLED_SIM
              ? '在离线模拟器点击「推送到 POI 一键筛」，或由 AI 助手写入 '
              : '由模拟器或 AI 助手写入 ',
            h('span', { className: 'bo-mono' }, PLAN_FILE),
            ' 后自动生效。开启后在游戏内「编成→舰船选择」与「改装→装备选择」直接筛选。'
          )
        : h('div', { className: 'bo-ships' },
            plan.ships.map((s, idx) =>
              h('div', { key: `${s.rosterId || s.name}_${idx}`, className: 'bo-ship' },
                h('div', { className: 'bo-ship-head' },
                  h('div', { className: 'bo-inline', style: { gap: 6 } },
                    h('span', { className: `bo-ship-num${s.inExactPos ? ' bo-ok' : ''}` }, String(idx + 1)),
                    h('span', { className: 'bo-ship-name' }, s.name),
                    s.lv ? h('span', { className: 'bo-ship-lv' }, `Lv.${s.lv}`) : null
                  ),
                  h('span', {
                    className: `bo-badge${s.inExactPos ? ' bo-ok' : (s.inTargetFleet ? ' bo-warn' : '')}`,
                  },
                    h('span', { className: `bo-dot${s.inExactPos ? ' bo-ok' : (s.inTargetFleet ? ' bo-warn' : '')}` }),
                    s.inExactPos
                      ? `${plan.fleetIndex}队 #${idx + 1}`
                      : (s.inTargetFleet ? `${plan.fleetIndex}队 顺位不同` : `未入 ${plan.fleetIndex} 队`)
                  )
                ),
                h('div', { className: 'bo-eq-list' },
                  s.slots.map((sl, si) => slotStatusBadge(h, sl, `格${si + 1}`)),
                  s.exSlot ? slotStatusBadge(h, s.exSlot, '增设') : null
                )
              )
            )
          ),
      showPaste ? h('div', { style: { marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--bo-border-soft)' } },
        h('textarea', {
          rows: 5,
          className: 'bo-textarea',
          value: pasteText,
          onChange: (e) => setPasteText(e.target.value),
          placeholder: '支持粘贴单套方案 JSON，或含 "plans": [...] 的多套方案集 JSON',
        }),
        pasteErr ? h('div', { className: 'bo-alert bo-alert-err' }, pasteErr) : null,
        h('div', { style: { marginTop: 8, display: 'flex', justifyContent: 'flex-end', gap: 6 } },
          plan ? h('button', {
            type: 'button',
            className: 'bo-btn bo-btn-primary',
            onClick: () => {
              try {
                savePlanJsonFromPanel(pasteText, 'append')
                setPasteErr(null)
                setShowPaste(false)
                setPasteText('')
              } catch (err) {
                setPasteErr(String(err.message || err))
              }
            },
          }, '追加到方案集') : null,
          h('button', {
            type: 'button',
            className: plan ? 'bo-btn' : 'bo-btn bo-btn-primary',
            onClick: () => {
              try {
                savePlanJsonFromPanel(pasteText, 'replace')
                setPasteErr(null)
                setShowPaste(false)
                setPasteText('')
              } catch (err) {
                setPasteErr(String(err.message || err))
              }
            },
          }, plan ? '替换全部' : '应用方案')
        )
      ) : null
    ),

    // 2. 离线模拟器与 AI Skill 卡（仅一体包存在 src/server.js 时显示）
    HAS_BUNDLED_SIM ? h('div', { className: 'bo-card' },
      h('div', { className: 'bo-row' },
        h('div', { className: 'bo-inline' },
          h('span', { className: 'bo-title' }, '离线模拟器'),
          h('span', { className: `bo-badge ${simStatus.tone}` },
            h('span', { className: `bo-dot ${simStatus.tone}` }),
            simStatus.text
          )
        ),
        h('div', { className: 'bo-inline' },
          h('button', {
            type: 'button',
            className: 'bo-btn bo-btn-primary',
            disabled: simState === 'starting',
            onClick: () => startOrOpenSimServer(),
          }, (simState === 'running' || simState === 'external') ? '打开页面' : '启动并打开'),
          simProc ? h('button', {
            type: 'button',
            className: 'bo-btn',
            onClick: () => stopSimServer(),
          }, '停止') : null,
        )
      ),
      simError ? h('div', { className: 'bo-alert bo-alert-err' }, simError) : null,
      skillInstaller ? h('div', null,
        h('hr', { className: 'bo-divider' }),
        h('div', { className: 'bo-row' },
          h('div', { className: 'bo-inline' },
            h('span', { className: 'bo-title' }, 'AI 助手 Skill'),
            h('span', { className: 'bo-badge bo-info' }, '推荐'),
            anySkillUpdate ? h('span', { className: 'bo-badge bo-warn' }, '有更新') : null
          ),
          h('button', {
            type: 'button',
            className: `bo-btn${anySkillUpdate ? ' bo-btn-warn' : ''}`,
            onClick: () => {
              const next = !showSkills
              setShowSkills(next)
              if (next) refreshSkills()
            },
          }, showSkills ? '收起' : (anySkillUpdate ? '更新 Skill' : '安装 / 管理'))
        ),
        showSkills ? h('div', { style: { marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 } },
          skillList.map((item) => {
            const tone = item.exists
              ? (item.managed ? (item.needsUpdate ? 'bo-warn' : 'bo-ok') : 'bo-info')
              : ''
            // Wave 63 (geminireview §41-3.2): same version but different path / template content (contentDiffers) is not a version bump
            const sameVerContent = item.needsUpdate && item.contentDiffers && item.installedVersion === item.currentVersion
            const stText = item.exists
              ? (item.managed
                ? (item.needsUpdate
                  ? (sameVerContent ? `v${item.installedVersion} · 内容/路径有更新` : `v${item.installedVersion} → v${item.currentVersion}`)
                  : `最新 v${item.installedVersion}`)
                : '自定义版（先备份）')
              : (item.agentDetected ? '未安装 · 已检测' : '未安装')
            const btnText = item.exists
              ? (item.managed ? (item.needsUpdate ? '更新' : '重装') : '覆盖安装')
              : '安装'
            return h('div', { key: item.id, className: 'bo-skill-row' },
              h('div', { className: 'bo-inline' },
                h('span', { style: { fontWeight: 600, fontSize: 12 } }, item.label),
                h('span', { className: `bo-badge ${tone}` }, stText)
              ),
              h('button', {
                type: 'button',
                className: `bo-btn${item.needsUpdate ? ' bo-btn-warn' : ''}`,
                onClick: () => {
                  try {
                    const r = skillInstaller.installSkillForAgent(item.id, { poiDataDir: window.APPDATA_PATH })
                    setSkillNotice(`已安装 ${item.label} Skill (v${r.version}) → ${r.filePath}${r.backedUpPath ? '（原文件已备份为 .bak）' : ''}`)
                    refreshSkills()
                  } catch (err) {
                    setSkillNotice(`安装失败: ${(err && err.message) || err}`)
                  }
                },
              }, btnText)
            )
          }),
          skillNotice ? h('div', { className: 'bo-alert bo-alert-info' }, skillNotice) : null,
          h('div', { className: 'bo-muted', style: { marginTop: 2, lineHeight: 1.6 } },
            '其他 AI 工具 CLI：',
            h('span', { className: 'bo-mono' }, `node "${SIM_CLI_FILE.replace(/\\/g, '/')}"`)
          )
        ) : null
      ) : null
    ) : null,

    // 3. 港区快照状态卡
    h('div', { className: 'bo-card' },
      h('div', { className: 'bo-row' },
        h('div', { className: 'bo-inline' },
          h('span', { className: 'bo-title' }, '关闭大脑'),
          h('span', { className: 'bo-badge' }, `v${PLUGIN_VERSION}`)
        ),
        h('button', { type: 'button', className: 'bo-btn', onClick: () => writeSnapshot(true) }, '立即导出')
      ),
      h('div', { className: 'bo-kv-grid' },
        h('span', { className: 'bo-kv-k' }, '上次导出'),
        h('span', { className: 'bo-kv-v' }, lastWriteAt ? new Date(lastWriteAt).toLocaleString() : '尚未导出（进入母港后自动导出）'),
        h('span', { className: 'bo-kv-k' }, '任务同步'),
        h('span', { className: 'bo-kv-v' },
          `进行中 ${lastStats.activeQuests} 个 / 未接受 ${lastStats.availableQuests} 个`,
          questsFromFullTab ? '（全量）' : '（打开任务「全部」页后同步完整列表）'
        ),
        h('span', { className: 'bo-kv-k' }, '快照路径'),
        h('span', { className: 'bo-mono' }, OUT_FILE)
      ),
      lastError ? h('pre', {
        className: 'bo-alert bo-alert-err',
        style: { whiteSpace: 'pre-wrap', fontFamily: 'monospace' },
      }, lastError) : null,
      h('div', { className: 'bo-muted', style: { marginTop: 8 } },
        '纯本地读写与游戏界面筛选辅助，不联网，不发任何游戏请求。'
      )
    )
  )
}

exports.pluginDidLoad = pluginDidLoad
exports.pluginWillUnload = pluginWillUnload
exports.reactClass = reactClass
