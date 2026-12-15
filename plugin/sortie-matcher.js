'use strict'

const FORMATION_NAMES = {
  1: '单纵阵',
  2: '复纵阵',
  3: '轮型阵',
  4: '梯形阵',
  5: '单横阵',
  6: '警戒阵',
}

const FORMATION_ALIAS = {
  '1': 1, '单纵': 1, '单纵阵': 1, '単縦': 1, '単縦陣': 1, 'lineahead': 1,
  '2': 2, '复纵': 2, '复纵阵': 2, '複縦': 2, '複縦陣': 2, 'doubleline': 2,
  '3': 3, '轮型': 3, '轮型阵': 3, '輪形': 3, '輪形陣': 3, 'diamond': 3,
  '4': 4, '梯形': 4, '梯形阵': 4, '梯形陣': 4, 'echelon': 4,
  '5': 5, '单横': 5, '单横阵': 5, '単横': 5, '単横陣': 5, 'lineabreast': 5,
  '6': 6, '警戒': 6, '警戒阵': 6, '警戒陣': 6, 'vanguard': 6,
}

function normalizeFormationCode(val) {
  if (val == null || val === '') return 0
  if (typeof val === 'number' && Number.isInteger(val) && val >= 1 && val <= 6) return val
  const key = String(val).trim().toLowerCase().replace(/[\s_-]+/g, '')
  return FORMATION_ALIAS[key] || 0
}

function baseMapOf(mapStr) {
  const s = String(mapStr || '').trim()
  const m = /^(\d+-\d+)(?:-\d+)?$/.exec(s)
  return m ? m[1] : s
}

function parseMapCode(mapStr) {
  const base = baseMapOf(mapStr)
  const m = /^(\d+)-(\d+)$/.exec(base)
  if (!m) return null
  const areaId = Number(m[1])
  const mapNo = Number(m[2])
  if (!(areaId > 0) || !(mapNo > 0) || mapNo > 9) return null
  return { map: `${areaId}-${mapNo}`, areaId, mapNo, mstId: areaId * 10 + mapNo }
}

// Wave 104 M3: a support plan (role 'support', one group with its main plan; src/planBridge.js) is an expedition fleet -- it has
// no map for the sortie checks (map highlight, wrong-map / wrong-fleet guard, sortie advice); its readiness is shown beside
// the main plan (buildSallyGuidePayload supportText)
function isSupportPlan(plan) {
  return Boolean(plan && typeof plan === 'object' && plan.role === 'support')
}

function parsePlanBaseMaps(plan) {
  if (!plan || typeof plan !== 'object') return []
  if (isSupportPlan(plan)) return []
  const rawTokens = String(plan.map || '').split(/[,/、\s]+/).filter(Boolean)
  const out = []
  const seen = new Set()
  const addToken = (tok) => {
    const parsed = parseMapCode(tok)
    if (!parsed || seen.has(parsed.mstId)) return
    seen.add(parsed.mstId)
    out.push(parsed)
  }
  rawTokens.forEach(addToken)
  if (out.length === 0 && plan.mapRules && typeof plan.mapRules === 'object') {
    Object.keys(plan.mapRules).forEach(addToken)
  }
  return out
}

function doesFleetShipsMatchPlan(fleetShipIds, resolvedPlan, state) {
  if (!resolvedPlan || !Array.isArray(resolvedPlan.ships) || !resolvedPlan.ships.length) {
    return { matched: false, exactOrder: false }
  }
  if (!Array.isArray(fleetShipIds) || fleetShipIds.length !== resolvedPlan.ships.length) {
    return { matched: false, exactOrder: false }
  }
  const ships = (state && state.info && state.info.ships) || {}
  const fleetObjs = fleetShipIds.map((id) => ships[Number(id)] || null)
  if (fleetObjs.some((s) => !s)) return { matched: false, exactOrder: false }

  const matchOne = (shipObj, ps) => {
    if (!shipObj || !ps) return false
    if (Number(ps.rosterId) > 0) return Number(shipObj.api_id) === Number(ps.rosterId)
    if (Number(ps.masterId) > 0) return Number(shipObj.api_ship_id) === Number(ps.masterId)
    return false
  }

  let exactOrder = true
  for (let i = 0; i < resolvedPlan.ships.length; i++) {
    if (!matchOne(fleetObjs[i], resolvedPlan.ships[i])) {
      exactOrder = false
      break
    }
  }
  if (exactOrder) return { matched: true, exactOrder: true }

  const used = new Array(fleetObjs.length).fill(false)
  for (let i = 0; i < resolvedPlan.ships.length; i++) {
    const ps = resolvedPlan.ships[i]
    let found = -1
    for (let j = 0; j < fleetObjs.length; j++) {
      if (!used[j] && matchOne(fleetObjs[j], ps)) {
        found = j
        break
      }
    }
    if (found < 0) return { matched: false, exactOrder: false }
    used[found] = true
  }
  return { matched: true, exactOrder: false }
}

