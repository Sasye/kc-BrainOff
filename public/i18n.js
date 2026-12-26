/* ============================================================================
 * BrainOff Web UI — Complete Trilingual i18n (zh / ja / en)
 * Auto-detects browser preferred language; manual toggle persisted in localStorage
 * ============================================================================ */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'brainoff_lang';
  const SUPPORTED = ['zh', 'ja', 'en'];

  const WORLD_NAMES = {
    zh: {
      1: '第1海域 镇守府海域',
      2: '第2海域 南西诸岛海域',
      3: '第3海域 北方海域',
      4: '第4海域 西方海域',
      5: '第5海域 南方海域',
      6: '第6海域 中部海域',
      7: '第7海域 南西海域',
    },
    ja: {
      1: '第1海域 鎮守府海域',
      2: '第2海域 南西諸島海域',
      3: '第3海域 北方海域',
      4: '第4海域 西方海域',
      5: '第5海域 南方海域',
      6: '第6海域 中部海域',
      7: '第7海域 南西海域',
    },
    en: {
      1: 'W1 Naval Base',
      2: 'W2 Nansei Islands',
      3: 'W3 Northern Sea',
      4: 'W4 Western Sea',
      5: 'W5 Southern Sea',
      6: 'W6 Central Sea',
      7: 'W7 Southwestern Sea',
    },
  };

  const MAP_NAMES = {
    zh: {
      '1-1': '1-1 镇守府正面海域',
      '1-2': '1-2 南西诸岛外海',
      '1-3': '1-3 制油所地带沿岸',
      '1-4': '1-4 南西诸岛防卫线',
      '1-5': '1-5 镇守府近海 (EO)',
      '1-6': '1-6 镇守府近海航路 (EO)',
      '2-1': '2-1 南西诸岛近海',
      '2-2': '2-2 巴士海峡',
      '2-3': '2-3 东部奥廖尔海',
      '2-4': '2-4 冲之岛海域',
      '2-5': '2-5 冲之岛海 (EO)',
      '3-1': '3-1 莫雷海',
      '3-2': '3-2 基斯岛冲',
      '3-3': '3-3 阿尔冯西诺方面',
      '3-4': '3-4 北方海域全域',
      '3-5': '3-5 北方AL海域 (EO)',
      '4-1': '4-1 加姆岛攻略作战',
      '4-2': '4-2 咖喱洋海域',
      '4-3': '4-3 里兰卡岛',
      '4-4': '4-4 加斯加达马岛',
      '4-5': '4-5 咖喱洋里兰卡岛冲 (EO)',
      '5-1': '5-1 南方海域前方',
      '5-2': '5-2 珊瑚诸岛海域',
      '5-3': '5-3 萨部岛近海',
      '5-4': '5-4 萨蒙海域',
      '5-5': '5-5 萨蒙海域北方 (EO)',
      '5-6-1': '5-6-1 拉包尔方面海域 (P1)',
      '5-6-2': '5-6-2 拉包尔方面海域 (P2)',
      '5-6-3': '5-6-3 拉包尔方面海域 (P3)',
      '6-1': '6-1 中部海域警戒线',
      '6-2': '6-2 马绍尔群岛近海',
      '6-3': '6-3 古阿诺环礁海域',
      '6-4': '6-4 中部北海域皮克岛海域',
      '6-5': '6-5 KW环礁海域',
      '7-1': '7-1 文莱泊地冲',
      '7-2-1': '7-2-1 塔威塔威泊地冲 (P1)',
      '7-2-2': '7-2-2 塔威塔威泊地冲 (P2)',
      '7-3-1': '7-3-1 槟榔屿海域 (P1)',
      '7-3-2': '7-3-2 槟榔屿海域 (P2)',
      '7-4': '7-4 昭南本土航线',
      '7-5-1': '7-5-1 爪哇岛海域 (P1)',
      '7-5-2': '7-5-2 爪哇岛海域 (P2)',
      '7-5-3': '7-5-3 爪哇岛海域 (P3)',
    },
    ja: {
      '1-1': '1-1 鎮守府正面海域',
      '1-2': '1-2 南西諸島沖',
      '1-3': '1-3 製油所地帯沿岸',
      '1-4': '1-4 南西諸島防衛線',
      '1-5': '1-5 鎮守府近海 (EO)',
      '1-6': '1-6 鎮守府近海航路 (EO)',
      '2-1': '2-1 南西諸島近海',
      '2-2': '2-2 バシー海峡',
      '2-3': '2-3 東部オリョール海',
      '2-4': '2-4 沖ノ島海域',
      '2-5': '2-5 沖ノ島沖 (EO)',
      '3-1': '3-1 モーレイ海',
      '3-2': '3-2 キス島沖',
      '3-3': '3-3 アルフォンシーノ方面',
      '3-4': '3-4 北方海域全域',
      '3-5': '3-5 北方AL海域 (EO)',
      '4-1': '4-1 ジャム島沖',
      '4-2': '4-2 カレー洋海域',
      '4-3': '4-3 リランカ島',
      '4-4': '4-4 カスガダマ島',
      '4-5': '4-5 カレー洋リランカ島沖 (EO)',
      '5-1': '5-1 南方海域前面',
      '5-2': '5-2 珊瑚諸島沖',
      '5-3': '5-3 サブ島沖海域',
      '5-4': '5-4 サーモン海域',
      '5-5': '5-5 サーモン海域北方 (EO)',
      '5-6-1': '5-6-1 ラバウル方面海域 (P1)',
      '5-6-2': '5-6-2 ラバウル方面海域 (P2)',
      '5-6-3': '5-6-3 ラバウル方面海域 (P3)',
      '6-1': '6-1 中部海域哨戒線',
      '6-2': '6-2 MS諸島沖',
      '6-3': '6-3 グアノ環礁沖海域',
      '6-4': '6-4 中部北海域ピーコック島沖',
      '6-5': '6-5 KW環礁沖海域',
      '7-1': '7-1 ブルネイ泊地沖',
      '7-2-1': '7-2-1 タウイタウイ泊地沖 (P1)',
      '7-2-2': '7-2-2 タウイタウイ泊地沖 (P2)',
      '7-3-1': '7-3-1 ペナン島沖 (P1)',
      '7-3-2': '7-3-2 ペナン島沖 (P2)',
      '7-4': '7-4 昭南本土航路',
      '7-5-1': '7-5-1 ジャワ島沖 (P1)',
      '7-5-2': '7-5-2 ジャワ島沖 (P2)',
      '7-5-3': '7-5-3 ジャワ島沖 (P3)',
    },
    en: {
      '1-1': '1-1 Naval Base Front Sea',
      '1-2': '1-2 Nansei Islands Coast',
      '1-3': '1-3 Oil Refinery Coast',
      '1-4': '1-4 Nansei Islands Defense Line',
      '1-5': '1-5 Naval Base Adjacent Sea (EO)',
      '1-6': '1-6 Naval Base Sea Route (EO)',
      '2-1': '2-1 Nansei Islands Adjacent Sea',
      '2-2': '2-2 Bashi Strait',
      '2-3': '2-3 Eastern Orel Sea',
      '2-4': '2-4 Okinoshima Sea',
      '2-5': '2-5 Okinoshima Island Coast (EO)',
      '3-1': '3-1 Moray Sea',
      '3-2': '3-2 Kis Island Coast',
      '3-3': '3-3 Alfonsino Area',
      '3-4': '3-4 Northern Sea Entire Area',
      '3-5': '3-5 Northern AL Sea (EO)',
      '4-1': '4-1 Jam Island Coast',
      '4-2': '4-2 Curry Ocean',
      '4-3': '4-3 Ri Lanka Island',
      '4-4': '4-4 Casgadama Island',
      '4-5': '4-5 Curry Ocean Ri Lanka Coast (EO)',
      '5-1': '5-1 Southern Sea Front',
      '5-2': '5-2 Coral Islands Coast',
      '5-3': '5-3 Sub Island Coast',
      '5-4': '5-4 Salmon Sea',
      '5-5': '5-5 Northern Salmon Sea (EO)',
      '5-6-1': '5-6-1 Rabaul Area (P1)',
      '5-6-2': '5-6-2 Rabaul Area (P2)',
      '5-6-3': '5-6-3 Rabaul Area (P3)',
      '6-1': '6-1 Central Sea Patrol Line',
      '6-2': '6-2 MS Islands Coast',
      '6-3': '6-3 Guano Atoll Sea',
      '6-4': '6-4 Peacock Island Coast',
      '6-5': '6-5 KW Atoll Sea',
      '7-1': '7-1 Brunei Anchorage Coast',
      '7-2-1': '7-2-1 Tawi-Tawi Anchorage (P1)',
      '7-2-2': '7-2-2 Tawi-Tawi Anchorage (P2)',
      '7-3-1': '7-3-1 Penang Island Coast (P1)',
      '7-3-2': '7-3-2 Penang Island Coast (P2)',
      '7-4': '7-4 Shonan Mainland Route',
      '7-5-1': '7-5-1 Java Sea (P1)',
      '7-5-2': '7-5-2 Java Sea (P2)',
      '7-5-3': '7-5-3 Java Sea (P3)',
    },
  };

  const SHIP_TYPE_MAP = {
    ja: {
      '海防舰': '海防艦', '海防': '海防',
      '驱逐舰': '駆逐艦', '驱逐': '駆逐',
      '轻巡洋舰': '軽巡洋艦', '轻巡': '軽巡',
      '重雷装巡洋舰': '重雷装巡洋艦', '雷巡': '雷巡',
      '重巡洋舰': '重巡洋艦', '重巡': '重巡',
      '航空巡洋舰': '航空巡洋艦', '航巡': '航巡',
      '轻空母': '軽空母', '轻母': '軽母',
      '高速战舰': '戦艦', '战巡': '戦艦',
      '战舰': '戦艦', '航空战舰': '航空戦艦', '航战': '航戦',
      '正规空母': '正規空母', '正航': '正規空母', '空母': '空母',
      '装甲空母': '装甲空母', '装母': '装甲空母',
      '潜水舰': '潜水艦', '潜艇': '潜水艦',
      '潜水空母': '潜水空母', '潜母': '潜水空母',
      '补给舰': '補給艦', '补给': '補給艦',
      '水上机母舰': '水上機母艦', '水母': '水母',
      '扬陆舰': '揚陸艦', '扬陆': '揚陸艦',
      '工作舰': '工作艦', '潜水母舰': '潜水母艦', '练习巡洋舰': '練習巡洋艦', '练巡': '練巡',
    },
    en: {
      '海防舰': 'DE', '海防艦': 'DE', '海防': 'DE',
      '驱逐舰': 'DD', '駆逐艦': 'DD', '驱逐': 'DD', '駆逐': 'DD',
      '轻巡洋舰': 'CL', '軽巡洋艦': 'CL', '轻巡': 'CL', '軽巡': 'CL',
      '重雷装巡洋舰': 'CLT', '重雷装巡洋艦': 'CLT', '雷巡': 'CLT',
      '重巡洋舰': 'CA', '重巡洋艦': 'CA', '重巡': 'CA',
      '航空巡洋舰': 'CAV', '航空巡洋艦': 'CAV', '航巡': 'CAV',
      '轻空母': 'CVL', '軽空母': 'CVL', '轻母': 'CVL', '軽母': 'CVL',
      '高速战舰': 'FBB', '高速戦艦': 'FBB', '战巡': 'FBB',
      '战舰': 'BB', '戦艦': 'BB', '航空战舰': 'BBV', '航空戦艦': 'BBV', '航战': 'BBV', '航戦': 'BBV',
      '正规空母': 'CV', '正規空母': 'CV', '正航': 'CV', '空母': 'CV',
      '装甲空母': 'CVB', '装母': 'CVB',
      '潜水舰': 'SS', '潜水艦': 'SS', '潜艇': 'SS',
      '潜水空母': 'SSV', '潜母': 'SSV',
      '补给舰': 'AO', '補給艦': 'AO', '补给': 'AO', '補給': 'AO',
      '水上机母舰': 'AV', '水上機母艦': 'AV', '水母': 'AV',
      '扬陆舰': 'LHA', '揚陸艦': 'LHA', '扬陆': 'LHA', '揚陸': 'LHA',
      '工作舰': 'AR', '工作艦': 'AR', '潜水母舰': 'AS', '潜水母艦': 'AS',
      '练习巡洋舰': 'CT', '練習巡洋艦': 'CT', '练巡': 'CT', '練巡': 'CT',
    },
  };

  const FORMATIONS_I18N = {
    zh: { 1: '单纵阵', 2: '复纵阵', 3: '轮型阵', 4: '梯形阵', 5: '单横阵', 6: '警戒阵' },
    ja: { 1: '単縦陣', 2: '複縦陣', 3: '輪形陣', 4: '梯形陣', 5: '単横陣', 6: '警戒陣' },
    en: { 1: 'Line Ahead', 2: 'Double Line', 3: 'Diamond', 4: 'Echelon', 5: 'Line Abreast', 6: 'Vanguard' },
  };

  const DICT = {
    zh: {
      pageTitle: '关闭大脑 · BrainOff — 舰娘二期出击模拟器',
      brandName: '关闭大脑 BrainOff',
      loadingPort: '正在读取港区快照...',
      refreshPort: '刷新快照',
      poiPlansBtn: 'POI 方案',
      themeToggleTitle: '切换浅色 / 深色主题',
      navGroupOps: '作战模拟',
      navGroupData: '资料与联动',
      navOpt: '自动寻优配队',
      navCustom: '自定义配队模拟',
      navPvp: '单场演习模拟',
      navIntel: '海域与深海图鉴',
      navPoiPlans: 'POI 方案集',
      resHq: 'HQ',
      resFuel: '油',
      resAmmo: '弹',
      resSteel: '钢',
      resBaux: '铝',
      resBucket: '桶',
      optPageTitle: '自动寻优配队',
      simPageTitle: '自定义配队模拟',
      pvpPageTitle: '单场演习模拟',
      intelPageTitle: '海域与深海图鉴',
      hdrMapAndCore: '目标海域与核心参数',
      hdrSimConfig: '目标海域与模拟配置',
      hdrFleetImport: '实时导入与配装工具',
      lblOptMode: '寻优模式',
      optModeGlobal: '全局深度寻优（推荐）',
      optModeTemplate: '快速预设模板 (~1s)',
      lblOptObj: '优化目标',
      objBossS: 'Boss S 胜率最高',
      objBossA: 'Boss A 胜以上率最高',
      objBossFlagKill: 'Boss 旗舰斩杀率最高 (EO)',
      objCostPerS: '每次 S 胜资源成本最低 (低耗)',
      objNodeS: '指定节点 S 胜次数 (渔点/任务)',
      objKills: '指定舰种击沉数 (周常)',
      objCostPerNodeS: '每次指定节点胜成本最低 (低耗渔点)',
      objCostPerKill: '每艘指定舰种击沉成本最低 (低耗周常)',
      objTp: '运输条期望出击次数最少',
      objCostPerTpClear: '运输条清空期望综合成本最低 (低耗)',
      lblCond: '士气设定',
      condNormal: '默认常规 (49)',
      condSparkle: '全员刷闪 (85)',
      condSnapshot: '按港区当前快照',
      condPortCur: '按港区当前',
      lblMinLv: '最低 Lv',
      btnRunOpt: '开始自动寻优',
      btnRunSim: '开始蒙特卡洛模拟',
      btnRunPvp: '开始演习模拟',
      accLabel: '配置模块',
      accExpandAll: '全部展开',
      accCollapseAll: '全部折叠',
      accTask: '舰娘与任务约束',
      accCost: '成本与桶规则',
      accSupport: '支援舰队',
      accLbas: '基地航空队',
      accAdv: '高级与复现',
      lblRouteChoice: '能动分歧（选路）',
      lblTargetNodes: '目标节点 (如 H,I,J:A,L)',
      lblTargetStype: '目标舰种 / 范围',
      lblMinS: '最低 S 胜 (%)',
      lblMinRate: '最低目标速率 (/出击)',
      lblMaxSorties: '期望清空出击上限 (次)',
      lblFlagship: '旗舰舰种限制 (可选)',
      lblInclude: '必带舰娘 (逗号分隔)',
      lblExclude: '排除舰娘 (逗号分隔)',
      lblFixFleet: '固定阵容',
      lblFixedNames: '固定舰名 (按站位顺序)',
      chkLockOrder: '锁定站位顺序',
      lblMinShips: '最少舰数',
      lblMaxShips: '最多舰数',
      lblReqStype: '舰种条件 (可选)',
      lblReqGroups: '指定舰名组 (每行一组)',
      lblReqFlag: '指定旗舰 (逗号分隔)',
      lblTrials: '精测场次',
      lblSimTrials: '模拟场次',
      lblHq: '司令部 Lv',
      lblPhase: '血条阶段 (EO)',
      lblGaugeLeft: '剩余击沉数',
      lblTpLeft: '剩余 TP',
      lblBucketCost: '桶权重 (资材)',
      lblRepairMinCost: '修分权重 (/分)',
      lblResWeights: '四资权重 油/弹/钢/铝',
      chkAutoRW: '按库存自动权重',
      lblBucketRule: '桶规则',
      lblBucketMinutes: '用桶阈值 (分)',
      lblBucketCurve: '入渠曲线',
      lblBucketMinMin: '中破<N分不计桶',
      chkBucketCv: '空母中破必桶',
      chkCompareSparkle: '刷闪对照 (TOP3)',
      chkPareto: '省资备选 (仅全局)',
      chkSGuard: 'S胜非劣约束 (仅全局·A胜)',
      lblPushFleet: '推送到舰队',
      lblPushSup: '支援推送到 (道中 / 决战)',
      lblSupNodeShort: '道中',
      lblSupBossShort: '决战',
      lblSeed: '随机种子 (可选)',
      chkAssumeHqSub: '1-5 J 按HQ≥80筛ソfs',
      chkIncExp: '包含远征中舰娘',
      chkIncDock: '包含入渠中舰娘',
      chkHealthy: '仅可用舰 (排除入渠/远征/中大破)',
      chkVanguard: '允许警戒阵 (活动期)',
      chkDamcon: '允许消耗损管',
      chkKeepEx: '保留现有补强增设',
      lblCompAsOf: '经验编成截止 (可选)',
      chkNoEmpirical: '关闭本地经验校准 (纯Wiki)',
      lblBanEquip: '禁用装备 (可选)',
      lblReqEquip: '必带装备 (可选)',
      chkSanma: '秋刀鱼预设',
      lblFishGear: '渔具件数 / 允许爆雷',
      chkAllowDc: '允许爆雷',
      lblSimForm: '道中阵型',
      lblSimBossForm: 'Boss 阵型',
      chkSimNight: 'Boss 进夜战 (纯潜艇自动跳过)',
      chkSimFullHp: '满血出击',
      lblSubSupplies: '潜水舰补给物资',
      lblImportPort: '从港区导入',
      lblAutoEquip: '一键配装',
      btnAeAs: '空优全火力',
      btnAeAsAa: '空优 + 对空CI',
      btnAeAspAa: '空确 + 对空CI',
      btnFixToOpt: '固定此阵容去寻优',
      chkCustomLock: '锁定站位',
      btnPushPoi: '推送到 POI',
      btnAppendPoi: '+ 追加方案',
      btnLoadCustom: '载入自定义模拟微调',
      btnClearResults: '清除结果',
      toastOptCleared: '已清除寻优结果',
      toastSimCleared: '已清除模拟结果',
      lblPvpFleet: '我方舰队',
      lblPvpEnemy: '对手（舰名@Lv[装备,...]，逗号分隔）',
      btnLoadPvpLog: '读取最近演习对手',
      chkPvpUseLog: '使用演习记录原始数据',
      lblPvpForm: '我方阵型',
      lblPvpEnemyForm: '敌阵型',
      lblPvpNight: '夜战',
      lblPvpTrials: '场次',
      chkPvpFullHp: '满血 (忽略当前 HP)',
      intelFilterAll: '全部节点',
      intelFilterBattle: '仅战斗 / Boss',
      intelFilterBoss: '仅 Boss',
      metaAirAS: '空优',
      metaAirASPlus: '空确',
      metaLos: '33索敌',
      poiDrawerTitle: 'POI 方案集管理',
      poiDrawerSub: '直连 /api/plan，可切换激活或删除方案',
      poiEmpty: '当前无已推送的 POI 方案',
      poiActive: '当前激活',
      poiSetActive: '设为激活',
      poiDelete: '删除',
      poiClearAll: '清空全部方案',
      poiRefresh: '刷新',
      pickerShipTitle: '选择舰娘 · 槽位',
      pickerEquipTitle: '选择装备 · 槽位',
      pickerShipPh: '搜索舰名或舰种（如 神通 / CV / DD）...',
      pickerEquipPh: '搜索装备名（如 20.3 / 紫电 / 雷达 / 声呐）...',
      pickerAll: '全部',
      pickerEmptySlot: '设为空位 / 卸下',
      pickerNoMatch: '无匹配条目',
      shipEmpty: '-- 空位 --',
      eqEmpty: '-- 空装备 --',
      resTabAll: '全部展开',
      resTabPareto: '省资备选',
      fleetN: (n) => `第${n}舰队`,
      sideEmpLive: (n) => `本地经验编成 · ${n}场`,
      sideEmpSeed: '内置种子权重表',
      sideNoPort: '港区快照未加载',
      sideMapCount: (n) => `${n} 海域`,
      toastPortRefreshed: (s, e) => `已刷新港区快照（${s} 舰 / ${e} 类装备）`,
      toastPlanSelected: (i) => `已切换 POI 激活方案至 #${i}`,
      toastPlanRemoved: '已删除该 POI 方案',
      toastPlanCleared: '已清空全部 POI 方案',
      fleet1: '第1舰队',
      fleet2: '第2舰队',
      fleet3: '第3舰队',
      fleet4: '第4舰队',
      optAuto: '自动',
      optUnlimited: '不限',
      lblBudget: '搜索强度 (仅全局)',
      pvpEnemyAuto: '自动 (演习规则)',
      pvpNightBoth: '两种都算',
      pvpNightOn: '进夜战',
      pvpNightOff: '不进夜战',
      phasePre: '磨血 (pre)',
      phaseFinal: '斩杀 (final)',
      phasePost: '斩杀后 (post)',
      phaseAll: '全部 (all)',
      bucketTime: '按修理时间',
      bucketLegacy: '旧规则 (中大破计桶)',
      fixNone: '不固定',
      fixNames: '指定舰名',
      fixCustom: '自定义配队 (模拟页)',
      flagCL: '轻巡 (CL)',
      flagDD: '驱逐 (DD)',
      flagCV: '空母 (CV/CVL)',
      flagBB: '战舰 (BB/FBB/BBV)',
      flagCA: '重巡/航巡 (CA/CAV)',
      flagAV: '水母 (AV)',
      stypeAP: '补给 (AP)',
      stypeSS: '潜艇 (SS)',
      stypeCV: '空母 (CV)',
      scopeAll: '道中+Boss',
      scopeRoute: '仅道中',
      scopeBoss: '仅 Boss',
      catShipOther: 'AV / 其他',
      catGun: '主炮 / 副炮',
      catTorp: '鱼雷 / 甲标',
      catFgt: '舰战 / 水战',
      catAtk: '舰爆 / 舰攻 / 水爆',
      catRad: '侦察 / 电探',
      catAsw: '对潜',
      catOther: '其他',
      tagInTeam: '已在编成',
      tagExpedition: '远征中',
      tagDock: '入渠中',
      tagEquipped: '本舰已装',
      tagExpShort: '[远征]',
      tagDockShort: '[入渠]',
      trialsN: (n) => `${Number(n).toLocaleString()} 场`,
      runningElapsed: (sec) => `已运行 ${sec}s`,
      // Placeholders
      phInclude: '例如: Ranger 或 神通,吹雪',
      phExclude: '例如: 大和,武藏',
      phFixedNames: '例如: 神通,吹雪,赤城',
      phReqFlag: '例如: 妙高',
      phReqGroups: '阳炎|不知火|黑潮>=2',
      phNoGauge: '未建模血条',
      phNotTp: '非运输血条',
      priRates: 'Wiki/KCNav出现率',
      priEqual: 'Wiki等权',
      priFewSamples: (n) => `样本少[${n}]`,
      priFallback: (n) => `回退[${n}]`,
      priSmooth: (n) => `经验平滑[${n}]`,
      priHq: (n) => `经验HQ权重[${n}]`,
      bktRuleTimeCurve: (c, m, tag) => `桶=${c}·修理≥${m}分, <${m}分折合(${tag})`,
      bktRuleTimeLin: (c, m, r) => `桶=${c}·修理>${m}分, ≤${m}分 ${r}`,
      bktRuleLegacy: (c, r) => `桶=${c},修=${r}/分`,
      bktMinUnit: '分',
      bktBreakdownTime: (bb, cmp, eq) => ` · 用桶 大破${bb.taiha}+中破${bb.chuuha}+小破${bb.shouhai} · 自然入渠${bb.naturalShips}艘/${bb.naturalMinutes}分(${cmp}${bb.thresholdMinutes}分)${eq} · 省时${bb.bucketedMinutes}分`,
      bktBreakdownEq: (nb, be) => `折合${nb}桶 · 合计折合${be}桶`,
      bktBreakdownLeg: (bb) => ` · 大破${bb.taiha}+中破${bb.chuuha} · 自然入渠${bb.naturalChuuha}艘(<${bb.thresholdMinutes}分)`,
      phAny: '不限',
      phUnset: '不指定',
      phSeedOpt: '默认固定',
      phSeedSim: '随机',
      phCompAsOf: '实时 / 2026-11-20 (UTC)',
      phAuto: '自动',
      phCurHq: (lv) => `当前(${lv})`,
      // Stats
      statFp: '火',
      statTp: '雷',
      statDb: '爆',
      statAa: '空',
      statAsw: '潜',
      statLos: '索',
      statAr: '甲',
      statEva: '避',
      speedFast: '高速',
      speedSlow: '低速',
      speedFastPlus: '高速+',
      speedFastest: '最速',
      // Custom preview & editor
      previewSelected: (n) => `已选 <b>${n}</b> 舰`,
      previewSpeed: '航速',
      previewNodeForm: '道中特化阵型',
      btnClear: '清除',
      exAddedPrefix: '增设新增: ',
      exPrefix: '增设: ',
      titleMoveUp: '上移顺位',
      titleMoveDown: '下移顺位',
      titleClearEx: '清空本次模拟的增设装备',
      autoEquipDone: (air) => `一键配装完成（制空 ${air}）`,
      autoEquipBar: (air, spd, cn1, cn4) => `一键配装完成 | 制空: ${air} | 航速: ${spd} | 33式索敌 Cn1=${cn1} / Cn4=${cn4}`,
      // Intel
      intelAirAS: '空优制空',
      intelAirASPlus: '空确制空',
      intelNoLos: '无索敌分歧',
      intelDeadEnd: '[死路/沟]',
      intelNonBattle: '非战斗点',
      intelCompN: (n) => `配置 ${n}`,
      intelForm: '阵型',
      intelSource: '出处',
      nodeBoss: 'BOSS',
      nodeBattle: '战斗',
      nodeAirRaid: '空袭',
      nodeAerial: '双轮航空战',
      nodeNight: '夜战',
      nodeWhirlpool: (r) => `漩涡(${r})`,
      nodeResGoal: '终点(资源)',
      nodeRes: '资源',
      nodeGoal: '终点',
      nodeEmpty: '空点',
      // Support panel
      supHeadTitle: (id) => `支援舰队 · ${id}`,
      supHeadOptSub: '默认关闭；开启后每个候选都按带支援的模拟评分，结果卡片列出支援编成与对比',
      supHeadSimSub: '默认关闭；开启后结果含支援到场率 / 伤害 / 击沉 / 消耗（支援消耗计入综合成本）',
      supNode: '道中支援',
      supNodeSub: '前卫支援 · 非 Boss 战斗点；开幕夜战点只来炮击 / 雷击支援，航空战点只来航空支援',
      supBoss: '决战支援',
      supBossSub: '舰队决战支援 · 仅 Boss 点',
      supLblFleet: '舰队',
      supLblCond: '刷闪',
      supOff: '关闭',
      supAutoOpt: '自动编成（用本队剩下的舰船与装备）',
      supCustom: '自定义舰娘',
      supAutoType: '自动编成类型',
      supAutoTypeAuto: '自动（炮击优先，编不成再航空）',
      supShelling: '炮击支援',
      supAerial: '航空支援',
      supAsw: '对潜支援',
      supCompare: '有无支援对比',
      supRuleHint: '需至少 2 艘驱逐（海防舰不算）；道中支援在非 Boss 战斗点判定到场，决战支援只在 Boss 点；每次出击固定扣满油 50% 与满弹 80%（正规空母 + 轻母 + 水母 ≥ 3 时 40%），不论是否到场。',
      supCondNone: '不闪（士气 49）',
      supCondFlag: '旗舰闪',
      supCondAll: '全闪',
      supCondSnap: '按快照士气',
      supDefaultTag: '（默认）',
      supTorpedo: '雷击支援',
      supEmptySlot: '-- 空位 --',
      supTagMain: '本队',
      supCondWord: '士气',
      supAutoExplain: (cond) => `寻优时为每个候选本队用剩下的舰船与装备编成（不与本队或另一支支援共用舰船 / 装备；同款装备先给支援低 ★ 的那件；远征 / 入渠中的舰与本队同口径排除）· ${cond}`,
      supFleetEmptyErr: (n) => `第${n}舰队为空或不在港区快照中`,
      supCountLine: (n, dd, cond) => `${n} 艘 · 驱逐 ${dd} · ${cond}`,
      supErrMinShips: '自定义编成需 2~6 艘舰娘',
      supWarnMinDd: '驱逐不足 2 艘，派不出支援（模拟会被拒绝）',
      supErrOverlapMain: (names) => `与本队共有 ${names}（同一艘舰只能在一支舰队里）`,
      supErrOverlapOther: (other, names) => `与${other}共有 ${names}`,
      supErrDup: (names) => `重复选择 ${names}`,
      supWarnExp: (names) => `${names} 正在远征：实际派不出，按现状模拟`,
      supWarnDock: (names) => `${names} 正在入渠：实际派不出，按现状模拟`,
      supConflictTag: '[冲突]',
      supWarnTag: '[警告]',
      supPayloadMinErr: (kind, n) => `${kind}：自定义编成需 2~6 艘舰娘（当前 ${n} 艘）；不派支援请选「关闭」`,
      supTag: '[支援]',
      supSparkTag: '[闪]',
      supNoTryNodes: '（本次模拟没有可判定的节点）',
      supFlagKill: (pct) => ` · 击沉 Boss 旗舰 ${pct}（占出击）`,
      supPlanesLost: (n) => ` · 被击坠 ${n} 机`,
      supThNode: '节点',
      supThAttempts: '判定（占出击）',
      supThArrived: '到场（占出击）',
      supThDmg: '伤害/场',
      supThKills: '击沉/场',
      supArrivalLine: (th, ms, att, arr, anyPct, noTry) => `到场率: 理论 ${th} / 实测 ${ms}（每场判定 ${att} 次 · 到场 ${arr} 次 · 至少到场一次的出击 ${anyPct}）${noTry}`,
      supCombatLine: (dmg, kills, flag, hit, lost) => `每场: 支援伤害 ${dmg} · 击沉 ${kills} 艘${flag}${hit}${lost}`,
      supHitRate: (p) => ` · 命中率 ${p}%`,
      supCostLine: (f, a, b, share, ff, fa) => `[消耗/场] 油 ${f} · 弹 ${a} · 铝 ${b} · 占综合成本 ${share}（单次派出: 油 ${ff} / 弹 ${fa}；每次出击固定扣除，不论是否到场）`,
      supTotalCostLine: (f, a, b, rv, share) => `[支援消耗合计/场] 油 ${f} · 弹 ${a} · 铝 ${b} · 资源值 ${rv} · 占综合成本 ${share}`,
      supTotalCostNote: '（已计入资源成本 / 综合成本与每S综合等所有成本比率；上方「油 / 弹 / 铝」仅为本队自身消耗）',
      supCannotBuild: '港区剩余的舰船组不出支援舰队（缺 2 艘驱逐，或缺战舰 / 空母）',
      supCompTitle: '支援舰队编成',
      supAutoLabel: '自动编成',
      supCmpTitle: (n) => `有无支援对比（本方案本队不变，同种子 ${n} 场；只比较支援组合，本队不重新寻优）`,
      supCmpThSup: '支援',
      supCmpThReach: 'Boss 到达',
      supCmpThBossS: 'S 胜',
      supCmpThTp: '运输得分',
      supCmpThVsNone: (m) => `${m}比无支援`,
      supCmpThCost: '综合成本/场',
      supCmpThPerS: '每S综合',
      supCmpRec: (lbl) => `→ 按本次目标推荐: ${lbl}`,
      supMetricBossS: 'S 胜率',
      supMetricBossA: 'A 胜以上',
      supMetricBossFlag: 'Boss 旗舰击沉',
      supMetricNodeWins: '目标点胜利',
      supMetricKills: '目标击沉',
      supMetricTp: '运输得分',
      supUnitPer100Wins: ' 次/百场',
      supUnitPer100Kills: ' 艘/百场',
      supPushByTop1: '（按 #1）',
      supPushHintTag: '[提示]',
      supPushRecNote: (rec, own) => `有无支援对比推荐「${rec}」；推送的是 #1 寻优时带的支援（${own}），不会按推荐自动切换——按推荐只出部分支援时可在 POI 方案列表删去多余的支援方案。`,
      glLeftTag: (n) => `剩余击沉 ${n}`,
      glLeftParen: (n) => `（剩余击沉 ${n}）`,
      lblMultiStart: '并行多起点(仅全局)',
      titleMultiStart: '并行多起点搜索（仅全局模式）：自动按 CPU 核数（≥16 核 3 起点，≥8 核 2 起点）并行跑多组随机种子，在 5 万场共同样本上择优以消除种子波动；设为 1 可减少 CPU 占用',
      optMultiStartAuto: '自动 (按 CPU 核数)',
      optMultiStart1: '1 起点 (单进程·省CPU)',
      optMultiStart2: '2 起点并行',
      optMultiStart3: '3 起点并行',
      optMultiStart4: '4 起点并行',
      msSummaryTitle: (n, picked, trials) => `并行多起点：${n} 起点并行搜索（${trials} 场共同样本择优，选用起点 #${picked}）`,
      msSummaryNoPick: (n, picked) => `并行多起点：${n} 起点并行搜索（选用起点 #${picked}）`,
      msStartPill: (i, score, isPick) => `${isPick ? '★ ' : ''}起点 #${i}: ${score}`,
      msStartErrPill: (i, err) => `起点 #${i} 失败: ${err}`,
      // LBAS panel
      lbasHeadTitle: (id, nSq, area, raid) => `基地航空队 · ${id}：可出击 ${nSq} 队（${area} 区）${raid ? ' · 有基地空袭（近似模型）' : ''}`,
      lbasHeadSub: '默认关闭；开启后结果含陆航制空 / 伤害 / 击沉 / 消耗',
      lbasLblMode: '模式',
      lbasOff: '关闭',
      lbasPort: '港区（快照）',
      lbasManual: '手动',
      lbasAuto: '自动编成（寻优）',
      lbasLblCond: '陆航士气',
      lbasCondFresh: '满状态 (fresh)',
      lbasCondAsIs: '按快照 (asIs)',
      lbasLblCount: '机数',
      lbasCountFull: '满编 (full)',
      lbasLblRaid: '基地空袭',
      lbasRaidAuto: '按阶段概率 (auto)',
      lbasRaidOn: '必定发生 (on)',
      lbasRaidOff: '不发生 (off)',
      lbasLblDef: '防空基地',
      lbasDefNone: '无',
      lbasDefPort: '港区防空基地',
      lbasVirtual: '虚拟机体',
      lbasRelease: '允许舰娘使用陆航机体',
      lbasSqN: (n) => `第${n}航空队`,
      lbasSortie: '出击',
      lbasPortBaseN: (n) => `= 港区第 ${n} 个「出撃」基地`,
      lbasTargets: '目标',
      lbasWave1: '第1波',
      lbasWave2: '第2波',
      lbasTargetDef1: '默认（Boss，够不到取最远）',
      lbasTargetDef2: '同第1波（集中）',
      lbasRadius: '半径',
      lbasAutoHint: '自动编成：寻优器用仓库 + 基地机体编成航空队并选择目标（也可在下方固定目标）。',
      lbasEmptyOpt: '-- 空 --',
      lbasNoBases: (area) => `港区快照中没有 ${area} 区的基地航空队（需要「关闭大脑」poi 插件并在游戏中打开一次基地航空队画面）；可用「手动」模式指定仓库机体或虚拟机体。`,
      // Result cards & analytics
      resAirPower: '制空',
      resBossAir: 'Boss制空',
      resPureSub: '无航空战 (纯潜艇)',
      resEnemyComp: '敌编成',
      airStatesFmt: (a) => `确${a.ASPlus}% / 优${a.AS}% / 均${a.AP}% / 劣${a.AD}% / 丧${a.AI ?? 0}%`,
      kpiBossReach: 'Boss 到达率',
      kpiBossS: 'Boss S 胜率',
      kpiBossDayS: '昼战 S（每次出击）',
      kpiBossA: 'Boss A 胜+',
      kpiBossKill: 'Boss 旗舰斩杀',
      kpiCostBucket: '场均桶耗 / 综合成本',
      kpiRetreat: '劝退',
      kpiOffRoute: '沟',
      kpiSGivenReach: '进Boss后S',
      kpiBPlus: 'B胜+',
      kpiEoNote: 'EO削血/斩杀',
      kpiBucketsUnit: '桶',
      kpiCostPerS: '每S综合',
      tblPos: '位次',
      tblShip: '舰娘',
      tblEquip: '装备配置',
      hdrTaihaRate: '各舰大破率 (劝退元凶定位)',
      hdrRetreatNodes: '劝退点分布',
      hdrTopPaths: (n) => `主要路线分布 (${n}场)`,
      hdrNodeStats: '节点统计 (到达 / S / A+，占出击%)',
      lblNoRetreat: '无劝退',
      lblNodePrefix: '',
      lblNodeSuffix: '点',
      lblNodeReach: '到达',
      lblAvgKills: '场均击沉',
      lblRoute: '道中',
      pvpDayOnly: '不进夜战',
      pvpWithNight: '进夜战',
      pvpOpponents: '对手',
      pvpRunning: '演习模拟中...',
      simRunning: '模拟计算中...',
      optRunningGlobal: '全局寻优中（全舰种路由普查 + 局部邻域微调 + 独立精测，通常 1～6 分钟）...',
      optRunningTpl: '快速模板寻优中...',
      statusDone: (sec) => `完成 (${sec}s)`,
      statusErr: (msg) => `错误: ${msg}`,
      alvPrefix: '熟练',
      optStatusHead: (sec, hq, ph, cond, pri, emp, q, stats, cm) => `完成! 耗时 ${sec}s (Lv${hq}, phase=${ph}, 士气=${cond}, ${pri}${emp}${q}${stats}${cm})`,
      optStatusData: (src, n) => `, 数据 ${src}/${n}场`,
      optStatusGlobalStats: (sk, ev, tr) => ` · 普查 ${sk} 骨架 / 评估 ${ev} 方案 / ${tr} 场`,
      optStatusTplStats: (ev, tr) => ` · 评估 ${ev} 方案 / ${tr} 场`,
      optStatusQueue: (qSec) => ` · 排队 ${qSec}s`,
      simStatusHead: (ms, q, cm, gl) => `完成 (${ms}ms${q})${cm}${gl}`,
      bktLegacyShort: ' · 旧桶规则',
      bktCurveShort: (m, tag) => ` · 桶: 修理≥${m}分, 以下折合 ${tag}`,
      bktLinShort: (m) => ` · 桶: 修理>${m}分`,
      speedBanner: (pct, w) => `当前设备计算速度约为基准的 ${pct}%（${w} 线程），本次全局寻优已完整收敛，仅耗时稍长。`,
      speedBannerBackend: (nm) => `本次计算设备：${nm}`,
      compDataLine: (src, n, cutoff, seedTag, maxTs, hash, model) => `经验编成: ${src} · ${n}场 · 截止 ${cutoff}${seedTag} · 数据至 ${maxTs} · hash ${hash} · ${model}`,
      compDataLive: '实时',
      compDataSeedTag: '(种子表)',
      compSampleTag: '[编成样本]',
      effFormLabel: '阵形',
      baselineTag: '[基线对比]',
      movesLabel: '局部微调',
      pairedZ: '配对 z',
      bossSRate: 'Boss S率',
      singleSaving: '单次节省',
      perSLabel: '每S',
      expectedSorties: '期望清空出击',
      countLabel: '计数',
      vsTop1Tied: (diff) => `≈ 与 #1 统计上无显著差异 (${diff})，可按铝耗/桶耗/练度自选`,
      vsTop1Better: (diff) => `独立复验中显著优于 #1 (${diff})：排名沿用排序样本以避免赢家诅咒，实际可能比 #1 更好，可考虑选用`,
      vsTop1Diff: (diff, infeas) => `与 #1 对比 (${diff})${infeas ? '（低于最低目标速率）' : ''}`,
      costTieHint: (head, hasPareto) => `${head}；排名只按目标值，不因成本改动。想要更省的方案可推送 #2${hasPareto ? '' : '，或勾选「省资备选(仅全局)」重跑'}`,
      truncIncomplete: (st) => `搜索未完成：路线普查阶段被墙钟截断（截断阶段: ${st}），以下 TOP 可能遗漏更优编成，请稍后重试或增大搜索强度。`,
      truncSevere: (qSec, eff, st) => `严重截断提示：受总墙钟配额限制（含排队 ${qSec}s），最终独立复验被压缩至 ${eff} 场（截断阶段: ${st}），TOP 方案间排序差异不可靠。建议错峰并发或在机器空闲时重新运行。`,
      truncMild: (st, eff) => `可选附加步骤因时间预算未完整执行（${st}），${eff}；可在机器空闲时重试以补全。`,
      truncNormal: (eff, st) => `本次全局寻优触及时间预算上限并提前收敛（实际复验 ${eff} 场，截断阶段: ${st}），结果依赖机器负载；如需完整精搜可增大搜索强度或在机器空闲时重试。`,
      navGpuSettings: 'GPU 加速设置',
      gpuBtnTitle: '计算引擎与 GPU 加速设置',
      gpuDrawerTitle: '计算引擎与 GPU 加速',
      gpuLoading: '正在检测本机硬件与内核状态...',
      gpuLoadFailed: '无法获取计算引擎状态，请确认本地服务正常运行。',
      gpuUnavailableTitle: '原生模拟内核不可用',
      gpuUnavailableShort: '内核不可用',
      gpuSideFallback: '已回退至 CPU',
      gpuFallbackTag: '已回退 CPU',
      gpuCurActive: '最近实测设备',
      gpuCurPredicted: '当前预计设备',
      gpuKernelSha: '内核版本',
      gpuLogicalCpus: (n) => `逻辑核 ${n}`,
      gpuDefaultThreads: (n) => `默认 CPU 线程 ${n}`,
      gpuFallbackNotice: (why) => `上次运行期间显卡异常，已自动回退 CPU（原因: ${why}）。`,
      gpuSecDevices: '已检测计算设备（点击快速指定）',
      gpuBackToAuto: '切回自动',
      gpuClickToSelect: '点击选择该计算设备',
      gpuSelectedTag: '已选定',
      gpuTypeDgpu: '独显',
      gpuTypeIgpu: '核显',
      gpuQualPassed: '核对通过',
      gpuQualFailed: '核对未过',
      gpuQualUntested: '未核对',
      gpuSecSettings: '加速配置',
      gpuUnsavedTag: '未保存',
      gpuLblBackend: '计算设备',
      gpuOptAuto: '自动选择（CUDA → OpenCL 独显 → CPU，推荐）',
      gpuOptCpuOnly: '仅使用 CPU 多线程（禁用 GPU 加速）',
      gpuLblThreads: 'CPU 线程数（CPU 模式及回退时使用）',
      gpuPhThreads: (def, total) => `自动（默认 ${def}，共 ${total} 逻辑核）`,
      gpuHintThreads: '留空使用内核默认值，避免占满整机 CPU 影响日常使用。',
      gpuLblAllowIgpu: '允许自动模式尝试核显（iGPU）',
      gpuHintAllowIgpu: '核显默认关闭；开启后仍须通过本机核对集逐位校验才会被采用。',
      gpuLblFallback: 'GPU 出错或超时时自动回退 CPU',
      gpuSecAdvanced: '高级引擎参数',
      gpuLblQualify: '显卡核对范围',
      gpuQualifyAll: '全部显卡（默认）',
      gpuQualifyIgpu: '仅核显',
      gpuQualifyNone: '跳过核对（仅自检）',
      gpuLblQualMode: '核对缓存策略',
      gpuQualModeAuto: '自动（缓存优先）',
      gpuQualModeCached: '仅使用已缓存结果',
      gpuQualModeRerun: '每次重新核对',
      gpuLblTimeoutBase: '单次调用超时基准 (ms)',
      gpuLblTimeoutPer: '单场超时增量 (µs)',
      gpuLblExclude: '自动模式排除设备关键词（逗号分隔）',
      gpuPhExclude: '例如: Intel, UHD, cuda',
      gpuCacheCount: (n) => `本机核对结果缓存：${n} 条`,
      gpuBtnClearCache: '清空核对缓存',
      gpuBtnSave: '保存设置',
      gpuBtnReset: '恢复默认',
      gpuSecQualAndTest: '显卡核对集与连接自检',
      gpuQualBuilding: '正在用港区舰队生成本机核对集（约需数秒）...',
      gpuQualSetReady: '核对集就绪',
      gpuQualSetStats: (b, s) => `${b} 批 · ${s} 场期望摘要`,
      gpuQualSetMissing: '未生成核对集',
      gpuQualSetMissingHint: '独显将按自检结果运行；核显需先生成核对集。',
      gpuQualExplain: '核对集在本机由当前港区舰队生成，用于逐位校验显卡与 CPU 的计算结果完全一致，同版本内核仅需生成一次。',
      gpuBtnProbe: '测试当前配置',
      gpuBtnBuildQual: '生成核对集',
      gpuBtnRebuildQual: '重建核对集',
      gpuProbing: '正在打开模拟引擎并执行自检 / 资格核对（首次 OpenCL 编译可能需要数十秒）...',
      gpuProbeErr: (msg) => `引擎测试失败: ${msg}`,
      gpuProbePassTitle: '引擎自检通过',
      gpuProbeSampleRun: '场试算',
      gpuSelfTestLbl: '快速自检',
      gpuQualLbl: '资格核对',
      gpuCached: '命中缓存',
      gpuNotRequired: '无需核对',
      gpuChosen: '已采用',
      gpuTriedSummary: (n) => `候选探测明细（共 ${n} 项）`,
      gpuToastSaved: 'GPU / 引擎设置已保存，将在下次模拟与寻优时生效',
      gpuToastReset: '已恢复默认 GPU / 引擎设置',
      gpuToastProbeOk: (nm) => `引擎测试通过: ${nm}`,
      gpuToastQualBuilt: (b, l, ms) => `核对集生成完成：${b} 批 / ${l} 个配装（${ms}ms）`,
      gpuToastQualNone: '当前港区没有可编译的舰队，暂无法生成核对集',
      gpuToastCacheCleared: '已清空本机显卡核对缓存',
    },
    ja: {
      pageTitle: 'BrainOff — 艦これ二期 オフライン出撃シミュレーター',
      brandName: 'BrainOff',
      loadingPort: '母港スナップショット読込中...',
      refreshPort: '母港更新',
      poiPlansBtn: 'POI 編成',
      themeToggleTitle: 'ライト / ダークテーマ切替',
      navGroupOps: '作戦模擬',
      navGroupData: '資料・連携',
      navOpt: '自動編成最適化',
      navCustom: 'カスタム編成模擬',
      navPvp: '演習シミュレーター',
      navIntel: '海域・深海棲艦図鑑',
      navPoiPlans: 'POI 編成プラン',
      resHq: '司令部',
      resFuel: '燃料',
      resAmmo: '弾薬',
      resSteel: '鋼材',
      resBaux: 'ボーキ',
      resBucket: 'バケツ',
      optPageTitle: '自動編成最適化',
      simPageTitle: 'カスタム編成模擬',
      pvpPageTitle: '演習シミュレーター',
      intelPageTitle: '海域・深海棲艦図鑑',
      hdrMapAndCore: '対象海域・基本設定',
      hdrSimConfig: '対象海域・模擬設定',
      hdrFleetImport: '母港インポート・装備ツール',
      lblOptMode: '探索モード',
      optModeGlobal: 'グローバル精密探索（推奨）',
      optModeTemplate: '高速テンプレート (~1秒)',
      lblOptObj: '最適化目標',
      objBossS: 'ボス S 勝利最大',
      objBossA: 'ボス A 勝利以上最大',
      objBossFlagKill: 'ボス旗艦撃破率最大 (EO)',
      objCostPerS: 'S勝利あたり資源コスト最小',
      objNodeS: '指定マス勝利数 (漁場/任務)',
      objKills: '指定艦種撃沈数 (ウィークリー)',
      objCostPerNodeS: '指定マス勝利コスト最小',
      objCostPerKill: '指定艦種撃沈コスト最小',
      objTp: '輸送ゲージ期待出撃回数最小',
      objCostPerTpClear: '輸送ゲージ破壊総コスト最小',
      lblCond: 'コンディション',
      condNormal: '通常 (49)',
      condSparkle: '全艦キラ (85)',
      condSnapshot: '母港現在値を使用',
      condPortCur: '母港現在値',
      lblMinLv: '最低 Lv',
      btnRunOpt: '最適化を開始',
      btnRunSim: 'シミュレーション開始',
      btnRunPvp: '演習模擬を開始',
      accLabel: '詳細モジュール',
      accExpandAll: 'すべて展開',
      accCollapseAll: 'すべて折りたたむ',
      accTask: '艦娘・任務制約',
      accCost: 'コスト・バケツ規則',
      accSupport: '支援艦隊',
      accLbas: '基地航空隊',
      accAdv: '詳細・再現設定',
      lblRouteChoice: '能動分岐',
      lblTargetNodes: '目標マス (例: H,I,J:A,L)',
      lblTargetStype: '目標艦種 / 範囲',
      lblMinS: '最低 S 勝率 (%)',
      lblMinRate: '最低目標レート (/出撃)',
      lblMaxSorties: '期待出撃回数上限',
      lblFlagship: '旗艦艦種制限',
      lblInclude: '必須艦娘 (カンマ区切り)',
      lblExclude: '除外艦娘 (カンマ区切り)',
      lblFixFleet: '編成固定',
      lblFixedNames: '固定艦名 (順列)',
      chkLockOrder: '配置順を固定',
      lblMinShips: '最小隻数',
      lblMaxShips: '最大隻数',
      lblReqStype: '艦種条件',
      lblReqGroups: '艦名グループ条件 (1行1組)',
      lblReqFlag: '指定旗艦',
      lblTrials: '最終試行回数',
      lblSimTrials: '試行回数',
      lblHq: '司令部 Lv',
      lblPhase: 'ゲージ段階 (EO)',
      lblGaugeLeft: '残撃破回数',
      lblTpLeft: '残 TP',
      lblBucketCost: 'バケツ重み',
      lblRepairMinCost: '入渠単価 (/分)',
      lblResWeights: '資源重み 燃/弾/鋼/ボ',
      chkAutoRW: '備蓄比で自動重み付け',
      lblBucketRule: 'バケツ判定',
      lblBucketMinutes: 'バケツ閾値 (分)',
      lblBucketCurve: '入渠換算カーブ',
      lblBucketMinMin: '中破<N分バケツ無し',
      chkBucketCv: '空母中破は必ずバケツ',
      chkCompareSparkle: 'キラ比較 (TOP3)',
      chkPareto: '省資源代替案 (グローバル)',
      chkSGuard: 'S勝率非劣制約 (A勝目標)',
      lblPushFleet: '送信先艦隊',
      lblPushSup: '支援送信先 (道中 / 決戦)',
      lblSupNodeShort: '道中',
      lblSupBossShort: '決戦',
      lblSeed: '乱数シード',
      chkAssumeHqSub: '1-5 J 司令部80+ソ級fs想定',
      chkIncExp: '遠征中の艦を含む',
      chkIncDock: '入渠中の艦を含む',
      chkHealthy: '出撃可能艦のみ',
      chkVanguard: '警戒陣を許可',
      chkDamcon: 'ダメコン消費を許可',
      chkKeepEx: '既存補強増設を維持',
      lblCompAsOf: '経験編成集計期限',
      chkNoEmpirical: 'ローカル経験補正オフ (Wiki等権)',
      lblBanEquip: '禁止装備',
      lblReqEquip: '必須装備',
      chkSanma: '秋刀魚プリセット',
      lblFishGear: '漁具数 / 爆雷許可',
      chkAllowDc: '爆雷許可',
      lblSimForm: '道中陣形',
      lblSimBossForm: 'ボス陣形',
      chkSimNight: 'ボス夜戦突入 (純潜水自動スキップ)',
      chkSimFullHp: 'HP満タンで出撃',
      lblSubSupplies: '潜水艦補給物資',
      lblImportPort: '母港から読込',
      lblAutoEquip: 'ワンクリック装備',
      btnAeAs: '航空優勢・火力',
      btnAeAsAa: '航空優勢 + 対空CI',
      btnAeAspAa: '制空確保 + 対空CI',
      btnFixToOpt: 'この編成を固定して最適化',
      chkCustomLock: '順序固定',
      btnPushPoi: 'POI へ送信',
      btnAppendPoi: '+ プラン追加',
      btnLoadCustom: 'カスタム模擬へ読込',
      btnClearResults: '結果をクリア',
      toastOptCleared: '最適化結果をクリアしました',
      toastSimCleared: '模擬結果をクリアしました',
      lblPvpFleet: '自艦隊',
      lblPvpEnemy: '相手編成 (艦名@Lv[装備,...])',
      btnLoadPvpLog: '直近の演習相手を読込',
      chkPvpUseLog: '演習ログ生データを使用',
      lblPvpForm: '自陣形',
      lblPvpEnemyForm: '相手陣形',
      lblPvpNight: '夜戦',
      lblPvpTrials: '試行回数',
      chkPvpFullHp: 'HP満タン扱い',
      intelFilterAll: '全マス',
      intelFilterBattle: '戦闘・ボスのみ',
      intelFilterBoss: 'ボスのみ',
      metaAirAS: '優勢',
      metaAirASPlus: '確保',
      metaLos: '33式索敵',
      poiDrawerTitle: 'POI 編成プラン管理',
      poiDrawerSub: '/api/plan 連携：有効プラン切替・削除',
      poiEmpty: '送信済みの POI プランはありません',
      poiActive: '有効中',
      poiSetActive: '有効にする',
      poiDelete: '削除',
      poiClearAll: '全プラン消去',
      poiRefresh: '再読込',
      pickerShipTitle: '艦娘選択 · 枠',
      pickerEquipTitle: '装備選択 · スロット',
      pickerShipPh: '艦名・艦種で検索 (例: 神通 / CV / DD)...',
      pickerEquipPh: '装備名で検索...',
      pickerAll: 'すべて',
      pickerEmptySlot: '空きにする / 外す',
      pickerNoMatch: '該当なし',
      shipEmpty: '-- 空き --',
      eqEmpty: '-- 未装備 --',
      resTabAll: 'すべて表示',
      resTabPareto: '省資源代替案',
      fleetN: (n) => `第${n}艦隊`,
      sideEmpLive: (n) => `実測経験編成 · ${n}戦`,
      sideEmpSeed: '内蔵シード表',
      sideNoPort: '母港データ未読込',
      sideMapCount: (n) => `${n} 海域`,
      toastPortRefreshed: (s, e) => `母港スナップショットを更新しました（${s}隻 / ${e}種装備）`,
      toastPlanSelected: (i) => `POI 有効プランを #${i} に切替えました`,
      toastPlanRemoved: 'POI プランを削除しました',
      toastPlanCleared: '全 POI プランを消去しました',
      fleet1: '第1艦隊',
      fleet2: '第2艦隊',
      fleet3: '第3艦隊',
      fleet4: '第4艦隊',
      optAuto: '自動',
      optUnlimited: '指定なし',
      lblBudget: '探索強度 (グローバル)',
      pvpEnemyAuto: '自動 (演習ルール)',
      pvpNightBoth: '両方計算',
      pvpNightOn: '夜戦突入',
      pvpNightOff: '昼戦のみ',
      phasePre: '削り (pre)',
      phaseFinal: 'ラスト (final)',
      phasePost: 'クリア後 (post)',
      phaseAll: 'すべて (all)',
      bucketTime: '入渠時間基準',
      bucketLegacy: '旧基準 (中大破)',
      fixNone: '固定しない',
      fixNames: '艦名指定',
      fixCustom: 'カスタム編成',
      flagCL: '軽巡 (CL)',
      flagDD: '駆逐 (DD)',
      flagCV: '空母 (CV/CVL)',
      flagBB: '戦艦 (BB/FBB/BBV)',
      flagCA: '重巡/航巡 (CA/CAV)',
      flagAV: '水母 (AV)',
      stypeAP: '補給艦 (AP)',
      stypeSS: '潜水艦 (SS)',
      stypeCV: '空母 (CV)',
      scopeAll: '道中+ボス',
      scopeRoute: '道中のみ',
      scopeBoss: 'ボスのみ',
      catShipOther: 'AV / その他',
      catGun: '主砲 / 副砲',
      catTorp: '魚雷 / 甲標的',
      catFgt: '艦戦 / 水戦',
      catAtk: '艦爆 / 艦攻 / 水爆',
      catRad: '偵察 / 電探',
      catAsw: '対潜',
      catOther: 'その他',
      tagInTeam: '編成中',
      tagExpedition: '遠征中',
      tagDock: '入渠中',
      tagEquipped: '装備中',
      tagExpShort: '[遠征]',
      tagDockShort: '[入渠]',
      trialsN: (n) => `${Number(n).toLocaleString()} 戦`,
      runningElapsed: (sec) => `経過 ${sec}s`,
      // Placeholders
      phInclude: '例: Ranger または 神通,吹雪',
      phExclude: '例: 大和,武蔵',
      phFixedNames: '例: 神通,吹雪,赤城',
      phReqFlag: '例: 妙高',
      phReqGroups: '陽炎|不知火|黒潮>=2',
      phNoGauge: 'ゲージなし',
      phNotTp: '輸送ゲージなし',
      priRates: 'Wiki/KCNav出現率',
      priEqual: 'Wiki等確率',
      priFewSamples: (n) => `標本少[${n}]`,
      priFallback: (n) => `フォールバック[${n}]`,
      priSmooth: (n) => `実測平滑[${n}]`,
      priHq: (n) => `実測司令部重み[${n}]`,
      bktRuleTimeCurve: (c, m, tag) => `バケツ=${c}·入渠≥${m}分, <${m}分換算(${tag})`,
      bktRuleTimeLin: (c, m, r) => `バケツ=${c}·入渠>${m}分, ≤${m}分 ${r}`,
      bktRuleLegacy: (c, r) => `バケツ=${c},入渠=${r}/分`,
      bktMinUnit: '分',
      bktBreakdownTime: (bb, cmp, eq) => ` · バケツ 大破${bb.taiha}+中破${bb.chuuha}+小破${bb.shouhai} · 自然入渠${bb.naturalShips}隻/${bb.naturalMinutes}分(${cmp}${bb.thresholdMinutes}分)${eq} · 短縮${bb.bucketedMinutes}分`,
      bktBreakdownEq: (nb, be) => `換算${nb}個 · 合計${be}個`,
      bktBreakdownLeg: (bb) => ` · 大破${bb.taiha}+中破${bb.chuuha} · 自然入渠${bb.naturalChuuha}隻(<${bb.thresholdMinutes}分)`,
      phAny: '制限なし',
      phUnset: '指定なし',
      phSeedOpt: '固定デフォルト',
      phSeedSim: 'ランダム',
      phCompAsOf: '最新 / 2026-11-20 (UTC)',
      phAuto: '自動',
      phCurHq: (lv) => `現在(${lv})`,
      // Stats
      statFp: '火',
      statTp: '雷',
      statDb: '爆',
      statAa: '空',
      statAsw: '潜',
      statLos: '索',
      statAr: '甲',
      statEva: '避',
      speedFast: '高速',
      speedSlow: '低速',
      speedFastPlus: '高速+',
      speedFastest: '最速',
      // Custom preview & editor
      previewSelected: (n) => `編成 <b>${n}</b> 隻`,
      previewSpeed: '速力',
      previewNodeForm: '道中指定陣形',
      btnClear: 'クリア',
      exAddedPrefix: '増設追加: ',
      exPrefix: '増設: ',
      titleMoveUp: '上へ移動',
      titleMoveDown: '下へ移動',
      titleClearEx: 'この模擬の補強増設を外す',
      autoEquipDone: (air) => `ワンクリック装備完了（制空 ${air}）`,
      autoEquipBar: (air, spd, cn1, cn4) => `装備完了 | 制空: ${air} | 速力: ${spd} | 33式索敵 Cn1=${cn1} / Cn4=${cn4}`,
      // Intel
      intelAirAS: '航空優勢',
      intelAirASPlus: '制空確保',
      intelNoLos: '索敵分岐なし',
      intelDeadEnd: '[行き止まり/逸れ]',
      intelNonBattle: '非戦闘マス',
      intelCompN: (n) => `パターン ${n}`,
      intelForm: '陣形',
      intelSource: '出典',
      nodeBoss: 'BOSS',
      nodeBattle: '戦闘',
      nodeAirRaid: '空襲戦',
      nodeAerial: '航空戦',
      nodeNight: '夜戦',
      nodeWhirlpool: (r) => `うずしお(${r})`,
      nodeResGoal: 'ゴール(資源)',
      nodeRes: '資源',
      nodeGoal: 'ゴール',
      nodeEmpty: '気のせい',
      // Support panel
      supHeadTitle: (id) => `支援艦隊 · ${id}`,
      supHeadOptSub: 'デフォルトOFF；ON時は全候補を支援込みで評価し、比較結果を表示',
      supHeadSimSub: 'デフォルトOFF；ON時は支援到着率・ダメージ・撃沈・消費を集計',
      supNode: '道中支援',
      supNodeSub: '前衛支援 · ボス以外の戦闘マス（開幕夜戦は砲撃/雷撃、航空戦は航空支援のみ）',
      supBoss: '決戦支援',
      supBossSub: '艦隊決戦支援 · ボスマスのみ',
      supLblFleet: '艦隊',
      supLblCond: 'キラ付け',
      supOff: 'なし (OFF)',
      supAutoOpt: '自動編成（本隊以外の残存艦・装備を使用）',
      supCustom: 'カスタム編成',
      supAutoType: '自動編成タイプ',
      supAutoTypeAuto: '自動（砲撃優先、不可なら航空）',
      supShelling: '砲撃支援',
      supAerial: '航空支援',
      supAsw: '対潜支援',
      supCompare: '支援有無の比較を実行',
      supRuleHint: '駆逐艦2隻以上が必須（海防艦不可）。出撃ごとに到着有無を問わず満燃料50%・満弾薬80%（空母系+水母≥3時は40%）を消費します。',
      supCondNone: 'キラ無し (49)',
      supCondFlag: '旗艦のみキラ',
      supCondAll: '全艦キラ',
      supCondSnap: 'スナップショット値',
      supDefaultTag: '（推奨）',
      supTorpedo: '雷撃支援',
      supEmptySlot: '-- 空 --',
      supTagMain: '本隊',
      supCondWord: '疲労',
      supAutoExplain: (cond) => `最適化時に各本隊候補で余った艦・装備から自動編成（本隊や別支援と艦/装備を重複使用せず、同装備は低★を優先、遠征・入渠艦は本隊と同基準で除外）· ${cond}`,
      supFleetEmptyErr: (n) => `第${n}艦隊が空かスナップショットに存在しません`,
      supCountLine: (n, dd, cond) => `${n} 隻 · 駆逐 ${dd} · ${cond}`,
      supErrMinShips: 'カスタム編成は 2〜6 隻必要です',
      supWarnMinDd: '駆逐艦が 2 隻未満のため支援を出せません（模擬でエラーになります）',
      supErrOverlapMain: (names) => `本隊と重複: ${names}（同一艦は1艦隊のみ）`,
      supErrOverlapOther: (other, names) => `${other}と重複: ${names}`,
      supErrDup: (names) => `重複選択: ${names}`,
      supWarnExp: (names) => `${names} は遠征中（実際には出せませんが現状のまま模擬）`,
      supWarnDock: (names) => `${names} は入渠中（実際には出せませんが現状のまま模擬）`,
      supConflictTag: '[競合]',
      supWarnTag: '[警告]',
      supPayloadMinErr: (kind, n) => `${kind}：カスタム編成は 2〜6 隻必要です（現在 ${n} 隻）。支援なしは「なし (OFF)」を選択`,
      supTag: '[支援]',
      supSparkTag: '[キラ]',
      supNoTryNodes: '（今回の模擬に支援判定マスなし）',
      supFlagKill: (pct) => ` · ボス旗艦撃破 ${pct}（出撃比）`,
      supPlanesLost: (n) => ` · 撃墜 ${n} 機`,
      supThNode: 'マス',
      supThAttempts: '判定（出撃比）',
      supThArrived: '到着（出撃比）',
      supThDmg: 'ダメージ/戦',
      supThKills: '撃沈/戦',
      supArrivalLine: (th, ms, att, arr, anyPct, noTry) => `到着率: 理論 ${th} / 実測 ${ms}（判定 ${att} 回 · 到着 ${arr} 回 · 1回以上到着 ${anyPct}）${noTry}`,
      supCombatLine: (dmg, kills, flag, hit, lost) => `1出撃平均: 支援ダメージ ${dmg} · 撃沈 ${kills} 隻${flag}${hit}${lost}`,
      supHitRate: (p) => ` · 命中率 ${p}%`,
      supCostLine: (f, a, b, share, ff, fa) => `[消費/戦] 燃料 ${f} · 弾薬 ${a} · ボーキ ${b} · 総合コスト比 ${share}（1回派遣: 燃料 ${ff} / 弾薬 ${fa}；到着有無にかかわらず固定消費）`,
      supTotalCostLine: (f, a, b, rv, share) => `[支援消費合計/戦] 燃料 ${f} · 弾薬 ${a} · ボーキ ${b} · 資源値 ${rv} · 総合コスト比 ${share}`,
      supTotalCostNote: '（資源コスト・総合コスト・S勝単価に計上済。上部の燃料/弾薬/ボーキは本隊単独の消費）',
      supCannotBuild: '残りの艦では支援艦隊を編成できません（駆逐 2 隻または戦艦/空母不足）',
      supCompTitle: '支援艦隊編成',
      supAutoLabel: '自動編成',
      supCmpTitle: (n) => `支援有無の比較（本隊固定・同一シード ${n} 戦；支援組合せのみ比較）`,
      supCmpThSup: '支援',
      supCmpThReach: 'ボス到達',
      supCmpThBossS: 'S勝',
      supCmpThTp: 'TPスコア',
      supCmpThVsNone: (m) => `${m}（対支援なし）`,
      supCmpThCost: '総合コスト/戦',
      supCmpThPerS: 'S勝単価',
      supCmpRec: (lbl) => `→ 目標基準の推奨: ${lbl}`,
      supMetricBossS: 'S勝率',
      supMetricBossA: 'A勝以上',
      supMetricBossFlag: 'ボス旗艦撃破',
      supMetricNodeWins: '目標マス勝利',
      supMetricKills: '目標撃沈',
      supMetricTp: 'TPスコア',
      supUnitPer100Wins: ' 回/百戦',
      supUnitPer100Kills: ' 隻/百戦',
      supPushByTop1: '（#1基準）',
      supPushHintTag: '[メモ]',
      supPushRecNote: (rec, own) => `支援比較の推奨は「${rec}」ですが、送信されるのは #1 最適化時の支援（${own}）で自動切替されません。一部のみ使う場合は POI 編成一覧から不要な支援を削除してください。`,
      glLeftTag: (n) => `残ゲージ ${n}`,
      glLeftParen: (n) => `（残ゲージ ${n}）`,
      lblMultiStart: '並列マルチスタート(全体)',
      titleMultiStart: 'グローバル最適化の並列探索数：自動時は論理コア数に応じて並列実行（16コア以上は3、8コア以上は2）し、5万戦の共通サンプルで最良案を採用してシード依存を抑制します。1にするとCPU負荷を抑えられます。',
      optMultiStartAuto: '自動 (CPU コア数基準)',
      optMultiStart1: '1 スタート (省負荷)',
      optMultiStart2: '2 並列スタート',
      optMultiStart3: '3 並列スタート',
      optMultiStart4: '4 並列スタート',
      msSummaryTitle: (n, picked, trials) => `並列マルチスタート：${n} 並列探索（共通サンプル ${trials} 戦で比較、#${picked} を採用）`,
      msSummaryNoPick: (n, picked) => `並列マルチスタート：${n} 並列探索（#${picked} を採用）`,
      msStartPill: (i, score, isPick) => `${isPick ? '★ ' : ''}#${i}: ${score}`,
      msStartErrPill: (i, err) => `#${i} エラー: ${err}`,
      // LBAS panel
      lbasHeadTitle: (id, nSq, area, raid) => `基地航空隊 · ${id}：出撃可能 ${nSq} 部隊（中部/海域 ${area}）${raid ? ' · 基地空襲あり（近似）' : ''}`,
      lbasHeadSub: 'デフォルトOFF；ON時は陸航制空・与ダメ・撃沈・消費を集計',
      lbasLblMode: 'モード',
      lbasOff: 'なし (OFF)',
      lbasPort: '母港（スナップショット）',
      lbasManual: '手動設定',
      lbasAuto: '自動編成（最適化）',
      lbasLblCond: '疲労設定',
      lbasCondFresh: '満タン (fresh)',
      lbasCondAsIs: 'スナップショット (asIs)',
      lbasLblCount: '機数',
      lbasCountFull: '満載 (full)',
      lbasLblRaid: '基地空襲',
      lbasRaidAuto: '段階別確率 (auto)',
      lbasRaidOn: '必ず発生 (on)',
      lbasRaidOff: '発生しない (off)',
      lbasLblDef: '防空部隊',
      lbasDefNone: 'なし',
      lbasDefPort: '母港防空部隊',
      lbasVirtual: '仮想機体を許可',
      lbasRelease: '基地配備機体の艦娘装備を許可',
      lbasSqN: (n) => `第${n}航空隊`,
      lbasSortie: '出撃',
      lbasPortBaseN: (n) => `= 母港第 ${n}「出撃」部隊`,
      lbasTargets: '派遣先',
      lbasWave1: '第1波',
      lbasWave2: '第2波',
      lbasTargetDef1: 'デフォルト（ボス、届かなければ最遠）',
      lbasTargetDef2: '第1波と同じ（集中）',
      lbasRadius: '半径',
      lbasAutoHint: '自動編成：倉庫＋基地機体から最適な航空隊と派遣先を探索します（下で固定も可）。',
      lbasEmptyOpt: '-- 空 --',
      lbasNoBases: (area) => `スナップショットに海域 ${area} の基地航空隊情報がありません（ゲーム内で基地航空隊画面を開いて更新するか、「手動設定」を使用してください）。`,
      // Result cards & analytics
      resAirPower: '制空',
      resBossAir: 'ボス制空',
      resPureSub: '航空戦なし (純潜水)',
      resEnemyComp: '敵編成',
      airStatesFmt: (a) => `確${a.ASPlus}% / 優${a.AS}% / 均${a.AP}% / 劣${a.AD}% / 喪${a.AI ?? 0}%`,
      kpiBossReach: 'ボス到達率',
      kpiBossS: 'ボス S 勝率',
      kpiBossDayS: '昼戦 S（出撃あたり）',
      kpiBossA: 'ボス A 勝+',
      kpiBossKill: 'ボス旗艦撃破',
      kpiCostBucket: '平均バケツ / 総合コスト',
      kpiRetreat: '撤退',
      kpiOffRoute: '逸れ',
      kpiSGivenReach: '到達時S',
      kpiBPlus: 'B勝+',
      kpiEoNote: 'EO削り/割り',
      kpiBucketsUnit: '個',
      kpiCostPerS: 'S勝単価',
      tblPos: '順',
      tblShip: '艦娘',
      tblEquip: '装備構成',
      hdrTaihaRate: '艦別大破率（撤退要因）',
      hdrRetreatNodes: '大破撤退マス分布',
      hdrTopPaths: (n) => `主要ルート分布 (${n}戦)`,
      hdrNodeStats: 'マス別統計 (到達 / S / A+，出撃比%)',
      lblNoRetreat: '撤退なし',
      lblNodePrefix: '',
      lblNodeSuffix: 'マス',
      lblNodeReach: '到達',
      lblAvgKills: '平均撃沈',
      lblRoute: '道中',
      pvpDayOnly: '昼戦のみ',
      pvpWithNight: '夜戦込み',
      pvpOpponents: '相手艦隊',
      pvpRunning: '演習シミュレーション実行中...',
      simRunning: 'シミュレーション実行中...',
      optRunningGlobal: 'グローバル最適化を実行中（全艦種ルート調査 + 局所最適化 + 独立再検証、通常 1〜6 分）...',
      optRunningTpl: '高速テンプレート探索中...',
      statusDone: (sec) => `完了 (${sec}s)`,
      statusErr: (msg) => `エラー: ${msg}`,
      alvPrefix: '熟練',
      optStatusHead: (sec, hq, ph, cond, pri, emp, q, stats, cm) => `完了! ${sec}s (Lv${hq}, phase=${ph}, cond=${cond}, ${pri}${emp}${q}${stats}${cm})`,
      optStatusData: (src, n) => `, 実測 ${src}/${n}戦`,
      optStatusGlobalStats: (sk, ev, tr) => ` · 調査 ${sk} 骨格 / 評価 ${ev} 編成 / ${tr} 戦`,
      optStatusTplStats: (ev, tr) => ` · 評価 ${ev} 編成 / ${tr} 戦`,
      optStatusQueue: (qSec) => ` · 待機 ${qSec}s`,
      simStatusHead: (ms, q, cm, gl) => `完了 (${ms}ms${q})${cm}${gl}`,
      bktLegacyShort: ' · 旧バケツ基準',
      bktCurveShort: (m, tag) => ` · バケツ: 入渠≥${m}分, 未満換算 ${tag}`,
      bktLinShort: (m) => ` · バケツ: 入渠>${m}分`,
      speedBanner: (pct, w) => `この端末の計算速度は基準比約 ${pct}%（${w} スレッド）のため通常より時間がかかりましたが、グローバル最適化は最後まで収束しました。`,
      speedBannerBackend: (nm) => `使用デバイス：${nm}`,
      compDataLine: (src, n, cutoff, seedTag, maxTs, hash, model) => `経験編成: ${src} · ${n}戦 · 期限 ${cutoff}${seedTag} · 最終データ ${maxTs} · hash ${hash} · ${model}`,
      compDataLive: 'リアルタイム',
      compDataSeedTag: '(シード表)',
      compSampleTag: '[編成標本]',
      effFormLabel: '陣形',
      baselineTag: '[ベースライン比較]',
      movesLabel: '局所調整',
      pairedZ: '対応 z',
      bossSRate: 'ボスS率',
      singleSaving: '1出撃節約',
      perSLabel: 'S勝単価',
      expectedSorties: '期待出撃回数',
      countLabel: 'カウント',
      vsTop1Tied: (diff) => `≈ #1 と統計的に有意差なし (${diff})。ボーキ・バケツ・育成状況で選択可`,
      vsTop1Better: (diff) => `独立再検証で #1 を有意に上回りました (${diff})：ウィナーズカース回避のため順位は据置ですが採用候補です`,
      vsTop1Diff: (diff, infeas) => `#1 との比較 (${diff})${infeas ? '（最低目標レート未満）' : ''}`,
      costTieHint: (head, hasPareto) => `${head}；順位は目標値のみで決まりコストでは入れ替えません。省資源案は #2 を採用${hasPareto ? 'してください' : 'するか「省資源代替案」を有効にして再実行してください'}`,
      truncIncomplete: (st) => `探索未完了：ルート調査段階で時間制限に達しました（打切: ${st}）。より良い編成を見落としている可能性があります。`,
      truncSevere: (qSec, eff, st) => `大幅な時間制限打切（待機 ${qSec}s 含む）：最終再検証が ${eff} 戦に圧縮されました（打切: ${st}）。順位比較の信頼性が低下しています。`,
      truncMild: (st, eff) => `追加ステップの一部が時間予算で省略されました（${st}）。${eff}`,
      truncNormal: (eff, st) => `グローバル最適化が時間予算上限に達し早期収束しました（実再検証 ${eff} 戦、打切: ${st}）。探索強度を上げるか空き時間に再実行してください。`,
      navGpuSettings: 'GPU 加速設定',
      gpuBtnTitle: '計算エンジン・GPU アクセラレーション設定',
      gpuDrawerTitle: '計算エンジン・GPU 設定',
      gpuLoading: 'ハードウェアとカーネル状態を確認中...',
      gpuLoadFailed: '計算エンジンの状態を取得できません。ローカルサーバーを確認してください。',
      gpuUnavailableTitle: 'ネイティブ模擬カーネルを利用できません',
      gpuUnavailableShort: 'カーネル不可',
      gpuSideFallback: 'CPU へフォールバック',
      gpuFallbackTag: 'CPU フォールバック',
      gpuCurActive: '直近の実測デバイス',
      gpuCurPredicted: '現在の予定デバイス',
      gpuKernelSha: 'カーネル',
      gpuLogicalCpus: (n) => `論理コア ${n}`,
      gpuDefaultThreads: (n) => `既定 CPU スレッド ${n}`,
      gpuFallbackNotice: (why) => `前回実行時に GPU 異常が発生し CPU へフォールバックしました（理由: ${why}）。`,
      gpuSecDevices: '検出された計算デバイス（クリックで指定）',
      gpuBackToAuto: '自動に戻す',
      gpuClickToSelect: 'クリックしてこの計算デバイスを指定',
      gpuSelectedTag: '選択中',
      gpuTypeDgpu: '外部 GPU',
      gpuTypeIgpu: '内蔵 GPU',
      gpuQualPassed: '検証済',
      gpuQualFailed: '検証失敗',
      gpuQualUntested: '未検証',
      gpuSecSettings: 'アクセラレーション設定',
      gpuUnsavedTag: '未保存',
      gpuLblBackend: '計算デバイス',
      gpuOptAuto: '自動選択（CUDA → OpenCL 外部 GPU → CPU・推奨）',
      gpuOptCpuOnly: 'CPU マルチスレッドのみ（GPU 無効）',
      gpuLblThreads: 'CPU スレッド数（CPU モード・フォールバック時）',
      gpuPhThreads: (def, total) => `自動（既定 ${def} / 論理 ${total} コア）`,
      gpuHintThreads: '空欄時はカーネル既定値を使用し、PC 全体の高負荷を避けます。',
      gpuLblAllowIgpu: '自動モードで内蔵 GPU (iGPU) を試す',
      gpuHintAllowIgpu: '内蔵 GPU は既定で無効です。有効化してもローカル検証セットの完全一致が必要です。',
      gpuLblFallback: 'GPU エラー・タイムアウト時に自動で CPU へフォールバック',
      gpuSecAdvanced: '高度なエンジン設定',
      gpuLblQualify: 'GPU 検証対象',
      gpuQualifyAll: 'すべての GPU（既定）',
      gpuQualifyIgpu: '内蔵 GPU のみ',
      gpuQualifyNone: '検証スキップ（セルフテストのみ）',
      gpuLblQualMode: '検証キャッシュ方針',
      gpuQualModeAuto: '自動（キャッシュ優先）',
      gpuQualModeCached: 'キャッシュ済のみ使用',
      gpuQualModeRerun: '毎回再検証する',
      gpuLblTimeoutBase: 'タイムアウト基準 (ms)',
      gpuLblTimeoutPer: '1戦あたり加算 (µs)',
      gpuLblExclude: '自動選択から除外するキーワード（カンマ区切り）',
      gpuPhExclude: '例: Intel, UHD, cuda',
      gpuCacheCount: (n) => `ローカル検証キャッシュ：${n} 件`,
      gpuBtnClearCache: '検証キャッシュ削除',
      gpuBtnSave: '設定を保存',
      gpuBtnReset: '既定に戻す',
      gpuSecQualAndTest: 'GPU 検証セットと動作テスト',
      gpuQualBuilding: '母港艦隊から検証セットを生成中（数秒かかります）...',
      gpuQualSetReady: '検証セット準備完了',
      gpuQualSetStats: (b, s) => `${b} バッチ · ${s} 戦リファレンス`,
      gpuQualSetMissing: '検証セット未生成',
      gpuQualSetMissingHint: '外部 GPU はセルフテストで動作します。内蔵 GPU の利用には生成が必要です。',
      gpuQualExplain: '母港の艦隊でローカル生成され、GPU と CPU の演算結果がビット単位で一致することを確認します（同一カーネルで初回のみ）。',
      gpuBtnProbe: '現在の設定をテスト',
      gpuBtnBuildQual: '検証セット生成',
      gpuBtnRebuildQual: '検証セット再生成',
      gpuProbing: 'エンジンを起動しセルフテスト・検証を実行中（初回 OpenCL コンパイルは数十秒かかる場合があります）...',
      gpuProbeErr: (msg) => `エンジンテスト失敗: ${msg}`,
      gpuProbePassTitle: 'エンジン動作テスト合格',
      gpuProbeSampleRun: '戦試算',
      gpuSelfTestLbl: 'セルフテスト',
      gpuQualLbl: 'GPU 検証',
      gpuCached: 'キャッシュ',
      gpuNotRequired: '対象外',
      gpuChosen: '採用',
      gpuTriedSummary: (n) => `候補の試行ログ（計 ${n} 件）`,
      gpuToastSaved: 'GPU / エンジン設定を保存しました（次回実行から反映）',
      gpuToastReset: 'GPU / エンジン設定を既定値に戻しました',
      gpuToastProbeOk: (nm) => `エンジンテスト合格: ${nm}`,
      gpuToastQualBuilt: (b, l, ms) => `検証セット生成完了：${b} バッチ / ${l} 編成（${ms}ms）`,
      gpuToastQualNone: '母港にコンパイル可能な艦隊がありません',
      gpuToastCacheCleared: 'GPU 検証キャッシュを削除しました',
    },
    en: {
      pageTitle: 'BrainOff — KanColle Phase 2 Sortie Simulator & Optimizer',
      brandName: 'BrainOff',
      loadingPort: 'Loading port snapshot...',
      refreshPort: 'Refresh Port',
      poiPlansBtn: 'POI Plans',
      themeToggleTitle: 'Toggle Light / Dark Theme',
      navGroupOps: 'OPERATIONS',
      navGroupData: 'DATA & SYNC',
      navOpt: 'Fleet Optimizer',
      navCustom: 'Custom Simulator',
      navPvp: 'Practice (PvP)',
      navIntel: 'Map & Enemy DB',
      navPoiPlans: 'POI Plans',
      resHq: 'HQ',
      resFuel: 'Fuel',
      resAmmo: 'Ammo',
      resSteel: 'Steel',
      resBaux: 'Baux',
      resBucket: 'Bucket',
      optPageTitle: 'Fleet Optimizer',
      simPageTitle: 'Custom Fleet Simulator',
      pvpPageTitle: 'Practice Battle Simulator',
      intelPageTitle: 'Map & Abyssal Intel',
      hdrMapAndCore: 'Target Map & Core Parameters',
      hdrSimConfig: 'Target Map & Simulation Config',
      hdrFleetImport: 'Port Import & Quick Equip',
      lblOptMode: 'Search Mode',
      optModeGlobal: 'Global Deep Search (Recommended)',
      optModeTemplate: 'Fast Preset Templates (~1s)',
      lblOptObj: 'Objective',
      objBossS: 'Max Boss S-Rank Rate',
      objBossA: 'Max Boss A-Rank+ Rate',
      objBossFlagKill: 'Max Boss Flagship Kill (EO)',
      objCostPerS: 'Min Composite Cost per S-Rank',
      objNodeS: 'Target Node Wins / Reach',
      objKills: 'Target Ship-Class Kills (Weekly)',
      objCostPerNodeS: 'Min Cost per Target Node Win',
      objCostPerKill: 'Min Cost per Target Kill',
      objTp: 'Min Expected Sorties to Clear TP',
      objCostPerTpClear: 'Min Expected Cost to Clear TP',
      lblCond: 'Morale (Cond)',
      condNormal: 'Normal (49)',
      condSparkle: 'Sparkled (85)',
      condSnapshot: 'Snapshot Morale',
      condPortCur: 'Snapshot Current',
      lblMinLv: 'Min Ship Lv',
      btnRunOpt: 'Run Optimizer',
      btnRunSim: 'Run Monte Carlo',
      btnRunPvp: 'Run Practice Sim',
      accLabel: 'MODULES',
      accExpandAll: 'Expand All',
      accCollapseAll: 'Collapse All',
      accTask: 'Fleet & Quest Constraints',
      accCost: 'Cost & Bucket Rules',
      accSupport: 'Support Expeditions',
      accLbas: 'Land-Based Air (LBAS)',
      accAdv: 'Advanced & Repro',
      lblRouteChoice: 'Active Branching',
      lblTargetNodes: 'Target Nodes (e.g. H,I,J:A)',
      lblTargetStype: 'Target Class / Scope',
      lblMinS: 'Min S-Rank (%)',
      lblMinRate: 'Min Target Rate (/sortie)',
      lblMaxSorties: 'Max Expected Sorties',
      lblFlagship: 'Flagship Class',
      lblInclude: 'Must Include Ships',
      lblExclude: 'Exclude Ships',
      lblFixFleet: 'Fixed Roster',
      lblFixedNames: 'Fixed Ship Names (ordered)',
      chkLockOrder: 'Lock Ship Order',
      lblMinShips: 'Min Ships',
      lblMaxShips: 'Max Ships',
      lblReqStype: 'Class Rules',
      lblReqGroups: 'Ship Name Groups (1/line)',
      lblReqFlag: 'Required Flagship',
      lblTrials: 'Final Trials',
      lblSimTrials: 'Trials',
      lblHq: 'HQ Level',
      lblPhase: 'Gauge Phase (EO)',
      lblGaugeLeft: 'Kills Remaining',
      lblTpLeft: 'TP Remaining',
      lblBucketCost: 'Bucket Weight',
      lblRepairMinCost: 'Repair / Min Cost',
      lblResWeights: 'Resource Weights F/A/S/B',
      chkAutoRW: 'Auto Weights from Stock',
      lblBucketRule: 'Bucket Rule',
      lblBucketMinutes: 'Bucket Threshold (min)',
      lblBucketCurve: 'Docking Curve',
      lblBucketMinMin: 'Skip Bucket Chuuha <N min',
      chkBucketCv: 'Always Bucket Chuuha CV',
      chkCompareSparkle: 'Sparkle Compare (TOP3)',
      chkPareto: 'Low-Cost Pareto Alt (Global)',
      chkSGuard: 'S-Rank Non-Inferiority (Boss A)',
      lblPushFleet: 'Push to Fleet',
      lblPushSup: 'Support Push Slots (Node / Boss)',
      lblSupNodeShort: 'Node',
      lblSupBossShort: 'Boss',
      lblSeed: 'RNG Seed',
      chkAssumeHqSub: '1-5 J So-fs (HQ≥80)',
      chkIncExp: 'Include Expedition Ships',
      chkIncDock: 'Include Docking Ships',
      chkHealthy: 'Healthy Idle Ships Only',
      chkVanguard: 'Allow Vanguard Formation',
      chkDamcon: 'Allow DamCon Consumption',
      chkKeepEx: 'Keep Current Ex-Slots',
      lblCompAsOf: 'Empirical Cutoff (UTC)',
      chkNoEmpirical: 'Disable Local Calibration (Wiki)',
      lblBanEquip: 'Ban Equipment',
      lblReqEquip: 'Require Equipment',
      chkSanma: 'Saury Preset',
      lblFishGear: 'Fishing Gear / Allow DC',
      chkAllowDc: 'Allow DC',
      lblSimForm: 'Route Formation',
      lblSimBossForm: 'Boss Formation',
      chkSimNight: 'Night Battle at Boss',
      chkSimFullHp: 'Full HP Start',
      lblSubSupplies: 'Sub Fleet Supplies',
      lblImportPort: 'Import Fleet',
      lblAutoEquip: 'Auto-Equip',
      btnAeAs: 'AS + Firepower',
      btnAeAsAa: 'AS + AACI',
      btnAeAspAa: 'AS+ + AACI',
      btnFixToOpt: 'Optimize This Roster',
      chkCustomLock: 'Lock Order',
      btnPushPoi: 'Push to POI',
      btnAppendPoi: '+ Append Plan',
      btnLoadCustom: 'Load in Custom Sim',
      btnClearResults: 'Clear Results',
      toastOptCleared: 'Optimizer results cleared',
      toastSimCleared: 'Simulation results cleared',
      lblPvpFleet: 'Ally Fleet',
      lblPvpEnemy: 'Opponents (Name@Lv[Equip,...])',
      btnLoadPvpLog: 'Load Latest Practice Log',
      chkPvpUseLog: 'Use Raw Practice Log Stats',
      lblPvpForm: 'Ally Formation',
      lblPvpEnemyForm: 'Enemy Formation',
      lblPvpNight: 'Night Battle',
      lblPvpTrials: 'Trials',
      chkPvpFullHp: 'Full HP (ignore snapshot)',
      intelFilterAll: 'All Nodes',
      intelFilterBattle: 'Battle / Boss',
      intelFilterBoss: 'Boss Only',
      metaAirAS: 'AS',
      metaAirASPlus: 'AS+',
      metaLos: 'LoS33',
      poiDrawerTitle: 'POI Plan Bundle',
      poiDrawerSub: 'Live /api/plan sync — activate or remove plans',
      poiEmpty: 'No plans pushed to POI yet',
      poiActive: 'ACTIVE',
      poiSetActive: 'Activate',
      poiDelete: 'Delete',
      poiClearAll: 'Clear All Plans',
      poiRefresh: 'Refresh',
      pickerShipTitle: 'Select Ship · Slot',
      pickerEquipTitle: 'Select Equipment · Slot',
      pickerShipPh: 'Search ship name or class (e.g. Jintsuu / CV / DD)...',
      pickerEquipPh: 'Search equipment name...',
      pickerAll: 'All',
      pickerEmptySlot: 'Set Empty / Unequip',
      pickerNoMatch: 'No matches',
      shipEmpty: '-- Empty --',
      eqEmpty: '-- Empty --',
      resTabAll: 'Show All',
      resTabPareto: 'Pareto Alt',
      fleetN: (n) => `Fleet ${n}`,
      sideEmpLive: (n) => `Live Battle Logs · ${n}`,
      sideEmpSeed: 'Seed Comp Weights',
      sideNoPort: 'Port Not Loaded',
      sideMapCount: (n) => `${n} Maps`,
      toastPortRefreshed: (s, e) => `Port refreshed (${s} ships / ${e} equip types)`,
      toastPlanSelected: (i) => `Activated POI plan #${i}`,
      toastPlanRemoved: 'Removed POI plan',
      toastPlanCleared: 'Cleared all POI plans',
      fleet1: 'Fleet 1',
      fleet2: 'Fleet 2',
      fleet3: 'Fleet 3',
      fleet4: 'Fleet 4',
      optAuto: 'Auto',
      optUnlimited: 'Any',
      lblBudget: 'Search Budget (Global)',
      pvpEnemyAuto: 'Auto (PvP Rule)',
      pvpNightBoth: 'Both Day & Night',
      pvpNightOn: 'Night Battle',
      pvpNightOff: 'Day Only',
      phasePre: 'Chipping (pre)',
      phaseFinal: 'Final Dance (final)',
      phasePost: 'Post-Clear (post)',
      phaseAll: 'All Phases (all)',
      bucketTime: 'Repair Time',
      bucketLegacy: 'Legacy (Chuuha/Taiha)',
      fixNone: 'None',
      fixNames: 'By Ship Names',
      fixCustom: 'Custom Fleet (Sim Tab)',
      flagCL: 'Light Cruiser (CL)',
      flagDD: 'Destroyer (DD)',
      flagCV: 'Carrier (CV/CVL)',
      flagBB: 'Battleship (BB/FBB/BBV)',
      flagCA: 'Heavy Cruiser (CA/CAV)',
      flagAV: 'Seaplane Tender (AV)',
      stypeAP: 'Transport (AP)',
      stypeSS: 'Submarine (SS)',
      stypeCV: 'Carrier (CV)',
      scopeAll: 'Route + Boss',
      scopeRoute: 'Route Only',
      scopeBoss: 'Boss Only',
      catShipOther: 'AV / Other',
      catGun: 'Guns',
      catTorp: 'Torp / Midget Sub',
      catFgt: 'Fighters',
      catAtk: 'Bombers / Seaplanes',
      catRad: 'Recon / Radar',
      catAsw: 'ASW',
      catOther: 'Other',
      tagInTeam: 'In Fleet',
      tagExpedition: 'Expedition',
      tagDock: 'Docking',
      tagEquipped: 'Equipped',
      tagExpShort: '[Exp]',
      tagDockShort: '[Dock]',
      trialsN: (n) => `${Number(n).toLocaleString()} trials`,
      runningElapsed: (sec) => `Elapsed ${sec}s`,
      // Placeholders
      phInclude: 'e.g. Ranger or Jintsuu,Fubuki',
      phExclude: 'e.g. Yamato,Musashi',
      phFixedNames: 'e.g. Jintsuu,Fubuki,Akagi',
      phReqFlag: 'e.g. Myoukou',
      phReqGroups: 'Kagerou|Shiranui|Kuroshio>=2',
      phNoGauge: 'No Kill Gauge',
      phNotTp: 'No TP Gauge',
      priRates: 'Wiki/KCNav Rates',
      priEqual: 'Wiki Equal',
      priFewSamples: (n) => `low sample [${n}]`,
      priFallback: (n) => `fallback [${n}]`,
      priSmooth: (n) => `Empirical Smooth [${n}]`,
      priHq: (n) => `Empirical HQ [${n}]`,
      bktRuleTimeCurve: (c, m, tag) => `Bkt=${c}, ≥${m}m, <${m}m curve(${tag})`,
      bktRuleTimeLin: (c, m, r) => `Bkt=${c}, >${m}m, ≤${m}m ${r}`,
      bktRuleLegacy: (c, r) => `Bkt=${c}, rep=${r}/m`,
      bktMinUnit: 'm',
      bktBreakdownTime: (bb, cmp, eq) => ` · Buckets H${bb.taiha}+M${bb.chuuha}+L${bb.shouhai} · Dock ${bb.naturalShips} ships/${bb.naturalMinutes}m (${cmp}${bb.thresholdMinutes}m)${eq} · Saved ${bb.bucketedMinutes}m`,
      bktBreakdownEq: (nb, be) => ` ≈${nb} bkt · total ${be} bkt`,
      bktBreakdownLeg: (bb) => ` · H${bb.taiha}+M${bb.chuuha} · Dock ${bb.naturalChuuha} (<${bb.thresholdMinutes}m)`,
      phAny: 'Any',
      phUnset: 'Default',
      phSeedOpt: 'Fixed Default',
      phSeedSim: 'Random',
      phCompAsOf: 'Live / 2026-11-20 (UTC)',
      phAuto: 'Auto',
      phCurHq: (lv) => `Cur (${lv})`,
      // Stats
      statFp: 'FP',
      statTp: 'TP',
      statDb: 'DB',
      statAa: 'AA',
      statAsw: 'ASW',
      statLos: 'LoS',
      statAr: 'AR',
      statEva: 'EVA',
      speedFast: 'Fast',
      speedSlow: 'Slow',
      speedFastPlus: 'Fast+',
      speedFastest: 'Fastest',
      // Custom preview & editor
      previewSelected: (n) => `Selected <b>${n}</b> ships`,
      previewSpeed: 'Speed',
      previewNodeForm: 'Node Formations',
      btnClear: 'Clear',
      exAddedPrefix: 'Ex Added: ',
      exPrefix: 'Ex: ',
      titleMoveUp: 'Move Up',
      titleMoveDown: 'Move Down',
      titleClearEx: 'Clear Ex-Slot for this sim',
      autoEquipDone: (air) => `Auto-equip complete (Air Power ${air})`,
      autoEquipBar: (air, spd, cn1, cn4) => `Auto-equip done | Air: ${air} | Speed: ${spd} | LoS33 Cn1=${cn1} / Cn4=${cn4}`,
      // Intel
      intelAirAS: 'AS Air Power',
      intelAirASPlus: 'AS+ Air Power',
      intelNoLos: 'No LoS Routing',
      intelDeadEnd: '[Dead End]',
      intelNonBattle: 'Non-battle node',
      intelCompN: (n) => `Pattern ${n}`,
      intelForm: 'Formation',
      intelSource: 'Source',
      nodeBoss: 'BOSS',
      nodeBattle: 'Battle',
      nodeAirRaid: 'Air Raid',
      nodeAerial: 'Aerial Battle',
      nodeNight: 'Night Battle',
      nodeWhirlpool: (r) => `Maelstrom (${r})`,
      nodeResGoal: 'Goal (Resource)',
      nodeRes: 'Resource',
      nodeGoal: 'Goal',
      nodeEmpty: 'Empty',
      // Support panel
      supHeadTitle: (id) => `Support Expeditions · ${id}`,
      supHeadOptSub: 'Off by default; when enabled, candidates are scored with support and compared',
      supHeadSimSub: 'Off by default; when enabled, tracks arrival rate, damage, kills & cost',
      supNode: 'Node Support',
      supNodeSub: 'Vanguard · Non-boss battles (night-start: shelling/torp; aerial: aerial only)',
      supBoss: 'Boss Support',
      supBossSub: 'Decisive Battle · Boss node only',
      supLblFleet: 'Fleet',
      supLblCond: 'Sparkling',
      supOff: 'Off',
      supAutoOpt: 'Auto-compose (remaining ships & gear)',
      supCustom: 'Custom Ships',
      supAutoType: 'Auto Support Type',
      supAutoTypeAuto: 'Auto (Shelling first, else Aerial)',
      supShelling: 'Shelling Support',
      supAerial: 'Aerial Support',
      supAsw: 'ASW Support',
      supCompare: 'Compare With / Without Support',
      supRuleHint: 'Requires at least 2 DDs (DEs do not count). Consumes 50% fuel and 80% ammo (40% if CV/CVL/AV ≥ 3) per sortie regardless of arrival.',
      supCondNone: 'None (Cond 49)',
      supCondFlag: 'Flagship Sparkled',
      supCondAll: 'All Sparkled',
      supCondSnap: 'Snapshot Morale',
      supDefaultTag: ' (Default)',
      supTorpedo: 'Torpedo Support',
      supEmptySlot: '-- Empty --',
      supTagMain: 'Main',
      supCondWord: 'Cond',
      supAutoExplain: (cond) => `Built automatically from remaining ships & gear for each candidate main fleet (no overlap with main or other support; lower-★ duplicates assigned first; expedition/dock rules match main) · ${cond}`,
      supFleetEmptyErr: (n) => `Fleet ${n} is empty or not in snapshot`,
      supCountLine: (n, dd, cond) => `${n} ships · ${dd} DD · ${cond}`,
      supErrMinShips: 'Custom support requires 2–6 ships',
      supWarnMinDd: 'Fewer than 2 DDs — cannot sortie support (simulation will reject)',
      supErrOverlapMain: (names) => `Overlaps with main fleet: ${names}`,
      supErrOverlapOther: (other, names) => `Overlaps with ${other}: ${names}`,
      supErrDup: (names) => `Duplicate ship selected: ${names}`,
      supWarnExp: (names) => `${names} on expedition (simulated as-is)`,
      supWarnDock: (names) => `${names} in dock (simulated as-is)`,
      supConflictTag: '[Conflict]',
      supWarnTag: '[Warn]',
      supPayloadMinErr: (kind, n) => `${kind}: custom fleet requires 2–6 ships (currently ${n}); select Off to disable`,
      supTag: '[Support]',
      supSparkTag: '[Sparkled]',
      supNoTryNodes: ' (no eligible support nodes in this run)',
      supFlagKill: (pct) => ` · Boss Flag Sunk ${pct} (per sortie)`,
      supPlanesLost: (n) => ` · Planes lost ${n}`,
      supThNode: 'Node',
      supThAttempts: 'Eligible (/sortie)',
      supThArrived: 'Arrived (/sortie)',
      supThDmg: 'Dmg/sortie',
      supThKills: 'Kills/sortie',
      supArrivalLine: (th, ms, att, arr, anyPct, noTry) => `Arrival: theory ${th} / actual ${ms} (${att} checks · ${arr} arrivals · ≥1 arrival ${anyPct})${noTry}`,
      supCombatLine: (dmg, kills, flag, hit, lost) => `Per sortie: Dmg ${dmg} · Kills ${kills}${flag}${hit}${lost}`,
      supHitRate: (p) => ` · Hit ${p}%`,
      supCostLine: (f, a, b, share, ff, fa) => `[Cost/sortie] Fuel ${f} · Ammo ${a} · Baux ${b} · Composite share ${share} (per dispatch: Fuel ${ff} / Ammo ${fa}, paid regardless of arrival)`,
      supTotalCostLine: (f, a, b, rv, share) => `[Total Support Cost/sortie] Fuel ${f} · Ammo ${a} · Baux ${b} · Res value ${rv} · Share ${share}`,
      supTotalCostNote: ' (already included in total resource/composite cost & cost-per-S; Fuel/Ammo/Baux above are main fleet only)',
      supCannotBuild: 'Remaining port ships cannot form a support fleet (missing 2 DDs or BB/CV)',
      supCompTitle: 'Support Fleet Composition',
      supAutoLabel: 'Auto-built',
      supCmpTitle: (n) => `Support Comparison (same main fleet, paired seed ${n} trials; support variants only)`,
      supCmpThSup: 'Support',
      supCmpThReach: 'Boss Reach',
      supCmpThBossS: 'Boss S',
      supCmpThTp: 'TP Score',
      supCmpThVsNone: (m) => `${m} vs None`,
      supCmpThCost: 'Composite/sortie',
      supCmpThPerS: 'Cost/S',
      supCmpRec: (lbl) => `→ Recommended for objective: ${lbl}`,
      supMetricBossS: 'Boss S',
      supMetricBossA: 'Boss A+',
      supMetricBossFlag: 'Boss Flag Kill',
      supMetricNodeWins: 'Target Node Wins',
      supMetricKills: 'Target Kills',
      supMetricTp: 'TP Score',
      supUnitPer100Wins: ' /100 sorties',
      supUnitPer100Kills: ' /100 sorties',
      supPushByTop1: ' (for #1)',
      supPushHintTag: '[Note]',
      supPushRecNote: (rec, own) => `Support comparison recommends "${rec}"; pushing uses #1's simulated supports (${own}) without auto-switching — delete unwanted support plans in POI Plans if needed.`,
      glLeftTag: (n) => `Kills Left ${n}`,
      glLeftParen: (n) => ` (Kills Left ${n})`,
      lblMultiStart: 'Multi-Start (Global)',
      titleMultiStart: 'Parallel multi-start search (global mode): auto scales by CPU cores (3 starts for ≥16 cores, 2 for ≥8) and selects the best on a shared 50k-trial sample to eliminate seed variance. Set to 1 to reduce CPU load.',
      optMultiStartAuto: 'Auto (by CPU cores)',
      optMultiStart1: '1 Start (Single Process)',
      optMultiStart2: '2 Parallel Starts',
      optMultiStart3: '3 Parallel Starts',
      optMultiStart4: '4 Parallel Starts',
      msSummaryTitle: (n, picked, trials) => `Multi-Start: ${n} parallel runs (picked #${picked} on ${trials} shared trials)`,
      msSummaryNoPick: (n, picked) => `Multi-Start: ${n} parallel runs (picked #${picked})`,
      msStartPill: (i, score, isPick) => `${isPick ? '★ ' : ''}#${i}: ${score}`,
      msStartErrPill: (i, err) => `#${i} failed: ${err}`,
      // LBAS panel
      lbasHeadTitle: (id, nSq, area, raid) => `LBAS · ${id}: ${nSq} Sortie Squadron(s) (Area ${area})${raid ? ' · Base Air Raid (approx.)' : ''}`,
      lbasHeadSub: 'Off by default; when enabled, reports LBAS air state, damage, kills & cost',
      lbasLblMode: 'Mode',
      lbasOff: 'Off',
      lbasPort: 'Port (Snapshot)',
      lbasManual: 'Manual',
      lbasAuto: 'Auto-compose (Optimizer)',
      lbasLblCond: 'LBAS Morale',
      lbasCondFresh: 'Fresh (full)',
      lbasCondAsIs: 'Snapshot (asIs)',
      lbasLblCount: 'Plane Count',
      lbasCountFull: 'Full (full)',
      lbasLblRaid: 'Base Air Raid',
      lbasRaidAuto: 'By Phase Prob (auto)',
      lbasRaidOn: 'Always On (on)',
      lbasRaidOff: 'Off (off)',
      lbasLblDef: 'Air Defense Base',
      lbasDefNone: 'None',
      lbasDefPort: 'Port Air Defense',
      lbasVirtual: 'Allow Virtual Planes',
      lbasRelease: 'Allow Fleet to Use LBAS Planes',
      lbasSqN: (n) => `Squadron ${n}`,
      lbasSortie: 'Sortie',
      lbasPortBaseN: (n) => `= Port Sortie Base #${n}`,
      lbasTargets: 'Targets',
      lbasWave1: 'Wave 1',
      lbasWave2: 'Wave 2',
      lbasTargetDef1: 'Default (Boss, or farthest reachable)',
      lbasTargetDef2: 'Same as Wave 1 (Focus)',
      lbasRadius: 'Range',
      lbasAutoHint: 'Auto-compose: Optimizer selects planes from warehouse + bases and picks targets (optional lock below).',
      lbasEmptyOpt: '-- Empty --',
      lbasNoBases: (area) => `No LBAS data for Area ${area} in snapshot (open LBAS screen in-game with BrainOff plugin, or use Manual mode).`,
      // Result cards & analytics
      resAirPower: 'Air Power',
      resBossAir: 'Boss Air',
      resPureSub: 'No Air Combat (Pure Sub)',
      resEnemyComp: 'Enemy Comps',
      airStatesFmt: (a) => `AS+ ${a.ASPlus}% / AS ${a.AS}% / AP ${a.AP}% / AD ${a.AD}% / AI ${a.AI ?? 0}%`,
      kpiBossReach: 'Boss Reach Rate',
      kpiBossS: 'Boss S-Rank Rate',
      kpiBossDayS: 'Day S per sortie',
      kpiBossA: 'Boss A-Rank+',
      kpiBossKill: 'Boss Flagship Kill',
      kpiCostBucket: 'Avg Buckets / Cost',
      kpiRetreat: 'Retreat',
      kpiOffRoute: 'Off-route',
      kpiSGivenReach: 'S | Boss',
      kpiBPlus: 'B+',
      kpiEoNote: 'EO Chip / Kill',
      kpiBucketsUnit: 'buckets',
      kpiCostPerS: 'Cost/S',
      tblPos: 'Pos',
      tblShip: 'Ship',
      tblEquip: 'Equipment',
      hdrTaihaRate: 'Ship Taiha Rate (Retreat Culprit)',
      hdrRetreatNodes: 'Retreat Breakdown by Node',
      hdrTopPaths: (n) => `Top Routes (${n} trials)`,
      hdrNodeStats: 'Node Stats (Reach / S / A+, % of sorties)',
      lblNoRetreat: 'No retreats',
      lblNodePrefix: 'Node ',
      lblNodeSuffix: '',
      lblNodeReach: 'Reach',
      lblAvgKills: 'Avg Kills',
      lblRoute: 'Route',
      pvpDayOnly: 'Day Only',
      pvpWithNight: 'With Night',
      pvpOpponents: 'Opponents',
      pvpRunning: 'Running Practice Sim...',
      simRunning: 'Running Monte Carlo Sim...',
      optRunningGlobal: 'Running Global Deep Optimizer (route census + local search + independent verification, typically 1–6 min)...',
      optRunningTpl: 'Running Fast Preset Templates...',
      statusDone: (sec) => `Done (${sec}s)`,
      statusErr: (msg) => `Error: ${msg}`,
      alvPrefix: '»',
      optStatusHead: (sec, hq, ph, cond, pri, emp, q, stats, cm) => `Done in ${sec}s (Lv${hq}, phase=${ph}, cond=${cond}, ${pri}${emp}${q}${stats}${cm})`,
      optStatusData: (src, n) => `, data ${src}/${n} logs`,
      optStatusGlobalStats: (sk, ev, tr) => ` · Census ${sk} hulls / Eval ${ev} comps / ${tr} sims`,
      optStatusTplStats: (ev, tr) => ` · Eval ${ev} comps / ${tr} sims`,
      optStatusQueue: (qSec) => ` · queued ${qSec}s`,
      simStatusHead: (ms, q, cm, gl) => `Done (${ms}ms${q})${cm}${gl}`,
      bktLegacyShort: ' · Legacy bucket rule',
      bktCurveShort: (m, tag) => ` · Bucket: ≥${m}m, <${m}m curve ${tag}`,
      bktLinShort: (m) => ` · Bucket: >${m}m`,
      speedBanner: (pct, w) => `Compute speed was ~${pct}% of baseline (${w} threads); global optimization took slightly longer but ran to full convergence.`,
      speedBannerBackend: (nm) => `Compute device: ${nm}`,
      compDataLine: (src, n, cutoff, seedTag, maxTs, hash, model) => `Empirical Comps: ${src} · ${n} logs · Cutoff ${cutoff}${seedTag} · Through ${maxTs} · hash ${hash} · ${model}`,
      compDataLive: 'live',
      compDataSeedTag: ' (seed)',
      compSampleTag: '[Comp Samples]',
      effFormLabel: 'Formation',
      baselineTag: '[vs Baseline]',
      movesLabel: 'Local Moves',
      pairedZ: 'paired z',
      bossSRate: 'Boss S',
      singleSaving: 'Per-sortie save',
      perSLabel: 'Cost/S',
      expectedSorties: 'Exp. sorties',
      countLabel: 'Count',
      vsTop1Tied: (diff) => `≈ Statistically tied with #1 (${diff}) — pick by bauxite, buckets, or ship levels`,
      vsTop1Better: (diff) => `Significantly beat #1 in independent verification (${diff}); rank kept by selection sample to avoid winner's curse`,
      vsTop1Diff: (diff, infeas) => `vs #1 (${diff})${infeas ? ' (below min target rate)' : ''}`,
      costTieHint: (head, hasPareto) => `${head}; ranking uses objective only. For lower cost, push #2${hasPareto ? '' : ' or enable "Low-Cost Pareto Alt (Global)"'}`,
      truncIncomplete: (st) => `Search incomplete: route census hit wall-clock cap (cut: ${st}). Better fleets may be missed; retry or raise Search Budget.`,
      truncSevere: (qSec, eff, st) => `Severely truncated (incl. ${qSec}s queue): final verification reduced to ${eff} trials (cut: ${st}); ranking order may be noisy.`,
      truncMild: (st, eff) => `Optional stage trimmed by time budget (${st}). ${eff}`,
      truncNormal: (eff, st) => `Global search hit time budget and converged early (final trials: ${eff}, cut: ${st}). Increase budget or retry when idle.`,
      navGpuSettings: 'GPU Settings',
      gpuBtnTitle: 'Compute Engine & GPU Acceleration Settings',
      gpuDrawerTitle: 'Compute Engine & GPU Settings',
      gpuLoading: 'Detecting hardware devices and kernel status...',
      gpuLoadFailed: 'Unable to load compute engine status. Check local server.',
      gpuUnavailableTitle: 'Native Simulation Kernel Unavailable',
      gpuUnavailableShort: 'Kernel N/A',
      gpuSideFallback: 'CPU Fallback Active',
      gpuFallbackTag: 'CPU Fallback',
      gpuCurActive: 'Last Verified Device',
      gpuCurPredicted: 'Expected Device',
      gpuKernelSha: 'Kernel',
      gpuLogicalCpus: (n) => `${n} Logical CPUs`,
      gpuDefaultThreads: (n) => `Default CPU ${n}T`,
      gpuFallbackNotice: (why) => `GPU encountered an issue on the last run and fell back to CPU (${why}).`,
      gpuSecDevices: 'Detected Devices (Click to Pin)',
      gpuBackToAuto: 'Use Auto',
      gpuClickToSelect: 'Click to select this compute device',
      gpuSelectedTag: 'SELECTED',
      gpuTypeDgpu: 'dGPU',
      gpuTypeIgpu: 'iGPU',
      gpuQualPassed: 'Qualified',
      gpuQualFailed: 'Failed Qual',
      gpuQualUntested: 'Unverified',
      gpuSecSettings: 'Acceleration Settings',
      gpuUnsavedTag: 'UNSAVED',
      gpuLblBackend: 'Compute Device',
      gpuOptAuto: 'Auto (CUDA → OpenCL dGPU → CPU, Recommended)',
      gpuOptCpuOnly: 'CPU Multi-threaded Only (Disable GPU)',
      gpuLblThreads: 'CPU Threads (CPU Mode & GPU Fallback)',
      gpuPhThreads: (def, total) => `Auto (default ${def} of ${total} logical cores)`,
      gpuHintThreads: 'Leave empty to use the kernel default without saturating the system.',
      gpuLblAllowIgpu: 'Allow integrated GPU (iGPU) in Auto mode',
      gpuHintAllowIgpu: 'Off by default; even when enabled, an iGPU must pass bit-exact qualification.',
      gpuLblFallback: 'Automatically fall back to CPU on GPU error or timeout',
      gpuSecAdvanced: 'Advanced Engine Options',
      gpuLblQualify: 'GPU Qualification Scope',
      gpuQualifyAll: 'All GPUs (Default)',
      gpuQualifyIgpu: 'Integrated GPUs Only',
      gpuQualifyNone: 'Skip Qualification (Self-test Only)',
      gpuLblQualMode: 'Qualification Cache Mode',
      gpuQualModeAuto: 'Auto (Use Cache First)',
      gpuQualModeCached: 'Cached Results Only',
      gpuQualModeRerun: 'Always Re-verify',
      gpuLblTimeoutBase: 'Timeout Base (ms)',
      gpuLblTimeoutPer: 'Per-Sortie Budget (µs)',
      gpuLblExclude: 'Auto-mode Exclude Keywords (comma-separated)',
      gpuPhExclude: 'e.g. Intel, UHD, cuda',
      gpuCacheCount: (n) => `Cached GPU qualifications: ${n}`,
      gpuBtnClearCache: 'Clear Qual Cache',
      gpuBtnSave: 'Save Settings',
      gpuBtnReset: 'Reset Defaults',
      gpuSecQualAndTest: 'Qualification Set & Diagnostics',
      gpuQualBuilding: 'Building local qualification set from your port fleets...',
      gpuQualSetReady: 'Qual Set Ready',
      gpuQualSetStats: (b, s) => `${b} batches · ${s} ref sorties`,
      gpuQualSetMissing: 'Not Built Yet',
      gpuQualSetMissingHint: 'Discrete GPUs run with self-test; iGPUs require a built qualification set.',
      gpuQualExplain: 'Generated locally from your port fleets once per kernel version to verify bit-exact parity between GPU and CPU.',
      gpuBtnProbe: 'Test Current Config',
      gpuBtnBuildQual: 'Build Qual Set',
      gpuBtnRebuildQual: 'Rebuild Qual Set',
      gpuProbing: 'Opening native engine & running self-test / qualification (first OpenCL compile may take ~30s)...',
      gpuProbeErr: (msg) => `Engine test failed: ${msg}`,
      gpuProbePassTitle: 'Engine Self-Test Passed',
      gpuProbeSampleRun: 'sample',
      gpuSelfTestLbl: 'Self-test',
      gpuQualLbl: 'Qualification',
      gpuCached: 'cached',
      gpuNotRequired: 'N/A',
      gpuChosen: 'Selected',
      gpuTriedSummary: (n) => `Candidate Probe Log (${n})`,
      gpuToastSaved: 'GPU / engine settings saved for upcoming runs',
      gpuToastReset: 'Restored default GPU / engine settings',
      gpuToastProbeOk: (nm) => `Engine verified: ${nm}`,
      gpuToastQualBuilt: (b, l, ms) => `Qualification set built: ${b} batches / ${l} loadouts (${ms}ms)`,
      gpuToastQualNone: 'No compilable fleets found in current port snapshot',
      gpuToastCacheCleared: 'Cleared local GPU qualification cache',
    },
  };

  function detectBrowserLang() {
    const saved = (function () {
      try { return global.localStorage && global.localStorage.getItem(STORAGE_KEY); } catch (_) { return null; }
    })();
    if (saved && SUPPORTED.includes(saved)) return saved;
    const langs = (global.navigator && Array.isArray(global.navigator.languages) && global.navigator.languages.length)
      ? global.navigator.languages
      : [(global.navigator && global.navigator.language) || 'zh-CN'];
    for (const raw of langs) {
      const code = String(raw || '').toLowerCase();
      if (code.startsWith('ja')) return 'ja';
      if (code.startsWith('zh')) return 'zh';
      if (code.startsWith('en')) return 'en';
    }
    return 'zh';
  }

  let currentLang = detectBrowserLang();

  function t(key) {
    const table = DICT[currentLang] || DICT.zh;
    const val = Object.prototype.hasOwnProperty.call(table, key) ? table[key] : DICT.zh[key];
    if (typeof val === 'function') {
      return val.apply(null, Array.prototype.slice.call(arguments, 1));
    }
    return val != null ? val : key;
  }

  function worldName(worldNum) {
    const tbl = WORLD_NAMES[currentLang] || WORLD_NAMES.zh;
    return tbl[worldNum] || `W${worldNum}`;
  }

  function mapName(mapId, fallback) {
    const tbl = MAP_NAMES[currentLang] || MAP_NAMES.zh;
    return tbl[String(mapId || '')] || fallback || String(mapId || '');
  }

  function shipType(name) {
    const s = String(name || '');
    if (currentLang === 'zh') return s;
    const tbl = SHIP_TYPE_MAP[currentLang];
    return (tbl && tbl[s]) || s;
  }

  function speedName(spd) {
    const s = String(spd || '');
    if (s === '最速' || s === 'Fastest') return t('speedFastest');
    if (s === '高速+' || s === 'Fast+') return t('speedFastPlus');
    if (s === '高速' || s === 'Fast' || Number(spd) >= 10) return t('speedFast');
    return t('speedSlow');
  }

  function nodeType(type, isGoal, resource) {
    const resMap = {
      fuel: { zh: '油', ja: '燃料', en: 'Fuel' },
      ammo: { zh: '弹', ja: '弾薬', en: 'Ammo' },
      steel: { zh: '钢', ja: '鋼材', en: 'Steel' },
      bauxite: { zh: '铝', ja: 'ボーキ', en: 'Baux' },
    };
    const rKey = String(resource || 'fuel').toLowerCase();
    const rLbl = (resMap[rKey] && resMap[rKey][currentLang]) || (resource || t('resFuel'));
    if (type === 'boss') return t('nodeBoss');
    if (type === 'battle') return t('nodeBattle');
    if (type === 'air_raid') return t('nodeAirRaid');
    if (type === 'aerial_battle') return t('nodeAerial');
    if (type === 'night_start') return t('nodeNight');
    if (type === 'whirlpool') return t('nodeWhirlpool', rLbl);
    if (type === 'resource') return isGoal ? t('nodeResGoal') : t('nodeRes');
    if (type === 'empty') return isGoal ? t('nodeGoal') : t('nodeEmpty');
    return String(type || '');
  }

  function formationName(id) {
    const tbl = FORMATIONS_I18N[currentLang] || FORMATIONS_I18N.zh;
    return tbl[id] || String(id);
  }

  function applyDomTranslations() {
    const htmlEl = document.documentElement;
    htmlEl.lang = currentLang === 'ja' ? 'ja' : (currentLang === 'en' ? 'en' : 'zh-CN');
    document.title = t('pageTitle');
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.getAttribute('data-i18n');
      if (k) el.textContent = t(k);
    });
    document.querySelectorAll('[data-i18n-ph]').forEach((el) => {
      const k = el.getAttribute('data-i18n-ph');
      if (k) el.setAttribute('placeholder', t(k));
    });
    document.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const k = el.getAttribute('data-i18n-title');
      if (k) el.setAttribute('title', t(k));
    });
    document.querySelectorAll('.lang-seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.lang === currentLang);
    });
    // Repair-minute auto placeholder (keeps raw HTML placeholder="自动" intact for verify_wave37_bucket)
    ['optRepairMinCost', 'simRepairMinCost'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.setAttribute('placeholder', t('phAuto'));
    });
    // Translate Boss Flagship Kill KPI header dynamically (keeps verify_wave61_tp_cost literal intact)
    document.querySelectorAll('.kpi .k').forEach((el) => {
      if (el.dataset.kpiKill === '1' || el.textContent === 'Boss 旗舰斩杀' || el.textContent === 'ボス旗艦撃破' || el.textContent === 'Boss Flagship Kill') {
        el.dataset.kpiKill = '1';
        el.textContent = t('kpiBossKill');
      }
    });
    // Localize static <select> options without mutating raw HTML verify contracts
    const mapSelectOpts = (ids, fn) => {
      for (const id of ids) {
        const sel = document.getElementById(id);
        if (!sel) continue;
        for (const opt of sel.options) {
          const next = fn(opt.value);
          if (next != null) opt.textContent = next;
        }
      }
    };
    mapSelectOpts(['simForm', 'simBossForm', 'pvpForm', 'pvpEnemyForm'], (v) => {
      if (v === 'auto') return t('pvpEnemyAuto');
      const n = Number(v);
      return n >= 1 && n <= 6 ? formationName(n) : null;
    });
    mapSelectOpts(['optPushFleet', 'simPushFleet', 'pvpFleet', 'optPushNodeFleet', 'optPushBossFleet', 'simPushNodeFleet', 'simPushBossFleet'], (v) => {
      if (v === 'auto') return t('optAuto');
      const n = Number(v);
      return n >= 1 && n <= 4 ? t('fleetN', n) : null;
    });
    mapSelectOpts(['optPhase', 'simPhase'], (v) => ({ pre: t('phasePre'), final: t('phaseFinal'), post: t('phasePost'), all: t('phaseAll') }[v] || null));
    mapSelectOpts(['optBucketRule', 'simBucketRule'], (v) => ({ time: t('bucketTime'), legacy: t('bucketLegacy') }[v] || null));
    mapSelectOpts(['optFixFleet'], (v) => {
      if (v === '') return t('fixNone');
      if (v === 'names') return t('fixNames');
      if (v === 'custom') return t('fixCustom');
      const n = Number(v);
      return n >= 1 && n <= 4 ? t('fleetN', n) : null;
    });
    mapSelectOpts(['optFlag'], (v) => ({
      '': t('optUnlimited'),
      CL: t('flagCL'),
      DD: t('flagDD'),
      'CV,CVL,CVB': t('flagCV'),
      'BB,FBB,BBV': t('flagBB'),
      'CA,CAV': t('flagCA'),
      AV: t('flagAV'),
    }[v] || null));
    mapSelectOpts(['optTargetStype'], (v) => ({ AP: t('stypeAP'), SS: t('stypeSS'), CV: t('stypeCV') }[v] || null));
    mapSelectOpts(['optKillScope'], (v) => ({ all: t('scopeAll'), route: t('scopeRoute'), boss: t('scopeBoss') }[v] || null));
    mapSelectOpts(['pvpNight'], (v) => ({ both: t('pvpNightBoth'), on: t('pvpNightOn'), off: t('pvpNightOff') }[v] || null));
    mapSelectOpts(['optTrials', 'simTrials'], (v) => (Number(v) > 0 ? t('trialsN', Number(v)) : null));
  }

  function setLang(lang) {
    if (!SUPPORTED.includes(lang)) return;
    currentLang = lang;
    try { global.localStorage && global.localStorage.setItem(STORAGE_KEY, lang); } catch (_) {}
    applyDomTranslations();
    if (typeof global.onBrainoffLangChange === 'function') {
      global.onBrainoffLangChange(lang);
    }
  }

  /* -------------------- MASTER TRILINGUAL SHIP & EQUIP NAMES -------------------- */
  const MASTER_SHIPS = new Map();   // masterId -> [zh, ja, en]
  const MASTER_EQUIPS = new Map();  // masterId -> [zh, ja, en]
  const ROSTER_TO_MID = new Map();  // rosterId -> masterId
  const SHIP_NORM_MAP = new Map();  // normStr -> [zh, ja, en]
  const EQUIP_NORM_MAP = new Map(); // normStr -> [zh, ja, en]

  function normKey(s) {
    return String(s || '')
      .replace(/\s+/g, '')
      .replace(/[（）()]/g, '')
      .replace(/艦/g, '舰').replace(/戦/g, '战').replace(/偵/g, '侦').replace(/撃/g, '击')
      .replace(/裝/g, '装').replace(/砲/g, '炮').replace(/魚/g, '鱼').replace(/機/g, '机')
      .replace(/対/g, '对').replace(/電/g, '电').replace(/號/g, '号').replace(/連/g, '联')
      .replace(/単/g, '单').replace(/軽/g, '轻').replace(/龍/g, '龙').replace(/雲/g, '云')
      .replace(/熟練/g, '熟练').replace(/員/g, '员').replace(/見張/g, '见张').replace(/瞭望员/g, '见张员')
      .replace(/聴/g, '听').replace(/發/g, '发').replace(/弾/g, '弹').replace(/噴/g, '喷')
      .replace(/動/g, '动').replace(/進/g, '进').replace(/強/g, '强').replace(/練/g, '练')
      .replace(/轟/g, '轰').replace(/時/g, '时').replace(/島/g, '岛').replace(/暁/g, '晓')
      .replace(/響/g, '响').replace(/鶴/g, '鹤').replace(/鳳/g, '凤').replace(/霧/g, '雾')
      .replace(/飛/g, '飞').replace(/蒼/g, '苍').replace(/陽/g, '阳').replace(/綾/g, '绫')
      .replace(/叢/g, '丛').replace(/磯/g, '矶').replace(/満/g, '满').replace(/風/g, '风')
      .replace(/長/g, '长').replace(/陸/g, '陆').replace(/愛/g, '爱').replace(/鳥/g, '鸟')
      .replace(/鈴/g, '铃').replace(/張/g, '张').replace(/櫻|桜/g, '樱').replace(/澤|沢/g, '泽')
      .replace(/儀/g, '仪').replace(/勢/g, '势').replace(/レーダー/g, '雷达').replace(/ソナー/g, '声呐')
      .replace(/型/g, '型').toLowerCase();
  }

  function indexTuple(normMap, tuple) {
    for (const v of tuple) {
      if (!v) continue;
      const k = normKey(v);
      if (k && !normMap.has(k)) normMap.set(k, tuple);
    }
  }

  let masterNamesLoaded = false;
  function ingestMasterNames(data) {
    if (!data) return;
    if (data.ships) {
      for (const [idStr, arr] of Object.entries(data.ships)) {
        const id = Number(idStr);
        if (!id || !Array.isArray(arr)) continue;
        const tuple = [arr[0] || '', arr[1] || '', arr[2] || ''];
        MASTER_SHIPS.set(id, tuple);
        indexTuple(SHIP_NORM_MAP, tuple);
      }
    }
    if (data.equips) {
      for (const [idStr, arr] of Object.entries(data.equips)) {
        const id = Number(idStr);
        if (!id || !Array.isArray(arr)) continue;
        const tuple = [arr[0] || '', arr[1] || '', arr[2] || ''];
        MASTER_EQUIPS.set(id, tuple);
        indexTuple(EQUIP_NORM_MAP, tuple);
      }
    }
    if (MASTER_SHIPS.size || MASTER_EQUIPS.size) masterNamesLoaded = true;
  }

  if (global.BO_I18N_NAMES) ingestMasterNames(global.BO_I18N_NAMES);

  async function loadMasterNames() {
    if (masterNamesLoaded) return;
    if (global.BO_I18N_NAMES) { ingestMasterNames(global.BO_I18N_NAMES); return; }
    try {
      const r = await fetch('/api/i18n/names');
      if (!r.ok) return;
      ingestMasterNames(await r.json());
    } catch (_) {}
  }

  function registerPortNames(port) {
    if (!port) return;
    for (const s of (port.ships || [])) {
      const mid = Number(s.masterId || 0);
      const rid = Number(s.rosterId || 0);
      if (rid > 0 && mid > 0) ROSTER_TO_MID.set(rid, mid);
      if (mid > 0 && s.name) {
        const cur = MASTER_SHIPS.get(mid) || [s.name, s.name, s.name];
        if (!cur[0]) cur[0] = s.name;
        MASTER_SHIPS.set(mid, cur);
        const k = normKey(s.name);
        if (k) SHIP_NORM_MAP.set(k, cur);
      }
      for (const e of [...(s.equips || []), s.exEquip]) {
        if (e && e.id && e.name) {
          const cur = MASTER_EQUIPS.get(Number(e.id));
          if (cur) {
            if (!cur[0]) cur[0] = e.name;
            const k = normKey(e.name);
            if (k) EQUIP_NORM_MAP.set(k, cur);
          }
        }
      }
    }
    for (const w of (port.warehouse || [])) {
      if (w && w.id && w.name) {
        const cur = MASTER_EQUIPS.get(Number(w.id));
        if (cur) {
          if (!cur[0]) cur[0] = w.name;
          const k = normKey(w.name);
          if (k) EQUIP_NORM_MAP.set(k, cur);
        }
      }
    }
  }

  function pickFromTuple(tuple, fallback) {
    if (!tuple) return fallback || '';
    if (currentLang === 'ja') return tuple[1] || fallback || tuple[0] || '';
    if (currentLang === 'en') return tuple[2] || tuple[1] || fallback || '';
    return fallback || tuple[0] || tuple[1] || '';
  }

  function shipName(masterId, fallback, rosterId) {
    if (currentLang === 'zh') return fallback || '';
    const mid = Number(masterId || 0) || (rosterId ? (ROSTER_TO_MID.get(Number(rosterId)) || 0) : 0);
    if (mid && MASTER_SHIPS.has(mid)) return pickFromTuple(MASTER_SHIPS.get(mid), fallback);
    if (fallback) {
      const k = normKey(fallback);
      if (k && SHIP_NORM_MAP.has(k)) return pickFromTuple(SHIP_NORM_MAP.get(k), fallback);
    }
    return fallback || '';
  }

  function enemyName(id, fallback) {
    const mid = Number(id || 0);
    if (currentLang === 'en' && mid && MASTER_SHIPS.has(mid)) return MASTER_SHIPS.get(mid)[2] || fallback || '';
    if (currentLang === 'ja' && mid && MASTER_SHIPS.has(mid)) return MASTER_SHIPS.get(mid)[1] || fallback || '';
    return fallback || '';
  }

  function equipName(masterId, fallback) {
    if (currentLang === 'zh') return fallback || '';
    const mid = Number(masterId || 0);
    if (mid && MASTER_EQUIPS.has(mid)) return pickFromTuple(MASTER_EQUIPS.get(mid), fallback);
    if (fallback) {
      const k = normKey(fallback);
      if (k && EQUIP_NORM_MAP.has(k)) return pickFromTuple(EQUIP_NORM_MAP.get(k), fallback);
    }
    return fallback || '';
  }

  function equipChipText(strOrObj, itemObj) {
    if (itemObj && itemObj.id) {
      const nm = equipName(itemObj.id, itemObj.name || (typeof strOrObj === 'string' ? strOrObj : ''));
      const lv = Number(itemObj.lv || 0);
      const alv = Number(itemObj.alv || 0);
      return `${nm}${lv ? ` ★${lv}` : ''}${alv ? ` ${t('alvPrefix')}${alv}` : ''}`;
    }
    const raw = String(strOrObj || '');
    if (!raw || currentLang === 'zh') return raw;
    let base = raw;
    let lv = 0;
    let alv = 0;
    base = base.replace(/\s*★(\d+)/g, (_, n) => { lv = Number(n); return ''; });
    base = base.replace(/\s*(?:熟练|熟練|熟|»)(\d+)/g, (_, n) => { alv = Number(n); return ''; }).trim();
    const nm = equipName(0, base);
    return `${nm}${lv ? ` ★${lv}` : ''}${alv ? ` ${t('alvPrefix')}${alv}` : ''}`;
  }

  /* -------------------- BACKEND TEXT TRANSLATORS (JA / EN) -------------------- */
  function localizePlanText(str) {
    const s = String(str || '');
    if (!s || currentLang === 'zh') return s;
    let out = s;
    if (currentLang === 'ja') {
      out = out
        .replace(/全局寻优\((\d+)步微调\)/g, 'グローバル最適化($1手微調整)')
        .replace(/全局寻优/g, 'グローバル最適化')
        .replace(/空优\+全火力/g, '航空優勢+火力')
        .replace(/空确\+全火力/g, '制空確保+火力')
        .replace(/空确\+稳护航/g, '制空確保+護衛重視')
        .replace(/空优/g, '航空優勢').replace(/空确/g, '制空確保')
        .replace(/对空CI\(全舰种,保索敌\)/g, '対空CI(全艦種・索敵確保)')
        .replace(/对空CI\(全舰种\)/g, '対空CI(全艦種)')
        .replace(/对空CI\(多舰\)/g, '対空CI(複数艦)')
        .replace(/对空CI/g, '対空CI')
        .replace(/水母带路/g, '水母ルート固定')
        .replace(/上路固定/g, '上ルート固定').replace(/无空母下路/g, '空母無し下ルート')
        .replace(/下路水雷/g, '下ルート水雷').replace(/中路轻量/g, '中央軽量ルート')
        .replace(/上路/g, '上ルート').replace(/中路/g, '中央ルート').replace(/下路/g, '下ルート')
        .replace(/单纵先制舰单声呐|单纵先制反潜单声呐|单纵先制规单声呐/g, '単縦・先制対潜(単ソナー)')
        .replace(/少战多攻/g, '艦戦控えめ').replace(/全反潜装/g, '全対潜装備')
        .replace(/混合反潜/g, '混成対潜').replace(/混潜点单横/g, '潜水混成マス単横')
        .replace(/反潜/g, '対潜').replace(/先制反潜/g, '先制対潜').replace(/单声呐/g, '単ソナー')
        .replace(/水面火力/g, '水上火力').replace(/主鱼电CI/g, '主魚電CI')
        .replace(/空母补索敌/g, '空母索敵補完').replace(/夜战辅助/g, '夜戦補助')
        .replace(/夜战空母/g, '夜間空母').replace(/夜间作战航空要员/g, '夜間作戦航空要員')
        .replace(/探照灯\/见张员/g, '探照灯/見張員').replace(/三式弹\/喷进炮/g, '三式弾/噴進砲')
        .replace(/对陆强攻/g, '対地強攻').replace(/对陆清杂/g, '対地随伴掃討')
        .replace(/对陆重配/g, '対地重装').replace(/对陆全装/g, '対地満載')
        .replace(/道中对陆/g, '道中対地').replace(/对陆/g, '対地')
        .replace(/单纵阵/g, '単縦陣').replace(/复纵阵/g, '複縦陣').replace(/轮型阵/g, '輪形陣')
        .replace(/梯形阵/g, '梯形陣').replace(/单横阵/g, '単横陣').replace(/警戒阵/g, '警戒陣')
        .replace(/单纵/g, '単縦').replace(/复纵/g, '複縦').replace(/轮型/g, '輪形')
        .replace(/梯形/g, '梯形').replace(/单横/g, '単横').replace(/警戒/g, '警戒')
        .replace(/驱逐/g, '駆逐').replace(/轻巡/g, '軽巡').replace(/雷巡/g, '雷巡')
        .replace(/重巡/g, '重巡').replace(/航巡/g, '航巡').replace(/航战/g, '航戦')
        .replace(/战舰/g, '戦艦').replace(/战巡/g, '高速戦艦').replace(/正航/g, '正規空母')
        .replace(/装母/g, '装甲空母').replace(/轻母/g, '軽母').replace(/潜艇/g, '潜水艦')
        .replace(/潜母/g, '潜水母艦').replace(/海防/g, '海防').replace(/补给/g, '補給')
        .replace(/主炮/g, '主砲').replace(/旗舰/g, '旗艦').replace(/稳护航/g, '護衛重視');
    } else if (currentLang === 'en') {
      out = out
        .replace(/全局寻优\((\d+)步微调\)/g, 'Global Search ($1 moves)')
        .replace(/全局寻优/g, 'Global Search')
        .replace(/空优\+全火力/g, 'AS + Firepower')
        .replace(/空确\+全火力/g, 'AS+ + Firepower')
        .replace(/空确\+稳护航/g, 'AS+ Escort')
        .replace(/空优/g, 'AS').replace(/空确/g, 'AS+')
        .replace(/对空CI\(全舰种,保索敌\)/g, 'AACI (All, Keep LoS)')
        .replace(/对空CI\(全舰种\)/g, 'AACI (All)')
        .replace(/对空CI\(多舰\)/g, 'AACI (Multi)')
        .replace(/对空CI/g, 'AACI')
        .replace(/水母带路/g, 'AV Routing')
        .replace(/上路固定/g, 'North Fixed').replace(/无空母下路/g, 'South No-CV')
        .replace(/下路水雷/g, 'South TorpSq').replace(/中路轻量/g, 'Mid Light')
        .replace(/上路/g, 'North').replace(/中路/g, 'Mid').replace(/下路/g, 'South')
        .replace(/单纵先制舰单声呐|单纵先制反潜单声呐|单纵先制规单声呐/g, 'Line Ahead OASW (1 Sonar)')
        .replace(/少战多攻/g, 'Light Fighter').replace(/全反潜装/g, 'Full ASW')
        .replace(/混合反潜/g, 'Hybrid ASW').replace(/混潜点单横/g, 'Mixed-Sub Line Abreast')
        .replace(/反潜/g, 'ASW').replace(/先制反潜/g, 'OASW').replace(/单声呐/g, '1-Sonar')
        .replace(/水面火力/g, 'Surface FP').replace(/主鱼电CI/g, 'GTR CI')
        .replace(/空母补索敌/g, 'CV LoS Fill').replace(/夜战辅助/g, 'Night Aux')
        .replace(/夜战空母/g, 'Night CV').replace(/夜间作战航空要员/g, 'NOAP')
        .replace(/探照灯\/见张员/g, 'Searchlight/Lookout').replace(/三式弹\/喷进炮/g, 'T3/WG42')
        .replace(/对陆强攻/g, 'Anti-Install Strike').replace(/对陆清杂/g, 'Anti-Install Clear')
        .replace(/对陆重配/g, 'Heavy Anti-Install').replace(/对陆全装/g, 'Full Anti-Install')
        .replace(/道中对陆/g, 'Route Anti-Install').replace(/对陆/g, 'Anti-Install')
        .replace(/单纵阵|单纵/g, 'Line Ahead').replace(/复纵阵|复纵/g, 'Double Line')
        .replace(/轮型阵|轮型/g, 'Diamond').replace(/梯形阵|梯形/g, 'Echelon')
        .replace(/单横阵|单横/g, 'Line Abreast').replace(/警戒阵|警戒/g, 'Vanguard')
        .replace(/驱逐/g, 'DD').replace(/轻巡/g, 'CL').replace(/雷巡/g, 'CLT')
        .replace(/重巡/g, 'CA').replace(/航巡/g, 'CAV').replace(/航战/g, 'BBV')
        .replace(/战舰/g, 'BB').replace(/战巡/g, 'FBB').replace(/正航|空母/g, 'CV')
        .replace(/装母/g, 'CVB').replace(/轻母/g, 'CVL').replace(/水母/g, 'AV')
        .replace(/潜艇/g, 'SS').replace(/潜母/g, 'AS').replace(/海防/g, 'DE')
        .replace(/补给/g, 'AO').replace(/扬陆/g, 'LHA').replace(/主炮/g, 'Main Gun')
        .replace(/旗舰/g, 'Flagship').replace(/道中/g, 'Route').replace(/稳护航/g, 'Escort');
    }
    return out;
  }

  function localizeVariants(v) {
    if (!v) return '';
    if (currentLang === 'zh') return v.text || '';
    const isJa = currentLang === 'ja';
    const diffMap = isJa
      ? { flagship: '旗艦', order: '配置順', gear: '装備', formation: '陣形', route: 'ルート', lbas: '基地航空隊' }
      : { flagship: 'flagship', order: 'order', gear: 'gear', formation: 'formation', route: 'route', lbas: 'LBAS' };
    const metricMap = isJa
      ? { bossS: 'S', bossA: 'A勝', bossFlagKill: '旗艦撃破', nodeWins: '目標勝', kills: '目標撃沈', costPerS: 'S勝単価', costPerNodeS: '目標勝単価', costPerKill: '撃沈単価' }
      : { bossS: 'S', bossA: 'A+', bossFlagKill: 'FlagKill', nodeWins: 'NodeWins', kills: 'Kills', costPerS: 'Cost/S', costPerNodeS: 'Cost/Win', costPerKill: 'Cost/Kill' };
    const what = (Array.isArray(v.differs) && v.differs.length ? v.differs : ['order', 'gear', 'formation'])
      .map((d) => diffMap[d] || d).join('/');
    const unit = v.kind === 'rate' ? '%' : '';
    const label = metricMap[v.metric] || v.metricLabel || v.metric || '';
    const lo = v.best == null ? null : Math.min(v.best, v.worst);
    const hi = v.best == null ? null : Math.max(v.best, v.worst);
    const range = lo == null ? '-' : (lo === hi ? `${lo}${unit}` : `${lo}~${hi}${unit}`);
    const sRange = v.bossSRange ? (v.bossSRange[0] === v.bossSRange[1] ? `, S ${v.bossSRange[0]}%` : `, S ${v.bossSRange[0]}~${v.bossSRange[1]}%`) : '';
    if (isJa) {
      const below = v.belowMin ? `（うち ${v.belowMin} 件は下限未満で範囲外）` : '';
      const beats = v.beatsKept ? '；最良の別案は同標本で数値が上だが有意差なしのため順位規則に従い本編成を保持（誤差範囲内）' : '';
      const pareto = v.paretoAlt ? '；うち1件が下の省資源代替案' : '';
      return `同艦隊メンバーに ${v.count} 件の${what}違い案あり（順位標本 ${v.trials} 戦：${label} ${range}${sRange}${below}；本編成は同標本 ${v.kept ?? '-'}${unit}${beats}${pareto}）`;
    }
    const below = v.belowMin ? ` (${v.belowMin} below threshold, excluded)` : '';
    const beats = v.beatsKept ? '; best variant scored slightly higher on selection sample but not significantly — kept per ranking rule (within noise)' : '';
    const pareto = v.paretoAlt ? '; one is the Pareto Alt below' : '';
    return `${v.count} same-fleet variant(s) differing in ${what} (selection sample ${v.trials} sims: ${label} ${range}${sRange}${below}; this comp ${v.kept ?? '-'}${unit}${beats}${pareto})`;
  }

  function localizeEffForm(str) {
    const s = String(str || '');
    if (!s || currentLang === 'zh') return s;
    if (currentLang === 'ja') {
      return localizePlanText(s)
        .replace(/默认/g, 'デフォルト')
        .replace(/纯潜自动/g, '純潜水自動')
        .replace(/空袭自动/g, '空襲自動');
    }
    return localizePlanText(s)
      .replace(/默认/g, 'Default ')
      .replace(/纯潜自动/g, 'auto sub')
      .replace(/空袭自动/g, 'auto air raid');
  }

  function localizeCompNotice(str) {
    const s = String(str || '');
    if (!s || currentLang === 'zh') return s;
    const mLow = s.match(/节点 \[([^\]]+)\] 有效样本少（先验占比≥50%），主要依据 ([^。（]+)(（胜率可能偏悲观）)?。/);
    const mTau = s.match(/节点 \[([^\]]+)\] 的先验为实测出现率，先验强度按实测样本量取\s*τ/);
    const parts = [];
    if (mLow) {
      const prior = mLow[2].includes('KCNav') ? t('priRates') : t('priEqual');
      if (currentLang === 'ja') {
        parts.push(`マス [${mLow[1]}] は有効標本が少なく（事前分布比≥50%）、主に ${prior} に基づいて計算しています${mLow[3] ? '（勝率がやや厳しめに出る可能性あり）' : ''}。`);
      } else {
        parts.push(`Nodes [${mLow[1]}] have low local sample size (prior ≥50%), weighted mainly by ${prior}${mLow[3] ? ' (win rate may be conservative)' : ''}.`);
      }
    }
    if (mTau) {
      if (currentLang === 'ja') {
        parts.push(`マス [${mTau[1]}] の事前分布は実測出現率を使用し、実測標本数に応じて強度 τ を設定しています（同帯域のローカル記録が約 τ 戦で事前分布と半々）。`);
      } else {
        parts.push(`Nodes [${mTau[1]}] use empirical encounter rates as prior with strength τ (approx. τ local logs in the same HQ band give 50/50 weight).`);
      }
    }
    return parts.length ? parts.join(' ') : s;
  }

  function localizeMoveTag(tag, isJa) {
    if (!tag) return '';
    return tag
      .replace(/\(沿用装备\)/g, isJa ? '(装備引継)' : ' (keep gear)')
      .replace(/\(保留电探\)/g, isJa ? '(電探維持)' : ' (keep radar)')
      .replace(/\(Boss混编估值\)/g, isJa ? '(ボス混成評価)' : ' (boss eval)')
      .replace(/\(换船后回看\)/g, isJa ? '(入替後再評価)' : ' (post-swap)')
      .replace(/\(\+水上机顺延\)/g, isJa ? '(+水偵スライド)' : ' (+seaplane shift)')
      .replace(/\(金刚突击\)/g, isJa ? '(金剛型夜戦突撃)' : ' (Kongou Touch)')
      .replace(/\(重配装\)/g, isJa ? '(装備再構築)' : ' (re-equip)');
  }

  function localizeMove(str) {
    const s = String(str || '');
    if (!s || currentLang === 'zh') return s;
    const isJa = currentLang === 'ja';
    // 1. Node or Boss formation switch: "A点切梯形阵(...)" / "Boss(P)切复纵阵"
    let m = s.match(/^([A-Z0-9]+)点切([^()]+)(\(.*\))?$/);
    if (m) {
      const fm = localizePlanText(m[2]);
      const extra = m[3] ? localizePlanText(m[3]) : '';
      return isJa ? `${m[1]}マス→${fm}${extra}` : `Node ${m[1]}: ${fm}${extra}`;
    }
    m = s.match(/^Boss\(([^)]+)\)切([^()]+)$/);
    if (m) {
      const fm = localizePlanText(m[2]);
      return isJa ? `ボス(${m[1]})→${fm}` : `Boss (${m[1]}): ${fm}`;
    }
    // 2. Active branch switch & speed up & redistribute
    m = s.match(/^分歧([A-Z0-9]+)改走([A-Z0-9]+)(\(重配装\))?$/);
    if (m) {
      const tag = localizeMoveTag(m[3], isJa);
      return isJa ? `能動分岐${m[1]}→${m[2]}${tag}` : `Branch ${m[1]}→${m[2]}${tag}`;
    }
    m = s.match(/^全队提速至(高速\+|最速|高速)$/);
    if (m) return isJa ? `艦隊速力→${speedName(m[1])}` : `Fleet Speed → ${speedName(m[1])}`;
    m = s.match(/^同类装备重分配\((\d+)格\)$/);
    if (m) return isJa ? `同種装備再配分(${m[1]}枠)` : `Redistribute Gear (${m[1]} slots)`;
    // 3. Ship swap: "终选换船:A→B" / "换人:A→B" / "跨舰种:A→B" / "电探移舰:A→B"
    m = s.match(/^(终选换船|换人|跨舰种|电探移舰):(.+?)→([^()]+)(\(.*\))?$/);
    if (m) {
      const kindMap = isJa
        ? { 终选换船: '最終艦入替', 换人: '艦入替', 跨舰种: '他艦種入替', 电探移舰: '電探移設' }
        : { 终选换船: 'Final Swap', 换人: 'Swap Ship', 跨舰种: 'Cross-Class', 电探移舰: 'Move Radar' };
      const a = shipName(0, m[2]);
      const b = shipName(0, m[3]);
      return `${kindMap[m[1]]}:${a}→${b}${localizeMoveTag(m[4], isJa)}`;
    }
    // 4. Intra-ship slot swap: "赤城改格1↔格2"
    m = s.match(/^(.+?)格(\d+)↔格(\d+)$/);
    if (m) {
      const sh = shipName(0, m[1]);
      return isJa ? `${sh} 枠${m[2]}↔枠${m[3]}` : `${sh} S${m[2]}↔S${m[3]}`;
    }
    // 5. Cross-ship slot swap: "互换:A格1⇄B格2(ea↔eb)" / "终选跨舰:..."
    m = s.match(/^(互换|终选跨舰|跨舰补强):(.+?)格(\d+)⇄(.+?)格(\d+)\((.+?)↔(.+?)\)$/);
    if (m) {
      const pfx = isJa ? '装備入替' : 'Swap Gear';
      return `${pfx}:${shipName(0, m[2])}${isJa ? '枠' : ' S'}${m[3]}⇄${shipName(0, m[4])}${isJa ? '枠' : ' S'}${m[5]}(${equipChipText(m[6])}↔${equipChipText(m[7])})`;
    }
    // 6. Equip change / fill: "终选补装:A格3→eq" / "A格3→eq" / "A主炮1→eq" / "A补强增设→eq"
    m = s.match(/^(?:(终选补装|终选夜战辅助):)?(.+?)(格(\d+)|主炮(\d+)|补强增设)→([^()]+)(\(.*\))?$/);
    if (m) {
      const pfx = m[1] ? (m[1] === '终选补装' ? (isJa ? '最終補装:' : 'Final Equip: ') : (isJa ? '最終夜戦補助:' : 'Night Aux: ')) : '';
      const sh = shipName(0, m[2]);
      const sl = m[4] ? (isJa ? `枠${m[4]}` : ` S${m[4]}`) : (m[5] ? (isJa ? `主砲${m[5]}` : ` Gun${m[5]}`) : (isJa ? '補強増設' : ' Ex'));
      const eq = equipChipText(m[6].trim());
      return `${pfx}${sh}${sl}→${eq}${localizeMoveTag(m[7], isJa)}`;
    }
    // 6b. Old->New equip on slot: "A格2旧装→新装"
    m = s.match(/^(.+?)格(\d+)([^→]+)→(.+)$/);
    if (m) {
      const sh = shipName(0, m[1]);
      return `${sh}${isJa ? '枠' : ' S'}${m[2]} ${equipChipText(m[3].trim())}→${equipChipText(m[4].trim())}`;
    }
    // 7. Order swap: "顺位:A↔B" / "顺位A↔B" / "终选顺位:A↔B"
    m = s.match(/^(?:终选)?顺位:?(.+?)↔([^()]+)(\(.*\))?$/);
    if (m) {
      return `${isJa ? '配置順:' : 'Swap Order: '}${shipName(0, m[1])}↔${shipName(0, m[2])}${localizeMoveTag(m[3], isJa)}`;
    }
    // 8. Fleet air rebalance: "舰载机整队重排(空优制空≥72/少占格)"
    m = s.match(/^(舰载机整队重排|舰队制空重排)\((.+)\)$/);
    if (m) {
      const inner = localizePlanText(m[2])
        .replace(/制空/g, isJa ? '制空' : 'Air ')
        .replace(/少占格/g, isJa ? '省枠' : 'min slots')
        .replace(/小格损/g, isJa ? '小枠損' : 'min slot loss ');
      return isJa ? `艦載機一括再配置(${inner})` : `Rebalance Air (${inner})`;
    }
    // 9. Night aux / night carrier / flagship / ASW rebalance / damcon
    m = s.match(/^全队夜战辅助:(旗舰)?(.+?)带([^()]+)(\(.*\))?$/);
    if (m) {
      const flg = m[1] ? (isJa ? '旗艦' : 'Flag ') : '';
      return `${isJa ? '夜戦補助:' : 'Night Aux: '}${flg}${shipName(0, m[2])} + ${equipChipText(m[3])}${localizeMoveTag(m[4], isJa)}`;
    }
    m = s.match(/^夜战空母:(.+?)换装/);
    if (m) return isJa ? `夜間空母:${shipName(0, m[1])} 夜間機換装` : `Night CV: ${shipName(0, m[1])} NOAP/Night Air`;
    m = s.match(/^旗舰改为([^()]+)(\(.*\))?$/);
    if (m) return `${isJa ? '旗艦変更:' : 'Flagship: '}${shipName(0, m[1])}${localizeMoveTag(m[2], isJa)}`;
    m = s.match(/^(.+?)对潜装备重排$/);
    if (m) return isJa ? `${shipName(0, m[1])} 対潜装備再配置` : `${shipName(0, m[1])} ASW Re-equip`;
    m = s.match(/^(.+?)携(.+)$/);
    if (m) return `${shipName(0, m[1])} + ${equipChipText(m[2])}`;
    // 10. Generic fallback
    return localizePlanText(s)
      .replace(/终选重配:/g, isJa ? '最終再装備:' : 'Re-equip: ')
      .replace(/终选夜战辅助:/g, isJa ? '最終夜戦補助:' : 'Night Aux: ')
      .replace(/终选跨舰:/g, isJa ? '最終艦間調整:' : 'Cross-ship: ')
      .replace(/终选移植:/g, isJa ? '最終移植:' : 'Transfer: ')
      .replace(/终选对陆舰队重配:/g, isJa ? '最終対地再編成:' : 'Anti-Install Refit: ')
      .replace(/格(\d+)/g, isJa ? '枠$1' : ' S$1')
      .replace(/补强增设/g, isJa ? '補強増設' : 'Ex-Slot');
  }

  global.BO_I18N = {
    get lang() { return currentLang; },
    t,
    worldName,
    mapName,
    shipType,
    shipName,
    enemyName,
    equipName,
    equipChipText,
    loadMasterNames,
    registerPortNames,
    localizePlanText,
    localizeVariants,
    localizeEffForm,
    localizeCompNotice,
    localizeMove,
    speedName,
    nodeType,
    formationName,
    setLang,
    applyDomTranslations,
  };
})(window);
