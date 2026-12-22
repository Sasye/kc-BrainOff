/* ============================================================================
 * BrainOff Web UI — Interactive Industrial Chrome & Modals
 * Zero dependencies · Pure DOM helpers cooperating with public/index.html
 * ============================================================================ */
(function (global) {
  'use strict';

  const THEME_KEY = 'brainoff_theme';
  const I18N = () => global.BO_I18N || { t: (k) => k, worldName: (w) => `第${w}海域`, applyDomTranslations: () => {} };
  const escHtml = (v) => (typeof global.esc === 'function' ? global.esc(v) : String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

  /* -------------------- 1. THEME (LIGHT / DARK) -------------------- */
  function detectInitialTheme() {
    try {
      const saved = global.localStorage && global.localStorage.getItem(THEME_KEY);
      if (saved === 'light' || saved === 'dark') return saved;
    } catch (_) {}
    if (global.matchMedia && global.matchMedia('(prefers-color-scheme: light)').matches) return 'light';
    return 'dark';
  }

  function applyTheme(theme) {
    const mode = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', mode);
    try { global.localStorage && global.localStorage.setItem(THEME_KEY, mode); } catch (_) {}
    const btn = document.getElementById('themeToggleBtn');
    if (btn) {
      btn.innerHTML = mode === 'dark'
        ? '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>'
        : '<svg class="ico" viewBox="0 0 24 24"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>';
    }
  }

  function boToggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  }

  /* -------------------- 2. TOAST -------------------- */
  let toastTimer = null;
  function boToast(msg, isErr) {
    const el = document.getElementById('boToast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.className = 'toast' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), isErr ? 3600 : 2500);
  }

  /* -------------------- 3. EQUIPMENT CATEGORY COLOR BAR -------------------- */
  function boEquipClassByType2(type2) {
    const t = Number(type2 || 0);
    if ([1, 2, 3, 4, 38].includes(t)) return 'eq-gun';
    if ([5, 22, 32].includes(t)) return 'eq-torp';
    if ([6, 45, 48, 56].includes(t)) return 'eq-fgt';
    if ([7, 8, 11, 47, 53, 57, 58].includes(t)) return 'eq-atk';
    if ([9, 10, 12, 13, 41, 49, 59].includes(t)) return 'eq-rad';
    if ([14, 15, 25, 26, 40].includes(t)) return 'eq-asw';
    return 'eq-aux';
  }

  function boEquipClass(name, type2) {
    if (type2 != null && Number(type2) > 0) return boEquipClassByType2(type2);
    const s = String(name || '');
    if (/砲|炮|機銃|机枪|高射|徹甲|穿甲|三式弾|三式弹/.test(s)) return 'eq-gun';
    if (/魚雷|鱼雷|甲標的|甲标的/.test(s)) return 'eq-torp';
    if (/艦戦|舰战|零式艦戦|零战|紫電|紫电|烈風|烈风|F4F|F6F|水戦|水战|強風|强风|二式水戦|陸戦|局戦|隼|飛燕|震電|Reppuu|Fighter/i.test(s)) return 'eq-fgt';
    if (/艦爆|舰爆|艦攻|舰攻|彗星|流星|天山|九七式|九九式|TBF|TBM|瑞雲|瑞云|晴嵐|晴岚|陸攻|陆攻|銀河|一式陸攻|噴式|喷式/.test(s)) return 'eq-atk';
    if (/電探|电探|レーダー|雷达|Radar|偵察|侦察|水偵|水侦|OS2U|彩雲|彩云|二式艦偵|夜偵|夜侦|見張|瞭望|照明弾|照明弹|探照灯/i.test(s)) return 'eq-rad';
    if (/ソナー|声呐|声纳|Sonar|爆雷|投射機|投射机|対潜|对潜|カ号|三式指揮/i.test(s)) return 'eq-asw';
    return 'eq-aux';
  }

  /* -------------------- 4. WORLD + MAP SELECTOR -------------------- */
  const MAP_WORLD_SELECTED = { opt: 3, sim: 3, intel: 3 };

  function mapsByWorld() {
    const list = Array.isArray(global.MAPS) ? global.MAPS : [];
    const grouped = {};
    for (const m of list) {
      const w = Number(String(m.id || '').split('-')[0]) || 1;
      if (!grouped[w]) grouped[w] = [];
      grouped[w].push(m);
    }
    return grouped;
  }

  function boRenderMapSelector(prefix) {
    const box = document.getElementById(prefix + 'MapVisual');
    const sel = document.getElementById(prefix + 'Map');
    if (!box || !sel) return;
    const grouped = mapsByWorld();
    const worlds = Object.keys(grouped).map(Number).sort((a, b) => a - b);
    if (!worlds.length) { box.innerHTML = ''; return; }

    const curId = sel.value || (grouped[worlds[0]] && grouped[worlds[0]][0] && grouped[worlds[0]][0].id) || '';
    const curW = Number(String(curId).split('-')[0]) || worlds[0];
    if (!grouped[MAP_WORLD_SELECTED[prefix]]) MAP_WORLD_SELECTED[prefix] = curW;
    // Always sync displayed world with currently selected map
    MAP_WORLD_SELECTED[prefix] = curW;

    const wMaps = grouped[curW] || [];
    const curMap = (global.MAPS_BY_ID && global.MAPS_BY_ID[curId]) || wMaps[0];
    const i18n = I18N();
    const t = i18n.t;
    const wName = i18n.worldName;
    const mName = (m) => (i18n.mapName ? i18n.mapName(m.id, m.name) : m.name);

    const metaHtml = curMap
      ? `<div class="map-meta">
           <span><b>${escHtml(mName(curMap))}</b></span>
           <span class="mono">${escHtml(t('metaAirAS'))} <b>${escHtml(curMap.targetAirAS)}</b> / ${escHtml(t('metaAirASPlus'))} <b>${escHtml(curMap.targetAirASPlus)}</b></span>
           ${curMap.losReq ? `<span class="mono">${escHtml(t('metaLos'))}(Cn${escHtml(curMap.losCn)}) ≥ <b>${escHtml(curMap.losReq)}</b></span>` : ''}
         </div>`
      : '';

    box.innerHTML = `
      <div class="world-tabs">
        ${worlds.map((w) => `<button type="button" class="world-tab ${w === curW ? 'active' : ''}" onclick="boPickWorld('${prefix}', ${w})">${escHtml(wName(w))}</button>`).join('')}
      </div>
      <div class="map-row">
        ${wMaps.map((m) => `<button type="button" class="map-cell mono ${m.id === curId ? 'active' : ''}" onclick="boPickMap('${prefix}', '${escHtml(m.id)}')">${escHtml(m.id)}</button>`).join('')}
        ${metaHtml}
      </div>`;
  }

  function boPickWorld(prefix, worldNum) {
    const grouped = mapsByWorld();
    const wMaps = grouped[worldNum] || [];
    if (!wMaps.length) return;
    const sel = document.getElementById(prefix + 'Map');
    const curW = sel ? Number(String(sel.value).split('-')[0]) : 0;
    if (curW === worldNum) return;
    boPickMap(prefix, wMaps[0].id);
  }

  function boPickMap(prefix, mapId) {
    const sel = document.getElementById(prefix + 'Map');
    if (!sel) return;
    if (sel.value !== mapId) {
      sel.value = mapId;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    boRenderMapSelector(prefix);
    boSyncConditionalModules(prefix);
  }

  /* -------------------- 5. MULTI-OPEN COLLAPSIBLE ACCORDIONS & CONDITIONAL SUPPORT/LBAS -------------------- */
  const OPEN_ACC = { opt: new Set(), sim: new Set() };

  function boToggleAcc(prefix, key) {
    const set = OPEN_ACC[prefix];
    if (!set) return;
    if (set.has(key)) set.delete(key);
    else set.add(key);
    boRenderAccState(prefix);
  }

  function boSetAllAcc(prefix, open) {
    const set = OPEN_ACC[prefix];
    if (!set) return;
    set.clear();
    if (open) {
      document.querySelectorAll(`.acc-sec[data-acc-prefix="${prefix}"]:not(.hidden)`).forEach((sec) => {
        if (sec.dataset.accKey) set.add(sec.dataset.accKey);
      });
    }
    boRenderAccState(prefix);
  }

  function boRenderAccState(prefix) {
    const set = OPEN_ACC[prefix] || new Set();
    document.querySelectorAll(`.acc-sec[data-acc-prefix="${prefix}"]`).forEach((sec) => {
      const isOpen = !sec.classList.contains('hidden') && set.has(sec.dataset.accKey);
      sec.classList.toggle('open', isOpen);
      const hdr = sec.querySelector('.acc-sec-hdr');
      const body = sec.querySelector('.acc-sec-body');
      if (hdr) hdr.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      if (body) body.classList.toggle('hidden', !isOpen);
    });
  }

  function boSyncConditionalModules(prefix) {
    if (prefix !== 'opt' && prefix !== 'sim') return;
    const sel = document.getElementById(prefix + 'Map');
    const m = sel && global.MAPS_BY_ID ? global.MAPS_BY_ID[sel.value] : null;
    const hasSup = !!(m && m.supportAllowed === true);
    const hasLbas = !!(m && m.lbas);

    const supSec = document.getElementById(prefix + 'AccSec_support');
    if (supSec) supSec.classList.toggle('hidden', !hasSup);
    if (!hasSup) OPEN_ACC[prefix].delete('support');

    const lbasSec = document.getElementById(prefix + 'AccSec_lbas');
    if (lbasSec) lbasSec.classList.toggle('hidden', !hasLbas);
    if (!hasLbas) OPEN_ACC[prefix].delete('lbas');

    // Sync route choices visibility as well
    const rcWrap = document.getElementById(prefix + 'RouteChoicesWrap');
    if (rcWrap) rcWrap.classList.toggle('hidden', !(m && m.choices && Object.keys(m.choices).length));

    boRenderAccState(prefix);
    boUpdateAccBadges(prefix);
  }

  function setBadge(id, count) {
    const el = document.getElementById(id);
    if (!el) return;
    el.dataset.count = String(count);
    el.textContent = count > 0 ? String(count) : '';
  }

  function boUpdateAccBadges(prefix) {
    const val = (id) => { const e = document.getElementById(id); return e ? String(e.value || '').trim() : ''; };
    const chk = (id) => { const e = document.getElementById(id); return !!(e && e.checked); };
    if (prefix === 'opt') {
      let task = 0;
      if (val('optFlag')) task++;
      if (val('optInclude')) task++;
      if (val('optExclude')) task++;
      if (val('optFixFleet')) task++;
      if (val('optMinShips') || val('optMaxShips')) task++;
      if (val('optRequireStype')) task++;
      if (val('optRequireGroups')) task++;
      if (val('optRequireFlagShip')) task++;
      if (chk('optHealthy') || chk('optIncludeExp') || chk('optIncludeDock')) task++;
      if (chk('optKeepEx')) task++;
      setBadge('optAccCnt_task', task);

      let cost = 0;
      if (chk('optAutoRW') || val('optWFuel') !== '1' || val('optWAmmo') !== '1' || val('optWSteel') !== '1' || val('optWBaux') !== '3') cost++;
      if (val('optBucketCost') !== '300' || val('optRepairMinCost') !== '') cost++;
      if (val('optBucketRule') !== 'time' || val('optBucketMinutes') !== '60' || val('optBucketCurve') !== '') cost++;
      if (chk('optCompareSparkle')) cost++;
      if (chk('optPareto')) cost++;
      setBadge('optAccCnt_cost', cost);

      let adv = 0;
      if (val('optTrials') !== '3000') adv++;
      if (val('optHq')) adv++;
      if (val('optPhase') !== 'pre' || val('optGaugeLeft') || val('optTpLeft')) adv++;
      if (val('optSeed') || val('optCompAsOf')) adv++;
      if (val('optBudget') !== '6.5') adv++;
      if (val('optMultiStart')) adv++;
      if (val('optBanEquip') || val('optRequireEquip')) adv++;
      if (chk('optSanma') || chk('optSGuard') || chk('optVanguard') || chk('optDamcon') || chk('optNoEmpirical') || chk('optAssumeHqSub')) adv++;
      setBadge('optAccCnt_adv', adv);

      let lbas = 0;
      if (val('optLbasMode') && val('optLbasMode') !== 'off') lbas++;
      if (chk('optLbasRelease')) lbas++;
      setBadge('optAccCnt_lbas', lbas);

      let sup = 0;
      if (val('optSupSrc_node') && val('optSupSrc_node') !== 'off') sup++;
      if (val('optSupSrc_boss') && val('optSupSrc_boss') !== 'off') sup++;
      setBadge('optAccCnt_support', sup);
    } else if (prefix === 'sim') {
      let cost = 0;
      if (chk('simAutoRW') || val('simWFuel') !== '1' || val('simWAmmo') !== '1' || val('simWSteel') !== '1' || val('simWBaux') !== '3') cost++;
      if (val('simBucketCost') !== '300' || val('simRepairMinCost') !== '') cost++;
      if (val('simBucketRule') !== 'time' || val('simBucketMinutes') !== '60' || val('simBucketCurve') !== '') cost++;
      setBadge('simAccCnt_cost', cost);

      let adv = 0;
      if (val('simHq') || val('simPhase') !== 'pre' || val('simGaugeLeft') || val('simTpLeft')) adv++;
      if (val('simSeed') || val('simCompAsOf') || val('simSubSupplies')) adv++;
      if (!chk('simNight') || !chk('simFullHp') || chk('simNoEmpirical') || chk('simAssumeHqSub')) adv++;
      setBadge('simAccCnt_adv', adv);

      let lbas = 0;
      if (val('simLbasMode') && val('simLbasMode') !== 'off') lbas++;
      if (chk('simLbasRelease')) lbas++;
      setBadge('simAccCnt_lbas', lbas);

      let sup = 0;
      if (val('simSupSrc_node') && val('simSupSrc_node') !== 'off') sup++;
      if (val('simSupSrc_boss') && val('simSupSrc_boss') !== 'off') sup++;
      setBadge('simAccCnt_support', sup);
    }
  }

  /* -------------------- 6. LIVE RUN TIMER -------------------- */
  const TIMERS = {};
  function boStartTimer(barId, msg) {
    boStopTimer(barId);
    const bar = document.getElementById(barId);
    if (!bar) return;
    const t0 = Date.now();
    bar.className = 'run-status-bar running';
    bar.innerHTML = `<span class="spinner"></span><span>${escHtml(msg)}</span><span class="mono bo-elapsed" style="margin-left:auto;"></span>`;
    const elapsedEl = bar.querySelector('.bo-elapsed');
    const tick = () => {
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      if (elapsedEl) elapsedEl.textContent = I18N().t('runningElapsed', sec);
    };
    tick();
    TIMERS[barId] = setInterval(tick, 250);
  }

  function boStopTimer(barId, finalText, isErr) {
    if (TIMERS[barId]) { clearInterval(TIMERS[barId]); delete TIMERS[barId]; }
    const bar = document.getElementById(barId);
    if (!bar) return;
    if (!finalText) {
      bar.className = 'run-status-bar';
      bar.textContent = '';
      return;
    }
    bar.className = 'run-status-bar' + (isErr ? ' error' : '');
    bar.textContent = finalText;
  }

  /* -------------------- 7. RESULT VIEW TABS -------------------- */
  const OPT_TAB_KEY = 'brainoff_opt_res_tab';
  let currentOptResTab = (function () {
    try { return (global.localStorage && global.localStorage.getItem(OPT_TAB_KEY)) || '0'; } catch (_) { return '0'; }
  })();
  function boGetOptResultTab() { return currentOptResTab || '0'; }
  function boSelectOptResultTab(tabKey) {
    currentOptResTab = String(tabKey);
    try { global.localStorage && global.localStorage.setItem(OPT_TAB_KEY, currentOptResTab); } catch (_) {}
    const wrap = document.getElementById('optResults');
    if (!wrap) return;
    const tabs = [...wrap.querySelectorAll('.opt-res-tab')];
    if (tabs.length && !tabs.some((b) => b.dataset.resTab === currentOptResTab)) {
      currentOptResTab = '0';
    }
    tabs.forEach((b) => b.classList.toggle('active', b.dataset.resTab === currentOptResTab));
    wrap.querySelectorAll('.opt-res-item').forEach((el) => {
      const show = currentOptResTab === 'all' || el.dataset.resKey === currentOptResTab;
      el.classList.toggle('hidden', !show);
    });
  }

  /* -------------------- 8. POI PLAN SET DRAWER -------------------- */
  let cachedPlanBundle = { plans: [], activeIndex: 0 };

  async function boRefreshPlanCount() {
    try {
      const r = await fetch('/api/plan');
      if (!r.ok) return;
      const d = await r.json();
      const plans = Array.isArray(d.plans) ? d.plans : (d.plan ? [d.plan] : []);
      cachedPlanBundle = { plans, activeIndex: Number(d.activeIndex || 0), path: d.path || '' };
      const topC = document.getElementById('topPlanCount');
      const sideC = document.getElementById('sidePlanCount');
      if (topC) topC.textContent = String(plans.length);
      if (sideC) sideC.textContent = String(plans.length);
    } catch (_) {}
  }

  async function boOpenPlanDrawer(show) {
    const bd = document.getElementById('boPlanDrawer');
    if (!bd) return;
    bd.classList.toggle('hidden', !show);
    if (!show) return;
    await boRefreshPlanCount();
    renderPlanDrawerBody();
  }

  function renderPlanDrawerBody() {
    const body = document.getElementById('boPlanDrawerBody');
    if (!body) return;
    const t = I18N().t;
    const { plans, activeIndex } = cachedPlanBundle;
    const listHtml = plans.length
      ? plans.map((p, idx) => {
          const isAct = idx === activeIndex;
          const sName = (s) => (I18N().shipName ? I18N().shipName(s.masterId, s.name, s.rosterId) : s.name);
          const shipNames = (p.ships || []).map((s) => sName(s) || `#${s.rosterId || '?'}`).join(' / ');
          return `
            <div class="plan-card ${isAct ? 'active' : ''}">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                <b style="font-size:13px;">${escHtml(p.title || p.map || ('#' + (idx + 1)))}</b>
                <span class="mono" style="font-size:11.5px;color:var(--text-2);white-space:nowrap;">${escHtml(p.map || '-')} · ${escHtml(t('fleetN', p.fleetIndex || 1))}</span>
              </div>
              <div style="font-size:12px;color:var(--text-2);margin:5px 0;">${escHtml(shipNames)}</div>
              ${p.note ? `<div style="font-size:11px;color:var(--text-3);margin-bottom:6px;">${escHtml(p.note)}</div>` : ''}
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:6px;">
                ${isAct
                  ? `<span class="mono" style="font-size:11px;font-weight:700;color:var(--accent);">${escHtml(t('poiActive'))}</span>`
                  : `<button type="button" class="btn-sec btn-sm btn-accent" onclick="boSelectPoiPlan(${idx})">${escHtml(t('poiSetActive'))}</button>`}
                <button type="button" class="btn-sec btn-sm btn-danger" onclick="boRemovePoiPlan(${idx})">${escHtml(t('poiDelete'))}</button>
              </div>
            </div>`;
        }).join('')
      : `<div style="padding:28px 12px;text-align:center;color:var(--text-3);border:1px dashed var(--border);border-radius:var(--radius);">${escHtml(t('poiEmpty'))}</div>`;

    body.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:10px;border-bottom:1px solid var(--border);">
        <div>
          <div style="font-size:14.5px;font-weight:800;">${escHtml(t('poiDrawerTitle'))}</div>
          <div style="font-size:11.5px;color:var(--text-2);">${escHtml(t('poiDrawerSub'))}</div>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn-sec btn-sm" onclick="boOpenPlanDrawer(true)">${escHtml(t('poiRefresh'))}</button>
          <button type="button" class="btn-sec btn-icon" style="width:26px;height:26px;" onclick="boOpenPlanDrawer(false)">×</button>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;gap:8px;flex:1;">${listHtml}</div>
      ${plans.length ? `<div style="padding-top:10px;border-top:1px solid var(--border);display:flex;justify-content:flex-end;">
        <button type="button" class="btn-sec btn-sm btn-danger" onclick="boClearPoiPlans()">${escHtml(t('poiClearAll'))}</button>
      </div>` : ''}
    `;
  }

  async function boSelectPoiPlan(idx) {
    try {
      const r = await fetch('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'select', activeIndex: idx }) });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
      await boRefreshPlanCount();
      renderPlanDrawerBody();
      boToast(I18N().t('toastPlanSelected', idx + 1));
    } catch (e) {
      boToast(e.message || String(e), true);
    }
  }

  async function boRemovePoiPlan(idx) {
    try {
      const r = await fetch('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'remove', index: idx }) });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
      await boRefreshPlanCount();
      renderPlanDrawerBody();
      boToast(I18N().t('toastPlanRemoved'));
    } catch (e) {
      boToast(e.message || String(e), true);
    }
  }

  async function boClearPoiPlans() {
    try {
      const r = await fetch('/api/plan', { method: 'DELETE' });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
      await boRefreshPlanCount();
      renderPlanDrawerBody();
      boToast(I18N().t('toastPlanCleared'));
    } catch (e) {
      boToast(e.message || String(e), true);
    }
  }

  /* -------------------- 8B. GPU ACCELERATION & NATIVE ENGINE DRAWER -------------------- */
  let cachedGpuStatus = null;
  let gpuDraft = null;
  let gpuProbeBusy = false;
  let gpuQualBusy = false;
  let gpuLastProbe = null;
  let gpuLastProbeError = null;
  let gpuAdvOpen = false;

  function cloneGpuDraft(cfg) {
    const c = cfg || {};
    return {
      backend: c.backend || 'auto',
      allowIntegrated: !!c.allowIntegrated,
      threads: c.threads != null ? String(c.threads) : '',
      fallback: c.fallback !== false,
      qualify: c.qualify || 'all',
      qualMode: c.qualMode || 'auto',
      timeoutBaseMs: c.timeoutBaseMs != null ? String(c.timeoutBaseMs) : '',
      timeoutPerSortieUs: c.timeoutPerSortieUs != null ? String(c.timeoutPerSortieUs) : '',
      exclude: Array.isArray(c.exclude) ? c.exclude.join(', ') : '',
    };
  }

  function isGpuDraftDirty() {
    if (!gpuDraft || !cachedGpuStatus || !cachedGpuStatus.config) return false;
    const saved = cloneGpuDraft(cachedGpuStatus.config);
    return Object.keys(saved).some((k) => String(gpuDraft[k]) !== String(saved[k]));
  }

  function detectVendorClient(text) {
    const s = String(text || '').toLowerCase();
    if (/\bintel\b|iris|uhd|arc\b|core\(tm\)|xeon|pentium|celeron/.test(s)) return 'intel';
    if (/\bamd\b|ryzen|radeon|epyc|athlon|threadripper|\bati\b|advanced micro/.test(s)) return 'amd';
    if (/nvidia|geforce|\brtx\b|\bgtx\b|quadro|tesla|cuda/.test(s)) return 'nvidia';
    return 'other';
  }

  function vendorTone(vendor) {
    if (vendor === 'intel') return 'blue';
    if (vendor === 'amd') return 'red';
    return 'brown';
  }

  function resolveEngineTone(item, st) {
    if (!item) return 'brown';
    const devs = (st && Array.isArray(st.devices)) ? st.devices : [];
    const cpuVendor = (st && st.cpuVendor) || 'other';
    if (item.fallbackActive) return vendorTone(cpuVendor);
    const kind = item.kind || '';
    if (kind === 'cuda') return 'green';
    if (kind === 'cpu') return vendorTone(item.vendor || cpuVendor);
    if (kind === 'cl') {
      const lowB = String(item.backend || '').toLowerCase();
      const matched = devs.find((x) => String(x.backend || '').toLowerCase() === lowB)
        || devs.find((x) => x.kind === 'cl' && item.name && x.name === item.name);
      const isIgpu = item.integrated != null ? !!item.integrated : !!(matched && matched.integrated);
      if (isIgpu) {
        const v = item.vendor || (matched && matched.vendor) || detectVendorClient(item.name || item.backend);
        return vendorTone(v);
      }
      return 'brown';
    }
    return 'brown';
  }

  function shortBackendBadge(item, st) {
    if (!item) return 'AUTO';
    if (item.fallbackActive) return 'CPU*';
    if (item.kind === 'cuda') return 'CUDA';
    if (item.kind === 'cpu') return 'CPU';
    if (item.kind === 'cl') {
      const devs = (st && Array.isArray(st.devices)) ? st.devices : [];
      const lowB = String(item.backend || '').toLowerCase();
      const matched = devs.find((x) => String(x.backend || '').toLowerCase() === lowB)
        || devs.find((x) => x.kind === 'cl' && item.name && x.name === item.name);
      const isIgpu = item.integrated != null ? !!item.integrated : !!(matched && matched.integrated);
      return isIgpu ? 'iGPU' : 'OpenCL';
    }
    const b = String(item.backend || '').toLowerCase();
    if (b.startsWith('cuda')) return 'CUDA';
    if (b.startsWith('cl:')) return 'OpenCL';
    if (b.startsWith('cpu')) return 'CPU';
    return 'AUTO';
  }

  function localizeGpuName(name) {
    const s = String(name || '');
    const lang = I18N().getLang ? I18N().getLang() : 'zh';
    if (lang === 'ja') return s.replace(/(\d+)\s*线程/g, '$1 スレッド');
    if (lang === 'en') return s.replace(/(\d+)\s*线程/g, '$1 Threads');
    return s;
  }

  function localizeGpuDriver(drv) {
    const s = String(drv || '');
    const lang = I18N().getLang ? I18N().getLang() : 'zh';
    if (lang === 'en') return s.replace(/（/g, ' (').replace(/）/g, ')');
    return s;
  }

  function localizeGpuStatusWord(w) {
    const s = String(w || '').toLowerCase();
    const lang = I18N().getLang ? I18N().getLang() : 'zh';
    const m = {
      passed: { zh: '通过', ja: '合格', en: 'Passed' },
      failed: { zh: '未通过', ja: '不合格', en: 'Failed' },
      skipped: { zh: '已跳过', ja: 'スキップ', en: 'Skipped' },
      error: { zh: '出错', ja: 'エラー', en: 'Error' },
      busy: { zh: '占用中', ja: '使用中', en: 'Busy' },
    };
    return (m[s] && m[s][lang]) || w || '-';
  }

  function localizeGpuReason(reason) {
    const s = String(reason || '');
    const lang = I18N().getLang ? I18N().getLang() : 'zh';
    if (lang === 'zh' || !s) return s;
    if (s.includes('排在已选中的后端之后')) return lang === 'ja' ? '選択済デバイスの後順のため未試行' : 'Not tried (after selected device)';
    if (s.includes('核显默认不用')) return lang === 'ja' ? '内蔵 GPU は既定で無効' : 'iGPU disabled by default';
    if (s.includes('被 exclude 排除')) return lang === 'ja' ? '除外キーワードに一致' : 'Skipped by exclude rule';
    return s;
  }

  function shortDeviceLabel(name, kind, threads) {
    if (!name) return kind === 'cpu' ? `CPU ${threads || ''}T` : 'AUTO';
    return localizeGpuName(name)
      .replace(/^CUDA\s+/i, 'CUDA · ')
      .replace(/^OpenCL\s+/i, 'CL · ')
      .replace(/NVIDIA GeForce\s+/i, '')
      .replace(/Intel\(R\)\s+/i, 'Intel ');
  }

  function renderGpuIndicators() {
    const t = I18N().t;
    const topDot = document.getElementById('topGpuDot');
    const topTag = document.getElementById('topGpuTag');
    const sideTag = document.getElementById('sideGpuTag');
    const sideDot = document.getElementById('sideGpuDot');
    const sideSt = document.getElementById('sideGpuStatus');

    const st = cachedGpuStatus;
    if (!st) return;
    if (!st.available) {
      if (topDot) topDot.className = 'status-dot err';
      if (sideDot) sideDot.className = 'status-dot err';
      if (topTag) { topTag.className = 'mono gpu-text-red'; topTag.textContent = 'ERR'; }
      if (sideTag) { sideTag.className = 'nav-count mono gpu-tone-red'; sideTag.textContent = 'ERR'; }
      if (sideSt) sideSt.textContent = t('gpuUnavailableShort');
      return;
    }

    const active = (st.lastEngine && !st.lastEngine.stale) ? st.lastEngine : st.predicted;
    const kind = active ? active.kind : 'cpu';
    const isFallback = !!(active && active.fallbackActive);
    const tone = resolveEngineTone(active, st);
    const badge = shortBackendBadge(active, st);
    const dotCls = `status-dot tone-${tone}`;

    if (topDot) topDot.className = dotCls;
    if (sideDot) sideDot.className = dotCls;
    if (topTag) { topTag.className = `mono gpu-text-${tone}`; topTag.textContent = badge; }
    if (sideTag) { sideTag.className = `nav-count mono gpu-tone-${tone}`; sideTag.textContent = badge; }
    if (sideSt) {
      sideSt.textContent = isFallback
        ? t('gpuSideFallback')
        : shortDeviceLabel(active && active.name, kind, active && active.threads);
    }
  }

  async function boRefreshGpuStatus() {
    try {
      const r = await fetch('/api/gpu');
      if (!r.ok) return null;
      const d = await r.json();
      const wasDirty = isGpuDraftDirty();
      cachedGpuStatus = d;
      if (!gpuDraft || !wasDirty) gpuDraft = cloneGpuDraft(d.config);
      renderGpuIndicators();
      return d;
    } catch (_) {
      return null;
    }
  }

  function boNotifyEngineInfo(info) {
    if (!info || typeof info !== 'object') return;
    if (cachedGpuStatus) {
      cachedGpuStatus.lastEngine = { ...info, stale: false };
      renderGpuIndicators();
      if (!document.getElementById('boGpuDrawer')?.classList.contains('hidden')) {
        renderGpuDrawerBody();
      }
    } else {
      boRefreshGpuStatus();
    }
  }

  async function boOpenGpuDrawer(show) {
    const bd = document.getElementById('boGpuDrawer');
    if (!bd) return;
    bd.classList.toggle('hidden', !show);
    if (!show) return;
    if (!cachedGpuStatus) {
      const body = document.getElementById('boGpuDrawerBody');
      if (body) body.innerHTML = `<div style="padding:24px;text-align:center;color:var(--text-2);">${escHtml(I18N().t('gpuLoading'))}</div>`;
    }
    await boRefreshGpuStatus();
    if (cachedGpuStatus) gpuDraft = cloneGpuDraft(cachedGpuStatus.config);
    renderGpuDrawerBody();
  }

  function readGpuDraftPayload() {
    const d = gpuDraft || cloneGpuDraft(cachedGpuStatus && cachedGpuStatus.config);
    const parseOptNum = (v) => {
      const s = String(v == null ? '' : v).trim();
      return s === '' ? null : Number(s);
    };
    return {
      backend: String(d.backend || 'auto').trim(),
      allowIntegrated: !!d.allowIntegrated,
      threads: parseOptNum(d.threads),
      fallback: !!d.fallback,
      qualify: d.qualify || 'all',
      qualMode: d.qualMode || 'auto',
      timeoutBaseMs: parseOptNum(d.timeoutBaseMs),
      timeoutPerSortieUs: parseOptNum(d.timeoutPerSortieUs),
      exclude: String(d.exclude || '').split(/[,，]+/).map((s) => s.trim()).filter(Boolean),
    };
  }

  function boGpuFieldChange(field, value) {
    if (!gpuDraft) gpuDraft = cloneGpuDraft(cachedGpuStatus && cachedGpuStatus.config);
    gpuDraft[field] = value;
    renderGpuDrawerBody();
  }

  function boGpuInputChange(field, value) {
    if (!gpuDraft) gpuDraft = cloneGpuDraft(cachedGpuStatus && cachedGpuStatus.config);
    gpuDraft[field] = value;
    const badge = document.getElementById('gpuUnsavedBadge');
    if (badge) badge.classList.toggle('hidden', !isGpuDraftDirty());
  }

  function boPickGpuDevice(backendSpec) {
    if (!gpuDraft) gpuDraft = cloneGpuDraft(cachedGpuStatus && cachedGpuStatus.config);
    gpuDraft.backend = backendSpec === 'cpu' || /^cpu:/i.test(String(backendSpec)) ? 'cpu' : String(backendSpec || 'auto');
    renderGpuDrawerBody();
  }

  async function boSaveGpuConfig() {
    const t = I18N().t;
    try {
      const payload = readGpuDraftPayload();
      const r = await fetch('/api/gpu/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
      cachedGpuStatus = d;
      gpuDraft = cloneGpuDraft(d.config);
      renderGpuIndicators();
      renderGpuDrawerBody();
      boToast(t('gpuToastSaved'));
    } catch (e) {
      boToast(e.message || String(e), true);
    }
  }

  async function boResetGpuConfig() {
    const t = I18N().t;
    try {
      const r = await fetch('/api/gpu/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset: true }),
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
      cachedGpuStatus = d;
      gpuDraft = cloneGpuDraft(d.config);
      gpuLastProbe = null;
      gpuLastProbeError = null;
      renderGpuIndicators();
      renderGpuDrawerBody();
      boToast(t('gpuToastReset'));
    } catch (e) {
      boToast(e.message || String(e), true);
    }
  }

  async function boProbeGpuEngine() {
    if (gpuProbeBusy) return;
    const t = I18N().t;
    gpuProbeBusy = true;
    gpuLastProbeError = null;
    renderGpuDrawerBody();
    try {
      const payload = { config: readGpuDraftPayload() };
      const r = await fetch('/api/gpu/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
      gpuLastProbe = { ...(d.probe || {}), elapsedMs: d.elapsedMs };
      if (d.status) {
        cachedGpuStatus = d.status;
        renderGpuIndicators();
      }
      boToast(t('gpuToastProbeOk', gpuLastProbe.name || gpuLastProbe.backend || '-'));
    } catch (e) {
      gpuLastProbe = null;
      gpuLastProbeError = e.message || String(e);
      boToast(gpuLastProbeError, true);
    } finally {
      gpuProbeBusy = false;
      renderGpuDrawerBody();
    }
  }

  async function boRebuildQualSet() {
    if (gpuQualBusy) return;
    const t = I18N().t;
    gpuQualBusy = true;
    renderGpuDrawerBody();
    try {
      const r = await fetch('/api/gpu/qual-reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
      if (d.status) {
        cachedGpuStatus = d.status;
        renderGpuIndicators();
      }
      const res = d.result || {};
      boToast(res.status === 'none'
        ? t('gpuToastQualNone')
        : t('gpuToastQualBuilt', res.batches || 0, res.loadouts || 0, res.ms || 0));
    } catch (e) {
      boToast(e.message || String(e), true);
    } finally {
      gpuQualBusy = false;
      renderGpuDrawerBody();
    }
  }

  async function boClearGpuQualCache() {
    const t = I18N().t;
    try {
      const r = await fetch('/api/gpu/qual-cache-clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error(d.error || 'HTTP ' + r.status);
      if (d.status) {
        cachedGpuStatus = d.status;
        renderGpuIndicators();
      }
      renderGpuDrawerBody();
      boToast(t('gpuToastCacheCleared'));
    } catch (e) {
      boToast(e.message || String(e), true);
    }
  }

  function renderGpuDrawerBody() {
    const body = document.getElementById('boGpuDrawerBody');
    if (!body) return;
    const t = I18N().t;
    const st = cachedGpuStatus;

    const hdrHtml = `
      <div style="display:flex;justify-content:space-between;align-items:center;padding-bottom:10px;border-bottom:1px solid var(--border);">
        <div style="font-size:14.5px;font-weight:800;">${escHtml(t('gpuDrawerTitle'))}</div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn-sec btn-sm" onclick="boOpenGpuDrawer(true)">${escHtml(t('poiRefresh'))}</button>
          <button type="button" class="btn-sec btn-icon" style="width:26px;height:26px;" onclick="boOpenGpuDrawer(false)">×</button>
        </div>
      </div>`;

    if (!st) {
      body.innerHTML = hdrHtml + `<div class="banner banner-warn">${escHtml(t('gpuLoadFailed'))}</div>`;
      return;
    }

    if (!st.available) {
      body.innerHTML = hdrHtml + `
        <div class="banner banner-err">
          <div><b>${escHtml(t('gpuUnavailableTitle'))}</b></div>
          <div style="margin-top:4px;">${escHtml(st.error || '-')}</div>
        </div>`;
      return;
    }

    const d = gpuDraft || cloneGpuDraft(st.config);
    const dirty = isGpuDraftDirty();
    const active = (st.lastEngine && !st.lastEngine.stale) ? st.lastEngine : st.predicted;
    const isVerified = !!(st.lastEngine && !st.lastEngine.stale);
    const defThreads = (st.layout && st.layout.defaultThreads) || 4;
    const devices = Array.isArray(st.devices) ? st.devices : [];

    // Status summary strip
    const activeTone = resolveEngineTone(active, st);
    const activeTagCls = `gpu-tag gpu-tone-${activeTone}`;
    const summaryHtml = `
      <div class="gpu-summary">
        <div class="gpu-sum-row">
          <span class="gpu-sum-k">${escHtml(isVerified ? t('gpuCurActive') : t('gpuCurPredicted'))}</span>
          <span class="${activeTagCls} mono">${escHtml(active ? (localizeGpuName(active.name) || active.backend) : '-')}</span>
        </div>
        <div class="gpu-sum-meta mono">
          <span>${escHtml(t('gpuKernelSha'))}: ${escHtml(st.kernelSha || '-')}</span>
          <span>${escHtml(t('gpuLogicalCpus', st.logicalCpus || '?'))}</span>
          <span>${escHtml(t('gpuDefaultThreads', defThreads))}</span>
        </div>
        ${st.lastEngine && st.lastEngine.fallbackActive
          ? `<div class="banner banner-warn" style="margin:6px 0 0;padding:6px 9px;font-size:11.5px;">${escHtml(t('gpuFallbackNotice', st.lastEngine.lastFallbackReason || '-'))}</div>`
          : ''}
      </div>`;

    // Detected hardware list
    const qualPill = (dev) => {
      if (!dev.gpu) return `<span class="gpu-qtag muted">—</span>`;
      if (dev.qualStatus === 'passed') return `<span class="gpu-qtag ok">${escHtml(t('gpuQualPassed'))}</span>`;
      if (dev.qualStatus === 'failed') return `<span class="gpu-qtag err" title="${escHtml(dev.qualWhy || '')}">${escHtml(t('gpuQualFailed'))}</span>`;
      return `<span class="gpu-qtag warn">${escHtml(t('gpuQualUntested'))}</span>`;
    };
    const hwBadge = (dev) => {
      if (!dev.gpu) {
        const ct = vendorTone(dev.vendor || st.cpuVendor);
        return `<span class="gpu-ktag gpu-tone-${ct}">CPU</span>`;
      }
      const k = dev.kind === 'cuda' ? 'CUDA' : 'OpenCL';
      const kTone = dev.kind === 'cuda' ? 'green' : 'brown';
      const tp = dev.integrated ? t('gpuTypeIgpu') : t('gpuTypeDgpu');
      const tpCls = dev.integrated
        ? `gpu-tone-${vendorTone(dev.vendor || detectVendorClient(dev.name))}`
        : 'dgpu';
      return `<span class="gpu-ktag gpu-tone-${kTone}">${escHtml(k)}</span><span class="gpu-ktag ${tpCls}">${escHtml(tp)}</span>`;
    };
    const isDevSelected = (dev) => {
      if (d.backend === 'auto') return false;
      if (!dev.gpu) return d.backend === 'cpu' || /^cpu:/i.test(d.backend);
      return d.backend.toLowerCase() === String(dev.backend || '').toLowerCase();
    };
    const devRowsHtml = devices.map((dev) => {
      const sel = isDevSelected(dev);
      const clickVal = dev.gpu ? dev.backend : 'cpu';
      return `
        <div class="gpu-dev-row ${sel ? 'selected' : ''}" onclick="boPickGpuDevice('${escHtml(clickVal)}')" title="${escHtml(t('gpuClickToSelect'))}">
          <div style="min-width:0;flex:1;">
            <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">
              ${hwBadge(dev)}
              <b style="font-size:12px;">${escHtml(localizeGpuName(dev.name))}</b>
            </div>
            ${dev.driver ? `<div class="mono" style="font-size:10.5px;color:var(--text-3);margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(localizeGpuDriver(dev.driver))}</div>` : ''}
          </div>
          <div style="display:flex;flex-direction:column;align-items:flex-end;gap:3px;flex-shrink:0;">
            ${qualPill(dev)}
            ${sel ? `<span class="mono" style="font-size:10px;color:var(--accent);font-weight:700;">${escHtml(t('gpuSelectedTag'))}</span>` : ''}
          </div>
        </div>`;
    }).join('');

    // Backend select options
    const gpuDevs = devices.filter((x) => x.gpu);
    const knownVals = new Set(['auto', 'cpu', ...gpuDevs.map((x) => x.backend)]);
    const backendOptsHtml = [
      `<option value="auto"${d.backend === 'auto' ? ' selected' : ''}>${escHtml(t('gpuOptAuto'))}</option>`,
      ...gpuDevs.map((dev) => {
        const tag = dev.integrated ? t('gpuTypeIgpu') : t('gpuTypeDgpu');
        return `<option value="${escHtml(dev.backend)}"${d.backend === dev.backend ? ' selected' : ''}>${escHtml(dev.name)} (${escHtml(tag)})</option>`;
      }),
      `<option value="cpu"${d.backend === 'cpu' ? ' selected' : ''}>${escHtml(t('gpuOptCpuOnly'))}</option>`,
      ...(!knownVals.has(d.backend) ? [`<option value="${escHtml(d.backend)}" selected>${escHtml(d.backend)}</option>`] : []),
    ].join('');

    const isAutoMode = d.backend === 'auto';

    // Qualification Set status
    const qs = st.qualSet || {};
    const qualSetHtml = qs.building || gpuQualBusy
      ? `<div class="gpu-qual-row"><span class="spinner"></span><span style="font-size:12px;color:var(--accent);">${escHtml(t('gpuQualBuilding'))}</span></div>`
      : qs.ok
        ? `<div class="gpu-qual-row"><span class="gpu-qtag ok">${escHtml(t('gpuQualSetReady'))}</span><span class="mono" style="font-size:11.5px;color:var(--text-2);">${escHtml(t('gpuQualSetStats', qs.batches, Number(qs.sorties || 0).toLocaleString()))}</span></div>`
        : `<div class="gpu-qual-row"><span class="gpu-qtag warn">${escHtml(t('gpuQualSetMissing'))}</span><span style="font-size:11.5px;color:var(--text-2);">${escHtml(qs.why || t('gpuQualSetMissingHint'))}</span></div>`;

    // Probe result card
    let probeHtml = '';
    if (gpuProbeBusy) {
      probeHtml = `<div class="run-status-bar running" style="margin-top:8px;"><span class="spinner"></span><span>${escHtml(t('gpuProbing'))}</span></div>`;
    } else if (gpuLastProbeError) {
      probeHtml = `<div class="banner banner-err" style="margin-top:8px;margin-bottom:0;font-size:12px;">${escHtml(t('gpuProbeErr', gpuLastProbeError))}</div>`;
    } else if (gpuLastProbe) {
      const pr = gpuLastProbe;
      const qualTxt = pr.qualification
        ? `${localizeGpuStatusWord(pr.qualification.status)}${pr.qualification.cached ? ' (' + t('gpuCached') + ')' : ''}${pr.qualification.ms ? ' ' + pr.qualification.ms + 'ms' : ''}`
        : t('gpuNotRequired');
      const triedRows = (pr.tried || []).map((trItem) => `
        <div class="gpu-tried-row ${trItem.chosen ? 'chosen' : ''}">
          <span class="mono" style="font-weight:700;">${trItem.chosen ? '✓' : '·'} ${escHtml(localizeGpuName(trItem.name || trItem.backend))}</span>
          <span style="color:var(--text-2);font-size:11px;">${escHtml(trItem.chosen ? `${t('gpuChosen')} (${trItem.openMs}ms)` : (localizeGpuReason(trItem.reason) || '-'))}</span>
        </div>`).join('');
      probeHtml = `
        <div class="gpu-probe-box">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:5px;">
            <b style="font-size:12px;color:var(--ok);">${escHtml(t('gpuProbePassTitle'))}</b>
            <span class="mono" style="font-size:11px;color:var(--text-2);">${escHtml(pr.openMs)}ms · 64 ${escHtml(t('gpuProbeSampleRun'))} ${escHtml(pr.sampleRunMs)}ms</span>
          </div>
          <div class="mono" style="font-size:12px;font-weight:700;margin-bottom:4px;">${escHtml(localizeGpuName(pr.name || pr.backend))}</div>
          <div style="font-size:11.5px;color:var(--text-2);display:flex;flex-wrap:wrap;gap:8px;">
            <span>${escHtml(t('gpuSelfTestLbl'))}: <b>${escHtml(localizeGpuStatusWord(pr.selfTestStatus))}</b></span>
            <span>${escHtml(t('gpuQualLbl'))}: <b>${escHtml(qualTxt)}</b></span>
            ${pr.cache ? `<span>OpenCL Cache: <b>${escHtml(pr.cache.status)}</b></span>` : ''}
          </div>
          ${triedRows ? `<details class="details-block" style="margin-top:6px;"><summary>${escHtml(t('gpuTriedSummary', pr.tried.length))}</summary><div style="margin-top:5px;display:flex;flex-direction:column;gap:3px;">${triedRows}</div></details>` : ''}
        </div>`;
    }

    body.innerHTML = `
      ${hdrHtml}
      ${summaryHtml}

      <div class="gpu-sec">
        <div class="gpu-sec-title">
          <span>${escHtml(t('gpuSecDevices'))}</span>
          ${d.backend !== 'auto' ? `<button type="button" class="acc-bulk-btn" onclick="boPickGpuDevice('auto')">${escHtml(t('gpuBackToAuto'))}</button>` : ''}
        </div>
        <div class="gpu-dev-list">${devRowsHtml}</div>
      </div>

      <div class="gpu-sec">
        <div class="gpu-sec-title">
          <span>${escHtml(t('gpuSecSettings'))}</span>
          <span id="gpuUnsavedBadge" class="mono${dirty ? '' : ' hidden'}" style="font-size:10.5px;color:var(--accent);font-weight:700;">${escHtml(t('gpuUnsavedTag'))}</span>
        </div>
        <div style="display:flex;flex-direction:column;gap:9px;">
          <div class="field">
            <label for="gpuBackendSel">${escHtml(t('gpuLblBackend'))}</label>
            <select id="gpuBackendSel" onchange="boGpuFieldChange('backend', this.value)">${backendOptsHtml}</select>
          </div>
          <div class="field">
            <label for="gpuThreadsInp">${escHtml(t('gpuLblThreads'))}</label>
            <input id="gpuThreadsInp" class="mono" type="number" min="1" max="256" value="${escHtml(d.threads)}" placeholder="${escHtml(t('gpuPhThreads', defThreads, st.logicalCpus || '?'))}" oninput="boGpuInputChange('threads', this.value)" />
            <div style="font-size:11px;color:var(--text-3);">${escHtml(t('gpuHintThreads'))}</div>
          </div>
          <label class="check" style="padding:2px 0;${isAutoMode ? '' : 'opacity:0.55;'}">
            <input type="checkbox" id="gpuAllowIgpuChk" ${d.allowIntegrated ? 'checked' : ''} ${isAutoMode ? '' : 'disabled'} onchange="boGpuFieldChange('allowIntegrated', this.checked)" />
            <span>${escHtml(t('gpuLblAllowIgpu'))}</span>
          </label>
          <div style="font-size:11px;color:var(--text-3);margin-top:-6px;padding-left:20px;">${escHtml(t('gpuHintAllowIgpu'))}</div>
          <label class="check" style="padding:2px 0;">
            <input type="checkbox" id="gpuFallbackChk" ${d.fallback ? 'checked' : ''} onchange="boGpuFieldChange('fallback', this.checked)" />
            <span>${escHtml(t('gpuLblFallback'))}</span>
          </label>

          <details class="details-block" style="margin-top:2px;" ${gpuAdvOpen ? 'open' : ''} ontoggle="boSetGpuAdvOpen(this.open)">
            <summary>${escHtml(t('gpuSecAdvanced'))}</summary>
            <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
              <div class="grid-2" style="grid-template-columns:1fr 1fr;gap:8px;">
                <div class="field">
                  <label for="gpuQualifySel">${escHtml(t('gpuLblQualify'))}</label>
                  <select id="gpuQualifySel" onchange="boGpuFieldChange('qualify', this.value)">
                    <option value="all"${d.qualify === 'all' ? ' selected' : ''}>${escHtml(t('gpuQualifyAll'))}</option>
                    <option value="igpu"${d.qualify === 'igpu' ? ' selected' : ''}>${escHtml(t('gpuQualifyIgpu'))}</option>
                    <option value="none"${d.qualify === 'none' ? ' selected' : ''}>${escHtml(t('gpuQualifyNone'))}</option>
                  </select>
                </div>
                <div class="field">
                  <label for="gpuQualModeSel">${escHtml(t('gpuLblQualMode'))}</label>
                  <select id="gpuQualModeSel" onchange="boGpuFieldChange('qualMode', this.value)">
                    <option value="auto"${d.qualMode === 'auto' ? ' selected' : ''}>${escHtml(t('gpuQualModeAuto'))}</option>
                    <option value="cached-only"${d.qualMode === 'cached-only' ? ' selected' : ''}>${escHtml(t('gpuQualModeCached'))}</option>
                    <option value="rerun"${d.qualMode === 'rerun' ? ' selected' : ''}>${escHtml(t('gpuQualModeRerun'))}</option>
                  </select>
                </div>
              </div>
              <div class="grid-2" style="grid-template-columns:1fr 1fr;gap:8px;">
                <div class="field">
                  <label for="gpuToBaseInp">${escHtml(t('gpuLblTimeoutBase'))}</label>
                  <input id="gpuToBaseInp" class="mono" type="number" min="0" max="86400000" value="${escHtml(d.timeoutBaseMs)}" placeholder="20000" oninput="boGpuInputChange('timeoutBaseMs', this.value)" />
                </div>
                <div class="field">
                  <label for="gpuToPerInp">${escHtml(t('gpuLblTimeoutPer'))}</label>
                  <input id="gpuToPerInp" class="mono" type="number" min="0" max="1000000" value="${escHtml(d.timeoutPerSortieUs)}" placeholder="100" oninput="boGpuInputChange('timeoutPerSortieUs', this.value)" />
                </div>
              </div>
              <div class="field">
                <label for="gpuExcludeInp">${escHtml(t('gpuLblExclude'))}</label>
                <input id="gpuExcludeInp" type="text" value="${escHtml(d.exclude)}" placeholder="${escHtml(t('gpuPhExclude'))}" oninput="boGpuInputChange('exclude', this.value)" />
              </div>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:4px;border-top:1px solid var(--border-subtle);">
                <span class="mono" style="font-size:11px;color:var(--text-3);">${escHtml(t('gpuCacheCount', st.qualCacheEntries || 0))}</span>
                <button type="button" class="btn-sec btn-sm" onclick="boClearGpuQualCache()">${escHtml(t('gpuBtnClearCache'))}</button>
              </div>
            </div>
          </details>

          <div style="display:flex;gap:8px;margin-top:4px;">
            <button type="button" class="btn" style="flex:1;" onclick="boSaveGpuConfig()">${escHtml(t('gpuBtnSave'))}</button>
            <button type="button" class="btn-sec" onclick="boResetGpuConfig()">${escHtml(t('gpuBtnReset'))}</button>
          </div>
        </div>
      </div>

      <div class="gpu-sec">
        <div class="gpu-sec-title"><span>${escHtml(t('gpuSecQualAndTest'))}</span></div>
        ${qualSetHtml}
        <div style="font-size:11px;color:var(--text-3);margin:5px 0 8px;">${escHtml(t('gpuQualExplain'))}</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn-sec btn-accent" style="flex:1;" ${gpuProbeBusy ? 'disabled' : ''} onclick="boProbeGpuEngine()">${escHtml(t('gpuBtnProbe'))}</button>
          <button type="button" class="btn-sec" style="flex:1;" ${gpuQualBusy || qs.building ? 'disabled' : ''} onclick="boRebuildQualSet()">${escHtml(qs.ok ? t('gpuBtnRebuildQual') : t('gpuBtnBuildQual'))}</button>
        </div>
        ${probeHtml}
      </div>
    `;
  }

  function boSetGpuAdvOpen(v) { gpuAdvOpen = !!v; }

  /* -------------------- 9. SEARCHABLE SHIP & EQUIP PICKERS -------------------- */
  const PICKER = { mode: null, slotIdx: 0, eqIdx: 0, q: '', cat: 'ALL' };

  const SHIP_CATS = [
    { key: 'ALL', label: () => I18N().t('pickerAll'), test: () => true },
    { key: 'DD', label: () => 'DD / DE', test: (s) => s.stype === 2 || s.stype === 1 },
    { key: 'CL', label: () => 'CL / CLT', test: (s) => s.stype === 3 || s.stype === 4 || s.stype === 21 },
    { key: 'CA', label: () => 'CA / CAV', test: (s) => s.stype === 5 || s.stype === 6 },
    { key: 'BB', label: () => 'BB / BBV', test: (s) => [8, 9, 10, 12].includes(s.stype) },
    { key: 'CV', label: () => 'CV / CVL', test: (s) => [7, 11, 18].includes(s.stype) },
    { key: 'SS', label: () => 'SS / SSV', test: (s) => s.stype === 13 || s.stype === 14 },
    { key: 'OTH', label: () => I18N().t('catShipOther'), test: (s) => ![1,2,3,4,5,6,7,8,9,10,11,12,13,14,18,21].includes(s.stype) },
  ];

  const EQ_CATS = [
    { key: 'ALL', label: () => I18N().t('pickerAll'), test: () => true },
    { key: 'GUN', label: () => I18N().t('catGun'), test: (e) => [1,2,3,4,38].includes(e.type2) },
    { key: 'TORP', label: () => I18N().t('catTorp'), test: (e) => [5,22,32].includes(e.type2) },
    { key: 'FGT', label: () => I18N().t('catFgt'), test: (e) => [6,45,48,56].includes(e.type2) },
    { key: 'ATK', label: () => I18N().t('catAtk'), test: (e) => [7,8,11,47,53,57,58].includes(e.type2) },
    { key: 'RAD', label: () => I18N().t('catRad'), test: (e) => [9,10,12,13,41,49,59].includes(e.type2) },
    { key: 'ASW', label: () => I18N().t('catAsw'), test: (e) => [14,15,25,26,40].includes(e.type2) },
    { key: 'OTH', label: () => I18N().t('catOther'), test: (e) => ![1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,22,25,26,32,38,40,41,45,47,48,49,53,56,57,58,59].includes(e.type2) },
  ];

  function boOpenShipPicker(slotIdx) {
    PICKER.mode = 'ship';
    PICKER.slotIdx = slotIdx;
    PICKER.q = '';
    PICKER.cat = 'ALL';
    document.getElementById('boPickerBackdrop').classList.remove('hidden');
    openPickerShell();
  }

  function boOpenEquipPicker(slotIdx, eqIdx) {
    PICKER.mode = 'equip';
    PICKER.slotIdx = slotIdx;
    PICKER.eqIdx = eqIdx;
    PICKER.q = '';
    PICKER.cat = 'ALL';
    document.getElementById('boPickerBackdrop').classList.remove('hidden');
    openPickerShell();
  }

  function boClosePicker() {
    document.getElementById('boPickerBackdrop').classList.add('hidden');
    PICKER.mode = null;
  }

  function openPickerShell() {
    const modal = document.getElementById('boPickerModal');
    if (!modal || !PICKER.mode) return;
    const t = I18N().t;
    const isShip = PICKER.mode === 'ship';
    let titleHtml = '';
    let clearAction = '';
    let ph = '';
    let cats = SHIP_CATS;

    if (isShip) {
      titleHtml = `${escHtml(t('pickerShipTitle'))} <span class="mono">0${PICKER.slotIdx + 1}</span>`;
      clearAction = 'boSelectShipFromPicker(0)';
      ph = t('pickerShipPh');
      cats = SHIP_CATS;
    } else {
      const slot = (global.CUSTOM_FLEET && global.CUSTOM_FLEET[PICKER.slotIdx]) || {};
      const ship = slot.rosterId && global.PORT ? global.PORT.ships.find((s) => s.rosterId === slot.rosterId) : null;
      titleHtml = `${escHtml(t('pickerEquipTitle'))} <span class="mono">G${PICKER.eqIdx + 1}</span>${ship ? ` · ${escHtml(ship.name)}` : ''}`;
      clearAction = "boSelectEquipFromPicker('')";
      ph = t('pickerEquipPh');
      cats = EQ_CATS;
    }

    modal.innerHTML = `
      <div class="panel-hdr">
        <div class="panel-title">${titleHtml}</div>
        <div style="display:flex;gap:6px;">
          <button type="button" class="btn-sec btn-sm btn-danger" onclick="${clearAction}">${escHtml(t('pickerEmptySlot'))}</button>
          <button type="button" class="btn-sec btn-icon" style="width:25px;height:25px;" onclick="boClosePicker()">×</button>
        </div>
      </div>
      <div style="padding:10px 12px;border-bottom:1px solid var(--border);display:flex;flex-direction:column;gap:8px;">
        <input id="boPickerSearch" type="text" value="${escHtml(PICKER.q)}" placeholder="${escHtml(ph)}" oninput="boPickerQuery(this.value)" />
        <div id="boPickerCats" style="display:flex;gap:4px;flex-wrap:wrap;">
          ${cats.map((c) => `<button type="button" class="world-tab ${PICKER.cat === c.key ? 'active' : ''}" data-cat="${c.key}" onclick="boPickerCat('${c.key}')">${escHtml(c.label())}</button>`).join('')}
        </div>
      </div>
      <div id="boPickerList" class="picker-list"></div>`;

    renderPickerList();
    const inp = document.getElementById('boPickerSearch');
    if (inp) {
      inp.focus();
      try { inp.setSelectionRange(inp.value.length, inp.value.length); } catch (_) {}
    }
  }

  function renderPickerList() {
    const listEl = document.getElementById('boPickerList');
    if (!listEl || !PICKER.mode) return;
    const catsEl = document.getElementById('boPickerCats');
    if (catsEl) {
      catsEl.querySelectorAll('.world-tab[data-cat]').forEach((b) => {
        b.classList.toggle('active', b.dataset.cat === PICKER.cat);
      });
    }
    const i18n = I18N();
    const t = i18n.t;
    const stFn = (n) => (i18n.shipType ? i18n.shipType(n) : n);
    const q = PICKER.q.trim().toLowerCase();

    if (PICKER.mode === 'ship') {
      const ships = (global.PORT && Array.isArray(global.PORT.ships)) ? global.PORT.ships : [];
      const curFleetIds = new Set((global.CUSTOM_FLEET || []).map((x) => x.rosterId).filter((id) => id > 0));
      const curRid = (global.CUSTOM_FLEET && global.CUSTOM_FLEET[PICKER.slotIdx]) ? global.CUSTOM_FLEET[PICKER.slotIdx].rosterId : 0;
      const catDef = SHIP_CATS.find((c) => c.key === PICKER.cat) || SHIP_CATS[0];
      const shFn = (s) => (i18n.shipName ? i18n.shipName(s.masterId, s.name, s.rosterId) : s.name);
      const list = ships.filter((s) => catDef.test(s) && (!q || String(s.name || '').toLowerCase().includes(q) || String(shFn(s) || '').toLowerCase().includes(q) || String(s.typeName || '').toLowerCase().includes(q) || String(stFn(s.typeName) || '').toLowerCase().includes(q)));

      listEl.innerHTML = list.slice(0, 150).map((s) => {
        const isCur = s.rosterId === curRid;
        const inTeam = curFleetIds.has(s.rosterId) && !isCur;
        return `<div class="picker-row ${isCur ? 'is-selected' : ''}" onclick="boSelectShipFromPicker(${s.rosterId})">
          <div>
            <b>${escHtml(shFn(s))}</b>
            <span class="mono" style="color:var(--text-2);font-size:11.5px;margin-left:5px;">${escHtml(stFn(s.typeName))} Lv${escHtml(s.lv)}</span>
            ${inTeam ? `<span class="pill" style="margin-left:5px;border-color:var(--info-bd);color:var(--info);">${escHtml(t('tagInTeam'))}</span>` : ''}
            ${s.inExpedition ? `<span class="pill" style="margin-left:5px;border-color:var(--warn-bd);color:var(--warn);">${escHtml(t('tagExpedition'))}</span>` : ''}
            ${s.inDock ? `<span class="pill" style="margin-left:5px;border-color:var(--warn-bd);color:var(--warn);">${escHtml(t('tagDock'))}</span>` : ''}
          </div>
          <div class="mono" style="font-size:11.5px;color:var(--text-2);white-space:nowrap;">HP ${escHtml(s.hp)}/${escHtml(s.maxHp)} · ${escHtml(t('statFp'))}${escHtml(s.baseFp)} ${escHtml(t('statTp'))}${escHtml(s.baseTorp)}</div>
        </div>`;
      }).join('') || `<div style="padding:20px;text-align:center;color:var(--text-3);">${escHtml(t('pickerNoMatch'))}</div>`;
    } else if (PICKER.mode === 'equip') {
      const slot = (global.CUSTOM_FLEET && global.CUSTOM_FLEET[PICKER.slotIdx]) || {};
      const ship = slot.rosterId && global.PORT ? global.PORT.ships.find((s) => s.rosterId === slot.rosterId) : null;
      const wh = (global.PORT && Array.isArray(global.PORT.warehouse)) ? global.PORT.warehouse : [];
      const whKeys = new Set(wh.map((w) => w.key));
      const merged = wh.slice();
      for (const e of [...(slot.equips || []), ...((ship && ship.equips) || [])]) {
        if (!e || !e.id) continue;
        const key = `${e.id}:${e.lv || 0}:${e.alv || 0}`;
        if (whKeys.has(key)) continue;
        whKeys.add(key);
        merged.unshift({ key, id: e.id, name: e.name || `#${e.id}`, type2: e.type2 || 0, lv: e.lv || 0, alv: e.alv || 0, count: 1, own: true });
      }
      const cur = (slot.equips || [])[PICKER.eqIdx];
      const curKey = cur ? `${cur.id}:${cur.lv || 0}:${cur.alv || 0}` : '';
      const catDef = EQ_CATS.find((c) => c.key === PICKER.cat) || EQ_CATS[0];
      const eqFn = (e) => (i18n.equipName ? i18n.equipName(e.id, e.name) : e.name);
      const list = merged.filter((e) => (e.own || catDef.test(e)) && (!q || String(e.name || '').toLowerCase().includes(q) || String(eqFn(e) || '').toLowerCase().includes(q)));

      const statStr = (e) => {
        const p = [];
        if (e.fp) p.push(`${t('statFp')}${e.fp}`);
        if (e.torp) p.push(`${t('statTp')}${e.torp}`);
        if (e.bomb) p.push(`${t('statDb')}${e.bomb}`);
        if (e.aa) p.push(`${t('statAa')}${e.aa}`);
        if (e.asw) p.push(`${t('statAsw')}${e.asw}`);
        if (e.los) p.push(`${t('statLos')}${e.los}`);
        return p.join(' ');
      };

      listEl.innerHTML = list.slice(0, 180).map((e) => {
        const cls = boEquipClass(e.name, e.type2);
        const isCur = e.key === curKey;
        return `<div class="picker-row ${cls} ${isCur ? 'is-selected' : ''}" onclick="boSelectEquipFromPicker('${escHtml(e.key)}')">
          <div style="min-width:0;">
            <b>${escHtml(eqFn(e))}</b>
            ${e.lv ? `<span class="mono" style="color:var(--info);font-weight:700;margin-left:5px;">★${escHtml(e.lv)}</span>` : ''}
            ${e.alv ? `<span class="mono" style="color:var(--accent);font-weight:700;margin-left:5px;">${escHtml(t('alvPrefix'))}${escHtml(e.alv)}</span>` : ''}
            ${e.own ? `<span class="pill" style="margin-left:5px;">${escHtml(t('tagEquipped'))}</span>` : `<span class="mono" style="color:var(--text-3);font-size:11px;margin-left:6px;">×${escHtml(e.count)}</span>`}
          </div>
          <div class="mono" style="font-size:11px;color:var(--text-2);white-space:nowrap;">${escHtml(statStr(e))}</div>
        </div>`;
      }).join('') || `<div style="padding:20px;text-align:center;color:var(--text-3);">${escHtml(t('pickerNoMatch'))}</div>`;
    }
  }

  function boPickerQuery(v) { PICKER.q = v; renderPickerList(); }
  function boPickerCat(c) { PICKER.cat = c; renderPickerList(); }

  function boSelectShipFromPicker(rosterId) {
    const idx = PICKER.slotIdx;
    boClosePicker();
    if (typeof global.onShipChange === 'function') global.onShipChange(idx, String(rosterId));
  }

  function boSelectEquipFromPicker(key) {
    const sIdx = PICKER.slotIdx;
    const eIdx = PICKER.eqIdx;
    boClosePicker();
    if (typeof global.onEquipChange === 'function') global.onEquipChange(sIdx, eIdx, key);
    if (typeof global.renderCustomFleet === 'function') global.renderCustomFleet();
  }

  function boSwapCustomSlot(a, b) {
    if (!Array.isArray(global.CUSTOM_FLEET) || !global.CUSTOM_FLEET[a] || !global.CUSTOM_FLEET[b]) return;
    const tmp = global.CUSTOM_FLEET[a];
    global.CUSTOM_FLEET[a] = global.CUSTOM_FLEET[b];
    global.CUSTOM_FLEET[b] = tmp;
    if (typeof global.renderCustomFleet === 'function') global.renderCustomFleet();
  }

  /* -------------------- 10. MAP INTEL NODE FILTER -------------------- */
  let intelFilterMode = 'all';
  function boSetIntelFilter(mode) {
    intelFilterMode = mode || 'all';
    document.querySelectorAll('.intel-filter-btn').forEach((b) => b.classList.toggle('active', b.dataset.filter === intelFilterMode));
    document.querySelectorAll('#intelNodes .node-card').forEach((card) => {
      const tp = card.dataset.nodeType || '';
      const show = intelFilterMode === 'all'
        || (intelFilterMode === 'boss' && tp === 'boss')
        || (intelFilterMode === 'battle' && ['boss', 'battle', 'air_raid', 'aerial_battle', 'night_start'].includes(tp));
      card.classList.toggle('hidden', !show);
    });
  }

  /* -------------------- 11. LANGUAGE CHANGE HOOK & INIT -------------------- */
  global.onBrainoffLangChange = function () {
    const i18n = I18N();
    const portHq = (global.PORT && global.PORT.admiral && global.PORT.admiral.level) || 65;
    const optHq = document.getElementById('optHq');
    const simHq = document.getElementById('simHq');
    if (optHq && !optHq.value) optHq.placeholder = i18n.t('phCurHq', portHq);
    if (simHq && !simHq.value) simHq.placeholder = i18n.t('phCurHq', portHq);
    const sideMapCount = document.getElementById('sideMapCount');
    if (sideMapCount && Array.isArray(global.MAPS) && global.MAPS.length) {
      sideMapCount.textContent = i18n.t('sideMapCount', global.MAPS.length);
    }
    ['opt', 'sim', 'intel'].forEach(boRenderMapSelector);
    if (typeof global.renderPortBar === 'function') global.renderPortBar();
    if (typeof global.renderCustomFleet === 'function' && global.PORT) global.renderCustomFleet();
    if (typeof global.renderIntel === 'function' && global.MAPS_BY_ID && Object.keys(global.MAPS_BY_ID).length) global.renderIntel();
    if (typeof global.renderSupportPanel === 'function' && global.PORT) {
      global.renderSupportPanel('opt');
      global.renderSupportPanel('sim');
    }
    if (typeof global.refreshSupportPushUi === 'function') {
      global.refreshSupportPushUi('opt');
      global.refreshSupportPushUi('sim');
    }
    if (typeof global.renderLbasPanel === 'function' && global.MAPS_BY_ID && Object.keys(global.MAPS_BY_ID).length) {
      global.renderLbasPanel('opt');
      global.renderLbasPanel('sim');
    }
    if (typeof global.updateGaugeLeftInput === 'function' && global.MAPS_BY_ID && Object.keys(global.MAPS_BY_ID).length) {
      global.updateGaugeLeftInput('opt');
      global.updateGaugeLeftInput('sim');
    }
    if (typeof global.renderLastOptData === 'function') global.renderLastOptData();
    if (typeof global.renderLastSimData === 'function') global.renderLastSimData();
    if (!document.getElementById('boPlanDrawer')?.classList.contains('hidden')) renderPlanDrawerBody();
    renderGpuIndicators();
    if (!document.getElementById('boGpuDrawer')?.classList.contains('hidden')) renderGpuDrawerBody();
    if (PICKER.mode) openPickerShell();
  };

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (PICKER.mode) boClosePicker();
      else if (!document.getElementById('boGpuDrawer')?.classList.contains('hidden')) boOpenGpuDrawer(false);
      else if (!document.getElementById('boPlanDrawer')?.classList.contains('hidden')) boOpenPlanDrawer(false);
    }
  });

  // Live badge count sync on any form input change
  document.addEventListener('change', (e) => {
    const id = e.target && e.target.id;
    if (!id) return;
    if (id.startsWith('opt')) boUpdateAccBadges('opt');
    else if (id.startsWith('sim')) boUpdateAccBadges('sim');
  });
  document.addEventListener('input', (e) => {
    const id = e.target && e.target.id;
    if (!id) return;
    if (id.startsWith('opt')) boUpdateAccBadges('opt');
    else if (id.startsWith('sim')) boUpdateAccBadges('sim');
  });

  applyTheme(detectInitialTheme());
  document.addEventListener('DOMContentLoaded', () => {
    applyTheme(document.documentElement.getAttribute('data-theme') || detectInitialTheme());
    I18N().applyDomTranslations();
    boRefreshPlanCount();
    boRefreshGpuStatus();
  });

  // Export globals
  global.boToggleTheme = boToggleTheme;
  global.boToast = boToast;
  global.boEquipClass = boEquipClass;
  global.boRenderMapSelector = boRenderMapSelector;
  global.boPickWorld = boPickWorld;
  global.boPickMap = boPickMap;
  global.boToggleAcc = boToggleAcc;
  global.boSetAllAcc = boSetAllAcc;
  global.boSyncConditionalModules = boSyncConditionalModules;
  global.boUpdateAccBadges = boUpdateAccBadges;
  global.boStartTimer = boStartTimer;
  global.boStopTimer = boStopTimer;
  global.boSelectOptResultTab = boSelectOptResultTab;
  global.boGetOptResultTab = boGetOptResultTab;
  global.boRefreshPlanCount = boRefreshPlanCount;
  global.boOpenPlanDrawer = boOpenPlanDrawer;
  global.boSelectPoiPlan = boSelectPoiPlan;
  global.boRemovePoiPlan = boRemovePoiPlan;
  global.boClearPoiPlans = boClearPoiPlans;
  global.boRefreshGpuStatus = boRefreshGpuStatus;
  global.boNotifyEngineInfo = boNotifyEngineInfo;
  global.boOpenGpuDrawer = boOpenGpuDrawer;
  global.boGpuFieldChange = boGpuFieldChange;
  global.boGpuInputChange = boGpuInputChange;
  global.boPickGpuDevice = boPickGpuDevice;
  global.boSaveGpuConfig = boSaveGpuConfig;
  global.boResetGpuConfig = boResetGpuConfig;
  global.boProbeGpuEngine = boProbeGpuEngine;
  global.boRebuildQualSet = boRebuildQualSet;
  global.boClearGpuQualCache = boClearGpuQualCache;
  global.boSetGpuAdvOpen = boSetGpuAdvOpen;
  global.boOpenShipPicker = boOpenShipPicker;
  global.boOpenEquipPicker = boOpenEquipPicker;
  global.boClosePicker = boClosePicker;
  global.boPickerQuery = boPickerQuery;
  global.boPickerCat = boPickerCat;
  global.boSelectShipFromPicker = boSelectShipFromPicker;
  global.boSelectEquipFromPicker = boSelectEquipFromPicker;
  global.boSwapCustomSlot = boSwapCustomSlot;
  global.boSetIntelFilter = boSetIntelFilter;
})(window);