function findOtherPlanMatchedByFleet(fleetShipIds, excludeBaseMap, resolvedPlans, activeIndex, state) {
  if (!Array.isArray(fleetShipIds) || !fleetShipIds.length || !Array.isArray(resolvedPlans) || !resolvedPlans.length) {
    return null
  }
  if (state && state.sortie && Number(state.sortie.combinedFlag) > 0) return null

  const excl = baseMapOf(excludeBaseMap)
  const actIdx = Math.max(0, Math.min(resolvedPlans.length - 1, Number(activeIndex) || 0))
  const order = [actIdx]
  for (let i = 0; i < resolvedPlans.length; i++) {
    if (i !== actIdx) order.push(i)
  }

  let firstShipOnly = null
  for (const idx of order) {
    const plan = resolvedPlans[idx]
    if (!plan) continue
    const maps = parsePlanBaseMaps(plan)
    if (!maps.length) continue
    if (excl && maps.some((m) => m.map === excl)) continue

    const mismatch = diagnoseFleetPlanMismatch(fleetShipIds, plan, state)
    if (!mismatch) {
      return {
        plan,
        planIndex: idx,
        expectedMap: maps[0].map,
        expectedMaps: maps.map((m) => m.map),
        isStrict: true,
        exactOrder: true,
      }
    }
    if (!firstShipOnly) {
      const shipCheck = doesFleetShipsMatchPlan(fleetShipIds, plan, state)
      if (shipCheck.matched) {
        firstShipOnly = {
          plan,
          planIndex: idx,
          expectedMap: maps[0].map,
          expectedMaps: maps.map((m) => m.map),
          isStrict: false,
          exactOrder: shipCheck.exactOrder,
        }
      }
    }
  }
  return firstShipOnly
}

function parsePlanFileObject(parsed) {
  if (!parsed || typeof parsed !== 'object') return { plans: [], activeIndex: 0 }
  if (Array.isArray(parsed.plans)) {
    // activeIndex indexes the file's array: resolve it there before dropping invalid entries (an invalid active entry falls to
    // the next valid plan after it, else the last valid one; same rule as src/planBridge.js resolveActivePlan)
    const valid = []
    const pos = []
    parsed.plans.forEach((p, i) => {
      if (p && typeof p === 'object' && Array.isArray(p.ships) && p.ships.length > 0) {
        valid.push(p)
        pos.push(i)
      }
    })
    if (!valid.length) return { plans: [], activeIndex: 0 }
    const raw = Math.max(0, Math.min(parsed.plans.length - 1, Math.trunc(Number(parsed.activeIndex)) || 0))
    let idx = pos.findIndex((i) => i >= raw)
    if (idx < 0) idx = valid.length - 1
    return { plans: valid, activeIndex: idx }
  }
  if (Array.isArray(parsed.ships) && parsed.ships.length > 0) {
    return { plans: [parsed], activeIndex: 0 }
  }
  return { plans: [], activeIndex: 0 }
}

function serializePlanFileObject(plans, activeIndex) {
  if (!Array.isArray(plans) || !plans.length) return null
  const idx = Math.max(0, Math.min(plans.length - 1, Number(activeIndex) || 0))
  if (plans.length === 1) {
    return { ...plans[0], version: 1 }
  }
  return {
    version: 2,
    activeIndex: idx,
    updatedAt: new Date().toISOString(),
    plans,
  }
}

function samePlanKey(a, b) {
  if (!a || !b) return false
  // both have an id: the ids decide (different ids = different plans even under one title; src/planBridge.js matchSamePlanKey)
  if (a.id && b.id) return String(a.id) === String(b.id)
  return Boolean(a.title && b.title && String(a.title) === String(b.title) && String(a.map || '') === String(b.map || ''))
}

function mergePlansIntoBundle(existingPlans, incomingPlans, append) {
  const incoming = Array.isArray(incomingPlans) ? incomingPlans.filter((p) => p && Array.isArray(p.ships) && p.ships.length > 0) : []
  if (!incoming.length) return { plans: existingPlans || [], activeIndex: 0 }
  if (!append || !Array.isArray(existingPlans) || !existingPlans.length) {
    return { plans: incoming.slice(), activeIndex: 0 }
  }
  // Wave 104 M3 (same rule as src/planBridge.js writePoiPlan): a group pushed again replaces its old members, a main plan pushed
  // again without its group takes its old supports along, and a pushed group activates its main plan
  const inGroups = new Set(incoming.map((p) => p.group).filter(Boolean))
  existingPlans.forEach((e) => {
    if (e && e.group && e.role === 'main' && incoming.some((p) => samePlanKey(e, p) && p.group !== e.group)) inGroups.add(e.group)
  })
  const merged = existingPlans.filter((e) => !(e && e.group && inGroups.has(e.group) && !incoming.some((p) => samePlanKey(e, p))))
  let lastIdx = merged.length - 1
  for (const p of incoming) {
    const dup = merged.findIndex((e) => samePlanKey(e, p))
    if (dup >= 0) {
      merged[dup] = p
      lastIdx = dup
    } else {
      merged.push(p)
      lastIdx = merged.length - 1
    }
  }
  const mainIn = incoming.find((p) => p.group && p.role === 'main')
  if (mainIn) {
    const at = merged.findIndex((e) => samePlanKey(e, mainIn))
    if (at >= 0) lastIdx = at
  }
  return { plans: merged, activeIndex: Math.max(0, lastIdx) }
}

