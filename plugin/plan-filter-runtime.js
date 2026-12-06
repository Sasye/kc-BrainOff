'use strict'

// 游戏内嵌页 (/kcs2) 运行期配队/配装一键筛选引擎。
// 特点：
// - 纯运行期注入，不修改 main.js，不发任何游戏请求，零封号风险；
// - 独立运行，不依赖 poi-plugin-kancolle-chs（支持纯原版/任意魔改，并自动兼容汉化PLUS搜索框共存零重叠）；
// - 编成选船：一键只显示当前方案中的舰娘（自动绕过残留舰种标签），附带 1~6 号位进度提示；
// - 改装选装备：自动识别当前点击的舰娘与槽位（含补强增设），合并仓库空闲件（置顶）与其他舰装备，
//   自动绕过残留分类下拉，直接点「变更」按装备归属自动走装备/拆装流程；优先排非方案舰装备，防止误拆队友装备。

const RUNTIME_VERSION = '1.1.3'

function generatePlanFilterRuntimeScript(initialPayload) {
  const initJson = JSON.stringify(initialPayload || {})
  return `(function() {
  'use strict';
  var ENGINE_VER = ${JSON.stringify(RUNTIME_VERSION)};
  var INIT_PAYLOAD = ${initJson};

  // 只在真正渲染游戏的 Canvas / PIXI frame 中激活（避免外层 DMM / 壳页重复挂载出击提示浮窗）
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  function findMainCanvasEl() {
    try {
      var list = document.querySelectorAll ? document.querySelectorAll('canvas') : [];
      var best = null;
      var bestArea = 0;
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!c || typeof c.getBoundingClientRect !== 'function') continue;
        var r = c.getBoundingClientRect();
        var area = (r.width || 0) * (r.height || 0);
        if (area > bestArea && r.width > 120 && r.height > 80) {
          bestArea = area;
          best = c;
        }
      }
      if (best) return best;
      return document.querySelector ? document.querySelector('canvas') : null;
    } catch (_eFc) {
      return null;
    }
  }
  var hasGameFrame = Boolean(window.PIXI || findMainCanvasEl());
  if (!hasGameFrame) {
    // 清理旧版本在非游戏外层 frame 残留的运行期实例与浮窗
    if (typeof window.__cb_dispose_plan_filter === 'function') {
      try { window.__cb_dispose_plan_filter(); } catch (_eClean) {}
    }
    try {
      var stray = document.getElementById('__cb_sortie_advice_hud');
      if (stray && stray.parentNode) stray.parentNode.removeChild(stray);
    } catch (_eStray) {}
    return;
  }

  // 若同版本已注入，直接热更新 payload
  if (window.__cb_plan_filter_ver === ENGINE_VER && typeof window.__cb_update_plan_filter === 'function') {
    window.__cb_update_plan_filter(INIT_PAYLOAD);
    return;
  }
  // 若旧版本已注入，先清理
  if (typeof window.__cb_dispose_plan_filter === 'function') {
    try { window.__cb_dispose_plan_filter(); } catch (_eOld) {}
  }

  var state = {
    enabled: Boolean(INIT_PAYLOAD.enabled),
    equipMode: INIT_PAYLOAD.equipMode === 'ship' ? 'ship' : 'slot',
    plan: INIT_PAYLOAD.plan || null,
    sortieAdvice: INIT_PAYLOAD.sortieAdvice || null,
    disposed: false,
    blockClickUntil: 0,
    pollTimer: null,
    ctx: {
      root: null,
      TaskChoiceShip: null,
      ShipChoiceView: null,
      RemodelSlotTasks: [],
      SlotItemLists: [],
    },
    activeShipChoice: null,   // { task, view }
    activeEquipChoice: null,  // { task, list }
    pixiStage: null,          // 通过 PIXI Renderer.render 自动捕获的根舞台（无汉化插件时独立探测用）
    shipUi: null,             // DOM overlay state for 编成选船
    equipUi: null,            // DOM overlay state for 改装选装备
    sortieUi: null,           // DOM overlay state for 出击阵型/选路提示
    lastUiStateRev: 0,
  };

  window.__cb_plan_filter_ver = ENGINE_VER;
  window.__cb_plan_filter_state = state;

  function armClickGuard(ms) {
    var dur = typeof ms === 'number' && ms > 0 ? ms : 340;
    var until = Date.now() + dur;
    if (until > state.blockClickUntil) state.blockClickUntil = until;
    try {
      var kst = window.__kanchs_game_enhance_state;
      if (kst && (typeof kst.blockShipClickUntil !== 'number' || until > kst.blockShipClickUntil)) {
        kst.blockShipClickUntil = until;
      }
    } catch (_eK) {}
  }

  function isClickGuarded() {
    return Date.now() < state.blockClickUntil;
  }

  function wrapGuardMethod(obj, prop) {
    if (!obj || typeof obj[prop] !== 'function' || obj[prop].__cb_guard) return;
    var orig = obj[prop];
    var wrapped = function() {
      if (isClickGuarded()) return undefined;
      return orig.apply(this, arguments);
    };
    wrapped.__cb_guard = true;
    wrapped.__cb_orig = orig;
    obj[prop] = wrapped;
  }

  // ============ 1. 类解析（复用 kanchs 上下文 + Webpack Cache + PIXI Stage 兜底） ============

  function isRemodelSlotTaskLike(cls) {
    return Boolean(
      cls && typeof cls === 'function' && cls.prototype &&
      typeof cls.prototype._genFilterAndSortSlotItems === 'function' &&
      typeof cls.prototype._getSource === 'function'
    );
  }

  function addRemodelTask(cls) {
    if (!isRemodelSlotTaskLike(cls)) return;
    if (state.ctx.RemodelSlotTasks.indexOf(cls) === -1) {
      state.ctx.RemodelSlotTasks.push(cls);
    }
  }

  function isSlotItemListLike(cls) {
    return Boolean(
      cls && typeof cls === 'function' && cls.prototype &&
      typeof cls.prototype.initialize === 'function' &&
      typeof cls.prototype.update === 'function' &&
      typeof cls.prototype._updateLayout === 'function' &&
      typeof cls.prototype.changePage === 'function' &&
      typeof cls.prototype.dispose === 'function'
    );
  }

  function addSlotItemList(cls) {
    if (!isSlotItemListLike(cls)) return;
    if (state.ctx.SlotItemLists.indexOf(cls) === -1) {
      state.ctx.SlotItemLists.push(cls);
    }
  }

  function isShipChoiceViewNode(node) {
    return Boolean(
      node && typeof node === 'object' &&
      typeof node.getFilterStatus === 'function' &&
      typeof node.onClickSelectAll === 'function'
    );
  }

  function isSlotItemListNode(node) {
    return Boolean(
      node && typeof node === 'object' &&
      node._slotItemFilterView &&
      node._changeListSwitch &&
      typeof node._updateLayout === 'function' &&
      typeof node.update === 'function'
    );
  }

  function isTaskChoiceShipLike(cls) {
    return Boolean(
      cls && typeof cls === 'function' && cls.prototype &&
      typeof cls.prototype._filter === 'function' &&
      typeof cls.prototype.start === 'function' &&
      (
        typeof cls.prototype.activateWheel === 'function' ||
        typeof cls.prototype._calcPageCount === 'function' ||
        typeof cls.prototype._onChangePage === 'function'
      )
    );
  }

  function handleDiscoveredShipChoice(task, view, fromAddChild) {
    if (!view || view._destroyed) return;
    if (view.constructor && !state.ctx.ShipChoiceView) state.ctx.ShipChoiceView = view.constructor;
    var wasHooked = Boolean(
      state.ctx.TaskChoiceShip &&
      state.ctx.TaskChoiceShip.prototype &&
      state.ctx.TaskChoiceShip.prototype._filter &&
      state.ctx.TaskChoiceShip.prototype._filter.__cb_ver === ENGINE_VER
    );
    if (task && task.constructor && isTaskChoiceShipLike(task.constructor)) {
      if (!state.ctx.TaskChoiceShip) state.ctx.TaskChoiceShip = task.constructor;
      installShipHooks();
    }
    state.activeShipChoice = { task: task || view.__kanchs_task || null, view: view };
    if (task) wrapGuardMethod(task, '_onClickBackground');
    wrapGuardMethod(view, 'onClickItem');
    wrapGuardMethod(view, 'onClickShip');
    mountShipUi(state.activeShipChoice.task, view);
    // 独立模式下首次打开选船抽屉时，TaskChoiceShip.start() 尚未被 Hook，需在首帧补触发一次重筛
    if (fromAddChild && !wasHooked && state.enabled && hasValidPlan() && typeof setTimeout === 'function') {
      setTimeout(function() {
        if (!state.disposed && state.enabled && state.activeShipChoice && state.activeShipChoice.view === view && !view._destroyed) {
          triggerShipRefilter();
        }
      }, 30);
    }
  }

  function handleDiscoveredEquipChoice(task, list, fromAddChild) {
    if (!list || list._destroyed) return;
    if (list.constructor) addSlotItemList(list.constructor);
    var wasHooked = Boolean(
      task && task.constructor && task.constructor.prototype &&
      task.constructor.prototype._genFilterAndSortSlotItems &&
      task.constructor.prototype._genFilterAndSortSlotItems.__cb_ver === ENGINE_VER
    );
    if (task && task.constructor && isRemodelSlotTaskLike(task.constructor)) {
      addRemodelTask(task.constructor);
      installEquipHooks();
    }
    if (task) {
      state.activeEquipChoice = { task: task, list: list };
      wrapGuardMethod(task._back_area, 'onClick');
      wrapEquipChangeButton(task);
      mountEquipUi(task, list);
      if (fromAddChild && !wasHooked && state.enabled && hasValidPlan() && typeof setTimeout === 'function') {
        setTimeout(function() {
          if (!state.disposed && state.enabled && state.activeEquipChoice && state.activeEquipChoice.list === list && !list._destroyed) {
            triggerEquipRefilter();
          }
        }, 30);
      }
    }
  }

  function findAncestorShipTask(container) {
    var p = container;
    for (var d = 0; p && d < 6; d++, p = p.parent) {
      if (p.taskChangeShip && p.taskChangeShip.taskChoiceShip) return p.taskChangeShip.taskChoiceShip;
    }
    return null;
  }

  function findAncestorEquipTask(container) {
    var p = container;
    for (var d = 0; p && d < 6; d++, p = p.parent) {
      if (p._taskChoiceSlotItem) return p._taskChoiceSlotItem;
    }
    return null;
  }

  function installStandalonePixiHooks() {
    var PIXI = window.PIXI;
    if (!PIXI) return;

    // 1) 非侵入捕获根舞台（供插件晚加载/热重载时扫描已打开的编成/改装抽屉）
    var renderers = [PIXI.WebGLRenderer, PIXI.CanvasRenderer, PIXI.Renderer];
    for (var ri = 0; ri < renderers.length; ri++) {
      var R = renderers[ri];
      if (!R || !R.prototype || typeof R.prototype.render !== 'function') continue;
      if (R.prototype.render.__cb_ver === ENGINE_VER) continue;
      var origRender = unwrapCbMethod(R.prototype.render);
      var wrappedRender = (function(origFn) {
        var fn = function(displayObject) {
          if (!state.disposed && !state.pixiStage && displayObject && Array.isArray(displayObject.children)) {
            state.pixiStage = displayObject;
          }
          return origFn.apply(this, arguments);
        };
        fn.__cb_wrapped = true;
        fn.__cb_ver = ENGINE_VER;
        fn.__cb_orig = origFn;
        return fn;
      })(origRender);
      R.prototype.render = wrappedRender;
    }

    // 2) 监听 PIXI.Container.prototype.addChild：无需汉化插件/无需改 main.js，
    //    玩家打开编成选船或改装选装备瞬间自动定位 TaskChoiceShip / TaskChoiceSlotItem 并挂载筛选
    if (PIXI.Container && PIXI.Container.prototype && typeof PIXI.Container.prototype.addChild === 'function') {
      if (PIXI.Container.prototype.addChild.__cb_ver !== ENGINE_VER) {
        var origAddChild = unwrapCbMethod(PIXI.Container.prototype.addChild);
        var wrappedAddChild = function() {
          var res = origAddChild.apply(this, arguments);
          if (state.disposed) return res;
          for (var i = 0; i < arguments.length; i++) {
            var c = arguments[i];
            if (!c || typeof c !== 'object') continue;
            if (typeof c.getFilterStatus === 'function' && typeof c.onClickSelectAll === 'function') {
              try {
                var shipTask = findAncestorShipTask(this) || c.__kanchs_task || null;
                handleDiscoveredShipChoice(shipTask, c, true);
              } catch (_eShipAdd) {}
            } else {
              var ancEqTask = findAncestorEquipTask(this);
              if (
                (c._slotItemFilterView && c._changeListSwitch && typeof c._updateLayout === 'function') ||
                (ancEqTask && ancEqTask._slotitemlist === c)
              ) {
                try {
                  var eqTask = ancEqTask || (c.__kanchs_remodel_ctx && c.__kanchs_remodel_ctx.task) || null;
                  handleDiscoveredEquipChoice(eqTask, c, true);
                } catch (_eEqAdd) {}
              }
            }
          }
          return res;
        };
        wrappedAddChild.__cb_wrapped = true;
        wrappedAddChild.__cb_ver = ENGINE_VER;
        wrappedAddChild.__cb_orig = origAddChild;
        PIXI.Container.prototype.addChild = wrappedAddChild;
      }
    }
  }

  function scanPixiStageStandalone() {
    var stage = state.pixiStage || window.__kanchs_pixi_stage || null;
    if (!stage || !Array.isArray(stage.children)) return;
    var stack = [{ node: stage, parent: null, depth: 0 }];
    var visited = 0;
    while (stack.length > 0 && visited < 600) {
      var cur = stack.pop();
      var node = cur.node;
      var parent = cur.parent;
      if (!node || typeof node !== 'object' || node._destroyed) continue;
      visited++;

      if (node.taskChangeShip && node.taskChangeShip.taskChoiceShip) {
        var tcs = node.taskChangeShip.taskChoiceShip;
        if (tcs.constructor && isTaskChoiceShipLike(tcs.constructor) && !state.ctx.TaskChoiceShip) {
          state.ctx.TaskChoiceShip = tcs.constructor;
        }
        if (tcs.shipChoiceView && !tcs.shipChoiceView._destroyed) {
          if (!state.activeShipChoice || !state.activeShipChoice.view || state.activeShipChoice.view._destroyed || !state.activeShipChoice.task) {
            handleDiscoveredShipChoice(tcs, tcs.shipChoiceView, false);
          }
        }
      } else if (isShipChoiceViewNode(node)) {
        var pTask = findAncestorShipTask(parent) || node.__kanchs_task || null;
        if (!state.activeShipChoice || !state.activeShipChoice.view || state.activeShipChoice.view._destroyed) {
          handleDiscoveredShipChoice(pTask, node, false);
        }
      }

      if (node._taskChoiceSlotItem && node._taskChoiceSlotItem._slotitemlist && !node._taskChoiceSlotItem._slotitemlist._destroyed) {
        var tcsi = node._taskChoiceSlotItem;
        if (!state.activeEquipChoice || !state.activeEquipChoice.list || state.activeEquipChoice.list._destroyed) {
          handleDiscoveredEquipChoice(tcsi, tcsi._slotitemlist, false);
        }
      } else if (isSlotItemListNode(node)) {
        var eTask = findAncestorEquipTask(parent) || (node.__kanchs_remodel_ctx && node.__kanchs_remodel_ctx.task) || null;
        if (eTask && (!state.activeEquipChoice || !state.activeEquipChoice.list || state.activeEquipChoice.list._destroyed)) {
          handleDiscoveredEquipChoice(eTask, node, false);
        }
      }

      if (cur.depth < 12 && Array.isArray(node.children) && node.children.length > 0) {
        for (var i = 0; i < node.children.length; i++) {
          stack.push({ node: node.children[i], parent: node, depth: cur.depth + 1 });
        }
      }
    }
  }

  function resolveContexts() {
    var ctx = state.ctx;
    // 0) 始终安装独立 PIXI 监听（不依赖任何第三方插件）
    installStandalonePixiHooks();

    // 1) 若存在 poi-plugin-kancolle-chs，优先复用其已解析好的 ctx（零开销）
    var kst = window.__kanchs_game_enhance_state;
    if (kst && kst.ctx) {
      var kc = kst.ctx;
      if (!ctx.root && kc.root) ctx.root = kc.root;
      if (!ctx.TaskChoiceShip && kc.TaskChoiceShip) ctx.TaskChoiceShip = kc.TaskChoiceShip;
      if (!ctx.ShipChoiceView && kc.ShipChoiceView) ctx.ShipChoiceView = kc.ShipChoiceView;
      if (Array.isArray(kc.RemodelSlotTasks)) {
        for (var i = 0; i < kc.RemodelSlotTasks.length; i++) addRemodelTask(kc.RemodelSlotTasks[i]);
      }
      if (Array.isArray(kc.SlotItemLists)) {
        for (var j = 0; j < kc.SlotItemLists.length; j++) addSlotItemList(kc.SlotItemLists[j]);
      }
    }
    if (kst && kst.activeChoicePair && kst.activeChoicePair.view && !kst.activeChoicePair.view._destroyed) {
      if (!state.activeShipChoice || !state.activeShipChoice.view || state.activeShipChoice.view._destroyed) {
        state.activeShipChoice = { task: kst.activeChoicePair.task || kst.activeChoicePair.view.__kanchs_task || null, view: kst.activeChoicePair.view };
      }
    }
    if (kst && kst.activeEquipChoice && kst.activeEquipChoice.list && !kst.activeEquipChoice.list._destroyed) {
      if (!state.activeEquipChoice || !state.activeEquipChoice.list || state.activeEquipChoice.list._destroyed) {
        state.activeEquipChoice = { task: kst.activeEquipChoice.task, list: kst.activeEquipChoice.list };
      }
    }

    // 2) 若存在 __kanchs_wp，扫描 Webpack Cache 补齐
    var wp = window.__kanchs_wp;
    if (wp && wp.cache && (!ctx.root || !ctx.TaskChoiceShip || !ctx.ShipChoiceView || ctx.RemodelSlotTasks.length === 0)) {
      var cache = wp.cache;
      var keys = Object.keys(cache);
      for (var k = 0; k < keys.length; k++) {
        var mod = cache[keys[k]];
        if (!mod || !mod.exports) continue;
        var exp = mod.exports;
        if (typeof exp !== 'object' && typeof exp !== 'function') continue;

        if (!ctx.root && exp.default && exp.default.model && exp.default.model.ship && exp.default.model.slot && exp.default.view) {
          ctx.root = exp.default;
        }
        if (!ctx.TaskChoiceShip) {
          var tc = exp.TaskChoiceShip || exp.default;
          if (isTaskChoiceShipLike(tc)) {
            ctx.TaskChoiceShip = tc;
          }
        }
        if (!ctx.ShipChoiceView) {
          var vc = exp.ShipChoiceView || exp.default;
          if (vc && vc.prototype && typeof vc.prototype.getFilterStatus === 'function' && typeof vc.prototype.onClickSelectAll === 'function') {
            ctx.ShipChoiceView = vc;
          }
        }
        var rt = exp.TaskChangeSlotItem || exp.TaskChoiceSlotItem || exp.default;
        if (isRemodelSlotTaskLike(rt)) {
          addRemodelTask(rt);
        } else if (typeof exp === 'object') {
          var ek = Object.keys(exp);
          for (var ei = 0; ei < ek.length; ei++) {
            if (isRemodelSlotTaskLike(exp[ek[ei]])) {
              addRemodelTask(exp[ek[ei]]);
              break;
            }
          }
        }
        var sl = exp.SlotItemList || exp.default;
        if (isSlotItemListLike(sl)) addSlotItemList(sl);
      }
    }

    // 3) 无汉化插件 / 热重载后：扫描 PIXI 舞台补齐当前已打开的选船/选装备界面
    if (!ctx.TaskChoiceShip || ctx.RemodelSlotTasks.length === 0 || !state.activeShipChoice || !state.activeEquipChoice) {
      scanPixiStageStandalone();
    }
  }

  // ============ 2. 方案匹配逻辑 ============

  function getShipMemId(ship) {
    if (!ship) return 0;
    return Number(ship.memID || ship.memId || (ship._o && ship._o.api_id) || 0);
  }

  function getShipMstId(ship) {
    if (!ship) return 0;
    return Number(ship.mstID || ship.mstId || (ship._o && ship._o.api_ship_id) || 0);
  }

  function getSlotMemId(slot) {
    if (!slot) return 0;
    return Number(slot.memID || slot.memId || (slot._o && slot._o.api_id) || 0);
  }

  function getSlotMstId(slot) {
    if (!slot) return 0;
    return Number(slot.mstID || slot.mstId || slot.api_slotitem_id || (slot._o && slot._o.api_slotitem_id) || 0);
  }

  function getSlotLevel(slot) {
    if (!slot) return 0;
    return Number(slot.level != null ? slot.level : (slot._o && slot._o.api_level) || 0);
  }

  function getSlotAlv(slot) {
    if (!slot) return 0;
    return Number(slot.skillLevel != null ? slot.skillLevel : (slot._o && slot._o.api_alv) || 0);
  }

  function hasValidPlan() {
    return Boolean(state.plan && Array.isArray(state.plan.ships) && state.plan.ships.length > 0);
  }

  function findPlanShip(memShipId, mstShipId) {
    if (!hasValidPlan()) return null;
    var ships = state.plan.ships;
    var mem = Number(memShipId) || 0;
    var mst = Number(mstShipId) || 0;
    if (mem > 0) {
      for (var i = 0; i < ships.length; i++) {
        if (Number(ships[i].rosterId) === mem) return { ship: ships[i], index: i };
      }
    }
    if (mst > 0) {
      for (var j = 0; j < ships.length; j++) {
        if (!ships[j].rosterId && Number(ships[j].masterId) === mst) return { ship: ships[j], index: j };
      }
    }
    return null;
  }

  function getLiveShipEquippedSlot(memShipId, slotIndex) {
    try {
      var root = state.ctx.root;
      if (!root || !root.model || !root.model.ship || typeof root.model.ship.get !== 'function') return null;
      var ship = root.model.ship.get(Number(memShipId));
      if (!ship) return null;
      if (slotIndex === -1) {
        return typeof ship.getSlotitemEx === 'function' ? ship.getSlotitemEx() : null;
      }
      var list = typeof ship.getSlotitems === 'function' ? ship.getSlotitems() : null;
      return Array.isArray(list) ? (list[slotIndex] || null) : null;
    } catch (_e) {
      return null;
    }
  }

  function slotMatchesTarget(slot, target, ignoreEnhance) {
    if (!slot || !target) return false;
    var tMem = Number(target.memId || 0);
    if (tMem > 0) {
      if (getSlotMemId(slot) !== tMem) return false;
    } else {
      var tMst = Number(target.masterId || 0);
      if (!(tMst > 0) || getSlotMstId(slot) !== tMst) return false;
    }
    if (ignoreEnhance) return true;
    var lv = getSlotLevel(slot);
    var alv = getSlotAlv(slot);
    if (target.lv != null && Number(target.lv) > 0 && lv !== Number(target.lv)) return false;
    if (target.minLv != null && Number(target.minLv) > 0 && lv < Number(target.minLv)) return false;
    if (target.alv != null && Number(target.alv) > 0 && alv !== Number(target.alv)) return false;
    if (target.minAlv != null && Number(target.minAlv) > 0 && alv < Number(target.minAlv)) return false;
    return true;
  }

  function hasLiveRootShipModel() {
    var root = state.ctx.root;
    return Boolean(root && root.model && root.model.ship && typeof root.model.ship.get === 'function');
  }

  function getCurrentRemodelCtx(task) {
    if (task && task.__cb_remodel_ctx && task.__cb_remodel_ctx.memShipId > 0) return task.__cb_remodel_ctx;
    if (task && typeof task._mem_ship_id === 'number' && task._mem_ship_id > 0 && typeof task._slot_index === 'number') {
      return { memShipId: Number(task._mem_ship_id), slotIndex: Number(task._slot_index) };
    }
    if (task && task._slotitemlist && task._slotitemlist.__kanchs_remodel_ctx) {
      var kc = task._slotitemlist.__kanchs_remodel_ctx;
      return { memShipId: Number(kc.memShipId || 0), slotIndex: Number(kc.slotIndex) };
    }
    return null;
  }

  function getProtectedPlanEquipSet(excludeShipMemId, task) {
    // 找出已装在其他方案舰对应目标槽位上的装备 memID，用于在「其他舰装备」里排到后面，防止误拆队友装备
    var map = Object.create(null);
    if (!hasValidPlan()) return map;
    var ships = state.plan.ships;
    var hasRoot = hasLiveRootShipModel();
    if (hasRoot) {
      for (var i = 0; i < ships.length; i++) {
        var ps = ships[i];
        var sid = Number(ps.rosterId || 0);
        if (!sid || sid === Number(excludeShipMemId || 0)) continue;
        var slots = Array.isArray(ps.slots) ? ps.slots : [];
        for (var k = 0; k < slots.length; k++) {
          if (!slots[k]) continue;
          var cur = getLiveShipEquippedSlot(sid, k);
          if (cur && slotMatchesTarget(cur, slots[k])) {
            var mid = getSlotMemId(cur);
            if (mid > 0) map[mid] = 1;
          }
        }
        if (ps.exSlot) {
          var curEx = getLiveShipEquippedSlot(sid, -1);
          if (curEx && slotMatchesTarget(curEx, ps.exSlot)) {
            var exMid = getSlotMemId(curEx);
            if (exMid > 0) map[exMid] = 1;
          }
        }
      }
      return map;
    }

    // 独立兜底（无 __kanchs_wp / root）：利用 TaskChoiceSlotItem._setList.equipped_ship + 方案舰 rosterId 列表保护队友装备
    var eqShipMap = task && task._setList && task._setList.equipped_ship ? task._setList.equipped_ship : null;
    if (!eqShipMap) return map;
    var teammateIds = Object.create(null);
    for (var ti = 0; ti < ships.length; ti++) {
      var tSid = Number(ships[ti].rosterId || 0);
      if (tSid > 0 && tSid !== Number(excludeShipMemId || 0)) teammateIds[tSid] = 1;
    }
    var eqKeys = Object.keys(eqShipMap);
    for (var ei = 0; ei < eqKeys.length; ei++) {
      var holderId = Number(eqShipMap[eqKeys[ei]] || 0);
      if (holderId > 0 && teammateIds[holderId]) {
        map[Number(eqKeys[ei])] = 1;
      }
    }
    return map;
  }

  function isSlotTargetAlreadyEquipped(memShipId, slotIndex, slotTarget) {
    if (!slotTarget) return false;
    if (hasLiveRootShipModel()) {
      var curItem = getLiveShipEquippedSlot(memShipId, slotIndex);
      return Boolean(curItem && slotMatchesTarget(curItem, slotTarget));
    }
    // 独立兜底：使用 POI Redux store 实时解析的 slotTarget.status
    return slotTarget.status === 'equipped';
  }

  function evaluateEquipContext(task) {
    var ctx = getCurrentRemodelCtx(task);
    if (!ctx || !(ctx.memShipId > 0)) return { inPlan: false, reason: 'no_ctx' };
    var found = findPlanShip(ctx.memShipId, 0);
    if (!found) return { inPlan: false, reason: 'ship_not_in_plan', memShipId: ctx.memShipId, slotIndex: ctx.slotIndex };

    var ps = found.ship;
    var slotIndex = ctx.slotIndex;
    var isEx = slotIndex === -1;
    var mode = state.equipMode;
    var slotTarget = isEx ? (ps.exSlot || null) : ((Array.isArray(ps.slots) && ps.slots[slotIndex]) ? ps.slots[slotIndex] : null);
    var slotAlreadyOk = isSlotTargetAlreadyEquipped(ctx.memShipId, slotIndex, slotTarget);

    var targets = [];
    var hasTargetInScope = false;
    if (mode === 'slot') {
      if (slotTarget) {
        hasTargetInScope = true;
        if (!slotAlreadyOk) targets.push(slotTarget);
      }
    } else {
      // 'ship' 模式：收集本舰尚未装好的目标装备（若在补强增设仅含 exSlot，主槽含全部主槽目标）
      if (isEx) {
        if (ps.exSlot) {
          hasTargetInScope = true;
          if (!isSlotTargetAlreadyEquipped(ctx.memShipId, -1, ps.exSlot)) targets.push(ps.exSlot);
        }
      } else {
        var pSlots = Array.isArray(ps.slots) ? ps.slots : [];
        for (var k = 0; k < pSlots.length; k++) {
          var t = pSlots[k];
          if (!t) continue;
          hasTargetInScope = true;
          if (!isSlotTargetAlreadyEquipped(ctx.memShipId, k, t)) targets.push(t);
        }
      }
    }
    var allEquipped = Boolean(hasTargetInScope && targets.length === 0);

    var listMode = (task && typeof task.__cb_last_list_mode === 'number')
      ? task.__cb_last_list_mode
      : ((task && task._memory && typeof task._memory.mode === 'number') ? task._memory.mode : 0);
    return {
      inPlan: true,
      planShip: ps,
      planIndex: found.index,
      memShipId: ctx.memShipId,
      slotIndex: slotIndex,
      isEx: isEx,
      slotTarget: slotTarget,
      slotAlreadyOk: slotAlreadyOk,
      hasTargetInScope: hasTargetInScope,
      allEquipped: allEquipped,
      targets: targets,
      listMode: listMode, // 0 = 仓库中的装备, 1 = 其他舰装备
    };
  }

  function scoreMatchedSlot(entry, isFromOther, targets, protectedMap) {
    var slot = entry && entry.item ? entry.item : entry;
    var isOtherShip = Boolean(isFromOther || (entry && entry.attached));
    var isExped = Boolean(entry && entry.isExpedition);
    var score = 0;
    var memId = getSlotMemId(slot);
    var lv = getSlotLevel(slot);
    var alv = getSlotAlv(slot);
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i];
      if (!slotMatchesTarget(slot, t, true)) continue;
      var s = 1000;
      if (slotMatchesTarget(slot, t, false)) s += 100000;
      if (t.memId && memId === Number(t.memId)) s += 5000;
      if (t.minLv != null && lv >= Number(t.minLv)) s += 200;
      if (t.minAlv != null && alv >= Number(t.minAlv)) s += 200;
      if (t.lv != null && lv === Number(t.lv)) s += 120;
      if (t.alv != null && alv === Number(t.alv)) s += 120;
      s += lv * 10 + alv * 8;
      if (s > score) score = s;
    }
    // 优先级分层（互不重叠）：
    // 1. 仓库空闲件 (+30000) -> 永远排在最前面
    // 2. 非方案舰可用件 (+0) -> 仓库无空闲时直接排第一，有空闲时跟在仓库后面
    // 3. 方案内同队队友件 (-10000) -> 排后面，防止误拆同队装备
    // 4. 远征中不可拆卸件 (-25000) -> 排最末
    if (!isOtherShip) score += 30000;
    else if (protectedMap && protectedMap[memId]) score -= 10000;
    if (isExped) score -= 25000;
    return score;
  }

  function wrapEquipChangeButton(task) {
    if (!task || !task._change_confirm || typeof task._change_confirm.onClick !== 'function') return;
    if (task._change_confirm.onClick.__cb_change_ver === ENGINE_VER) return;
    var origFn = task._change_confirm.onClick;
    var guard = 0;
    while (origFn && origFn.__cb_change_wrapped && typeof origFn.__cb_orig === 'function' && guard < 8) {
      origFn = origFn.__cb_orig;
      guard++;
    }
    var wrapped = function() {
      var mem = task._memory;
      var hasMemMode = Boolean(mem && typeof mem === 'object' && typeof mem.mode === 'number');
      var prevMode = hasMemMode ? mem.mode : null;
      if (hasMemMode && Number(task._mem_slot_id) > 0) {
        var key = String(task._mem_slot_id);
        var isOnOtherShip = Boolean(
          (task._setList && task._setList.equipped_ship && task._setList.equipped_ship[key]) ||
          (task._setList_all && task._setList_all.equipped_ship && task._setList_all.equipped_ship[key])
        );
        mem.mode = isOnOtherShip ? 1 : 0;
      }
      try {
        return origFn.apply(this, arguments);
      } finally {
        if (hasMemMode && prevMode !== null) {
          mem.mode = prevMode;
        }
      }
    };
    wrapped.__cb_change_wrapped = true;
    wrapped.__cb_change_ver = ENGINE_VER;
    wrapped.__cb_orig = origFn;
    task._change_confirm.onClick = wrapped;
    task._onClickChangeButton = wrapped;
  }

  // ============ 3. 实时触发游戏列表重筛 ============

  function triggerShipRefilter() {
    var pair = state.activeShipChoice;
    if (!pair || !pair.view || pair.view._destroyed) return;
    var view = pair.view;
    var task = pair.task || view.__kanchs_task || null;
    try {
      if (typeof view.onClickFilter === 'function') {
        view.onClickFilter();
      } else if (task && typeof task._onFilter === 'function' && typeof view.getOnFilter === 'function') {
        var evStatus = typeof view.getEventFilterStatus === 'function' ? view.getEventFilterStatus() : 0;
        task._onFilter(view.getOnFilter(), evStatus);
      }
      // 钳制页码防止越界空白
      if (task && Array.isArray(task.ships) && typeof task._calcPageCount === 'function') {
        var pc = Math.max(1, task._calcPageCount(task.ships.length));
        if (typeof task._pageIndex === 'number' && task._pageIndex >= pc) {
          if (typeof task._onChangePage === 'function') task._onChangePage(0);
          else task._pageIndex = 0;
        }
      }
    } catch (_eRf) {}
  }

  function triggerEquipRefilter() {
    var eq = state.activeEquipChoice;
    if (!eq || !eq.task || !eq.list || eq.list._destroyed) return;
    var task = eq.task;
    if (typeof task._genFilterAndSortSlotItems !== 'function' || typeof task._slotitemlist.update !== 'function') return;
    try {
      var mem = task._memory;
      if (mem && typeof mem === 'object') {
        mem.slotItemPage = 0;
        var items = task._genFilterAndSortSlotItems(mem.mode, mem.filter, mem.filter_detail);
        task._sourceSlotItems = items;
        task._slotitemlist.update(items, mem);
      } else {
        var fb = task._genFilterAndSortSlotItems();
        task._sourceSlotItems = fb;
        task._slotitemlist.update(fb, mem);
      }
    } catch (_eEq) {}
  }

  // ============ 4. 浮动游戏内按钮 UI（纯 DOM，不碰 PIXI 树，零重叠） ============

  function unwrapCbMethod(fn) {
    var cur = fn;
    var guard = 0;
    while (cur && cur.__cb_wrapped && typeof cur.__cb_orig === 'function' && guard < 8) {
      cur = cur.__cb_orig;
      guard++;
    }
    return cur;
  }

  function ensureStyles() {
    var st = document.getElementById('__cb_plan_filter_style');
    if (st && st.__cb_ver === ENGINE_VER) return;
    if (!st) {
      st = document.createElement('style');
      st.id = '__cb_plan_filter_style';
      document.head.appendChild(st);
    }
    st.__cb_ver = ENGINE_VER;
    if (typeof st.setAttribute === 'function') st.setAttribute('data-ver', ENGINE_VER);
    st.textContent = [
      '.cb-plan-panel{position:fixed !important;z-index:99997 !important;box-sizing:border-box !important;',
        'display:flex !important;flex-direction:column !important;gap:5px !important;',
        'height:auto !important;min-height:0 !important;max-height:none !important;margin:0 !important;padding:6px 7px !important;',
        'overflow:visible !important;border-radius:5px !important;',
        'background:rgba(15,23,42,0.92) !important;backdrop-filter:blur(3px) !important;',
        'border:1.5px solid rgba(205,174,56,0.78) !important;box-shadow:0 3px 10px rgba(0,0,0,0.48) !important;',
        'color:#f1f5f9 !important;font-family:"Microsoft YaHei",sans-serif !important;user-select:none !important;',
        'text-align:left !important;line-height:1.3 !important;}',
      '.cb-plan-panel.cb-on{border-color:#22d3ee !important;box-shadow:0 0 0 1px rgba(34,211,238,0.35),0 3px 10px rgba(0,0,0,0.5) !important;}',
      '.cb-plan-panel .cb-plan-row{position:relative !important;top:auto !important;left:auto !important;right:auto !important;bottom:auto !important;',
        'width:100% !important;height:auto !important;margin:0 !important;padding:0 !important;box-sizing:border-box !important;',
        'display:flex !important;align-items:center !important;justify-content:space-between !important;gap:5px !important;}',
      '.cb-plan-panel .cb-plan-btn{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;',
        'cursor:pointer !important;border:1px solid #475569 !important;border-radius:4px !important;padding:2px 7px !important;',
        'background:#1e293b !important;color:#e2e8f0 !important;font-weight:bold !important;line-height:1.3 !important;',
        'white-space:nowrap !important;flex:0 0 auto !important;box-sizing:border-box !important;}',
      '.cb-plan-panel .cb-plan-btn:hover{border-color:#94a3b8 !important;background:#334155 !important;}',
      '.cb-plan-panel .cb-plan-btn.cb-active{border-color:#22d3ee !important;background:#0e7490 !important;color:#ffffff !important;}',
      '.cb-plan-panel .cb-plan-subbtn{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;',
        'cursor:pointer !important;border:1px solid #475569 !important;border-radius:4px !important;padding:2px 6px !important;',
        'background:#1e293b !important;color:#cbd5e1 !important;line-height:1.3 !important;',
        'white-space:nowrap !important;flex:0 0 auto !important;box-sizing:border-box !important;}',
      '.cb-plan-panel .cb-plan-subbtn:hover{border-color:#94a3b8 !important;color:#fff !important;}',
      '.cb-plan-panel .cb-plan-title{position:relative !important;top:auto !important;left:auto !important;right:auto !important;bottom:auto !important;',
        'width:100% !important;height:auto !important;margin:0 !important;padding:0 !important;box-sizing:border-box !important;',
        'display:block !important;white-space:normal !important;word-break:break-word !important;line-height:1.3 !important;',
        'color:#fde68a !important;font-weight:bold !important;}',
      '.cb-plan-panel .cb-plan-prog{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:inline-block !important;white-space:nowrap !important;font-size:0.9em !important;color:#94a3b8 !important;flex:0 0 auto !important;}',
      '.cb-plan-panel .cb-plan-prog.cb-ok{color:#4ade80 !important;font-weight:bold !important;}',
      '.cb-plan-panel .cb-plan-hint{position:relative !important;top:auto !important;left:auto !important;right:auto !important;bottom:auto !important;',
        'width:100% !important;height:auto !important;margin:0 !important;padding:0 !important;box-sizing:border-box !important;',
        'display:block !important;line-height:1.35 !important;color:#cbd5e1 !important;word-break:break-word !important;}',
      '.cb-plan-panel .cb-plan-hint:empty{display:none !important;}',
      '.cb-plan-panel .cb-plan-hint.cb-ok{color:#4ade80 !important;}',
      '.cb-plan-panel .cb-plan-hint.cb-warn{color:#fbbf24 !important;font-weight:bold !important;}',
      '.cb-plan-panel .cb-plan-hint.cb-info{color:#67e8f9 !important;}',
      '.cb-plan-panel .cb-plan-ships{position:relative !important;top:auto !important;left:auto !important;right:auto !important;bottom:auto !important;',
        'width:100% !important;height:auto !important;margin:0 !important;padding:0 !important;box-sizing:border-box !important;',
        'display:flex !important;flex-wrap:wrap !important;gap:3px !important;}',
      '.cb-plan-panel .cb-plan-ships:empty{display:none !important;}',
      '.cb-plan-panel .cb-plan-chip{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;',
        'display:inline-block !important;padding:1px 4px !important;border-radius:3px !important;font-size:0.88em !important;',
        'background:rgba(30,41,59,0.92) !important;border:1px solid #475569 !important;color:#e2e8f0 !important;line-height:1.25 !important;white-space:nowrap !important;}',
      '.cb-plan-panel .cb-plan-chip.cb-done{border-color:#22c55e !important;background:rgba(20,83,45,0.72) !important;color:#bbf7d0 !important;}',
      // 出击阵型 / 能动分歧提示浮窗（左下角，自动避让战术血量小窗）
      '.cb-sortie-hud{position:fixed !important;z-index:2147483644 !important;margin:0 !important;box-sizing:border-box !important;',
        'pointer-events:none !important;user-select:none !important;-webkit-user-select:none !important;',
        'font-family:"Microsoft YaHei","PingFang SC","Hiragino Sans GB",sans-serif !important;',
        'background:rgba(12,16,24,0.84) !important;backdrop-filter:blur(6px) !important;-webkit-backdrop-filter:blur(6px) !important;',
        'border:1px solid rgba(56,189,248,0.48) !important;border-radius:8px !important;padding:7px 11px !important;',
        'box-shadow:0 4px 16px rgba(0,0,0,0.42) !important;color:#f1f5f9 !important;',
        'display:flex !important;flex-direction:column !important;gap:4px !important;',
        'width:max-content !important;max-width:260px !important;height:auto !important;min-width:136px !important;}',
      '.cb-sortie-hud.cb-boss{border-color:rgba(248,113,113,0.62) !important;}',
      '.cb-sortie-hud.cb-route{border-color:rgba(251,191,36,0.62) !important;}',
      '.cb-sortie-hud .cb-sh-top{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:flex !important;align-items:center !important;gap:6px !important;font-size:11px !important;line-height:1.2 !important;color:#94a3b8 !important;white-space:nowrap !important;}',
      '.cb-sortie-hud .cb-sh-node{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;',
        'display:inline-block !important;padding:1px 5px !important;border-radius:4px !important;font-weight:700 !important;',
        'background:rgba(56,189,248,0.18) !important;color:#7dd3fc !important;border:1px solid rgba(56,189,248,0.35) !important;}',
      '.cb-sortie-hud.cb-boss .cb-sh-node{background:rgba(239,68,68,0.22) !important;color:#fca5a5 !important;border-color:rgba(248,113,113,0.45) !important;}',
      '.cb-sortie-hud.cb-route .cb-sh-node{background:rgba(245,158,11,0.22) !important;color:#fde68a !important;border-color:rgba(251,191,36,0.45) !important;}',
      '.cb-sortie-hud .cb-sh-main{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:flex !important;align-items:center !important;gap:7px !important;flex-wrap:wrap !important;line-height:1.25 !important;}',
      '.cb-sortie-hud .cb-sh-primary{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:inline-block !important;font-size:15px !important;font-weight:700 !important;letter-spacing:0.3px !important;color:#f8fafc !important;text-shadow:0 1px 2px rgba(0,0,0,0.8) !important;}',
      '.cb-sortie-hud.cb-route .cb-sh-primary{color:#fde68a !important;}',
      '.cb-sortie-hud .cb-sh-night{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;',
        'display:inline-block !important;padding:1px 6px !important;border-radius:4px !important;font-size:11px !important;font-weight:700 !important;white-space:nowrap !important;',
        'background:rgba(245,158,11,0.22) !important;border:1px solid rgba(251,191,36,0.5) !important;color:#fde68a !important;}',
      '.cb-sortie-hud .cb-sh-night:empty{display:none !important;}',
      '.cb-sortie-hud .cb-sh-night.cb-no-night{background:rgba(148,163,184,0.16) !important;border-color:rgba(148,163,184,0.35) !important;color:#cbd5e1 !important;font-weight:500 !important;}',
      '.cb-sortie-hud .cb-sh-note{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:block !important;font-size:11px !important;line-height:1.3 !important;color:#cbd5e1 !important;word-break:break-word !important;}',
      '.cb-sortie-hud .cb-sh-note:empty{display:none !important;}',
    ].join('');
  }

  function setImp(el, prop, val) {
    if (!el || !el.style) return;
    if (typeof el.style.setProperty === 'function') {
      el.style.setProperty(prop, val, 'important');
    } else {
      el.style[prop] = val;
    }
  }

  function getCssZoomFactor() {
    try {
      var cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle : null;
      var z = cs && document.documentElement ? (parseFloat(cs(document.documentElement).zoom) || 1) : 1;
      var bz = cs && document.body ? (parseFloat(cs(document.body).zoom) || 1) : 1;
      var total = z * bz;
      return (isFinite(total) && total > 0.1 && total < 10) ? total : 1;
    } catch (_eZ) {
      return 1;
    }
  }

  function getCanvasRect() {
    var canvas = findMainCanvasEl();
    var best = (canvas && typeof canvas.getBoundingClientRect === 'function')
      ? canvas.getBoundingClientRect()
      : null;
    if (!best || best.width <= 10 || best.height <= 10) {
      return { left: 0, top: 0, width: 1200, height: 720 };
    }
    var z = getCssZoomFactor();
    return {
      left: best.left / z,
      top: best.top / z,
      width: best.width / z,
      height: best.height / z,
    };
  }

  function isKanchsBarVisible(domId, kind) {
    try {
      var el = document.getElementById(domId);
      if (!el && window.__kanchs_game_enhance_state) {
        var kst = window.__kanchs_game_enhance_state;
        if (kind === 'ship' && kst.levelInlineState && kst.levelInlineState.searchEl) el = kst.levelInlineState.searchEl;
        if (kind === 'equip' && kst.equipSearchInlineState && kst.equipSearchInlineState.searchEl) el = kst.equipSearchInlineState.searchEl;
      }
      if (!el || !el.style) return false;
      return el.style.visibility !== 'hidden' && el.style.display !== 'none';
    } catch (_eKb) {
      return false;
    }
  }

  function isOverlayBlocking(node) {
    if (!node || node._destroyed || !node.visible || node.worldVisible === false || node.renderable === false) return true;
    var parent = node.parent;
    if (!parent || parent._destroyed || parent.visible === false || parent.worldVisible === false) return true;
    if (Array.isArray(parent.children)) {
      var idx = parent.children.indexOf(node);
      if (idx !== -1) {
        for (var i = idx + 1; i < parent.children.length; i++) {
          var sib = parent.children[i];
          if (!sib || sib._destroyed || !sib.visible || sib.renderable === false) continue;
          if (typeof sib.alpha === 'number' && sib.alpha <= 0.01) continue;
          if (sib.__kanchs_filter_ignored) continue;
          return true;
        }
      }
    }
    return false;
  }

  function bindGuardEvents(el) {
    ['pointerdown', 'mousedown', 'mouseup', 'click'].forEach(function(ev) {
      el.addEventListener(ev, function(e) {
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        armClickGuard(360);
      });
    });
  }

  function unmountShipUi() {
    var ui = state.shipUi;
    if (!ui) return;
    ui.disposed = true;
    state.shipUi = null;
    try { if (ui.rafId) cancelAnimationFrame(ui.rafId); } catch (_e0) {}
    try { if (ui.el && ui.el.parentNode) ui.el.parentNode.removeChild(ui.el); } catch (_e1) {}
  }

  function renderShipUiContent(ui) {
    if (!ui || ui.disposed) return;
    var valid = hasValidPlan();
    ui.el.className = 'cb-plan-panel' + (state.enabled && valid ? ' cb-on' : '');
    ui.toggleBtn.className = 'cb-plan-btn' + (state.enabled && valid ? ' cb-active' : '');
    ui.toggleBtn.textContent = !valid ? '无方案' : (state.enabled ? '关闭大脑: 开' : '关闭大脑: 关');
    ui.toggleBtn.disabled = !valid;
    ui.titleEl.textContent = valid ? (state.plan.title || state.plan.map || '推荐配队') : '等待推送方案';

    ui.shipsEl.innerHTML = '';
    var doneCnt = 0;
    if (valid) {
      var ships = state.plan.ships;
      for (var i = 0; i < ships.length; i++) {
        var s = ships[i];
        if (s.inTargetFleet) doneCnt++;
        var chip = document.createElement('span');
        chip.className = 'cb-plan-chip' + (s.inTargetFleet ? ' cb-done' : '');
        chip.textContent = (i + 1) + '.' + (s.name || ('#' + s.rosterId)) + (s.inTargetFleet ? '✓' : '');
        ui.shipsEl.appendChild(chip);
      }
      var allDone = ships.length > 0 && doneCnt === ships.length;
      ui.progEl.className = 'cb-plan-prog' + (allDone ? ' cb-ok' : '');
      ui.progEl.textContent = doneCnt + '/' + ships.length + (allDone ? ' 已就位✓' : ' 已入队');
    } else {
      ui.progEl.className = 'cb-plan-prog';
      ui.progEl.textContent = '';
    }
  }

  function mountShipUi(task, view) {
    if (!view || view._destroyed || !document.body) return;
    if (state.shipUi && !state.shipUi.disposed && state.shipUi.view === view) {
      renderShipUiContent(state.shipUi);
      return;
    }
    unmountShipUi();
    ensureStyles();

    var el = document.createElement('div');
    el.id = '__cb_ship_plan_panel';
    el.className = 'cb-plan-panel';
    el.style.visibility = 'hidden';

    var row = document.createElement('div');
    row.className = 'cb-plan-row';
    var toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'cb-plan-btn';
    var progEl = document.createElement('span');
    progEl.className = 'cb-plan-prog';
    row.appendChild(toggleBtn);
    row.appendChild(progEl);

    var titleEl = document.createElement('div');
    titleEl.className = 'cb-plan-title';

    var shipsEl = document.createElement('div');
    shipsEl.className = 'cb-plan-ships';

    el.appendChild(row);
    el.appendChild(titleEl);
    el.appendChild(shipsEl);
    bindGuardEvents(el);

    toggleBtn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      armClickGuard(360);
      if (!hasValidPlan()) return;
      state.enabled = !state.enabled;
      state.lastUiStateRev++;
      renderShipUiContent(ui);
      triggerShipRefilter();
    });

    var ui = {
      task: task,
      view: view,
      el: el,
      toggleBtn: toggleBtn,
      progEl: progEl,
      titleEl: titleEl,
      shipsEl: shipsEl,
      rafId: 0,
      lastSig: '',
      disposed: false,
    };

    function syncPos() {
      if (state.shipUi !== ui || ui.disposed) return;
      if (!hasValidPlan() || isOverlayBlocking(view)) {
        if (ui.lastSig !== 'hidden') {
          el.style.visibility = 'hidden';
          el.style.pointerEvents = 'none';
          ui.lastSig = 'hidden';
        }
        return;
      }
      var gpX = 140;
      var hasKanchsSearch = isKanchsBarVisible('__kanchs_ship_search_inline_bar', 'ship');
      var gpY = hasKanchsSearch ? 174 : 116;
      try {
        if (typeof view.getGlobalPosition === 'function') {
          var vgp = view.getGlobalPosition();
          if (vgp && typeof vgp.x === 'number' && typeof vgp.y === 'number') {
            gpX = vgp.x - 236;
            gpY = hasKanchsSearch ? (vgp.y + 34) : (vgp.y - 24);
          }
        }
      } catch (_eGp) {}
      if (gpX >= 1180 || gpX < 10) {
        if (ui.lastSig !== 'off') {
          el.style.visibility = 'hidden';
          el.style.pointerEvents = 'none';
          ui.lastSig = 'off';
        }
        return;
      }
      var rect = getCanvasRect();
      var sx = rect.width / 1200;
      var sy = rect.height / 720;
      var sc = Math.min(sx, sy);
      var left = (rect.left + gpX * sx).toFixed(1);
      var top = (rect.top + gpY * sy).toFixed(1);
      var w = (232 * sx).toFixed(1);
      var fs = Math.max(10, Math.round(12 * sc * 10) / 10);
      var sig = left + '|' + top + '|' + w + '|' + fs;
      if (sig !== ui.lastSig) {
        ui.lastSig = sig;
        el.style.visibility = 'visible';
        el.style.pointerEvents = 'auto';
        el.style.left = left + 'px';
        el.style.top = top + 'px';
        el.style.width = w + 'px';
        el.style.fontSize = fs + 'px';
        toggleBtn.style.fontSize = fs + 'px';
      }
    }

    document.body.appendChild(el);
    state.shipUi = ui;
    renderShipUiContent(ui);
    syncPos();
    if (typeof requestAnimationFrame === 'function') {
      var tick = function() {
        if (state.shipUi !== ui || ui.disposed) return;
        syncPos();
        ui.rafId = requestAnimationFrame(tick);
      };
      ui.rafId = requestAnimationFrame(tick);
    }
  }

  function unmountEquipUi() {
    var ui = state.equipUi;
    if (!ui) return;
    ui.disposed = true;
    state.equipUi = null;
    try { if (ui.rafId) cancelAnimationFrame(ui.rafId); } catch (_e0) {}
    try { if (ui.el && ui.el.parentNode) ui.el.parentNode.removeChild(ui.el); } catch (_e1) {}
  }

  function renderEquipUiContent(ui) {
    if (!ui || ui.disposed) return;
    var valid = hasValidPlan();
    var info = evaluateEquipContext(ui.task);
    ui.el.className = 'cb-plan-panel' + (state.enabled && valid && info.inPlan ? ' cb-on' : '');
    ui.toggleBtn.className = 'cb-plan-btn' + (state.enabled && valid ? ' cb-active' : '');
    ui.toggleBtn.textContent = !valid ? '无方案' : (state.enabled ? '关闭大脑: 开' : '关闭大脑: 关');
    ui.toggleBtn.disabled = !valid;
    ui.modeBtn.textContent = state.equipMode === 'slot' ? '本格' : '本舰';
    ui.modeBtn.title = state.equipMode === 'slot' ? '点击切换为「本舰全部所需装备」' : '点击切换为「仅当前槽位目标装备」';
    ui.modeBtn.style.display = valid && info.inPlan ? '' : 'none';

    if (!valid) {
      ui.hintEl.className = 'cb-plan-hint';
      ui.hintEl.textContent = '等待推送方案...';
      ui.locEl.textContent = '';
      return;
    }
    if (!info.inPlan) {
      ui.hintEl.className = 'cb-plan-hint';
      ui.hintEl.textContent = '当前舰娘不在方案内（显示全部装备）';
      ui.locEl.textContent = '';
      return;
    }

    var slotLabel = info.isEx ? '增设' : ('格' + (info.slotIndex + 1));
    var ps = info.planShip;
    var t = info.slotTarget;

    if (state.equipMode === 'slot') {
      if (!t) {
        ui.hintEl.className = 'cb-plan-hint';
        ui.hintEl.textContent = ps.name + ' ' + slotLabel + '：方案未指定（未拦截）';
        ui.locEl.textContent = '';
      } else if (info.slotAlreadyOk) {
        ui.hintEl.className = 'cb-plan-hint cb-ok';
        ui.hintEl.textContent = '✓ ' + ps.name + ' ' + slotLabel + ' 已就位：' + (t.label || t.name);
        ui.locEl.className = 'cb-plan-hint';
        ui.locEl.textContent = state.enabled ? '已隐藏列表防误改（如需手动换装请点上方关闭）' : '';
      } else {
        ui.hintEl.className = 'cb-plan-hint cb-info';
        ui.hintEl.textContent = ps.name + ' ' + slotLabel + ' → ' + (t.label || t.name);
        if (t.freeCount > 0) {
          ui.locEl.className = 'cb-plan-hint cb-ok';
          var hasHolders = Array.isArray(t.holders) && t.holders.length > 0;
          ui.locEl.textContent = state.enabled
            ? (hasHolders
              ? ('仓库空闲 ×' + t.freeCount + '（置顶）· 其他舰装备排在后面')
              : ('仓库空闲 ×' + t.freeCount + '（已直接筛出）'))
            : ('仓库有空闲 ×' + t.freeCount);
        } else if (Array.isArray(t.holders) && t.holders.length > 0) {
          ui.locEl.className = 'cb-plan-hint cb-warn';
          ui.locEl.textContent = state.enabled
            ? ('仓库无空闲 · 已直接列出 ' + t.holders.slice(0, 2).join('、') + ' 的装备')
            : ('仓库无空闲 · 在 ' + t.holders.slice(0, 2).join('、'));
        } else {
          ui.locEl.className = 'cb-plan-hint cb-warn';
          ui.locEl.textContent = '当前仓库与其他舰均未找到可用件';
        }
      }
    } else {
      if (!info.hasTargetInScope) {
        ui.hintEl.className = 'cb-plan-hint';
        ui.hintEl.textContent = ps.name + ' ' + slotLabel + '：方案未指定（未拦截）';
        ui.locEl.textContent = '';
      } else if (info.allEquipped) {
        ui.hintEl.className = 'cb-plan-hint cb-ok';
        ui.hintEl.textContent = '✓ ' + ps.name + ' 全部目标装备已就位';
        ui.locEl.className = 'cb-plan-hint';
        ui.locEl.textContent = state.enabled ? '已隐藏列表防误改（如需手动换装请点上方关闭）' : '';
      } else {
        ui.hintEl.className = 'cb-plan-hint cb-info';
        ui.hintEl.textContent = ps.name + ' 待装：' + info.targets.map(function(x) { return x.name; }).join(' / ');
        ui.locEl.className = 'cb-plan-hint';
        ui.locEl.textContent = state.enabled ? '已合并列出仓库空闲（置顶）与其他舰装备' : '';
      }
    }
  }

  function isEquipDrawerCovered(task, list) {
    if (isOverlayBlocking(list)) return true;
    if (task) {
      var cns = [task._change_confirm, task._double_back_area, task._slotInShipChangeConfirm];
      for (var i = 0; i < cns.length; i++) {
        var cn = cns[i];
        if (cn && cn.parent && !cn._destroyed && cn.visible !== false && cn.parent.visible !== false && (typeof cn.alpha !== 'number' || cn.alpha > 0.01)) {
          return true;
        }
      }
    }
    return false;
  }

  function mountEquipUi(task, list) {
    if (!task || !list || list._destroyed || !document.body) return;
    wrapEquipChangeButton(task);
    if (state.equipUi && !state.equipUi.disposed && state.equipUi.list === list && state.equipUi.task === task) {
      renderEquipUiContent(state.equipUi);
      return;
    }
    unmountEquipUi();
    ensureStyles();

    var el = document.createElement('div');
    el.id = '__cb_equip_plan_panel';
    el.className = 'cb-plan-panel';
    el.style.visibility = 'hidden';

    var row = document.createElement('div');
    row.className = 'cb-plan-row';
    var toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'cb-plan-btn';
    var modeBtn = document.createElement('button');
    modeBtn.type = 'button';
    modeBtn.className = 'cb-plan-subbtn';
    row.appendChild(toggleBtn);
    row.appendChild(modeBtn);

    var hintEl = document.createElement('div');
    hintEl.className = 'cb-plan-hint';
    var locEl = document.createElement('div');
    locEl.className = 'cb-plan-hint';

    el.appendChild(row);
    el.appendChild(hintEl);
    el.appendChild(locEl);
    bindGuardEvents(el);

    toggleBtn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      armClickGuard(360);
      if (!hasValidPlan()) return;
      state.enabled = !state.enabled;
      state.lastUiStateRev++;
      renderEquipUiContent(ui);
      triggerEquipRefilter();
    });

    modeBtn.addEventListener('click', function(e) {
      e.preventDefault();
      e.stopPropagation();
      armClickGuard(360);
      state.equipMode = state.equipMode === 'slot' ? 'ship' : 'slot';
      state.lastUiStateRev++;
      renderEquipUiContent(ui);
      if (state.enabled) triggerEquipRefilter();
    });

    var ui = {
      task: task,
      list: list,
      el: el,
      toggleBtn: toggleBtn,
      modeBtn: modeBtn,
      hintEl: hintEl,
      locEl: locEl,
      rafId: 0,
      lastSig: '',
      disposed: false,
    };

    function syncPos() {
      if (state.equipUi !== ui || ui.disposed) return;
      if (!hasValidPlan() || isEquipDrawerCovered(task, list)) {
        if (ui.lastSig !== 'hidden') {
          el.style.visibility = 'hidden';
          el.style.pointerEvents = 'none';
          ui.lastSig = 'hidden';
        }
        return;
      }
      var gpX = 261;
      var hasKanchsEqSearch = isKanchsBarVisible('__kanchs_equip_search_inline_bar', 'equip');
      var gpY = hasKanchsEqSearch ? 170 : 113;
      try {
        if (typeof list.getGlobalPosition === 'function') {
          var lgp = list.getGlobalPosition();
          if (lgp && typeof lgp.x === 'number' && typeof lgp.y === 'number') {
            gpX = lgp.x - 240;
            gpY = hasKanchsEqSearch ? (lgp.y + 29) : (lgp.y - 28);
          }
        }
      } catch (_eGp) {}
      if (gpX >= 1180 || gpX < 10) {
        if (ui.lastSig !== 'off') {
          el.style.visibility = 'hidden';
          el.style.pointerEvents = 'none';
          ui.lastSig = 'off';
        }
        return;
      }
      var rect = getCanvasRect();
      var sx = rect.width / 1200;
      var sy = rect.height / 720;
      var sc = Math.min(sx, sy);
      var left = (rect.left + gpX * sx).toFixed(1);
      var top = (rect.top + gpY * sy).toFixed(1);
      var w = (232 * sx).toFixed(1);
      var fs = Math.max(10, Math.round(12 * sc * 10) / 10);
      var sig = left + '|' + top + '|' + w + '|' + fs;
      if (sig !== ui.lastSig) {
        ui.lastSig = sig;
        el.style.visibility = 'visible';
        el.style.pointerEvents = 'auto';
        el.style.left = left + 'px';
        el.style.top = top + 'px';
        el.style.width = w + 'px';
        el.style.fontSize = fs + 'px';
        toggleBtn.style.fontSize = fs + 'px';
        modeBtn.style.fontSize = fs + 'px';
      }
    }

    document.body.appendChild(el);
    state.equipUi = ui;
    renderEquipUiContent(ui);
    syncPos();
    if (typeof requestAnimationFrame === 'function') {
      var tick = function() {
        if (state.equipUi !== ui || ui.disposed) return;
        syncPos();
        ui.rafId = requestAnimationFrame(tick);
      };
      ui.rafId = requestAnimationFrame(tick);
    }
  }

  // ============ 5. 安装 Hook（支持热重载与和 kancolle-chs 安全叠层） ============

  function installShipHooks() {
    var TaskCls = state.ctx.TaskChoiceShip;
    if (!TaskCls || !TaskCls.prototype) return;

    if (typeof TaskCls.prototype._filter === 'function' && TaskCls.prototype._filter.__cb_ver !== ENGINE_VER) {
      var origFilter = unwrapCbMethod(TaskCls.prototype._filter);
      var wrappedFilter = function() {
        var baseList = origFilter.apply(this, arguments);
        if (state.disposed || !state.enabled || !hasValidPlan()) return baseList;
        var root = state.ctx.root;
        // 优先直接取 _filter(allShips, ...) 的首参全量舰船列表（不依赖汉化插件的 root），其次回退 root.model.ship.getAll()
        var source = (arguments.length > 0 && Array.isArray(arguments[0]) && arguments[0].length > 0)
          ? arguments[0]
          : baseList;
        try {
          if (source === baseList && root && root.model && root.model.ship && typeof root.model.ship.getAll === 'function') {
            var all = root.model.ship.getAll();
            if (Array.isArray(all) && all.length > 0) source = all;
          }
        } catch (_eAll) {}
        if (!Array.isArray(source)) return baseList;

        var matched = [];
        for (var i = 0; i < source.length; i++) {
          var sh = source[i];
          var hit = findPlanShip(getShipMemId(sh), getShipMstId(sh));
          if (hit) matched.push({ sh: sh, idx: hit.index });
        }
        matched.sort(function(a, b) { return a.idx - b.idx; });
        var out = [];
        for (var j = 0; j < matched.length; j++) out.push(matched[j].sh);
        return out;
      };
      wrappedFilter.__cb_wrapped = true;
      wrappedFilter.__cb_ver = ENGINE_VER;
      wrappedFilter.__cb_orig = origFilter;
      TaskCls.prototype._filter = wrappedFilter;
    }

    if (typeof TaskCls.prototype.start === 'function' && TaskCls.prototype.start.__cb_ver !== ENGINE_VER) {
      var origStart = unwrapCbMethod(TaskCls.prototype.start);
      var wrappedStart = function() {
        wrapGuardMethod(this, '_onClickBackground');
        var res = origStart.apply(this, arguments);
        if (!state.disposed && this && this.shipChoiceView && !this.shipChoiceView._destroyed) {
          state.activeShipChoice = { task: this, view: this.shipChoiceView };
          wrapGuardMethod(this.shipChoiceView, 'onClickItem');
          wrapGuardMethod(this.shipChoiceView, 'onClickShip');
          mountShipUi(this, this.shipChoiceView);
        }
        return res;
      };
      wrappedStart.__cb_wrapped = true;
      wrappedStart.__cb_ver = ENGINE_VER;
      wrappedStart.__cb_orig = origStart;
      TaskCls.prototype.start = wrappedStart;
    }

    if (typeof TaskCls.prototype.hide === 'function' && TaskCls.prototype.hide.__cb_ver !== ENGINE_VER) {
      var origHide = unwrapCbMethod(TaskCls.prototype.hide);
      var wrappedHide = function() {
        if (state.activeShipChoice && (state.activeShipChoice.task === this || state.activeShipChoice.view === this.shipChoiceView)) {
          state.activeShipChoice = null;
          unmountShipUi();
        }
        return origHide.apply(this, arguments);
      };
      wrappedHide.__cb_wrapped = true;
      wrappedHide.__cb_ver = ENGINE_VER;
      wrappedHide.__cb_orig = origHide;
      TaskCls.prototype.hide = wrappedHide;
    }
  }

  function installEquipHooks() {
    var list = state.ctx.RemodelSlotTasks;
    for (var i = 0; i < list.length; i++) {
      var TaskCls = list[i];
      if (!TaskCls || !TaskCls.prototype) continue;

      if (typeof TaskCls.prototype.initialize === 'function' && TaskCls.prototype.initialize.__cb_ver !== ENGINE_VER) {
        var origInit = unwrapCbMethod(TaskCls.prototype.initialize);
        var wrappedInit = (function(origFn) {
          var fn = function(memShipId, slotIndex) {
            this.__cb_remodel_ctx = { memShipId: Number(memShipId || 0), slotIndex: Number(slotIndex) };
            var res = origFn.apply(this, arguments);
            if (!state.disposed && this && this._slotitemlist && !this._slotitemlist._destroyed) {
              state.activeEquipChoice = { task: this, list: this._slotitemlist };
              wrapGuardMethod(this._back_area, 'onClick');
              wrapEquipChangeButton(this);
              mountEquipUi(this, this._slotitemlist);
            }
            return res;
          };
          fn.__cb_wrapped = true;
          fn.__cb_ver = ENGINE_VER;
          fn.__cb_orig = origFn;
          return fn;
        })(origInit);
        TaskCls.prototype.initialize = wrappedInit;
      }

      if (typeof TaskCls.prototype._start === 'function' && TaskCls.prototype._start.__cb_ver !== ENGINE_VER) {
        var origStart = unwrapCbMethod(TaskCls.prototype._start);
        var wrappedStart = (function(origFn) {
          var fn = function() {
            var res = origFn.apply(this, arguments);
            if (!state.disposed && this && this._slotitemlist && !this._slotitemlist._destroyed) {
              state.activeEquipChoice = { task: this, list: this._slotitemlist };
              wrapGuardMethod(this._back_area, 'onClick');
              wrapEquipChangeButton(this);
              mountEquipUi(this, this._slotitemlist);
            }
            return res;
          };
          fn.__cb_wrapped = true;
          fn.__cb_ver = ENGINE_VER;
          fn.__cb_orig = origFn;
          return fn;
        })(origStart);
        TaskCls.prototype._start = wrappedStart;
      }

      if (typeof TaskCls.prototype._endTask === 'function' && TaskCls.prototype._endTask.__cb_ver !== ENGINE_VER) {
        var origEnd = unwrapCbMethod(TaskCls.prototype._endTask);
        var wrappedEnd = (function(origFn) {
          var fn = function() {
            if (state.activeEquipChoice && state.activeEquipChoice.task === this) {
              state.activeEquipChoice = null;
              unmountEquipUi();
            }
            return origFn.apply(this, arguments);
          };
          fn.__cb_wrapped = true;
          fn.__cb_ver = ENGINE_VER;
          fn.__cb_orig = origFn;
          return fn;
        })(origEnd);
        TaskCls.prototype._endTask = wrappedEnd;
      }

      if (typeof TaskCls.prototype._genFilterAndSortSlotItems === 'function' && TaskCls.prototype._genFilterAndSortSlotItems.__cb_ver !== ENGINE_VER) {
        var origGen = unwrapCbMethod(TaskCls.prototype._genFilterAndSortSlotItems);
        var wrappedGen = (function(origFn) {
          var fn = function() {
            if (arguments.length >= 1 && typeof arguments[0] === 'number') {
              this.__cb_last_list_mode = arguments[0];
            }
            if (state.disposed || !state.enabled || !hasValidPlan()) {
              var plain = origFn.apply(this, arguments);
              if (state.equipUi && state.equipUi.task === this) renderEquipUiContent(state.equipUi);
              return plain;
            }
            var info = evaluateEquipContext(this);
            if (!info.inPlan) {
              var passthrough = origFn.apply(this, arguments);
              if (state.equipUi && state.equipUi.task === this) renderEquipUiContent(state.equipUi);
              return passthrough;
            }
            if (info.allEquipped) {
              if (state.equipUi && state.equipUi.task === this) renderEquipUiContent(state.equipUi);
              return [];
            }
            if (info.targets.length === 0) {
              var unspec = origFn.apply(this, arguments);
              if (state.equipUi && state.equipUi.task === this) renderEquipUiContent(state.equipUi);
              return unspec;
            }
            // 合并仓库空闲件 (mode=0) 与其他舰装备 (mode=1)，绕过残留装备分类下拉过滤 (filter=0, filter_detail=0)；
            // 仓库空闲件自动置顶，其他舰装备排在后面，直接点击变更即可按装备实际归属自动走装备/拆装流程，无需手动切页。
            wrapEquipChangeButton(this);
            var freeItems = [];
            var otherItems = [];
            try {
              var r0 = origFn.call(this, 0, 0, 0);
              if (Array.isArray(r0)) freeItems = r0;
            } catch (_eM0) {}
            try {
              var r1 = origFn.call(this, 1, 0, 0);
              if (Array.isArray(r1)) otherItems = r1;
            } catch (_eM1) {}
            if (state.equipUi && state.equipUi.task === this) renderEquipUiContent(state.equipUi);
            var baseItems = freeItems.concat(otherItems);
            if (baseItems.length === 0) return baseItems;

            var protectedMap = getProtectedPlanEquipSet(info.memShipId, this);
            var pools = [
              { items: freeItems, isOther: false },
              { items: otherItems, isOther: true },
            ];
            var collectMatched = function(ignoreEnhance) {
              var seenMem = Object.create(null);
              var arrOut = [];
              var seq = 0;
              for (var pi = 0; pi < pools.length; pi++) {
                var arr = pools[pi].items;
                var isOther = pools[pi].isOther;
                for (var j = 0; j < arr.length; j++) {
                  var entry = arr[j];
                  var slot = entry && entry.item ? entry.item : entry;
                  var smid = getSlotMemId(slot);
                  if (smid > 0 && seenMem[smid]) continue;
                  var hit = false;
                  for (var t = 0; t < info.targets.length; t++) {
                    if (slotMatchesTarget(slot, info.targets[t], ignoreEnhance)) { hit = true; break; }
                  }
                  if (hit) {
                    if (smid > 0) seenMem[smid] = 1;
                    arrOut.push({ entry: entry, score: scoreMatchedSlot(entry, isOther, info.targets, protectedMap), idx: seq++ });
                  }
                }
              }
              return arrOut;
            };
            var matched = collectMatched(false);
            if (matched.length === 0) matched = collectMatched(true);
            matched.sort(function(a, b) { return b.score - a.score || a.idx - b.idx; });
            var out = [];
            for (var m = 0; m < matched.length; m++) out.push(matched[m].entry);
            return out;
          };
          fn.__cb_wrapped = true;
          fn.__cb_ver = ENGINE_VER;
          fn.__cb_orig = origFn;
          return fn;
        })(origGen);
        TaskCls.prototype._genFilterAndSortSlotItems = wrappedGen;
      }
    }
  }

  function unmountSortieUi() {
    var ui = state.sortieUi;
    if (!ui) return;
    ui.disposed = true;
    state.sortieUi = null;
    try { if (ui.rafId) cancelAnimationFrame(ui.rafId); } catch (_e0) {}
    try { if (ui.el && ui.el.parentNode) ui.el.parentNode.removeChild(ui.el); } catch (_e1) {}
  }

  function renderSortieUiContent(ui, adv) {
    if (!ui || ui.disposed || !adv) return;
    var cls = 'cb-sortie-hud';
    if (adv.phase === 'route') cls += ' cb-route';
    else if (adv.isBoss) cls += ' cb-boss';
    ui.el.className = cls;

    var nodeTag = (adv.map ? (adv.map + ' · ') : '') + (adv.node || '?') + '点' + (adv.isBoss ? ' (Boss)' : '');
    ui.nodeEl.textContent = nodeTag;
    ui.labelEl.textContent = adv.actionLabel || '';
    ui.primaryEl.textContent = adv.primaryText || '';
    setImp(ui.primaryEl, 'display', adv.primaryText ? 'inline-block' : 'none');

    if (adv.nightHint) {
      ui.nightEl.className = 'cb-sh-night' + (adv.nightHint.indexOf('不进') !== -1 ? ' cb-no-night' : '');
      ui.nightEl.textContent = adv.nightHint;
      setImp(ui.nightEl, 'display', 'inline-block');
    } else {
      ui.nightEl.textContent = '';
      setImp(ui.nightEl, 'display', 'none');
    }
    ui.noteEl.textContent = adv.note || '';
  }

  function syncSortieUi() {
    var adv = state.sortieAdvice;
    if (state.disposed || !adv || !adv.visible || !document.body || !findMainCanvasEl()) {
      unmountSortieUi();
      return;
    }
    ensureStyles();
    if (!state.sortieUi || state.sortieUi.disposed) {
      try {
        var stale = document.getElementById('__cb_sortie_advice_hud');
        if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
      } catch (_eStale) {}
      var el = document.createElement('div');
      el.id = '__cb_sortie_advice_hud';
      el.className = 'cb-sortie-hud';

      var topRow = document.createElement('span');
      topRow.className = 'cb-sh-top';
      var nodeEl = document.createElement('span');
      nodeEl.className = 'cb-sh-node';
      var labelEl = document.createElement('span');
      topRow.appendChild(nodeEl);
      topRow.appendChild(labelEl);

      var mainRow = document.createElement('span');
      mainRow.className = 'cb-sh-main';
      var primaryEl = document.createElement('span');
      primaryEl.className = 'cb-sh-primary';
      var nightEl = document.createElement('span');
      nightEl.className = 'cb-sh-night';
      mainRow.appendChild(primaryEl);
      mainRow.appendChild(nightEl);

      var noteEl = document.createElement('span');
      noteEl.className = 'cb-sh-note';

      el.appendChild(topRow);
      el.appendChild(mainRow);
      el.appendChild(noteEl);
      document.body.appendChild(el);

      var ui = {
        el: el,
        nodeEl: nodeEl,
        labelEl: labelEl,
        primaryEl: primaryEl,
        nightEl: nightEl,
        noteEl: noteEl,
        rafId: 0,
        lastSig: '',
        disposed: false,
        layout: null,
      };
      state.sortieUi = ui;

      var layoutSortieHud = function() {
        if (state.sortieUi !== ui || ui.disposed) return;
        var rect = getCanvasRect();
        var z = getCssZoomFactor();
        var hudRect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        var hudW = (hudRect && hudRect.width > 10) ? (hudRect.width / z) : 160;
        var hudH = (hudRect && hudRect.height > 10) ? (hudRect.height / z) : 56;
        var left = rect.left + 12;
        var top = rect.top + rect.height - hudH - 14;

        // 若左下角存在汉化插件的战术血量小窗，自动叠放在其正上方（不遮挡血量，也不挡中央阵型按钮）
        try {
          var hpEl = document.getElementById('__kanchs_tactical_hud');
          var hpState = hpEl && typeof hpEl.getAttribute === 'function' ? hpEl.getAttribute('data-state') : '';
          var hpCs = (hpEl && typeof window.getComputedStyle === 'function') ? window.getComputedStyle(hpEl) : null;
          var hpShown = Boolean(
            hpEl &&
            (!hpEl.style || hpEl.style.display !== 'none') &&
            (!hpCs || hpCs.display !== 'none') &&
            hpState !== 'hidden' && hpState !== 'hiding'
          );
          if (hpShown) {
            var hpRect = typeof hpEl.getBoundingClientRect === 'function' ? hpEl.getBoundingClientRect() : null;
            if (hpRect && hpRect.height > 12 && hpRect.width > 20) {
              var hpLeft = hpRect.left / z;
              var hpTop = hpRect.top / z;
              var hpBottom = hpRect.bottom / z;
              left = hpLeft;
              if (hpTop - hudH - 8 >= rect.top + 8) {
                top = hpTop - hudH - 8;
              } else {
                top = Math.min(rect.top + rect.height - hudH - 8, hpBottom + 8);
              }
            }
          }
        } catch (_eHp) {}

        var maxLeft = Math.max(rect.left + 8, rect.left + rect.width - hudW - 8);
        var maxTop = Math.max(rect.top + 8, rect.top + rect.height - hudH - 8);
        left = Math.max(rect.left + 8, Math.min(maxLeft, left));
        top = Math.max(rect.top + 8, Math.min(maxTop, top));

        var sig = left.toFixed(1) + '|' + top.toFixed(1);
        if (sig !== ui.lastSig) {
          ui.lastSig = sig;
          setImp(el, 'left', left.toFixed(1) + 'px');
          setImp(el, 'top', top.toFixed(1) + 'px');
          setImp(el, 'right', 'auto');
          setImp(el, 'bottom', 'auto');
        }
      };
      ui.layout = layoutSortieHud;

      renderSortieUiContent(ui, adv);
      layoutSortieHud();
      if (typeof requestAnimationFrame === 'function') {
        var tickSortie = function() {
          if (state.sortieUi !== ui || ui.disposed) return;
          layoutSortieHud();
          ui.rafId = requestAnimationFrame(tickSortie);
        };
        ui.rafId = requestAnimationFrame(tickSortie);
      }
      return;
    }
    renderSortieUiContent(state.sortieUi, adv);
    if (typeof state.sortieUi.layout === 'function') state.sortieUi.layout();
  }

  function ensureHooksAndUi() {
    if (state.disposed) return;
    try { resolveContexts(); } catch (_eR) {}
    try { installShipHooks(); } catch (_eS) {}
    try { installEquipHooks(); } catch (_eE) {}
    try {
      if (state.activeShipChoice && state.activeShipChoice.view && !state.activeShipChoice.view._destroyed) {
        mountShipUi(state.activeShipChoice.task, state.activeShipChoice.view);
      }
    } catch (_eMs) {}
    try {
      if (state.activeEquipChoice && state.activeEquipChoice.list && !state.activeEquipChoice.list._destroyed) {
        mountEquipUi(state.activeEquipChoice.task, state.activeEquipChoice.list);
      }
    } catch (_eMe) {}
    try { syncSortieUi(); } catch (_eSo) {}
  }

  window.__cb_update_plan_filter = function(payload) {
    if (state.disposed || !payload || typeof payload !== 'object') return;
    var changed = false;
    if (typeof payload.enabled === 'boolean' && payload.enabled !== state.enabled) {
      state.enabled = payload.enabled;
      changed = true;
    }
    if ((payload.equipMode === 'slot' || payload.equipMode === 'ship') && payload.equipMode !== state.equipMode) {
      state.equipMode = payload.equipMode;
      changed = true;
    }
    if ('plan' in payload) {
      var prevSig = JSON.stringify(state.plan);
      var nextSig = JSON.stringify(payload.plan || null);
      if (prevSig !== nextSig) {
        state.plan = payload.plan || null;
        changed = true;
      }
    }
    if ('sortieAdvice' in payload) {
      state.sortieAdvice = payload.sortieAdvice || null;
    }
    ensureHooksAndUi();
    if (state.shipUi) renderShipUiContent(state.shipUi);
    if (state.equipUi) renderEquipUiContent(state.equipUi);
    syncSortieUi();
    if (changed) {
      triggerShipRefilter();
      triggerEquipRefilter();
    }
  };

  window.__cb_dispose_plan_filter = function() {
    state.disposed = true;
    state.enabled = false;
    state.sortieAdvice = null;
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    unmountShipUi();
    unmountEquipUi();
    unmountSortieUi();
    try {
      var strayHud = document.getElementById('__cb_sortie_advice_hud');
      if (strayHud && strayHud.parentNode) strayHud.parentNode.removeChild(strayHud);
    } catch (_eSh) {}
    try {
      var sEl = document.getElementById('__cb_plan_filter_style');
      if (sEl && sEl.parentNode) sEl.parentNode.removeChild(sEl);
    } catch (_eS) {}
    if (window.__cb_plan_filter_ver === ENGINE_VER) {
      window.__cb_plan_filter_ver = null;
      window.__cb_update_plan_filter = null;
    }
    triggerShipRefilter();
    triggerEquipRefilter();
  };

  ensureHooksAndUi();
  state.pollTimer = setInterval(ensureHooksAndUi, 2000);
})();`
}

module.exports = {
  RUNTIME_VERSION,
  generatePlanFilterRuntimeScript,
}
