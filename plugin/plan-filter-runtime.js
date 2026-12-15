'use strict'

// 游戏内嵌页 (/kcs2) 运行期配队/配装一键筛选引擎。
// 特点：
// - 纯运行期注入，不修改 main.js，不发任何游戏请求，零封号风险；
// - 独立运行，不依赖 poi-plugin-kancolle-chs（支持纯原版/任意魔改，并自动兼容汉化PLUS搜索框共存零重叠）；
// - 编成选船：一键只显示当前方案中的舰娘（自动绕过残留舰种标签），附带 1~6 号位进度提示；
// - 改装选装备：自动识别当前点击的舰娘与槽位（含补强增设），合并仓库空闲件（置顶）与其他舰装备，
//   自动绕过残留分类下拉，直接点「变更」按装备归属自动走装备/拆装流程；优先排非方案舰装备，防止误拆队友装备。

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const PKG_VERSION = (() => {
  try {
    return String(require(path.join(__dirname, '..', 'package.json')).version || '0.0.0')
  } catch (_) {
    return '0.0.0'
  }
})()
const RUNTIME_HASH = (() => {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(__filename)).digest('hex').slice(0, 8)
  } catch (_) {
    return 'dev'
  }
})()
const RUNTIME_VERSION = `${PKG_VERSION}-${RUNTIME_HASH}`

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
      var straySally = document.getElementById('__cb_sally_overlay');
      if (straySally && straySally.parentNode) straySally.parentNode.removeChild(straySally);
      var strayModal = document.getElementById('__cb_sally_guard_modal');
      if (strayModal && strayModal.parentNode) strayModal.parentNode.removeChild(strayModal);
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
    hintsEnabled: typeof INIT_PAYLOAD.hintsEnabled === 'boolean' ? INIT_PAYLOAD.hintsEnabled : true,
    showMismatchHints: typeof INIT_PAYLOAD.showMismatchHints === 'boolean' ? INIT_PAYLOAD.showMismatchHints : true,
    plan: INIT_PAYLOAD.plan || null,
    sortieAdvice: INIT_PAYLOAD.sortieAdvice || null,
    sallyGuide: INIT_PAYLOAD.sallyGuide || null,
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
    activeSallyView: null,    // Sally 出撃选图 ViewMain 实例
    pixiStage: null,          // 通过 PIXI Renderer.render 自动捕获的根舞台（无汉化插件时独立探测用）
    shipUi: null,             // DOM overlay state for 编成选船
    equipUi: null,            // DOM overlay state for 改装选装备
    sortieUi: null,           // DOM overlay state for 出击阵型/选路/进错图提示
    sallyUi: null,            // DOM overlay state for 选图页面高亮 & 出击确认页实时状态
    sallyModal: null,         // DOM modal state for 进错图/编成不符出击确认弹窗
    sallyKeyHandler: null,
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

  function isSallySortieViewNode(node) {
    return Boolean(
      node && typeof node === 'object' && !node._destroyed &&
      node._area_icons && Array.isArray(node._area_icons._btns) &&
      node._layout && node._detailPanel &&
      typeof node._onGo === 'function' &&
      typeof node._onDecision === 'function' &&
      typeof node._onChangeArea === 'function'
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
            } else if (isSallySortieViewNode(c)) {
              try { handleDiscoveredSallyView(c); } catch (_eSalAdd) {}
            } else if (isSallySortieViewNode(this)) {
              try { handleDiscoveredSallyView(this); } catch (_eSalChild) {}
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

      if (isSallySortieViewNode(node)) {
        handleDiscoveredSallyView(node);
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

    // 3) 无汉化插件 / 热重载后：扫描 PIXI 舞台补齐当前已打开的选船/选装备/出击选图界面
    if (
      !ctx.TaskChoiceShip ||
      ctx.RemodelSlotTasks.length === 0 ||
      !state.activeShipChoice ||
      !state.activeEquipChoice ||
      !state.activeSallyView ||
      state.activeSallyView._destroyed
    ) {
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
    var reqLv = Math.max(0, Number(target.minLv) || 0, Number(target.lv) || 0);
    var reqAlv = Math.max(0, Number(target.minAlv) || 0, Number(target.alv) || 0);
    if (reqLv > 0 && lv < reqLv) return false;
    if (reqAlv > 0 && alv < reqAlv) return false;
    return true;
  }

  function isStricterEquipSpec(wanted, existing) {
    if (!wanted || !existing) return false;
    if (Number(wanted.memId || 0) > 0 && !(Number(existing.memId || 0) > 0)) return true;
    var wLv = Math.max(0, Number(wanted.minLv) || 0, Number(wanted.lv) || 0);
    var eLv = Math.max(0, Number(existing.minLv) || 0, Number(existing.lv) || 0);
    if (wLv > 0 && wLv > eLv) return true;
    var wAlv = Math.max(0, Number(wanted.minAlv) || 0, Number(wanted.alv) || 0);
    var eAlv = Math.max(0, Number(existing.minAlv) || 0, Number(existing.alv) || 0);
    if (wAlv > 0 && wAlv > eAlv) return true;
    return false;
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

  function findSameShipWrongSlots(memShipId, curSlotIndex, target, planShip) {
    if (!target || !planShip) return [];
    if (hasLiveRootShipModel()) {
      var out = [];
      try {
        var ship = state.ctx.root.model.ship.get(Number(memShipId));
        if (!ship) return out;
        var mainList = typeof ship.getSlotitems === 'function' ? ship.getSlotitems() : [];
        var pSlots = Array.isArray(planShip.slots) ? planShip.slots : [];
        if (Array.isArray(mainList)) {
          for (var k = 0; k < mainList.length; k++) {
            if (k === curSlotIndex) continue;
            var s = mainList[k];
            if (!s || !slotMatchesTarget(s, target, false)) continue;
            var otherTarget = pSlots[k] || null;
            var otherSatisfied = Boolean(otherTarget && slotMatchesTarget(s, otherTarget, false));
            if (otherSatisfied && !isStricterEquipSpec(target, otherTarget)) continue;
            out.push({ slotIndex: k, isEx: false, label: '格' + (k + 1), memId: getSlotMemId(s) });
          }
        }
        if (curSlotIndex !== -1 && typeof ship.getSlotitemEx === 'function') {
          var ex = ship.getSlotitemEx();
          if (ex && slotMatchesTarget(ex, target, false)) {
            var exTarget = planShip.exSlot || null;
            var exSatisfied = Boolean(exTarget && slotMatchesTarget(ex, exTarget, false));
            if (!exSatisfied || isStricterEquipSpec(target, exTarget)) {
              out.push({ slotIndex: -1, isEx: true, label: '增设', memId: getSlotMemId(ex) });
            }
          }
        }
      } catch (_eSelf) {}
      return out;
    }
    return Array.isArray(target.sameShipSlots) ? target.sameShipSlots.slice() : [];
  }

  function getProtectedPlanEquipMap(excludeShipMemId, task) {
    // 找出已装在其他方案舰对应目标槽位上的装备 memID：
    // exact=true（来自实时 root.model.ship 或 POI Redux 推送的 protectedEquips）时精确到槽位，
    // 除非当前槽位有更严格的星级/熟练度需求，否则在筛选列表中直接隐藏，彻底防误拆队友；
    // exact=false（仅旧式 _setList.equipped_ship 盲兜底）仅降权不硬隐藏。
    var map = Object.create(null);
    if (!hasValidPlan()) return map;
    var exSid = Number(excludeShipMemId || 0);
    var ships = state.plan.ships;
    if (hasLiveRootShipModel()) {
      for (var i = 0; i < ships.length; i++) {
        var ps = ships[i];
        var sid = Number(ps.rosterId || 0);
        if (!sid || sid === exSid) continue;
        var shipLabel = (ps.name || ('#' + sid)) + (ps.lv ? (' Lv' + ps.lv) : '');
        var slots = Array.isArray(ps.slots) ? ps.slots : [];
        for (var k = 0; k < slots.length; k++) {
          if (!slots[k]) continue;
          var cur = getLiveShipEquippedSlot(sid, k);
          if (cur && slotMatchesTarget(cur, slots[k], false)) {
            var mid = getSlotMemId(cur);
            if (mid > 0) {
              map[mid] = { shipId: sid, shipLabel: shipLabel, slotIndex: k, slotLabel: '格' + (k + 1), spec: slots[k], exact: true };
            }
          }
        }
        if (ps.exSlot) {
          var curEx = getLiveShipEquippedSlot(sid, -1);
          if (curEx && slotMatchesTarget(curEx, ps.exSlot, false)) {
            var exMid = getSlotMemId(curEx);
            if (exMid > 0) {
              map[exMid] = { shipId: sid, shipLabel: shipLabel, slotIndex: -1, slotLabel: '增设', spec: ps.exSlot, exact: true };
            }
          }
        }
      }
      return map;
    }

    if (state.plan && state.plan.protectedEquips && typeof state.plan.protectedEquips === 'object') {
      var pKeys = Object.keys(state.plan.protectedEquips);
      for (var pi = 0; pi < pKeys.length; pi++) {
        var entry = state.plan.protectedEquips[pKeys[pi]];
        if (!entry || Number(entry.shipId || 0) === exSid) continue;
        map[Number(pKeys[pi])] = {
          shipId: Number(entry.shipId || 0),
          shipLabel: entry.shipLabel || '',
          slotIndex: entry.slotIndex,
          slotLabel: entry.slotLabel || '',
          spec: entry.spec || null,
          exact: true,
        };
      }
      return map;
    }

    // 独立兜底（无 root 且无 POI 推送的 protectedEquips）：利用 _setList.equipped_ship 降权队友装备
    var eqShipMap = task && task._setList && task._setList.equipped_ship ? task._setList.equipped_ship : null;
    if (!eqShipMap) return map;
    var teammateIds = Object.create(null);
    for (var ti = 0; ti < ships.length; ti++) {
      var tSid = Number(ships[ti].rosterId || 0);
      if (tSid > 0 && tSid !== exSid) teammateIds[tSid] = 1;
    }
    var eqKeys = Object.keys(eqShipMap);
    for (var ei = 0; ei < eqKeys.length; ei++) {
      var holderId = Number(eqShipMap[eqKeys[ei]] || 0);
      if (holderId > 0 && teammateIds[holderId]) {
        map[Number(eqKeys[ei])] = { shipId: holderId, shipLabel: '', slotLabel: '', spec: null, exact: false };
      }
    }
    return map;
  }

  function isProtectedEquipHardHidden(prot, matchedTargets) {
    if (!prot || !prot.exact) return false;
    if (!Array.isArray(matchedTargets) || matchedTargets.length === 0) return true;
    for (var i = 0; i < matchedTargets.length; i++) {
      if (isStricterEquipSpec(matchedTargets[i], prot.spec)) return false;
    }
    return true;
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
    var sameShipWrongSlots = [];
    var seenWrongIdx = Object.create(null);
    var addWrongSlots = function(arr) {
      if (!Array.isArray(arr)) return;
      for (var wi = 0; wi < arr.length; wi++) {
        var w = arr[wi];
        var wk = String(w.slotIndex);
        if (!seenWrongIdx[wk]) {
          seenWrongIdx[wk] = 1;
          sameShipWrongSlots.push(w);
        }
      }
    };
    if (mode === 'slot') {
      if (slotTarget) {
        hasTargetInScope = true;
        if (!slotAlreadyOk) {
          targets.push(slotTarget);
          addWrongSlots(findSameShipWrongSlots(ctx.memShipId, slotIndex, slotTarget, ps));
        }
      }
    } else {
      // 'ship' 模式：收集本舰尚未装好的目标装备（若在补强增设仅含 exSlot，主槽含全部主槽目标）
      if (isEx) {
        if (ps.exSlot) {
          hasTargetInScope = true;
          if (!isSlotTargetAlreadyEquipped(ctx.memShipId, -1, ps.exSlot)) {
            targets.push(ps.exSlot);
            addWrongSlots(findSameShipWrongSlots(ctx.memShipId, -1, ps.exSlot, ps));
          }
        }
      } else {
        var pSlots = Array.isArray(ps.slots) ? ps.slots : [];
        for (var k = 0; k < pSlots.length; k++) {
          var t = pSlots[k];
          if (!t) continue;
          hasTargetInScope = true;
          if (!isSlotTargetAlreadyEquipped(ctx.memShipId, k, t)) {
            targets.push(t);
            addWrongSlots(findSameShipWrongSlots(ctx.memShipId, k, t, ps));
          }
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
      sameShipWrongSlots: sameShipWrongSlots,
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
      var reqLv = Math.max(0, Number(t.minLv) || 0, Number(t.lv) || 0);
      var reqAlv = Math.max(0, Number(t.minAlv) || 0, Number(t.alv) || 0);
      if (reqLv > 0 && lv >= reqLv) s += 200;
      if (reqAlv > 0 && alv >= reqAlv) s += 200;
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
      '.cb-sortie-hud.cb-wrong-map{background:rgba(62,13,18,0.94) !important;border:2px solid rgba(248,113,113,0.95) !important;box-shadow:0 0 0 1px rgba(127,29,29,0.85),0 0 18px rgba(239,68,68,0.58),0 4px 16px rgba(0,0,0,0.55) !important;max-width:300px !important;}',
      '.cb-sortie-hud .cb-sh-top{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:flex !important;align-items:center !important;gap:6px !important;font-size:11px !important;line-height:1.2 !important;color:#94a3b8 !important;white-space:nowrap !important;}',
      '.cb-sortie-hud.cb-wrong-map .cb-sh-top{color:#fecaca !important;font-weight:700 !important;}',
      '.cb-sortie-hud .cb-sh-node{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;',
        'display:inline-block !important;padding:1px 5px !important;border-radius:4px !important;font-weight:700 !important;',
        'background:rgba(56,189,248,0.18) !important;color:#7dd3fc !important;border:1px solid rgba(56,189,248,0.35) !important;}',
      '.cb-sortie-hud.cb-boss .cb-sh-node{background:rgba(239,68,68,0.22) !important;color:#fca5a5 !important;border-color:rgba(248,113,113,0.45) !important;}',
      '.cb-sortie-hud.cb-wrong-map .cb-sh-node{background:rgba(220,38,38,0.42) !important;color:#fff1f2 !important;border-color:rgba(252,165,165,0.75) !important;}',
      '.cb-sortie-hud.cb-route .cb-sh-node{background:rgba(245,158,11,0.22) !important;color:#fde68a !important;border-color:rgba(251,191,36,0.45) !important;}',
      '.cb-sortie-hud .cb-sh-main{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:flex !important;align-items:center !important;gap:7px !important;flex-wrap:wrap !important;line-height:1.25 !important;}',
      '.cb-sortie-hud .cb-sh-primary{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:inline-block !important;font-size:15px !important;font-weight:700 !important;letter-spacing:0.3px !important;color:#f8fafc !important;text-shadow:0 1px 2px rgba(0,0,0,0.8) !important;}',
      '.cb-sortie-hud.cb-route .cb-sh-primary{color:#fde68a !important;}',
      '.cb-sortie-hud.cb-wrong-map .cb-sh-primary{color:#fde047 !important;}',
      '.cb-sortie-hud .cb-sh-night{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;',
        'display:inline-block !important;padding:1px 6px !important;border-radius:4px !important;font-size:11px !important;font-weight:700 !important;white-space:nowrap !important;',
        'background:rgba(245,158,11,0.22) !important;border:1px solid rgba(251,191,36,0.5) !important;color:#fde68a !important;}',
      '.cb-sortie-hud.cb-wrong-map .cb-sh-night{background:rgba(220,38,38,0.34) !important;border-color:rgba(252,165,165,0.65) !important;color:#fecaca !important;}',
      '.cb-sortie-hud .cb-sh-night:empty{display:none !important;}',
      '.cb-sortie-hud .cb-sh-night.cb-no-night{background:rgba(148,163,184,0.16) !important;border-color:rgba(148,163,184,0.35) !important;color:#cbd5e1 !important;font-weight:500 !important;}',
      '.cb-sortie-hud .cb-sh-note{position:relative !important;top:auto !important;left:auto !important;width:auto !important;height:auto !important;margin:0 !important;padding:0 !important;',
        'display:block !important;font-size:11px !important;line-height:1.3 !important;color:#cbd5e1 !important;word-break:break-word !important;}',
      '.cb-sortie-hud.cb-wrong-map .cb-sh-note{color:#fee2e2 !important;}',
      '.cb-sortie-hud .cb-sh-note:empty{display:none !important;}',
      // 出撃选图界面：正确海域/扩展海域/底部海域标签高亮（纯视觉叠层，零点击阻挡）
      '@keyframes cbSallyPulse{0%,100%{opacity:0.96;}50%{opacity:0.68;}}',
      '.cb-sally-root{position:fixed !important;left:0 !important;top:0 !important;width:0 !important;height:0 !important;z-index:2147483642 !important;pointer-events:none !important;overflow:visible !important;margin:0 !important;padding:0 !important;border:0 !important;font-family:"Microsoft YaHei","PingFang SC","Hiragino Sans GB",sans-serif !important;}',
      '.cb-sally-map-box{position:fixed !important;box-sizing:border-box !important;pointer-events:none !important;border-radius:6px !important;margin:0 !important;padding:0 !important;}',
      '.cb-sally-map-box.cb-ready{border:3px solid #34d399 !important;box-shadow:0 0 0 1px rgba(6,78,59,0.88),0 0 14px rgba(52,211,153,0.72),inset 0 0 14px rgba(52,211,153,0.18) !important;animation:cbSallyPulse 1.8s ease-in-out infinite !important;}',
      '.cb-sally-map-box.cb-active{border:2.5px solid #fbbf24 !important;box-shadow:0 0 0 1px rgba(120,53,15,0.85),0 0 12px rgba(251,191,36,0.58),inset 0 0 10px rgba(251,191,36,0.14) !important;}',
      '.cb-sally-map-badge{position:absolute !important;top:-11px !important;left:8px !important;display:inline-flex !important;align-items:center !important;gap:4px !important;padding:2px 8px !important;border-radius:999px !important;font-weight:700 !important;line-height:1.25 !important;white-space:nowrap !important;pointer-events:none !important;box-shadow:0 2px 8px rgba(0,0,0,0.55) !important;text-shadow:0 1px 2px rgba(0,0,0,0.65) !important;}',
      '.cb-sally-map-box.cb-ready .cb-sally-map-badge{background:linear-gradient(180deg,#059669 0%,#047857 100%) !important;border:1.5px solid #a7f3d0 !important;color:#ecfdf5 !important;}',
      '.cb-sally-map-box.cb-active .cb-sally-map-badge{background:linear-gradient(180deg,#d97706 0%,#b45309 100%) !important;border:1.5px solid #fde68a !important;color:#fffbeb !important;}',
      '.cb-sally-area-box{position:fixed !important;box-sizing:border-box !important;pointer-events:none !important;border-radius:5px !important;margin:0 !important;padding:0 !important;}',
      '.cb-sally-area-box.cb-ready{border:2.5px solid #34d399 !important;box-shadow:0 0 10px rgba(52,211,153,0.78),inset 0 0 6px rgba(52,211,153,0.22) !important;}',
      '.cb-sally-area-box.cb-active{border:2px solid #fbbf24 !important;box-shadow:0 0 9px rgba(251,191,36,0.68),inset 0 0 5px rgba(251,191,36,0.18) !important;}',
      '.cb-sally-area-pill{position:absolute !important;left:50% !important;bottom:calc(100% + 3px) !important;transform:translateX(-50%) !important;padding:1px 6px !important;border-radius:999px !important;font-weight:700 !important;line-height:1.2 !important;white-space:nowrap !important;pointer-events:none !important;box-shadow:0 2px 6px rgba(0,0,0,0.58) !important;}',
      '.cb-sally-area-box.cb-ready .cb-sally-area-pill{background:#047857 !important;border:1px solid #a7f3d0 !important;color:#ecfdf5 !important;}',
      '.cb-sally-area-box.cb-active .cb-sally-area-pill{background:#b45309 !important;border:1px solid #fde68a !important;color:#fffbeb !important;}',
      '.cb-sally-nav-box{position:fixed !important;box-sizing:border-box !important;pointer-events:none !important;border-radius:6px !important;margin:0 !important;padding:0 !important;border:2.5px solid #34d399 !important;box-shadow:0 0 14px rgba(52,211,153,0.82),inset 0 0 10px rgba(52,211,153,0.2) !important;animation:cbSallyPulse 1.6s ease-in-out infinite !important;}',
      '.cb-sally-nav-box.cb-active{border-color:#fbbf24 !important;box-shadow:0 0 12px rgba(251,191,36,0.72),inset 0 0 8px rgba(251,191,36,0.18) !important;}',
      '.cb-sally-nav-pill{position:absolute !important;left:50% !important;bottom:calc(100% + 5px) !important;transform:translateX(-50%) !important;padding:2px 8px !important;border-radius:999px !important;font-weight:700 !important;line-height:1.25 !important;white-space:nowrap !important;pointer-events:none !important;background:#047857 !important;border:1.5px solid #a7f3d0 !important;color:#ecfdf5 !important;box-shadow:0 2px 8px rgba(0,0,0,0.6) !important;}',
      '.cb-sally-nav-box.cb-active .cb-sally-nav-pill{background:#b45309 !important;border-color:#fde68a !important;color:#fffbeb !important;}',
      '.cb-sally-callout{position:fixed !important;box-sizing:border-box !important;pointer-events:none !important;padding:4px 10px !important;border-radius:999px !important;font-weight:700 !important;line-height:1.3 !important;white-space:nowrap !important;background:rgba(15,23,42,0.9) !important;border:1.5px solid #34d399 !important;color:#ecfdf5 !important;box-shadow:0 3px 12px rgba(0,0,0,0.5) !important;}',
      '.cb-sally-callout.cb-active{border-color:#fbbf24 !important;color:#fef3c7 !important;}',
      '.cb-sally-deck-banner{position:fixed !important;box-sizing:border-box !important;pointer-events:none !important;padding:4px 10px !important;border-radius:6px !important;font-weight:700 !important;line-height:1.3 !important;white-space:nowrap !important;overflow:hidden !important;text-overflow:ellipsis !important;box-shadow:0 3px 10px rgba(0,0,0,0.45) !important;}',
      '.cb-sally-deck-banner.cb-ok{background:rgba(6,78,59,0.92) !important;border:1.5px solid #34d399 !important;color:#ecfdf5 !important;}',
      '.cb-sally-deck-banner.cb-warn{background:rgba(120,53,15,0.93) !important;border:1.5px solid #fbbf24 !important;color:#fef3c7 !important;}',
      '.cb-sally-deck-banner.cb-err{background:rgba(127,29,29,0.95) !important;border:2px solid #f87171 !important;color:#fef2f2 !important;box-shadow:0 0 14px rgba(239,68,68,0.58),0 3px 10px rgba(0,0,0,0.52) !important;}',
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
    var wrongSlots = Array.isArray(info.sameShipWrongSlots) ? info.sameShipWrongSlots : [];
    var rawMeta = ui.task && ui.task.__cb_last_filter_meta ? ui.task.__cb_last_filter_meta : null;
    var meta = (rawMeta && rawMeta.memShipId === info.memShipId && rawMeta.slotIndex === info.slotIndex && rawMeta.mode === state.equipMode) ? rawMeta : null;
    var formatSameShipAction = function(curIsEx, list, curLbl) {
      var first = list[0];
      var labels = list.map(function(x) { return x.label; }).join('、');
      if (curIsEx || first.isEx) {
        return '本舰 ' + labels + ' 已有该装备 · 涉及增设不可拖拽，请先点 × 卸下后再装';
      }
      return '本舰 ' + labels + ' 已有该装备 → 请直接拖动 ' + first.label + ' 与 ' + curLbl + ' 互换';
    };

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
        var hiddenProt = (meta && Array.isArray(meta.hiddenProtected) && meta.hiddenProtected.length > 0)
          ? meta.hiddenProtected
          : (Array.isArray(t.lockedHolders) ? t.lockedHolders : []);
        if (state.enabled && meta) {
          if (meta.shownFree > 0) {
            ui.locEl.className = 'cb-plan-hint cb-ok';
            var extraSelf = wrongSlots.length > 0 ? (' · 本舰' + wrongSlots[0].label + '也有') : '';
            ui.locEl.textContent = meta.shownOther > 0
              ? ('仓库空闲 ×' + meta.shownFree + '（置顶）· 其他舰装备排在后面' + extraSelf)
              : ('仓库空闲 ×' + meta.shownFree + '（已直接筛出）' + extraSelf);
          } else if (meta.shownOther > 0) {
            ui.locEl.className = 'cb-plan-hint cb-warn';
            if (wrongSlots.length > 0) {
              ui.locEl.textContent = '本舰 ' + wrongSlots[0].label + ' 已有（' + ((info.isEx || wrongSlots[0].isEx) ? '可先卸下再装' : '可直接拖动互换') + '）；列表为其他舰可用件';
            } else if (Array.isArray(t.holders) && t.holders.length > 0) {
              ui.locEl.textContent = '仓库无空闲 · 已直接列出 ' + t.holders.slice(0, 2).join('、') + ' 的装备';
            } else {
              ui.locEl.textContent = '仓库无空闲 · 已直接列出其他舰可用装备';
            }
          } else if (wrongSlots.length > 0) {
            ui.locEl.className = 'cb-plan-hint cb-warn';
            ui.locEl.textContent = formatSameShipAction(info.isEx, wrongSlots, slotLabel);
          } else if (hiddenProt.length > 0) {
            ui.locEl.className = 'cb-plan-hint cb-warn';
            ui.locEl.textContent = '无可用件（现有件已被方案内 ' + hiddenProt.slice(0, 2).join('、') + ' 占用，已隐藏防误拆）';
          } else {
            ui.locEl.className = 'cb-plan-hint cb-warn';
            ui.locEl.textContent = '当前仓库与其他舰均未找到可用件';
          }
        } else {
          if (t.freeCount > 0) {
            ui.locEl.className = 'cb-plan-hint cb-ok';
            ui.locEl.textContent = '仓库有空闲 ×' + t.freeCount + (wrongSlots.length > 0 ? (' · 本舰' + wrongSlots[0].label + '也有') : '');
          } else if (wrongSlots.length > 0) {
            ui.locEl.className = 'cb-plan-hint cb-warn';
            ui.locEl.textContent = formatSameShipAction(info.isEx, wrongSlots, slotLabel);
          } else if (Array.isArray(t.holders) && t.holders.length > 0) {
            ui.locEl.className = 'cb-plan-hint cb-warn';
            ui.locEl.textContent = '仓库无空闲 · 在 ' + t.holders.slice(0, 2).join('、');
          } else if (hiddenProt.length > 0) {
            ui.locEl.className = 'cb-plan-hint cb-warn';
            ui.locEl.textContent = '无可用件（已被方案内 ' + hiddenProt.slice(0, 2).join('、') + ' 占用）';
          } else {
            ui.locEl.className = 'cb-plan-hint cb-warn';
            ui.locEl.textContent = '当前仓库与其他舰均未找到可用件';
          }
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
        var shipHiddenProt = (meta && Array.isArray(meta.hiddenProtected)) ? meta.hiddenProtected : [];
        if (state.enabled && meta && meta.shownFree === 0 && meta.shownOther === 0) {
          ui.locEl.className = 'cb-plan-hint cb-warn';
          if (wrongSlots.length > 0) {
            var wLabels = wrongSlots.map(function(x) { return x.label; }).join('、');
            ui.locEl.textContent = '本舰 ' + wLabels + ' 已有错位装备 → 请先拖动调整槽位或点 × 卸下';
          } else if (shipHiddenProt.length > 0) {
            ui.locEl.textContent = '无可用件（其余件已被方案内 ' + shipHiddenProt.slice(0, 2).join('、') + ' 占用，已隐藏防误拆）';
          } else {
            ui.locEl.textContent = '当前仓库与其他舰均未找到可用件';
          }
        } else {
          ui.locEl.className = 'cb-plan-hint';
          ui.locEl.textContent = state.enabled
            ? ('已合并列出仓库空闲（置顶）与其他舰可用件' + (wrongSlots.length > 0 ? (' · 本舰' + wrongSlots[0].label + '另有错位件可拖动') : ''))
            : '';
        }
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
            var baseItems = freeItems.concat(otherItems);
            var protectedMap = getProtectedPlanEquipMap(info.memShipId, this);
            var pools = [
              { items: freeItems, isOther: false },
              { items: otherItems, isOther: true },
            ];
            var hiddenProtected = [];
            var seenHidden = Object.create(null);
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
                  var hitTargets = [];
                  for (var t = 0; t < info.targets.length; t++) {
                    if (slotMatchesTarget(slot, info.targets[t], ignoreEnhance)) hitTargets.push(info.targets[t]);
                  }
                  if (hitTargets.length > 0) {
                    if (isOther && smid > 0 && protectedMap[smid] && isProtectedEquipHardHidden(protectedMap[smid], hitTargets)) {
                      var pr = protectedMap[smid];
                      var hLbl = (pr.shipLabel || ('#' + pr.shipId)) + (pr.slotLabel ? (' ' + pr.slotLabel) : '');
                      if (!seenHidden[hLbl]) {
                        seenHidden[hLbl] = 1;
                        hiddenProtected.push(hLbl);
                      }
                      continue;
                    }
                    if (smid > 0) seenMem[smid] = 1;
                    arrOut.push({ entry: entry, isOther: isOther, score: scoreMatchedSlot(entry, isOther, info.targets, protectedMap), idx: seq++ });
                  }
                }
              }
              return arrOut;
            };
            var matched = baseItems.length > 0 ? collectMatched(false) : [];
            var hasSameShipExact = Array.isArray(info.sameShipWrongSlots) && info.sameShipWrongSlots.length > 0;
            if (matched.length === 0 && baseItems.length > 0 && !hasSameShipExact) matched = collectMatched(true);
            matched.sort(function(a, b) { return b.score - a.score || a.idx - b.idx; });
            var shownFree = 0;
            var shownOther = 0;
            var out = [];
            for (var m = 0; m < matched.length; m++) {
              if (matched[m].isOther) shownOther++; else shownFree++;
              out.push(matched[m].entry);
            }
            this.__cb_last_filter_meta = {
              memShipId: info.memShipId,
              slotIndex: info.slotIndex,
              mode: state.equipMode,
              shownFree: shownFree,
              shownOther: shownOther,
              hiddenProtected: hiddenProtected,
            };
            if (state.equipUi && state.equipUi.task === this) renderEquipUiContent(state.equipUi);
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
    if (adv.phase === 'wrong-map') cls += ' cb-wrong-map';
    else if (adv.phase === 'route') cls += ' cb-route';
    else if (adv.isBoss) cls += ' cb-boss';
    ui.el.className = cls;

    var nodeTag = adv.phase === 'wrong-map'
      ? ((adv.map || '?') + (adv.node ? (' · ' + adv.node + '点') : ''))
      : ((adv.map ? (adv.map + ' · ') : '') + (adv.node || '?') + '点' + (adv.isBoss ? ' (Boss)' : ''));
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
    if (state.disposed || !state.hintsEnabled || !adv || !adv.visible || !document.body || !findMainCanvasEl()) {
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

  // ============ 6. 出撃选图页面高亮 & 进错图/编成不符出击前拦截确认 ============

  function setGameClickGuard(val) {
    try {
      var root = state.ctx.root;
      if (root && root.view && typeof root.view === 'object') {
        root.view.clickGuard = Boolean(val);
      }
    } catch (_eCg) {}
  }

  function evaluateSortieGuardLocal(sallyGuide, mstId, deckId) {
    var mid = Number(mstId || 0);
    var did = Number(deckId || 0);
    if (!sallyGuide || !Array.isArray(sallyGuide.plans) || !sallyGuide.plans.length || !(mid > 10) || !(did > 0)) {
      return { status: 'none' };
    }
    if (Number(sallyGuide.combinedFlag || 0) > 0) {
      return { status: 'none' };
    }
    var areaId = Math.floor(mid / 10);
    var mapNo = mid % 10;
    var targetMap = areaId + '-' + mapNo;
    var plans = sallyGuide.plans;
    var plansForTarget = [];
    for (var i = 0; i < plans.length; i++) {
      var p = plans[i];
      if (!p || !Array.isArray(p.maps)) continue;
      for (var j = 0; j < p.maps.length; j++) {
        if (Number(p.maps[j].mstId) === mid) {
          plansForTarget.push(p);
          break;
        }
      }
    }
    plansForTarget.sort(function(a, b) {
      return (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0) || (a.planIndex - b.planIndex);
    });

    for (var ti = 0; ti < plansForTarget.length; ti++) {
      var tpOk = plansForTarget[ti];
      if (Array.isArray(tpOk.strictReadyDecks) && tpOk.strictReadyDecks.indexOf(did) !== -1) {
        return {
          status: 'ok',
          targetMap: targetMap,
          deckId: did,
          matchedPlan: tpOk,
          headline: '配队已就位',
          bannerText: '✓ ' + targetMap + ' · 第' + did + '舰队已就位' + (tpOk.supportText ? ' · ' + tpOk.supportText : ''), // (Wave 104 M3)
          reasons: [],
        };
      }
    }

    var dm = (sallyGuide.deckMatches && sallyGuide.deckMatches[String(did)]) || { strictPlans: [], shipMatchPlans: [] };
    var pickOtherPlan = function(indices) {
      if (!Array.isArray(indices) || !indices.length) return null;
      var cands = [];
      for (var k = 0; k < indices.length; k++) {
        var cp = plans[indices[k]];
        if (!cp || !Array.isArray(cp.maps) || !cp.maps.length) continue;
        var hasTarget = false;
        for (var m = 0; m < cp.maps.length; m++) {
          if (Number(cp.maps[m].mstId) === mid) { hasTarget = true; break; }
        }
        if (!hasTarget) cands.push(cp);
      }
      if (!cands.length) return null;
      cands.sort(function(a, b) {
        return (b.isActive ? 1 : 0) - (a.isActive ? 1 : 0) || (a.planIndex - b.planIndex);
      });
      return cands[0];
    };

    var otherStrict = pickOtherPlan(dm.strictPlans);
    var otherShip = otherStrict || pickOtherPlan(dm.shipMatchPlans);
    if (otherShip) {
      var expMap = otherShip.maps[0].map;
      var expMapNames = [];
      for (var em = 0; em < otherShip.maps.length; em++) expMapNames.push(otherShip.maps[em].map);
      var reasons = [
        '第 ' + did + ' 舰队当前' + (otherStrict ? '舰船与装备完全匹配' : '舰船编成匹配') + '：' + otherShip.title + '（目标海域 ' + expMapNames.join('/') + '）',
      ];
      if (plansForTarget.length > 0) {
        var tp0 = plansForTarget[0];
        var trReason = tp0.deckReasons && tp0.deckReasons[String(did)];
        if (trReason) reasons.push(targetMap + ' 方案不符：' + trReason);
        if (Array.isArray(tp0.strictReadyDecks)) {
          for (var ad = 0; ad < tp0.strictReadyDecks.length; ad++) {
            if (tp0.strictReadyDecks[ad] !== did) {
              reasons.push('提示：第 ' + tp0.strictReadyDecks[ad] + ' 舰队已按 ' + targetMap + ' 方案就位');
              break;
            }
          }
        }
      }
      return {
        status: 'wrong-map',
        isStrict: Boolean(otherStrict),
        targetMap: targetMap,
        deckId: did,
        expectedMap: expMap,
        expectedPlan: otherShip,
        headline: '疑似进错图！',
        summary: '第 ' + did + ' 舰队配置对应 ' + expMap + '，即将出击 ' + targetMap,
        bannerText: '⚠ 疑似进错图！第' + did + '舰队配的是 ' + expMap + '（当前 ' + targetMap + '）',
        reasons: reasons,
      };
    }

    if (plansForTarget.length > 0) {
      var tp = plansForTarget[0];
      var altReady = 0;
      var altShips = 0;
      if (Array.isArray(tp.strictReadyDecks)) {
        for (var rdi = 0; rdi < tp.strictReadyDecks.length; rdi++) {
          if (tp.strictReadyDecks[rdi] !== did) { altReady = tp.strictReadyDecks[rdi]; break; }
        }
      }
      if (!altReady && Array.isArray(tp.shipsMatchDecks)) {
        for (var sdi = 0; sdi < tp.shipsMatchDecks.length; sdi++) {
          if (tp.shipsMatchDecks[sdi] !== did) { altShips = tp.shipsMatchDecks[sdi]; break; }
        }
      }
      var altDeck = altReady || altShips;
      var mismatchReason = (tp.deckReasons && tp.deckReasons[String(did)]) || '舰船或装备未就位';
      if (altDeck) {
        return {
          status: 'wrong-deck',
          targetMap: targetMap,
          deckId: did,
          expectedDeck: altDeck,
          expectedPlan: tp,
          headline: '疑似选错舰队！',
          summary: targetMap + ' 方案在 第 ' + altDeck + ' 舰队，当前选择了 第 ' + did + ' 舰队',
          bannerText: '⚠ 疑似选错舰队！' + targetMap + ' 方案在 第' + altDeck + '舰队',
          reasons: [
            targetMap + ' 方案（' + tp.title + '）的编成位于 第 ' + altDeck + ' 舰队' + (altReady ? '（舰船与装备已就位）' : ''),
            '当前 第 ' + did + ' 舰队不符：' + mismatchReason,
          ],
        };
      }
      return {
        status: 'mismatch',
        targetMap: targetMap,
        deckId: did,
        expectedPlan: tp,
        headline: '舰队/配装与方案不符',
        summary: '第 ' + did + ' 舰队尚未按 ' + targetMap + ' 方案配齐',
        bannerText: '⚠ ' + targetMap + ' 方案不符：' + mismatchReason,
        reasons: [
          '目标海域 ' + targetMap + ' 对应方案：' + tp.title,
          '不符原因：' + mismatchReason,
        ],
      };
    }

    return { status: 'none', targetMap: targetMap, deckId: did };
  }

  function resetModalFlow(el) {
    if (!el || !el.style) return;
    setImp(el, 'position', 'static');
    setImp(el, 'margin', '0');
    setImp(el, 'padding', '0');
    setImp(el, 'border', '0');
    setImp(el, 'box-sizing', 'border-box');
    setImp(el, 'line-height', '1.42');
    setImp(el, 'vertical-align', 'baseline');
    setImp(el, 'text-shadow', 'none');
    setImp(el, 'letter-spacing', 'normal');
  }

  function hideSallyGuardModal() {
    if (state.sallyModal && state.sallyModal.backdrop) {
      setImp(state.sallyModal.backdrop, 'display', 'none');
    }
  }

  function cancelSallyGuardModal() {
    var m = state.sallyModal;
    if (m) m.pending = null;
    hideSallyGuardModal();
    setGameClickGuard(false);
    armClickGuard(260);
  }

  function confirmSallyGuardModal() {
    var m = state.sallyModal;
    var p = m ? m.pending : null;
    if (m) m.pending = null;
    hideSallyGuardModal();
    setGameClickGuard(false);
    if (p && typeof p.origFn === 'function') {
      try {
        p.origFn.apply(p.ctx, p.args);
      } catch (_eGo) {}
    }
  }

  function ensureSallyGuardModal() {
    if (state.sallyModal && state.sallyModal.backdrop && state.sallyModal.backdrop.parentNode) {
      return state.sallyModal;
    }
    var mount = document.body || document.documentElement;
    if (!mount) return null;
    try {
      var stale = document.getElementById('__cb_sally_guard_modal');
      if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
    } catch (_eSm) {}

    var bd = document.createElement('div');
    bd.id = '__cb_sally_guard_modal';
    setImp(bd, 'position', 'fixed');
    setImp(bd, 'left', '0');
    setImp(bd, 'top', '0');
    setImp(bd, 'width', '100%');
    setImp(bd, 'height', '100%');
    setImp(bd, 'z-index', '2147483646');
    setImp(bd, 'display', 'none');
    setImp(bd, 'align-items', 'center');
    setImp(bd, 'justify-content', 'center');
    setImp(bd, 'background', 'rgba(12, 10, 8, 0.54)');
    setImp(bd, 'pointer-events', 'auto');
    setImp(bd, 'font-family', '"Microsoft YaHei", "PingFang SC", "Hiragino Sans GB", sans-serif');

    var box = document.createElement('span');
    resetModalFlow(box);
    setImp(box, 'display', 'block');
    setImp(box, 'width', '420px');
    setImp(box, 'max-width', '92%');
    setImp(box, 'background', 'linear-gradient(180deg, #f6f0e4 0%, #ede4d2 100%)');
    setImp(box, 'border', '4px solid #8b2622');
    setImp(box, 'border-radius', '4px');
    setImp(box, 'padding', '16px 18px 15px');
    setImp(box, 'color', '#2e251d');
    setImp(box, 'box-shadow', 'inset 0 0 0 1.5px #c5b284, inset 0 0 0 3px rgba(255, 252, 244, 0.45), 0 0 0 1px #471412, 0 10px 26px rgba(0, 0, 0, 0.55)');
    setImp(box, 'text-align', 'left');

    var header = document.createElement('span');
    resetModalFlow(header);
    setImp(header, 'display', 'flex');
    setImp(header, 'align-items', 'center');
    setImp(header, 'gap', '8px');
    setImp(header, 'padding-bottom', '8px');
    setImp(header, 'margin-bottom', '9px');
    setImp(header, 'border-bottom', '1px solid rgba(139, 38, 34, 0.28)');

    var iconWrap = document.createElement('span');
    resetModalFlow(iconWrap);
    setImp(iconWrap, 'display', 'inline-flex');
    setImp(iconWrap, 'align-items', 'center');
    setImp(iconWrap, 'justify-content', 'center');
    setImp(iconWrap, 'flex-shrink', '0');
    setImp(iconWrap, 'width', '22px');
    setImp(iconWrap, 'height', '22px');
    setImp(iconWrap, 'border-radius', '50%');
    setImp(iconWrap, 'background', '#b91c1c');
    setImp(iconWrap, 'color', '#fff8ec');
    setImp(iconWrap, 'font-size', '13px');
    setImp(iconWrap, 'font-weight', '700');
    iconWrap.textContent = '!';
    header.appendChild(iconWrap);

    var titleEl = document.createElement('span');
    resetModalFlow(titleEl);
    setImp(titleEl, 'display', 'block');
    setImp(titleEl, 'font-size', '15px');
    setImp(titleEl, 'font-weight', '700');
    setImp(titleEl, 'color', '#991b1b');
    header.appendChild(titleEl);
    box.appendChild(header);

    var subEl = document.createElement('span');
    resetModalFlow(subEl);
    setImp(subEl, 'display', 'block');
    setImp(subEl, 'font-size', '13px');
    setImp(subEl, 'font-weight', '700');
    setImp(subEl, 'color', '#3f3224');
    setImp(subEl, 'margin-bottom', '9px');
    box.appendChild(subEl);

    var reasonsEl = document.createElement('span');
    resetModalFlow(reasonsEl);
    setImp(reasonsEl, 'display', 'flex');
    setImp(reasonsEl, 'flex-direction', 'column');
    setImp(reasonsEl, 'gap', '5px');
    setImp(reasonsEl, 'padding', '8px 10px');
    setImp(reasonsEl, 'border-radius', '3px');
    setImp(reasonsEl, 'background', 'rgba(138, 118, 88, 0.12)');
    setImp(reasonsEl, 'border', '1px solid rgba(146, 124, 92, 0.48)');
    setImp(reasonsEl, 'margin-bottom', '14px');
    setImp(reasonsEl, 'max-height', '180px');
    setImp(reasonsEl, 'overflow-y', 'auto');
    box.appendChild(reasonsEl);

    var btnRow = document.createElement('span');
    resetModalFlow(btnRow);
    setImp(btnRow, 'display', 'flex');
    setImp(btnRow, 'align-items', 'center');
    setImp(btnRow, 'gap', '12px');
    setImp(btnRow, 'justify-content', 'flex-end');

    var cancelBtn = document.createElement('button');
    resetModalFlow(cancelBtn);
    cancelBtn.type = 'button';
    cancelBtn.textContent = '取消返回';
    setImp(cancelBtn, 'flex', '1.35');
    setImp(cancelBtn, 'height', '36px');
    setImp(cancelBtn, 'border-radius', '3px');
    setImp(cancelBtn, 'border', '1.5px solid #1e4244');
    setImp(cancelBtn, 'background', 'linear-gradient(180deg, #4b8f8e 0%, #356e70 55%, #2a5b5e 100%)');
    setImp(cancelBtn, 'box-shadow', 'inset 0 1px 0 rgba(255, 255, 255, 0.28), 0 1px 2px rgba(0, 0, 0, 0.28)');
    setImp(cancelBtn, 'color', '#fcf9f0');
    setImp(cancelBtn, 'font-size', '13.5px');
    setImp(cancelBtn, 'font-weight', '700');
    setImp(cancelBtn, 'cursor', 'pointer');
    cancelBtn.addEventListener('click', function(e) {
      if (e && e.preventDefault) e.preventDefault();
      if (e && e.stopPropagation) e.stopPropagation();
      if (e && e.stopImmediatePropagation) e.stopImmediatePropagation();
      cancelSallyGuardModal();
    });

    var okBtn = document.createElement('button');
    resetModalFlow(okBtn);
    okBtn.type = 'button';
    okBtn.textContent = '仍要出击';
    setImp(okBtn, 'flex', '1');
    setImp(okBtn, 'height', '33px');
    setImp(okBtn, 'padding', '0 12px');
    setImp(okBtn, 'border-radius', '3px');
    setImp(okBtn, 'border', '1.5px solid #6e3814');
    setImp(okBtn, 'background', 'linear-gradient(180deg, #c97b38 0%, #a95c22 55%, #904b18 100%)');
    setImp(okBtn, 'box-shadow', 'inset 0 1px 0 rgba(255, 244, 224, 0.28), 0 1px 2px rgba(0, 0, 0, 0.24)');
    setImp(okBtn, 'color', '#fff8eb');
    setImp(okBtn, 'font-size', '12.5px');
    setImp(okBtn, 'font-weight', '600');
    setImp(okBtn, 'cursor', 'pointer');
    okBtn.addEventListener('click', function(e) {
      if (e && e.preventDefault) e.preventDefault();
      if (e && e.stopPropagation) e.stopPropagation();
      if (e && e.stopImmediatePropagation) e.stopImmediatePropagation();
      confirmSallyGuardModal();
    });

    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(okBtn);
    box.appendChild(btnRow);
    bd.appendChild(box);

    var absorb = function(e) {
      if (!e) return;
      if (e.stopPropagation) e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      if (e.target === bd || e.type === 'wheel' || e.type === 'contextmenu') {
        if (e.preventDefault) e.preventDefault();
      }
    };
    var evs = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchend', 'wheel', 'contextmenu'];
    for (var ei = 0; ei < evs.length; ei++) {
      bd.addEventListener(evs[ei], absorb, false);
    }
    bd.addEventListener('click', function(e) {
      if (e && e.stopPropagation) e.stopPropagation();
      if (e && e.stopImmediatePropagation) e.stopImmediatePropagation();
      if (e && e.target === bd) cancelSallyGuardModal();
    });

    mount.appendChild(bd);
    state.sallyModal = {
      backdrop: bd,
      box: box,
      titleEl: titleEl,
      subEl: subEl,
      reasonsEl: reasonsEl,
      cancelBtn: cancelBtn,
      okBtn: okBtn,
      pending: null,
    };

    if (!state.sallyKeyHandler && typeof window.addEventListener === 'function') {
      state.sallyKeyHandler = function(e) {
        if (!state.sallyModal || !state.sallyModal.pending || !e) return;
        if (e.key === 'Escape' || e.keyCode === 27) {
          if (e.preventDefault) e.preventDefault();
          if (e.stopPropagation) e.stopPropagation();
          cancelSallyGuardModal();
        }
      };
      window.addEventListener('keydown', state.sallyKeyHandler, true);
    }
    return state.sallyModal;
  }

  function openSallyGuardModal(guard, origFn, ctx, args) {
    var m = ensureSallyGuardModal();
    if (!m) {
      if (typeof origFn === 'function') origFn.apply(ctx, args);
      return;
    }
    setGameClickGuard(true);
    m.pending = { origFn: origFn, ctx: ctx, args: args, guard: guard };
    var isHardWrong = guard.status === 'wrong-map';
    setImp(m.box, 'border', isHardWrong ? '4px solid #991b1b' : '4px solid #9a5b13');
    setImp(m.titleEl, 'color', isHardWrong ? '#991b1b' : '#854d0e');
    m.titleEl.textContent = (guard.headline || '疑似进错图！') + ' 是否确定出击？';
    m.subEl.textContent = '第 ' + guard.deckId + ' 舰队  →  海域 ' + guard.targetMap;
    m.reasonsEl.innerHTML = '';
    var reasons = Array.isArray(guard.reasons) ? guard.reasons : [];
    for (var i = 0; i < reasons.length; i++) {
      var row = document.createElement('span');
      resetModalFlow(row);
      row.textContent = '· ' + String(reasons[i]);
      setImp(row, 'display', 'block');
      setImp(row, 'font-size', '12.5px');
      setImp(row, 'color', i === 0 ? '#7c241d' : '#4c3e30');
      setImp(row, 'font-weight', i === 0 ? '700' : '600');
      m.reasonsEl.appendChild(row);
    }
    setImp(m.backdrop, 'display', 'flex');
  }

  function disposeSallyGuardModal() {
    if (state.sallyKeyHandler && typeof window.removeEventListener === 'function') {
      try { window.removeEventListener('keydown', state.sallyKeyHandler, true); } catch (_eRk) {}
      state.sallyKeyHandler = null;
    }
    if (state.sallyModal) {
      if (state.sallyModal.pending) {
        state.sallyModal.pending = null;
        setGameClickGuard(false);
      }
      try {
        if (state.sallyModal.backdrop && state.sallyModal.backdrop.parentNode) {
          state.sallyModal.backdrop.parentNode.removeChild(state.sallyModal.backdrop);
        }
      } catch (_eRm) {}
      state.sallyModal = null;
    }
  }

  function unwrapSallyGoFn(fn) {
    var cur = fn;
    var guard = 0;
    while (cur && cur.__cb_sally_go && typeof cur.__cb_sally_go_orig === 'function' && guard < 8) {
      cur = cur.__cb_sally_go_orig;
      guard++;
    }
    return cur;
  }

  function isGuardActionable(guard) {
    if (!guard || guard.status === 'none' || guard.status === 'ok') return false;
    if (state.showMismatchHints) {
      return guard.status === 'wrong-map' || guard.status === 'wrong-deck' || guard.status === 'mismatch';
    }
    // 「不符提示关」时，仅当当前舰队已严格配齐另一海域方案却点错图才弹红框拦截，黄色不符提示全部隐藏
    return guard.status === 'wrong-map' && Boolean(guard.isStrict);
  }

  function wrapSallyGoCallback(fn) {
    if (typeof fn !== 'function') return fn;
    if (fn.__cb_sally_go && fn.__cb_ver === ENGINE_VER) return fn;
    var origFn = unwrapSallyGoFn(fn);
    var wrapped = function(mstId, deckId) {
      if (!state.disposed && state.hintsEnabled && Number(deckId) > 0 && state.sallyGuide) {
        var guard = evaluateSortieGuardLocal(state.sallyGuide, mstId, deckId);
        if (isGuardActionable(guard)) {
          openSallyGuardModal(guard, origFn, this, Array.prototype.slice.call(arguments));
          return;
        }
      }
      return origFn.apply(this, arguments);
    };
    wrapped.__cb_sally_go = true;
    wrapped.__cb_ver = ENGINE_VER;
    wrapped.__cb_sally_go_orig = origFn;
    return wrapped;
  }

  function restoreSallyViewHooks(view) {
    if (!view || typeof view !== 'object') return;
    try {
      if (view._onGo && view._onGo.__cb_sally_go) {
        view._onGo = unwrapSallyGoFn(view._onGo);
      }
    } catch (_eR1) {}
    try {
      if (view._deckSelectPanel && view._deckSelectPanel._cb && view._deckSelectPanel._cb.__cb_sally_go) {
        view._deckSelectPanel._cb = unwrapSallyGoFn(view._deckSelectPanel._cb);
      }
    } catch (_eR2) {}
  }

  function installSallyViewHooks(view) {
    if (!isSallySortieViewNode(view)) return;
    if (typeof view._onGo === 'function' && !(view._onGo.__cb_sally_go && view._onGo.__cb_ver === ENGINE_VER)) {
      view._onGo = wrapSallyGoCallback(view._onGo);
    }
    if (view._deckSelectPanel && !view._deckSelectPanel._destroyed && typeof view._deckSelectPanel._cb === 'function') {
      if (!(view._deckSelectPanel._cb.__cb_sally_go && view._deckSelectPanel._cb.__cb_ver === ENGINE_VER)) {
        view._deckSelectPanel._cb = wrapSallyGoCallback(view._deckSelectPanel._cb);
      }
    }
  }

  function handleDiscoveredSallyView(view) {
    if (!isSallySortieViewNode(view)) return;
    state.activeSallyView = view;
    installSallyViewHooks(view);
    syncSallyUi();
  }

  function isNodeTreeVisible(node) {
    if (!node || node._destroyed || !node.parent) return false;
    var cur = node;
    var depth = 0;
    while (cur && depth < 16) {
      if (cur._destroyed || cur.visible === false || cur.worldVisible === false || cur.renderable === false) return false;
      if (typeof cur.alpha === 'number' && cur.alpha <= 0.01) return false;
      cur = cur.parent;
      depth++;
    }
    return true;
  }

  function getPixiNodePosReadOnly(node) {
    if (!node || node._destroyed) return null;
    // 优先直接读取 PIXI 渲染器已缓存的只读 worldTransform.tx/ty，绝不调用 getLocalBounds/updateTransform，避免破坏 PIXI v4 子节点命中区
    var wt = node.worldTransform;
    if (wt && typeof wt.tx === 'number' && typeof wt.ty === 'number' && isFinite(wt.tx) && isFinite(wt.ty)) {
      if (wt.tx !== 0 || wt.ty !== 0 || (!node.x && !node.y)) {
        return { x: wt.tx, y: wt.ty };
      }
    }
    var x = 0;
    var y = 0;
    var cur = node;
    var depth = 0;
    while (cur && depth < 16) {
      if (typeof cur.x === 'number' && isFinite(cur.x)) x += cur.x;
      if (typeof cur.y === 'number' && isFinite(cur.y)) y += cur.y;
      cur = cur.parent;
      depth++;
    }
    return { x: x, y: y };
  }

  function getPixiNodeRect(node, fallbackW, fallbackH) {
    var pos = getPixiNodePosReadOnly(node);
    if (!pos) return null;
    var w = 0;
    var h = 0;
    // 仅从 Sprite 的只读 texture.orig / frame 读取尺寸，绝不访问 Container.width/height（PIXI v4 会调 getLocalBounds 临时置空 parent 导致子节点 worldTransform 偏移、点击穿透到 cancelArea！）
    var tex = node.texture || node._texture || null;
    if (tex) {
      var srcRect = (tex.orig && tex.orig.width > 12 && tex.orig.height > 12) ? tex.orig : (tex.frame || null);
      if (srcRect && srcRect.width > 12 && srcRect.height > 12) {
        var scX = node.scale && typeof node.scale.x === 'number' ? Math.abs(node.scale.x) : 1;
        var scY = node.scale && typeof node.scale.y === 'number' ? Math.abs(node.scale.y) : 1;
        w = srcRect.width * (scX || 1);
        h = srcRect.height * (scY || 1);
      }
    }
    if (!(w > 12)) w = fallbackW;
    if (!(h > 12)) h = fallbackH;
    return { x: pos.x, y: pos.y, w: w, h: h };
  }

  function unmountSallyUi() {
    var ui = state.sallyUi;
    if (!ui) return;
    ui.disposed = true;
    state.sallyUi = null;
    try { if (ui.rafId) cancelAnimationFrame(ui.rafId); } catch (_e0) {}
    try { if (ui.root && ui.root.parentNode) ui.root.parentNode.removeChild(ui.root); } catch (_e1) {}
  }

  function renderSallyOverlayFrame(ui) {
    if (!ui || ui.disposed) return;
    var view = state.activeSallyView;
    if (state.disposed || !view || view._destroyed || !view.parent || !view._area_icons || !view._layout) {
      state.activeSallyView = null;
      unmountSallyUi();
      return;
    }
    installSallyViewHooks(view);
    var guide = state.sallyGuide;
    if (!state.hintsEnabled || !guide || !isNodeTreeVisible(view)) {
      if (ui.lastSig !== 'hidden') {
        ui.lastSig = 'hidden';
        ui.root.innerHTML = '';
      }
      return;
    }

    var rect = getCanvasRect();
    var sx = rect.width / 1200;
    var sy = rect.height / 720;
    var sc = Math.min(sx, sy);
    var fsBase = Math.max(10, Math.round(11.5 * sc * 10) / 10);

    var deckWrap = view._deckSelectPanel && !view._deckSelectPanel._destroyed ? view._deckSelectPanel : null;
    var detailOpen = Boolean(
      view._detailPanel && !view._detailPanel._destroyed && view._detailPanel.visible &&
      (typeof view._detailPanel.x !== 'number' || view._detailPanel.x < 1180)
    );
    var airOpen = Boolean(view._airunit_layer && !view._airunit_layer._destroyed && view._airunit_layer.visible !== false);

    var items = [];

    if (deckWrap && deckWrap._panel && !deckWrap._panel._destroyed) {
      var panel = deckWrap._panel;
      var pRect = getPixiNodeRect(panel, 690, 600);
      var mstId = panel._selected_map ? Number(panel._selected_map.mst_id || 0) : 0;
      var deckId = Number(panel._deck_id || 0);
      if (pRect && pRect.x < 1160 && mstId > 10 && deckId > 0) {
        var guard = evaluateSortieGuardLocal(guide, mstId, deckId);
        var showDeckBanner = guard.status === 'ok' || isGuardActionable(guard);
        if (showDeckBanner && guard.bannerText) {
          var tone = guard.status === 'ok' ? 'cb-ok' : (guard.status === 'wrong-map' ? 'cb-err' : 'cb-warn');
          items.push({
            kind: 'deck',
            tone: tone,
            text: guard.bannerText,
            left: (rect.left + (pRect.x + 266) * sx).toFixed(1),
            top: (rect.top + (pRect.y + 8) * sy).toFixed(1),
            maxW: Math.max(160, Math.round(414 * sx)) + 'px',
            fs: Math.max(10.5, Math.round(12 * sc * 10) / 10) + 'px',
          });
        }
      }
    } else if (!detailOpen && !airOpen) {
      var rawHighlights = Array.isArray(guide.mapHighlights) ? guide.mapHighlights : [];
      var highlights = state.showMismatchHints
        ? rawHighlights
        : rawHighlights.filter(function(h) { return h && h.priority === 'ready'; });
      if (highlights.length > 0) {
        var hlByMst = Object.create(null);
        var hlByArea = Object.create(null);
        for (var hi = 0; hi < highlights.length; hi++) {
          var hl = highlights[hi];
          hlByMst[String(hl.mstId)] = hl;
          var ak = String(hl.areaId);
          if (!hlByArea[ak]) {
            hlByArea[ak] = { priority: hl.priority, maps: [], items: [] };
          } else if (hl.priority === 'ready') {
            hlByArea[ak].priority = 'ready';
          }
          hlByArea[ak].maps.push(hl.map);
          hlByArea[ak].items.push(hl);
        }

        var selectedAreaId = Number(view._selected_area_id || 0);

        // 1) 底部海域切换按钮（自动跟随 1-7 非连续排序与活动海域）
        var areaBtns = view._area_icons && Array.isArray(view._area_icons._btns) ? view._area_icons._btns : [];
        for (var bi = 0; bi < areaBtns.length; bi++) {
          var ab = areaBtns[bi];
          if (!ab || ab._destroyed || ab.visible === false) continue;
          var aid = Number(ab.area_id != null ? ab.area_id : (ab._area_id || 0));
          var aInfo = hlByArea[String(aid)];
          if (!aInfo) continue;
          var aRect = getPixiNodeRect(ab, 86, 46);
          if (!aRect) continue;
          var aMapsTxt = aInfo.maps.slice(0, 2).join('/');
          items.push({
            kind: 'area',
            priority: aInfo.priority,
            text: (aid === selectedAreaId ? '★ ' : '▼ ') + aMapsTxt,
            left: (rect.left + (aRect.x - 2) * sx).toFixed(1),
            top: (rect.top + (aRect.y - 2) * sy).toFixed(1),
            w: ((aRect.w + 4) * sx).toFixed(1),
            h: ((aRect.h + 4) * sy).toFixed(1),
            fs: Math.max(9.5, Math.round(10.5 * sc * 10) / 10) + 'px',
          });
        }

        // 2) 当前海域内的目标地图缩略图（支持常规 X-1..X-4 与 EO X-5..X-6）
        var layout = view._layout;
        var content = layout && layout._content && !layout._content._destroyed ? layout._content : null;
        var maps = content && Array.isArray(content._maps) ? content._maps : [];
        var shownMsts = Object.create(null);
        for (var mi = 0; mi < maps.length; mi++) {
          var thumb = maps[mi];
          if (!thumb || thumb._destroyed || thumb.visible === false) continue;
          var tmst = Number(thumb.mst_id != null ? thumb.mst_id : (thumb._mst_id || 0));
          var mHl = hlByMst[String(tmst)];
          if (!mHl) continue;
          shownMsts[String(tmst)] = 1;
          var isEoLayout = Number(thumb._type || 4) === 3;
          var mRect = getPixiNodeRect(thumb._image || thumb, isEoLayout ? 884 : 480, isEoLayout ? 132 : 196);
          if (!mRect) continue;
          items.push({
            kind: 'map',
            priority: mHl.priority,
            text: mHl.badgeText || ('当前方案 ' + mHl.map),
            left: (rect.left + (mRect.x - 2) * sx).toFixed(1),
            top: (rect.top + (mRect.y - 2) * sy).toFixed(1),
            w: ((mRect.w + 4) * sx).toFixed(1),
            h: ((mRect.h + 4) * sy).toFixed(1),
            fs: fsBase + 'px',
          });
        }

        // 3) 若目标在同海域的另一页（EO 扩展作战 X-5/X-6 或 返回常规 X-1..X-4），高亮翻页按钮
        var curAreaHl = hlByArea[String(selectedAreaId)];
        if (curAreaHl && content) {
          var curOffset = Number(content.offset != null ? content.offset : (content._offset || 0));
          var hiddenEo = [];
          var hiddenNormal = [];
          for (var ci = 0; ci < curAreaHl.items.length; ci++) {
            var ch = curAreaHl.items[ci];
            if (shownMsts[String(ch.mstId)]) continue;
            if (ch.mapNo >= 5) hiddenEo.push(ch);
            else hiddenNormal.push(ch);
          }
          if (curOffset === 0 && hiddenEo.length > 0 && layout._next_btn && layout._next_btn.visible !== false && !layout._next_btn._destroyed) {
            var nTarget = layout._next_btn._content || layout._next_btn;
            var nRect = getPixiNodeRect(nTarget, 110, 125);
            if (nRect) {
              items.push({
                kind: 'nav',
                priority: hiddenEo[0].priority,
                text: '▶ 进扩展 ' + hiddenEo.map(function(x) { return x.map; }).slice(0, 2).join('/'),
                left: (rect.left + (nRect.x - 3) * sx).toFixed(1),
                top: (rect.top + (nRect.y - 3) * sy).toFixed(1),
                w: ((nRect.w + 6) * sx).toFixed(1),
                h: ((nRect.h + 6) * sy).toFixed(1),
                fs: Math.max(10, Math.round(11 * sc * 10) / 10) + 'px',
              });
            }
          }
          if (curOffset > 0 && hiddenNormal.length > 0 && layout._back_btn && layout._back_btn.visible !== false && !layout._back_btn._destroyed) {
            var bTarget = layout._back_btn._content || layout._back_btn;
            var bRect = getPixiNodeRect(bTarget, 48, 125);
            if (bRect) {
              items.push({
                kind: 'nav',
                priority: hiddenNormal[0].priority,
                text: '◀ 返回 ' + hiddenNormal.map(function(x) { return x.map; }).slice(0, 2).join('/'),
                left: (rect.left + (bRect.x - 3) * sx).toFixed(1),
                top: (rect.top + (bRect.y - 3) * sy).toFixed(1),
                w: ((bRect.w + 6) * sx).toFixed(1),
                h: ((bRect.h + 6) * sy).toFixed(1),
                fs: Math.max(10, Math.round(11 * sc * 10) / 10) + 'px',
              });
            }
          }
        }

        // 4) 若当前所在大海域不包含任何目标图，在顶部空区提醒应切换的海域
        if (selectedAreaId > 0 && !curAreaHl) {
          var primary = highlights[0];
          var callTxt = (primary.priority === 'ready' ? '★ 当前方案 ' : '当前方案 ') +
            primary.map + '（请点击下方 第' + primary.areaId + '海域）';
          items.push({
            kind: 'callout',
            priority: primary.priority,
            text: callTxt,
            left: (rect.left + 468 * sx).toFixed(1),
            top: (rect.top + 114 * sy).toFixed(1),
            fs: Math.max(10.5, Math.round(12 * sc * 10) / 10) + 'px',
          });
        }
      }
    }

    var sig = JSON.stringify(items);
    if (sig === ui.lastSig) return;
    ui.lastSig = sig;
    ui.root.innerHTML = '';

    for (var ii = 0; ii < items.length; ii++) {
      var it = items[ii];
      if (it.kind === 'map') {
        var box = document.createElement('div');
        box.className = 'cb-sally-map-box ' + (it.priority === 'ready' ? 'cb-ready' : 'cb-active');
        setImp(box, 'left', it.left + 'px');
        setImp(box, 'top', it.top + 'px');
        setImp(box, 'width', it.w + 'px');
        setImp(box, 'height', it.h + 'px');
        var badge = document.createElement('span');
        badge.className = 'cb-sally-map-badge';
        setImp(badge, 'font-size', it.fs);
        badge.textContent = it.text;
        box.appendChild(badge);
        ui.root.appendChild(box);
      } else if (it.kind === 'area') {
        var abox = document.createElement('div');
        abox.className = 'cb-sally-area-box ' + (it.priority === 'ready' ? 'cb-ready' : 'cb-active');
        setImp(abox, 'left', it.left + 'px');
        setImp(abox, 'top', it.top + 'px');
        setImp(abox, 'width', it.w + 'px');
        setImp(abox, 'height', it.h + 'px');
        var apill = document.createElement('span');
        apill.className = 'cb-sally-area-pill';
        setImp(apill, 'font-size', it.fs);
        apill.textContent = it.text;
        abox.appendChild(apill);
        ui.root.appendChild(abox);
      } else if (it.kind === 'nav') {
        var nbox = document.createElement('div');
        nbox.className = 'cb-sally-nav-box' + (it.priority === 'ready' ? '' : ' cb-active');
        setImp(nbox, 'left', it.left + 'px');
        setImp(nbox, 'top', it.top + 'px');
        setImp(nbox, 'width', it.w + 'px');
        setImp(nbox, 'height', it.h + 'px');
        var npill = document.createElement('span');
        npill.className = 'cb-sally-nav-pill';
        setImp(npill, 'font-size', it.fs);
        npill.textContent = it.text;
        nbox.appendChild(npill);
        ui.root.appendChild(nbox);
      } else if (it.kind === 'callout') {
        var call = document.createElement('div');
        call.className = 'cb-sally-callout' + (it.priority === 'ready' ? '' : ' cb-active');
        setImp(call, 'left', it.left + 'px');
        setImp(call, 'top', it.top + 'px');
        setImp(call, 'font-size', it.fs);
        call.textContent = it.text;
        ui.root.appendChild(call);
      } else if (it.kind === 'deck') {
        var db = document.createElement('div');
        db.className = 'cb-sally-deck-banner ' + it.tone;
        setImp(db, 'left', it.left + 'px');
        setImp(db, 'top', it.top + 'px');
        setImp(db, 'max-width', it.maxW);
        setImp(db, 'font-size', it.fs);
        db.textContent = it.text;
        ui.root.appendChild(db);
      }
    }
  }

  function syncSallyUi() {
    var view = state.activeSallyView;
    if (state.disposed || !view || view._destroyed || !view.parent || !document.body || !findMainCanvasEl()) {
      if (view && (view._destroyed || !view.parent)) state.activeSallyView = null;
      unmountSallyUi();
      return;
    }
    installSallyViewHooks(view);
    if (!state.hintsEnabled || !state.sallyGuide) {
      if (state.sallyModal && state.sallyModal.pending) cancelSallyGuardModal();
      unmountSallyUi();
      return;
    }
    ensureStyles();
    if (!state.sallyUi || state.sallyUi.disposed) {
      try {
        var stale = document.getElementById('__cb_sally_overlay');
        if (stale && stale.parentNode) stale.parentNode.removeChild(stale);
      } catch (_eSt) {}
      var rootEl = document.createElement('div');
      rootEl.id = '__cb_sally_overlay';
      rootEl.className = 'cb-sally-root';
      document.body.appendChild(rootEl);
      var ui = { root: rootEl, rafId: 0, lastSig: '', disposed: false };
      state.sallyUi = ui;
      renderSallyOverlayFrame(ui);
      if (typeof requestAnimationFrame === 'function') {
        var tickSally = function() {
          if (state.sallyUi !== ui || ui.disposed) return;
          renderSallyOverlayFrame(ui);
          ui.rafId = requestAnimationFrame(tickSally);
        };
        ui.rafId = requestAnimationFrame(tickSally);
      }
      return;
    }
    renderSallyOverlayFrame(state.sallyUi);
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
    try { syncSallyUi(); } catch (_eSa) {}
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
    if ('sallyGuide' in payload) {
      state.sallyGuide = payload.sallyGuide || null;
    }
    if (typeof payload.hintsEnabled === 'boolean') {
      state.hintsEnabled = payload.hintsEnabled;
    }
    if (typeof payload.showMismatchHints === 'boolean') {
      state.showMismatchHints = payload.showMismatchHints;
    }
    if (
      state.sallyModal &&
      state.sallyModal.pending &&
      (!state.hintsEnabled || !isGuardActionable(state.sallyModal.pending.guard))
    ) {
      cancelSallyGuardModal();
    }
    ensureHooksAndUi();
    if (state.shipUi) renderShipUiContent(state.shipUi);
    if (state.equipUi) renderEquipUiContent(state.equipUi);
    syncSortieUi();
    syncSallyUi();
    if (changed) {
      triggerShipRefilter();
      triggerEquipRefilter();
    }
  };

  window.__cb_dispose_plan_filter = function() {
    state.disposed = true;
    state.enabled = false;
    state.hintsEnabled = false;
    state.sortieAdvice = null;
    state.sallyGuide = null;
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.activeSallyView) {
      restoreSallyViewHooks(state.activeSallyView);
      state.activeSallyView = null;
    }
    disposeSallyGuardModal();
    unmountShipUi();
    unmountEquipUi();
    unmountSortieUi();
    unmountSallyUi();
    try {
      var strayHud = document.getElementById('__cb_sortie_advice_hud');
      if (strayHud && strayHud.parentNode) strayHud.parentNode.removeChild(strayHud);
      var straySally = document.getElementById('__cb_sally_overlay');
      if (straySally && straySally.parentNode) straySally.parentNode.removeChild(straySally);
      var strayModal = document.getElementById('__cb_sally_guard_modal');
      if (strayModal && strayModal.parentNode) strayModal.parentNode.removeChild(strayModal);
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