function hasRuleContent(rule) {
  if (!rule || typeof rule !== 'object') return false
  const f = rule.formations
  const hasForm = Boolean(f && typeof f === 'object' && (normalizeFormationCode(f.default) > 0 || (f.nodes && Object.keys(f.nodes).length > 0)))
  const hasRoute = Boolean(rule.routeChoices && typeof rule.routeChoices === 'object' && Object.keys(rule.routeChoices).length > 0)
  const hasNight = Boolean(
    typeof rule.bossNight === 'boolean' ||
    (Array.isArray(rule.nightNodes) && rule.nightNodes.length > 0) ||
    (rule.nightNodes && typeof rule.nightNodes === 'object' && Object.keys(rule.nightNodes).length > 0)
  )
  const hasNotes = Boolean(rule.nodeNotes && typeof rule.nodeNotes === 'object' && Object.keys(rule.nodeNotes).length > 0)
  return hasForm || hasRoute || hasNight || hasNotes
}

function extractMapRule(plan, sortieMapStr) {
  if (!plan || !sortieMapStr) return null
  const target = baseMapOf(sortieMapStr)
  if (!target) return null

  if (plan.mapRules && typeof plan.mapRules === 'object') {
    if (plan.mapRules[sortieMapStr] && hasRuleContent(plan.mapRules[sortieMapStr])) {
      return plan.mapRules[sortieMapStr]
    }
    if (plan.mapRules[target] && hasRuleContent(plan.mapRules[target])) {
      return plan.mapRules[target]
    }
    for (const [k, v] of Object.entries(plan.mapRules)) {
      if (baseMapOf(k) === target && hasRuleContent(v)) return v
    }
  }

  const rawMaps = String(plan.map || '').split(/[,/、\s]+/).map((x) => baseMapOf(x)).filter(Boolean)
  if (rawMaps.includes(target)) {
    const direct = {
      formations: plan.formations,
      routeChoices: plan.routeChoices,
      nightNodes: plan.nightNodes,
      bossNight: plan.bossNight,
      nodeNotes: plan.nodeNotes,
    }
    if (hasRuleContent(direct)) return direct
  }
  return null
}

function describeEquipMismatch(curEq, spec) {
  if (!spec) return ''
  if (!curEq) return '未装备'
  const memId = Number(spec.memId || 0)
  const mstId = Number(spec.masterId || 0)
  if (memId > 0) {
    if (Number(curEq.api_id) !== memId) return '装备个体不符'
  } else if (mstId > 0) {
    if (Number(curEq.api_slotitem_id) !== mstId) return '装备不符'
  } else {
    return '装备配置无效'
  }
  const curLv = Number(curEq.api_level || 0)
  const curAlv = Number(curEq.api_alv || 0)
  // 兼容旧方案里的 lv/alv 字段：改修★与熟练度一律按「下限 ≥」判定，避免涨熟练或升星后误报 ≠
  const reqLv = Math.max(0, Number(spec.minLv) || 0, Number(spec.lv) || 0)
  const reqAlv = Math.max(0, Number(spec.minAlv) || 0, Number(spec.alv) || 0)
  if (reqLv > 0 && curLv < reqLv) return `现★${curLv} < ★${reqLv >= 10 ? reqLv : `≥${reqLv}`}`
  if (reqAlv > 0 && curAlv < reqAlv) return `现熟练${curAlv} < ${reqAlv >= 7 ? reqAlv : `≥${reqAlv}`}`
  return ''
}

function doesEquipMatchSpec(curEq, spec) {
  if (!curEq || !spec) return false
  return describeEquipMismatch(curEq, spec) === ''
}

function diagnoseFleetPlanMismatch(fleetShipIds, resolvedPlan, state) {
  if (!resolvedPlan || !Array.isArray(resolvedPlan.ships) || !resolvedPlan.ships.length) return '方案缺少舰队配置'
  if (state && state.sortie && Number(state.sortie.combinedFlag) > 0) return '联合舰队暂不启用单舰队提示'
  if (!Array.isArray(fleetShipIds) || fleetShipIds.length !== resolvedPlan.ships.length) {
    return `出击人数 (${Array.isArray(fleetShipIds) ? fleetShipIds.length : 0}) 与方案 (${resolvedPlan.ships.length}) 不一致`
  }

  const info = (state && state.info) || {}
  const ships = info.ships || {}
  const equips = info.equips || {}

  for (let i = 0; i < resolvedPlan.ships.length; i++) {
    const ps = resolvedPlan.ships[i]
    const sid = Number(fleetShipIds[i] || 0)
    const ship = sid > 0 ? ships[sid] : null
    if (!ship || !ps) return `#${i + 1} 舰船数据缺失`

    const shipName = ps.name || `#${ps.rosterId || ps.masterId || i + 1}`
    if (Number(ps.rosterId) > 0) {
      if (Number(ship.api_id) !== Number(ps.rosterId)) return `#${i + 1} 顺位舰娘不符（方案需 ${shipName}）`
    } else if (Number(ps.masterId) > 0) {
      if (Number(ship.api_ship_id) !== Number(ps.masterId)) return `#${i + 1} 顺位舰娘不符（方案需 ${shipName}）`
    } else {
      return `#${i + 1} 方案舰船缺少 ID`
    }

    const slotNum = Number(ship.api_slotnum || (Array.isArray(ship.api_slot) ? ship.api_slot.length : 0))
    const curSlots = Array.isArray(ship.api_slot) ? ship.api_slot : []
    const planSlots = Array.isArray(ps.slots) ? ps.slots : []
    const maxSlots = Math.max(slotNum, planSlots.length)
    for (let k = 0; k < maxSlots; k++) {
      const spec = k < planSlots.length ? planSlots[k] : null
      const eid = k < curSlots.length ? Number(curSlots[k] || 0) : 0
      const curEq = eid > 0 ? equips[eid] : null
      if (spec) {
        const diff = describeEquipMismatch(curEq, spec)
        if (diff) return `#${i + 1} ${shipName} 格${k + 1} ${spec.name || '装备'} ${diff}`
      } else if (eid > 0) {
        return `#${i + 1} ${shipName} 格${k + 1} 多出未指定装备`
      }
    }

    const curExId = Number(ship.api_slot_ex || 0)
    const curEx = curExId > 0 ? equips[curExId] : null
    if (ps.exSlot) {
      const diff = describeEquipMismatch(curEx, ps.exSlot)
      if (diff) return `#${i + 1} ${shipName} 增设 ${ps.exSlot.name || '装备'} ${diff}`
    } else if (curExId > 0) {
      return `#${i + 1} ${shipName} 增设多出未指定装备`
    }
  }

  return null
}

