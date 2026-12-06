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

function parsePlanFileObject(parsed) {
  if (!parsed || typeof parsed !== 'object') return { plans: [], activeIndex: 0 }
  if (Array.isArray(parsed.plans)) {
    const valid = parsed.plans.filter((p) => p && typeof p === 'object' && Array.isArray(p.ships) && p.ships.length > 0)
    if (!valid.length) return { plans: [], activeIndex: 0 }
    const idx = Math.max(0, Math.min(valid.length - 1, Number(parsed.activeIndex) || 0))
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
  if (a.id && b.id && String(a.id) === String(b.id)) return true
  return Boolean(a.title && b.title && String(a.title) === String(b.title) && String(a.map || '') === String(b.map || ''))
}

function mergePlansIntoBundle(existingPlans, incomingPlans, append) {
  const incoming = Array.isArray(incomingPlans) ? incomingPlans.filter((p) => p && Array.isArray(p.ships) && p.ships.length > 0) : []
  if (!incoming.length) return { plans: existingPlans || [], activeIndex: 0 }
  if (!append || !Array.isArray(existingPlans) || !existingPlans.length) {
    return { plans: incoming.slice(), activeIndex: 0 }
  }
  const merged = existingPlans.slice()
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
  return { plans: merged, activeIndex: lastIdx }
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
  if (spec.lv != null && Number(spec.lv) > 0 && curLv !== Number(spec.lv)) return `现★${curLv} ≠ ★${Number(spec.lv)}`
  if (spec.minLv != null && Number(spec.minLv) > 0 && curLv < Number(spec.minLv)) return `现★${curLv} < ★≥${Number(spec.minLv)}`
  if (spec.alv != null && Number(spec.alv) > 0 && curAlv !== Number(spec.alv)) return `现熟练${curAlv} ≠ ${Number(spec.alv)}`
  if (spec.minAlv != null && Number(spec.minAlv) > 0 && curAlv < Number(spec.minAlv)) return `现熟练${curAlv} < ≥${Number(spec.minAlv)}`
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
    if (!plan) continue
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

  if (firstMapMatchedReason) {
    return { matched: null, reason: firstMapMatchedReason }
  }
  if (hasMapWithoutRules) {
    return { matched: null, reason: `方案 ${targetBase} 未配置阵型/路线规则` }
  }
  return { matched: null, reason: `海域 ${targetBase} 不在当前方案内` }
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
    } else if (eventKind === 4 || eventKind === 2) {
      nightHint = '开幕夜战'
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

module.exports = {
  FORMATION_NAMES,
  normalizeFormationCode,
  baseMapOf,
  parsePlanFileObject,
  serializePlanFileObject,
  mergePlansIntoBundle,
  extractMapRule,
  describeEquipMismatch,
  doesEquipMatchSpec,
  diagnoseFleetPlanMismatch,
  isFleetStrictlyMatchingPlan,
  diagnoseSortieMatch,
  findStrictSortieMatch,
  resolveNodeLetter,
  buildSortieAdvice,
}