function isFleetStrictlyMatchingPlan(fleetShipIds, resolvedPlan, state) {
  return diagnoseFleetPlanMismatch(fleetShipIds, resolvedPlan, state) === null
}

function diagnoseSortieMatch(sortieMapStr, sortieDeckId, resolvedPlans, activeIndex, state) {
  if (!sortieMapStr || !Array.isArray(resolvedPlans) || !resolvedPlans.length) {
    return { matched: null, reason: '未导入配队方案' }
  }
  const info = (state && state.info) || {}
  const fleets = Array.isArray(info.fleets) ? info.fleets : []
  const deckNum = Number(sortieDeckId || 0)
  const fleetObj = fleets.find((f) => f && Number(f.api_id) === deckNum) || (deckNum >= 1 ? fleets[deckNum - 1] : null)
  if (!fleetObj || !Array.isArray(fleetObj.api_ship)) {
    return { matched: null, reason: `未读取到第 ${deckNum || '?'} 舰队数据` }
  }
  const fleetShipIds = fleetObj.api_ship.map(Number).filter((id) => id > 0)
  if (!fleetShipIds.length) {
    return { matched: null, reason: '出击舰队为空' }
  }

  const order = []
  const actIdx = Math.max(0, Math.min(resolvedPlans.length - 1, Number(activeIndex) || 0))
  order.push(actIdx)
  for (let i = 0; i < resolvedPlans.length; i++) {
    if (i !== actIdx) order.push(i)
  }

  const targetBase = baseMapOf(sortieMapStr)
  let firstMapMatchedReason = null
  let hasMapWithoutRules = false

  for (const idx of order) {
    const plan = resolvedPlans[idx]
    if (!plan || isSupportPlan(plan)) continue // (Wave 104 M3: support plans are no sortie fleets)
    const rule = extractMapRule(plan, sortieMapStr)
    if (!rule) {
      const rawMaps = String(plan.map || '').split(/[,/、\s]+/).map((x) => baseMapOf(x)).filter(Boolean)
      if (rawMaps.includes(targetBase)) hasMapWithoutRules = true
      continue
    }
    const mismatch = diagnoseFleetPlanMismatch(fleetShipIds, plan, state)
    if (!mismatch) {
      return { matched: { plan, rule, planIndex: idx }, reason: null }
    }
    if (!firstMapMatchedReason) firstMapMatchedReason = mismatch
  }

  const wrongMapMatch = findOtherPlanMatchedByFleet(fleetShipIds, targetBase, resolvedPlans, activeIndex, state)

  if (firstMapMatchedReason) {
    return { matched: null, reason: firstMapMatchedReason, wrongMapMatch }
  }
  if (hasMapWithoutRules) {
    return { matched: null, reason: `方案 ${targetBase} 未配置阵型/路线规则`, wrongMapMatch }
  }
  return { matched: null, reason: `海域 ${targetBase} 不在当前方案内`, wrongMapMatch }
}

function findStrictSortieMatch(sortieMapStr, sortieDeckId, resolvedPlans, activeIndex, state) {
  return diagnoseSortieMatch(sortieMapStr, sortieDeckId, resolvedPlans, activeIndex, state).matched
}

function resolveNodeLetter(mapStr, cellId, state, fallbackCells) {
  const key = baseMapOf(mapStr)
  const cid = String(cellId)
  try {
    const fcdMap = state && state.fcd && state.fcd.map && (state.fcd.map[mapStr] || state.fcd.map[key])
    const route = fcdMap && fcdMap.route && fcdMap.route[cid]
    if (Array.isArray(route) && route[1] && typeof route[1] === 'string') {
      return route[1].trim().toUpperCase()
    }
  } catch (_) {}
  if (fallbackCells && fallbackCells[key] && fallbackCells[key][Number(cellId)]) {
    return String(fallbackCells[key][Number(cellId)]).trim().toUpperCase()
  }
  return null
}

function normalizeNightLookup(nightNodes) {
  const map = {}
  if (Array.isArray(nightNodes)) {
    for (const n of nightNodes) {
      const k = String(n || '').trim().toUpperCase()
      if (k) map[k] = true
    }
  } else if (nightNodes && typeof nightNodes === 'object') {
    for (const [k, v] of Object.entries(nightNodes)) {
      const nk = String(k || '').trim().toUpperCase()
      if (nk && typeof v === 'boolean') map[nk] = v
    }
  }
  return map
}

function buildSortieAdvice({ mapStr, cellId, apiBody, matched, state, fallbackCells }) {
  if (!matched || !matched.plan || !matched.rule || !apiBody) return null
  const { plan, rule } = matched
  const nodeLetter = resolveNodeLetter(mapStr, cellId, state, fallbackCells)
  const nodeLabel = nodeLetter || (cellId != null ? `#${cellId}` : '?')

  const selectCells = apiBody.api_select_route && Array.isArray(apiBody.api_select_route.api_select_cells)
    ? apiBody.api_select_route.api_select_cells
    : null
  const isSelectRoute = Boolean(selectCells && selectCells.length > 0)
  const eventId = Number(apiBody.api_event_id || 0)
  const eventKind = Number(apiBody.api_event_kind || 0)
  const isBoss = eventId === 5
  const isBattle = eventId === 4 || eventId === 5

  const nodeNotes = {}
  if (rule.nodeNotes && typeof rule.nodeNotes === 'object') {
    for (const [k, v] of Object.entries(rule.nodeNotes)) {
      nodeNotes[String(k).trim().toUpperCase()] = String(v)
    }
  }
  const nodeNote = nodeLetter && nodeNotes[nodeLetter] ? nodeNotes[nodeLetter] : ''

  if (isSelectRoute) {
    const rc = {}
    if (rule.routeChoices && typeof rule.routeChoices === 'object') {
      for (const [k, v] of Object.entries(rule.routeChoices)) {
        rc[String(k).trim().toUpperCase()] = String(v).trim().toUpperCase()
      }
    }
    const target = nodeLetter ? rc[nodeLetter] : null
    if (!target && !nodeNote) return null
    const optionLetters = selectCells
      .map((c) => resolveNodeLetter(mapStr, c, state, fallbackCells) || `#${c}`)
      .filter(Boolean)
    return {
      visible: true,
      phase: 'route',
      map: baseMapOf(mapStr),
      node: nodeLabel,
      isBoss: false,
      actionLabel: '能动分歧',
      primaryText: target ? `前往 ${target} 点` : '',
      routeTarget: target || '',
      routeOptions: optionLetters,
      formationCode: 0,
      nightHint: '',
      note: nodeNote,
      planTitle: plan.title || '',
    }
  }

  if (isBattle) {
    const fObj = rule.formations && typeof rule.formations === 'object' ? rule.formations : null
    const fNodes = {}
    if (fObj && fObj.nodes && typeof fObj.nodes === 'object') {
      for (const [k, v] of Object.entries(fObj.nodes)) {
        const code = normalizeFormationCode(v)
        if (code) fNodes[String(k).trim().toUpperCase()] = code
      }
    }
    const formCode = (nodeLetter && fNodes[nodeLetter]) || (fObj ? normalizeFormationCode(fObj.default) : 0)
    const formName = formCode ? (FORMATION_NAMES[formCode] || '') : ''

    const nightMap = normalizeNightLookup(rule.nightNodes)
    let nightHint = ''
    if (nodeLetter && Object.prototype.hasOwnProperty.call(nightMap, nodeLetter)) {
      nightHint = nightMap[nodeLetter] ? '进夜战' : '不进夜战'
    } else if (isBoss && typeof rule.bossNight === 'boolean') {
      nightHint = rule.bossNight ? '进夜战' : '不进夜战'
    } else if (eventKind === 2) {
      // api_event_kind: 2 = 夜戦 (opening night battle), 3 = 夜昼戦 (night then day); 4 = 航空戦 / 6 = 長距離空襲戦 are not
      // night battles
      nightHint = '开幕夜战'
    } else if (eventKind === 3) {
      nightHint = '夜昼战(先夜战)'
    }

    if (!formName && !nightHint && !nodeNote) return null
    return {
      visible: true,
      phase: 'formation',
      map: baseMapOf(mapStr),
      node: nodeLabel,
      isBoss,
      eventKind,
      actionLabel: isBoss ? 'Boss 点阵型' : '推荐阵型',
      primaryText: formName,
      routeTarget: '',
      formationCode: formCode,
      nightHint,
      note: nodeNote,
      planTitle: plan.title || '',
    }
  }

  if (nodeNote) {
    return {
      visible: true,
      phase: 'note',
      map: baseMapOf(mapStr),
      node: nodeLabel,
      isBoss: false,
      actionLabel: '节点提示',
      primaryText: nodeNote,
      routeTarget: '',
      formationCode: 0,
      nightHint: '',
      note: '',
      planTitle: plan.title || '',
    }
  }

  return null
}

function buildWrongMapSortieAdvice({ mapStr, cellId, wrongMapMatch, reason, state, fallbackCells }) {
  if (!wrongMapMatch || !wrongMapMatch.plan || !wrongMapMatch.expectedMap) return null
  const actualMap = baseMapOf(mapStr)
  const nodeLetter = cellId != null ? resolveNodeLetter(mapStr, cellId, state, fallbackCells) : null
  const nodeLabel = nodeLetter || (cellId != null ? `#${cellId}` : '')
  const expMap = wrongMapMatch.expectedMap
  const planTitle = wrongMapMatch.plan.title || expMap
  const matchTag = wrongMapMatch.isStrict ? '舰队与配装匹配' : '舰队编成匹配'
  const detailParts = [`${matchTag}：${planTitle}`]
  if (reason && !String(reason).includes('不在当前方案内')) {
    detailParts.push(String(reason))
  }
  return {
    visible: true,
    phase: 'wrong-map',
    map: actualMap,
    node: nodeLabel,
    isBoss: false,
    actionLabel: '疑似进错图',
    primaryText: `本队为 ${expMap} 方案`,
    routeTarget: '',
    formationCode: 0,
    nightHint: `实际进入 ${actualMap}`,
    note: detailParts.join(' · '),
    planTitle,
    expectedMap: expMap,
  }
}

function buildSallyGuidePayload(resolvedPlans, activeIndex, state) {
  if (!Array.isArray(resolvedPlans) || resolvedPlans.length === 0) return null
  const info = (state && state.info) || {}
  const fleets = Array.isArray(info.fleets) ? info.fleets : []
  const combinedFlag = Number((state && state.sortie && state.sortie.combinedFlag) || 0)
  const actIdx = Math.max(0, Math.min(resolvedPlans.length - 1, Number(activeIndex) || 0))

  const deckShipMap = {}
  const deckMatches = {}
  fleets.forEach((f, fi) => {
    if (!f || !Array.isArray(f.api_ship)) return
    const deckId = Number(f.api_id || (fi + 1))
    if (!(deckId > 0)) return
    deckShipMap[deckId] = f.api_ship.map(Number).filter((id) => id > 0)
    deckMatches[String(deckId)] = { strictPlans: [], shipMatchPlans: [] }
  })
  const deckIds = Object.keys(deckShipMap).map(Number).sort((a, b) => a - b)

  const planEntries = resolvedPlans.map((plan, idx) => {
    const maps = parsePlanBaseMaps(plan)
    const strictReadyDecks = []
    const shipsMatchDecks = []
    const deckReasons = {}

    deckIds.forEach((deckId) => {
      const sids = deckShipMap[deckId]
      const mismatch = diagnoseFleetPlanMismatch(sids, plan, state)
      deckReasons[String(deckId)] = mismatch
      if (!mismatch) {
        strictReadyDecks.push(deckId)
        deckMatches[String(deckId)].strictPlans.push(idx)
        shipsMatchDecks.push(deckId)
        deckMatches[String(deckId)].shipMatchPlans.push(idx)
      } else {
        const sc = doesFleetShipsMatchPlan(sids, plan, state)
        if (sc.matched) {
          shipsMatchDecks.push(deckId)
          deckMatches[String(deckId)].shipMatchPlans.push(idx)
        }
      }
    })

    let shipReady = 0
    let equipReady = 0
    let equipTotal = 0
    const pShips = Array.isArray(plan.ships) ? plan.ships : []
    pShips.forEach((s) => {
      if (s && s.inTargetFleet) shipReady++
      ;(s && Array.isArray(s.slots) ? s.slots : []).forEach((sl) => {
        if (!sl) return
        equipTotal++
        if (sl.status === 'equipped') equipReady++
      })
      if (s && s.exSlot) {
        equipTotal++
        if (s.exSlot.status === 'equipped') equipReady++
      }
    })

    return {
      planIndex: idx,
      title: plan.title || plan.map || `方案 #${idx + 1}`,
      rawMap: plan.map || '',
      ...(plan.group ? { group: plan.group, role: plan.role || null } : {}), // (Wave 104 M3)
      ...(isSupportPlan(plan) ? { isSupport: true, supportKind: plan.supportKind || null } : {}),
      maps,
      isActive: idx === actIdx,
      targetFleetIndex: Math.max(1, Number(plan.fleetIndex || 1)),
      strictReadyDecks,
      shipsMatchDecks,
      deckReasons,
      shipReady,
      shipTotal: pShips.length,
      equipReady,
      equipTotal,
      isFullyReady: strictReadyDecks.length > 0,
    }
  })

  // Wave 104 M3: the readiness of each main plan's supports (the plans of its group with role 'support'): ready = the support
  // fleet's slot (its fleetIndex) holds the plan's ships and gear in order (strict match, as for the main fleet)
  planEntries.forEach((e, idx) => {
    const plan = resolvedPlans[idx]
    if (!plan || plan.role !== 'main' || !plan.group) return
    const sups = []
    planEntries.forEach((s, j) => {
      const sp = resolvedPlans[j]
      if (!isSupportPlan(sp) || sp.group !== plan.group) return
      const ready = s.strictReadyDecks.includes(s.targetFleetIndex)
      const kindLabel = sp.supportKind === 'boss' ? '决战' : '道中'
      // (Wave 108, geminireview3 §91-2: what is still missing -- the ships, else the gear, else the fleet's order / an extra ship in
      // it; "舰6/6" said nothing)
      const why = s.shipReady < s.shipTotal ? `舰${s.shipReady}/${s.shipTotal}`
        : (s.equipTotal > 0 && s.equipReady < s.equipTotal ? `装${s.equipReady}/${s.equipTotal}` : '顺序/舰数不符')
      sups.push({
        planIndex: j,
        kind: sp.supportKind || null,
        fleet: s.targetFleetIndex,
        ready,
        shipReady: s.shipReady,
        shipTotal: s.shipTotal,
        equipReady: s.equipReady,
        equipTotal: s.equipTotal,
        text: `${kindLabel}${s.targetFleetIndex}队${ready ? '✓' : `✗(${why})`}`,
      })
    })
    if (sups.length) {
      e.supports = sups
      e.supportText = `支援 ${sups.map((x) => x.text).join(' ')}`
    }
  })
  const supSuffix = (entry) => (entry && entry.supportText ? ` · ${entry.supportText}` : '')

  // 构建选图界面高亮列表：
  // 1) 任何已有舰队 100% 就位的方案海域 -> priority = 'ready'（翠绿高亮，标注几队就位）
  // 2) 当前激活方案海域（若未在 1 中） -> priority = 'active'（琥珀/青高亮，标注当前进度）
  // 未就位的非激活方案不高亮，避免多方案并行时误导点击错误海域！
  const hlByMst = {}
  const mapHighlights = []
  const pushHighlight = (entry, m, priority) => {
    const key = String(m.mstId)
    if (hlByMst[key]) {
      if (priority === 'ready' && hlByMst[key].priority !== 'ready') {
        hlByMst[key].priority = 'ready'
        hlByMst[key].readyDecks = entry.strictReadyDecks.slice()
        hlByMst[key].planIndex = entry.planIndex
        hlByMst[key].planTitle = entry.title
        hlByMst[key].badgeText = `✓ ${entry.strictReadyDecks.map((d) => `${d}队`).join('/')}就位 · ${m.map}${supSuffix(entry)}`
      } else if (priority === 'ready' && hlByMst[key].priority === 'ready') {
        entry.strictReadyDecks.forEach((d) => {
          if (!hlByMst[key].readyDecks.includes(d)) hlByMst[key].readyDecks.push(d)
        })
        hlByMst[key].readyDecks.sort((a, b) => a - b)
        hlByMst[key].badgeText = `✓ ${hlByMst[key].readyDecks.map((d) => `${d}队`).join('/')}就位 · ${m.map}${supSuffix(entry)}`
      }
      return
    }
    const badgeText = priority === 'ready'
      ? `✓ ${entry.strictReadyDecks.map((d) => `${d}队`).join('/')}就位 · ${m.map}${supSuffix(entry)}`
      : (entry.equipTotal > 0
        ? `当前方案 ${m.map} · 舰${entry.shipReady}/${entry.shipTotal} 装${entry.equipReady}/${entry.equipTotal}${supSuffix(entry)}`
        : `当前方案 · ${m.map}${supSuffix(entry)}`)
    const item = {
      map: m.map,
      areaId: m.areaId,
      mapNo: m.mapNo,
      mstId: m.mstId,
      priority,
      planIndex: entry.planIndex,
      planTitle: entry.title,
      isActive: entry.isActive,
      readyDecks: priority === 'ready' ? entry.strictReadyDecks.slice() : [],
      badgeText,
      areaBadgeText: m.map,
    }
    hlByMst[key] = item
    mapHighlights.push(item)
  }

  // 先放激活方案中已就位的，再放其他已就位的，最后放未就位的激活方案
  const order = [actIdx]
  for (let i = 0; i < planEntries.length; i++) {
    if (i !== actIdx) order.push(i)
  }
  order.forEach((idx) => {
    const entry = planEntries[idx]
    if (!entry || !entry.maps.length || !entry.isFullyReady) return
    entry.maps.forEach((m) => pushHighlight(entry, m, 'ready'))
  })
  const activeEntry = planEntries[actIdx]
  if (activeEntry && activeEntry.maps.length && !activeEntry.isFullyReady) {
    activeEntry.maps.forEach((m) => pushHighlight(activeEntry, m, 'active'))
  }

  return {
    activePlanIndex: actIdx,
    combinedFlag,
    plans: planEntries,
    mapHighlights,
    deckMatches,
  }
}

function evaluateSortieGuard(sallyGuide, mstId, deckId) {
  const mid = Number(mstId || 0)
  const did = Number(deckId || 0)
  if (!sallyGuide || !Array.isArray(sallyGuide.plans) || !sallyGuide.plans.length || !(mid > 10) || !(did > 0)) {
    return { status: 'none' }
  }
  if (Number(sallyGuide.combinedFlag || 0) > 0) {
    return { status: 'none' }
  }

  const areaId = Math.floor(mid / 10)
  const mapNo = mid % 10
  const targetMap = `${areaId}-${mapNo}`
  const plans = sallyGuide.plans
  const plansForTarget = plans.filter((p) => p && Array.isArray(p.maps) && p.maps.some((m) => Number(m.mstId) === mid))
  plansForTarget.sort((a, b) => (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0) || a.planIndex - b.planIndex)

  // 1) 目标海域匹配某套方案，且所选舰队完全就位 -> 绿色放行
  for (let i = 0; i < plansForTarget.length; i++) {
    const p = plansForTarget[i]
    if (Array.isArray(p.strictReadyDecks) && p.strictReadyDecks.includes(did)) {
      return {
        status: 'ok',
        targetMap,
        deckId: did,
        matchedPlan: p,
        headline: '配队已就位',
        bannerText: `✓ ${targetMap} · 第${did}舰队已就位${p.supportText ? ` · ${p.supportText}` : ''}`, // (Wave 104 M3: + support readiness)
        reasons: [],
      }
    }
  }

  // 2) 检查所选舰队是否匹配了「其他海域」的方案 -> 强警示「疑似进错图」
  const dm = (sallyGuide.deckMatches && sallyGuide.deckMatches[String(did)]) || { strictPlans: [], shipMatchPlans: [] }
  const pickOtherPlan = (indices) => {
    if (!Array.isArray(indices) || !indices.length) return null
    const cands = indices
      .map((i) => plans[i])
      .filter((p) => p && Array.isArray(p.maps) && p.maps.length > 0 && !p.maps.some((m) => Number(m.mstId) === mid))
    if (!cands.length) return null
    cands.sort((a, b) => (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0) || a.planIndex - b.planIndex)
    return cands[0]
  }

  const otherStrict = pickOtherPlan(dm.strictPlans)
  const otherShip = otherStrict || pickOtherPlan(dm.shipMatchPlans)
  if (otherShip) {
    const expMap = otherShip.maps[0].map
    const expMapsStr = otherShip.maps.map((m) => m.map).join('/')
    const reasons = [
      `第 ${did} 舰队当前${otherStrict ? '舰船与装备完全匹配' : '舰船编成匹配'}：${otherShip.title}（目标海域 ${expMapsStr}）`,
    ]
    if (plansForTarget.length > 0) {
      const tp = plansForTarget[0]
      const trReason = tp.deckReasons && tp.deckReasons[String(did)]
      if (trReason) reasons.push(`${targetMap} 方案不符：${trReason}`)
      const altReady = Array.isArray(tp.strictReadyDecks) ? tp.strictReadyDecks.find((d) => d !== did) : null
      if (altReady) reasons.push(`提示：第 ${altReady} 舰队已按 ${targetMap} 方案就位`)
    }
    return {
      status: 'wrong-map',
      isStrict: Boolean(otherStrict),
      targetMap,
      deckId: did,
      expectedMap: expMap,
      expectedPlan: otherShip,
      headline: '疑似进错图！',
      summary: `第 ${did} 舰队配置对应 ${expMap}，即将出击 ${targetMap}`,
      bannerText: `⚠ 疑似进错图！第${did}舰队配的是 ${expMap}（当前 ${targetMap}）`,
      reasons,
    }
  }

  // 3) 目标海域本身在当前方案列表内，但所选舰队不符（选错舰队或配装未齐）
  if (plansForTarget.length > 0) {
    const tp = plansForTarget[0]
    const altReady = Array.isArray(tp.strictReadyDecks) ? tp.strictReadyDecks.find((d) => d !== did) : null
    const altShips = altReady || (Array.isArray(tp.shipsMatchDecks) ? tp.shipsMatchDecks.find((d) => d !== did) : null)
    const trReason = (tp.deckReasons && tp.deckReasons[String(did)]) || '舰船或装备未就位'
    if (altShips) {
      return {
        status: 'wrong-deck',
        targetMap,
        deckId: did,
        expectedDeck: altShips,
        expectedPlan: tp,
        headline: '疑似选错舰队！',
        summary: `${targetMap} 方案在 第 ${altShips} 舰队，当前选择了 第 ${did} 舰队`,
        bannerText: `⚠ 疑似选错舰队！${targetMap} 方案在 第${altShips}舰队`,
        reasons: [
          `${targetMap} 方案（${tp.title}）的编成位于 第 ${altShips} 舰队${altReady ? '（舰船与装备已就位）' : ''}`,
          `当前 第 ${did} 舰队不符：${trReason}`,
        ],
      }
    }
    return {
      status: 'mismatch',
      targetMap,
      deckId: did,
      expectedPlan: tp,
      headline: '舰队/配装与方案不符',
      summary: `第 ${did} 舰队尚未按 ${targetMap} 方案配齐`,
      bannerText: `⚠ ${targetMap} 方案不符：${trReason}`,
      reasons: [
        `目标海域 ${targetMap} 对应方案：${tp.title}`,
        `不符原因：${trReason}`,
      ],
    }
  }

  // 4) 目标海域不在方案内，且所选舰队也不匹配任何方案 -> 玩家手动出击其他图（如 1-1 刷闪），静默放行
  return { status: 'none', targetMap, deckId: did }
}

module.exports = {
  FORMATION_NAMES,
  isSupportPlan, // Wave 104 M3
  normalizeFormationCode,
  baseMapOf,
  parseMapCode,
  parsePlanBaseMaps,
  parsePlanFileObject,
  serializePlanFileObject,
  mergePlansIntoBundle,
  extractMapRule,
  describeEquipMismatch,
  doesEquipMatchSpec,
  doesFleetShipsMatchPlan,
  findOtherPlanMatchedByFleet,
  diagnoseFleetPlanMismatch,
  isFleetStrictlyMatchingPlan,
  diagnoseSortieMatch,
  findStrictSortieMatch,
  resolveNodeLetter,
  buildSortieAdvice,
  buildWrongMapSortieAdvice,
  buildSallyGuidePayload,
  evaluateSortieGuard,
}
