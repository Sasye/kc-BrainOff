// kcsim 内核（全量搬迁进行中；目前覆盖：水面舰 + 航空战 / 空母 / 弹着观测 + 潜艇 / 反潜 / 开幕雷击 + 陆上型 / PT / 史实补正 / 补给舰 + 舰娘特殊攻击），按 kc-sortie-sim/src/engine 的
// combat.js / sortie.js 逐条移植。一份源码三个目标：CPU（MSVC）、OpenCL C、CUDA（nvcc）。
//
// 覆盖：出击流程（分歧 → 抽敌编成 / 敌阵型 → 战斗 → 大破撤退 / 死路 / Boss）、交战形态（彩云）、索敌判定、
//       航空战（制空状态、第一阶段击坠、对空射击 / 对空 CI / 对空射击回避、触接、双方同时结算的开幕空袭、对空喷进弹幕、熟练度）、
//       空袭点 / 航空战点（两轮）、昼战炮击两轮（射程排序用 PHP 快排、同射程随机；空母式炮击、弹着观测、战爆连合 CI）、
//       闭幕雷击（同时锁定目标）、夜战（夜间触接、探照灯、照明弹、驱逐专用 CI 连锁、通用 CI / 连击、失手擦伤、空母不行动的规则）、
//       命中 / 暴击公式、装甲乱数、弹药补正、擦伤、旗舰庇护、击沉保护（大破保护）、燃料回避惩罚、士气补正与战后士气、
//       胜败判定（整数运算）、涡潮 / 夜战点 / 终点 / 应急修理 / 洋上补给、逐场成本（含飞机损失的铝），
//       第 4 块：潜艇（敌我）、先制反潜、炮击 / 夜战里的反潜（爆雷的装甲减少、装备协同）、开幕雷击（甲标的 / 潜艇 / 深海）、
//       潜艇的夜战 CI、潜艇点的油弹消耗、纯潜艇编成不进夜战、按类别的击沉数、运输量用的「到达揚陆点时的舰」，
//       第 5 块：陆上型（目标选择、对陆补正、集积地的上限后补正、夜战对陆、空袭对陆、敌陆上型的空母式炮击、带内火艇的潜艇）、
//       PT 小鬼群（命中 / 伤害公式、空袭补正、天雾改二的优先攻击）、史实补正、北方迷彩（编译层并进装甲）、补给舰（空母式炮击 / 排队特例）、
//       空袭的特殊补正（空母棲姫 / 砲台小鬼），
//       第 6 块（上）：我方空母的夜间攻击（夜间航空攻击 + 夜袭 CI、Ark Royal 的 Swordfish 夜战、能夜间炮击的空母；进不进夜战按当时的
//       在机数 / 损伤现算）、噴式机（舰队的噴式强袭与钢成本、噴式的战爆连合 CI、第一阶段击坠 × 0.6、空袭的机种倍率 1/√2）、
//       蓝字雷装 / 爆装加成在多个攻击机格之间换格，
//       第 6 块（下）：舰娘特殊攻击（旗舰的 touch：Nelson / 长门 / Colorado / 大和三舰・二舰 / Richelieu / Queen Elizabeth；金刚级的夜战突击；
//       整次出击共用的次数、额外的弹药消耗）、潜水舰队攻击、伊势改二 / 日向改二的立体攻击、夜间瑞云 CI（两发各自选目标、给己方投照明弹），
//       第 7 块：警戒阵（我方阵型 6 / 敌方的警戒阵：按站位的攻击力 / 命中补正、被攻击时的命中倍率、选目标时主力舰重抽一次）、
//       敌联合舰队（simulateBattleVsCombined：敌方最多 12 艘——主力在站位 0~5、护卫在 6~11；各阶段谁打谁、主力 / 护卫的选取、
//       对联合舰队的攻击力 / 命中补正、对空射击的 Mod_CF、夜战对手的选择、夜战里完整的反潜伤害），
//       第 8 块（上）：基地航空队（lbas.js：出击的各中队各波——制空 / 第一阶段 / 触接 / 第二阶段 / 空袭（对舰 / 对陆 / 反潜、特殊轰炸机的补正表、上限 220）、
//       集中 / 分散、噴式强袭、陆航全灭时的处理、被陆航击沉的敌舰仍算舰队防空 / 对空 CI、敌方空袭基地（防空基地、地上击破、资源损失）、陆航的资源成本），
//       第 8 块（下之一）：支援舰队（support.js：道中支援 / 决战支援的到达判定、炮击支援 / 雷击支援（同时锁定目标）、航空支援 / 对潜支援
//       （第一阶段、敌方第一阶段、第二阶段 × 1/8、锁定目标、攻击）、敌联合舰队 / 敌警戒阵 / PT 的处理、支援的资源成本），
//       第 8 块（下之二）：演习（pvp.js：一场单独的战斗，对手是玩家舰——SF_PSHIP：航空战第一阶段 / 防守时的舰队防空与击坠 / 夜间航空攻击 /
//       夜间瑞云 CI 照玩家舰的规则，其余静态量由编译层按玩家舰算；我方应急修理不发动、没有特殊攻击）、敌方一侧的噴式机 / 隼 / 夜间瑞云、不是空母的舰带噴式机，
//       按「阶段 + 舰（+ 格位）」取随机数流（与 JS 的 keyed 流同构，寻优器的配对比较需要它）。
// 不覆盖（由 JS 编译层在提交前检查，遇到就拒绝）：我方联合舰队（引擎里不存在）；陆航 / 支援 / 演习里还拒绝的情形见 README「第 8 块」。
//
// 写法约束（为了三个目标逐位相同、并且 N 卡 OpenCL 能编）：
//   - 只用 C 的公共子集：结构体 + 函数，没有类 / 模板 / 递归 / 动态内存；
//   - 不做浮点除法（OpenCL 的除法默认不是严格舍入，见第 1 步），概率比较一律写成乘法，血量比例一律用整数；
//   - 开方只用来取整数部分，并用整数乘法校正（k_isqrt / k_floor_csqrt），所以各设备开方的末位差异不影响结果；
//   - 禁止把 a*b+c 合并成 FMA（OpenCL: FP_CONTRACT OFF；nvcc: -fmad=false；MSVC: fp_contract(off)）。
//   - 浮点字面量都带 f 后缀（js/gen_f64.js 靠正则把本文件转成双精度版）；十六进制常量以 u 结尾。
//   - 第 5 块：有两处的开方要带小数（PT 的伤害公式 0.3X + √X + 10、夜战打集积地时超过上限的部分）。这两处用 k_fsqrt：单精度版用
//     64 位整数算出「正确舍入」的单精度平方根（不依赖各设备 sqrt 的末位），双精度版（只在 CPU 上跑，对拍用）直接用 sqrt，与 JS 逐位相同。
//
// 取整的三种写法（第 3 块定的规矩）：
//   - 确定的量（会进事件、要与 JS 引擎逐事件一致的）：照 JS 的运算顺序用浮点乘法写，双精度版与 JS 逐位相同；
//   - 「整数 × 两位小数」落在整数上的情形很常见的量（击坠数、触接倍率）：用整数算，或由编译层用双精度算成表；
//   - 依赖机数的量（制空值、空袭攻击力：里面有 √机数）：编译层按机数做成表。
// 第 9 块之一（2026-12-20，用户 2026-12-19 定）改了第一条：能写成有理数的式子一律用整数比例运算算「数学上的精确值」，不再复现 JS 双精度的落点误差——
//   命中项 / 命中率 / 暴击率 / 燃料惩罚（k_hcap / k_hitcrit）、暴击 × 熟练度倍率（k_crit100）、弹着观测 / CI / 徹甲弹倍率、观测项、上限前攻击力（k_capq：基本攻击力
//   是两位以内的小数时）、史实补正、带装甲减少的反潜伤害（编译层的表）、PT 命中项（编译层的表）、警戒阵、陆航一击 / 对潜支援（攻击力 × 10^6）、舰队防空（k_fleet_aa / k_fat，
//   没有 255 的上限）。双精度版也走同样的整数式（这些地方单 / 双精度逐场相同）。保留浮点的只剩真无理数 / 连续随机数 / 多位有理数：
//   夜战的命中项（2√Lv + 1.5√运）、带 √★ 改修的攻击力、PT 伤害的 √X、特殊攻击的倍率、集积地的上限后补正、空袭特殊补正的 raw 表、陆航反潜的 Mod_ASW，
//   以及双精度版专用的三处（k_floor_csqrt / k_capfloor / 雷击上限照 JS 用 sqrt：对拍用，JS 引擎删除时去掉）。详见 README「第 9 块之一做了什么」
// 第 9 块之一（续，9a-2）：集积地的上限后补正也取精确值——编译层用 BigInt 算 m = N / D（约分后各 < 2^62），内核用 128 / 256 位的整数比较求
//   floor(V × …)（k_dep_day / k_dep_dmg / k_dep_night；昼战：floor(上限后) × 观测 × 徹甲弹 × m、重装甲取整、暴击、伤害；夜战：floor(上限后(有理数) × m)，
//   超过上限的 √ 也是整数比较）；空袭的特殊补正（集积地 1.5 / 2.4 等）的 raw 表由编译层存一个让单 / 双精度乘法都取到精确值的数。
//   「是不是两位小数」改由编译层判定（S_X2 / AI_X2 / TP_X2 的位），去掉了单精度容差的 k_is2。PT 命中项的表换成倍率的精确有理数（k_r63 + k_fdiv）。
//   仍保留浮点的：上述无理数 / 连续随机数；上限前不是两位小数的夜战打集积地（多位小数 / √★）、特殊攻击打集积地。详见 README「第 9 块之一（续）做了什么」
//
// 「对同一配装不变的东西」全部由 JS 编译层预先算好放进参数块（下面的 S_* / L_* / M_* 偏移），内核里只剩每场都要变的部分。
// JS 侧直接解析本文件里的 #define 得到偏移，所以偏移只在这里定义一次。
#if defined(__OPENCL_VERSION__)
  #pragma OPENCL FP_CONTRACT OFF
  typedef uint u32;
  typedef ulong u64;
  typedef long i64;
  #define KFN static
  // 航空战的几个大函数在 OpenCL 下默认不内联：全部内联成一个函数时 Intel 核显的编译器（IGC）会崩溃（Access violation；
  // 试过逐个放回内联，五个里放回任何一个都崩）。N 卡的 OpenCL 编译器没有这个问题，而不内联在它上面要慢约 2 成，
  // 所以按它特有的扩展宏认出来后照常内联。只影响代码的组织方式，不影响结果（各后端仍逐位相同）。
  // 第 7 块验收时（2026-12-20）：k_jet_assault / k_special_roll / k_subf_shot / k_cv_night_air 四个改回 KFN（内联）——第 7 块的内核在 UHD 770 上
  // 不内联的函数有 11 个时会间歇地让 GPU 挂住（同一批反复跑，每轮约 15%~30% 的概率卡死、TDR 之后这个进程的结果全错；第 6 块下的内核不会）。
  // 试过的写法：全部内联 / 只留航空战五个不内联 / 再内联这四个 → 都不挂、40 个批逐字相同；只内联航空战五个、只内联 k_oasw(+k_asw_attack)
  // → H-6 的结果确定性地错（IGC 编错）或照样挂住。改 KFN_BIG 之前在 UHD 770 上把全部批各跑几轮（见 README「第 7 块踩过的坑」）。
  #ifdef cl_nv_pragma_unroll
    #define KFN_BIG static
  #else
    #define KFN_BIG static __attribute__((noinline))
  #endif
  #define KP __global const float*
  #define KO __global u32*
  #define KFLOOR(x) floor(x)
  #define KSQRT(x) sqrt(x)
#elif defined(__CUDACC__)
  #include <math.h>
  typedef unsigned int u32;
  typedef unsigned long long u64;
  typedef long long i64;
  #define KFN __device__ static inline
  #define KFN_BIG KFN
  #define KP const float*
  #define KO u32*
  #define KFLOOR(x) floorf(x)
  #define KSQRT(x) sqrtf(x)
#else
  #include <math.h>
  #pragma fp_contract(off)
  typedef unsigned int u32;
  typedef unsigned long long u64;
  typedef long long i64;
  #define KFN static inline
  #define KFN_BIG KFN
  #define KP const float*
  #define KO u32*
  #define KFLOOR(x) floorf(x)
  #define KSQRT(x) sqrtf(x)
#endif

// 1 = 本文件被 js/gen_f64.js 转成了双精度版（转换时把下面这一行的 0 换成 1）：k_fsqrt 直接用 sqrt
#undef K_F64
#define K_F64 0

// 事件点：默认什么都不做。逐事件对拍工具（native/trace.cpp）把它定义成记录，用来和 JS 引擎逐次攻击地比较确定的量。
//   kind 1 = 命中判定（a = 命中率 %，b = 暴击率 %）
//   kind 2 = 伤害结算（a = 上限后攻击力 × 100，b = floor(攻击方弹药 %)）
//   kind 3 = 对空射击（phase = 来袭飞机的格位 + 8 ×（第二轮），side = 飞机一方，ai = 飞机的母舰，ti = 迎击舰；
//            a = 加重对空 × 1024 + floor(舰队防空 × 回避补正)，b = 保证击坠数 × 1024 + 对空 CI 的变动补正 × 100）
//   kind 4 = 制空（phase = 第几轮，ai = 制空状态，a = 我方制空值，b = 敌方制空值）
//   kind 5 = 观测项（side / ai = 炮击方，ti = 目标，a = 观测项，b = 该侧的制空状态）
//   kind 6 = 对空 CI 发动（side = 防空一方，ai = 发动舰，a = 对空 CI 种类，b = 变动补正 × 100）
//   kind 8 = 夜袭 CI 的判定量（第 6 块；phase = 9，ai = 空母，ti = 目标，a = CI 项，b = 在机的夜间机格数：
//            夜战 + 8 × 夜攻 + 64 × 夜爆 + 512 × 光电管彗星 + 4096 × 其它（岩井爆战 / Swordfish））
//   kind 9 = 夜间航空攻击的基本攻击力（phase = 9，a = round(基本攻击力 × 100)（含夜间触接），b = 目标是陆上型）
//   kind 10 = 战爆连合 CI 的候选种类（phase = 1，side / ai = 炮击方，ti = 目标，a = 位图：1 噴戦噴爆噴爆、2 噴戦噴爆、4 噴戦爆攻、
//            8 战爆攻、16 爆爆攻、32 爆攻；空母在制空确保 / 优势、没有大破、目标不是陆上型时记）
//   kind 11 = 立体攻击的候选（第 6 块下；phase = 1，side / ai = 炮击方，ti = 目标，a = 位图：1 瑞雲立体攻击、2 海空立体攻击；
//            伊势改二 / 日向改二在制空确保 / 优势、没有大破、有候选时记）
//   kind 12 = 夜间瑞云 CI 的判定（phase = 3，ai = 攻击者，ti = 0，a = CI 项，b = round(倍率 × 100)）
//   kind 13 = 舰娘特殊攻击 / 潜水舰队攻击的发动判定（phase = 1 昼 / 3 夜，ai = ti = 0，a = 发动率（%，没有封顶），b = 种类：
//            1 Nelson、2 长门、3 Colorado、4 大和三舰、5 大和二舰、6 Richelieu、7 Queen Elizabeth、8 金刚级夜战突击、9 潜水舰队攻击；
//            全部发动条件（阵型 / 站位 / 损伤 / 弹药 / 对面有水面舰 / 次数）都满足、真的掷骰时才记）
//   对空射击（kind 3）的 phase 再加 16 = 噴式强袭里的对空射击（没有对空 CI、没有保证击坠：b = 100）
//   命中 / 伤害的 phase：1 = 昼战炮击，2 = 闭幕雷击，3 = 夜战，4 = 先制反潜，6 = 炮击里的反潜，7 = 夜战里的反潜（夜战点 = 正常的
//   反潜攻击；普通夜战 = 只有擦伤，攻击力记 1），8 = 开幕雷击，5 + 8 ×（第二轮）+ 16 × 格位 = 开幕空袭，
//   9 = 我方空母的夜间航空攻击，10 = Ark Royal 的 Swordfish 夜战，11 + 16 × 格位 = 噴式强袭，
//   12 = 特殊攻击的一发（昼），14 = 特殊攻击的一发（夜），15 = 潜水舰队攻击的一发（昼），16 = 同（夜）；side = 攻击方（0 我方）；
//   伤害结算的 a = 攻击力 × 100（乘过史实补正之后；打 PT 时是 PT 公式的结果），b = floor(弹药 %) + 128 × round(爆雷的装甲减少量 × 1000)
//   + 4194304 ×（目标带着生效的北方迷彩）；
//   kind 14 = 敌联合舰队的夜战对手（第 7 块；phase = 3，a = 0 主力 / 1 护卫，b = 护卫舰队的得分 × 10；主力全灭时 b = 999）
//   kind 15 = 敌联合舰队这场战斗的第 phase 个阶段是哪一个（a = 1 航空战、2 先制反潜、3 开幕雷击、4 对护卫的炮击、5 闭幕雷击、
//            6 对主力的炮击、7 对两个舰队的炮击、8 夜战（对主力）、9 夜战（对护卫））
//   敌联合舰队的三轮炮击里，命中 / 伤害 / 发动判定（kind 1 / 2 / 13）的 phase 再加 16（对护卫）/ 32（对主力）/ 48（对两个舰队）：
//   炮击 1、炮击里的反潜 6、特殊攻击的一发 12、潜水舰队攻击的一发 15、昼战的发动判定 1
//   第 8 块（下之一）：支援舰队。kind 20 = 到达判定（phase = 0 道中支援 / 1 决战支援，+ 2 = 到达了；a = 到达率 × 100）、
//            kind 21 = 航空支援的制空（phase = 0 航空支援 / 1 对潜支援，ai = 制空状态，a / b = 支援舰队 / 敌方的制空值）、
//            kind 22 = 航空支援第二阶段的对空射击（phase = 支援舰 × 8 + 格，ti = 迎击舰，a = 加重对空 × 1024 + floor(舰队防空 × 回避补正)）、
//            kind 23 = 到达之后做什么（phase = 0 道中 / 1 决战，ai = 支援的种类 1 炮击 / 2 雷击 / 3 航空 / 4 对潜，a = 0 不攻击 / 1 炮击·雷击 / 2 航空（打水面舰）/ 3 对潜）；
//            命中 / 伤害（kind 1 / 2）的 phase：176 炮击支援、177 雷击支援（ai = 支援舰）、178 航空支援、179 对潜支援（ai = 支援舰 × 8 + 格）
//   ai / ti = 攻击者 / 目标的站位（敌联合舰队：主力 0~5、护卫 6~11；夜战对手是护卫时护卫的站位是 0~5）。
//   事件点所在的函数里都有 Sim* s，s->ctx = ((节点 * 64 + 敌编成序号) * 16 + 敌阵型) * 8 + 我方阵型（阵型是引擎的编号：敌方 1~6 / 11~14，
//   我方 1~6），夜战对手是护卫舰队时再加 2^28
//   K_EVT_ON = 事件点是否打开：打开时每次炮击都算观测项（供对拍），平时只在可能发动弹着观测 / CI 时才算
#ifndef K_EVT
  #define K_EVT(kind, phase, side, ai, ti, a, b)
  #ifndef K_EVT_ON
    #define K_EVT_ON 0
  #endif
#else
  #ifndef K_EVT_ON
    #define K_EVT_ON 1
  #endif
#endif

// ---- 每艘舰的静态参数块（我方 / 敌方同一布局，全是 float；整数值都小于 2^24，可以精确存放）----
#define S_MAXHP 0
#define S_ARMOR 1
#define S_RANGE 2
#define S_FLAGS 3
#define S_KEY 4          // 随机数流的舰键：我方 = rosterId，敌方 = 0x800000 + 站位
#define S_DAY_BASE 5     // 基本攻击力：水面舰 = 火力 + 改修 + 5；空母式 = floor((火力 + 雷装 + floor(爆装 × 1.3) + 改修) × 1.5) + 55
#define S_DAY_FIT 6      // 口径适重的火力补正（昼）
#define S_DAY_ACC 7      // floor(90 或 77 + 2√Lv + 1.5√运 + 装备命中 + 改修命中)
#define S_DAY_FITACC 8
#define S_AP_POW 9       // 徹甲弹对重装甲目标的威力 / 命中倍率（没有则 1）
#define S_AP_ACC 10
#define S_TORP_BASE 11   // 雷装 + 改修 + 5
#define S_TORP_ACC 12    // 85 + 2√Lv + 1.5√运 + 装备命中 + 改修命中 + 深海固有雷击命中（未取整）
#define S_NIGHT_BASE 13  // 火力 + 雷装 + 夜战改修
#define S_NIGHT_FIT 14
#define S_NIGHT_ACC 15   // 2√Lv + 1.5√运 + 装备命中 + 夜战改修命中（不含 69 / 74）
#define S_NIGHT_FITACC 16
#define S_CI_BASE 17     // CI 项的静态部分（运 / Lv 项 + 见张员）
#define S_NGEN_DEN 18    // 通用夜战特殊攻击：种别系数（0 = 用固定概率）
#define S_NGEN_FIXED 19  //   固定概率（连击 0.99；0 = 没有特殊攻击）
#define S_NGEN_HITS 20
#define S_NGEN_MULT 21
#define S_NGEN_ACC 22
#define S_NDD_N 23       // 驱逐专用 CI 条目数（0~4），按判定顺序
#define S_NDD 24         //   每条 4 个数：种别系数、倍率、命中倍率、Lv80 以上两发的概率（0 = 不判定）
#define S_EVA_SHELL 40   // 回避项（炮击），下标 = 自己的阵型 - 1；[5] = 梯形阵对复纵阵
#define S_EVA_TORP 46    // 回避项（雷击），下标 = 自己的阵型 - 1
#define S_EVA_NIGHT 51   // 回避项（夜战）
#define S_EVA_NIGHT_SL 56 // 回避项（夜战，自己开着探照灯）
#define S_FUEL_DAY 61    // 一场普通战斗消耗的燃料百分点（回避的燃料惩罚按百分比算，与 JS 引擎同一个量）
#define S_OBS_L 62       // 观测项：floor(√运)
#define S_OBS_MASK 63    //   可用的弹着观测种类（位图，下标 = M_OBS 的条目，按判定顺序）
#define S_FMAX 64        // 燃料 / 弹药上限（整数单位）。油弹的账按整数单位记：每战扣的本来就是整数，成本、弹药补正都由它精确得出
#define S_AMAX 65
#define S_FUEL_U 66      // 一场普通战斗消耗的燃料单位数
#define S_AMMO_U 67      //                   弹药单位数
#define S_AMMO_NIGHT_U 68 // 带夜战时的弹药单位数
#define S_MARRIED 69     // 已婚（Lv >= 100）：补给量打 85 折
#define S_COSTOFF 70     // 本舰成本表在配装参数块 L_COST 区里的起始下标（每个 HP 值 K_COSTW 个数）
#define S_EVA_AIR 71     // 回避项（航空战：不看阵型、不含改修回避）
#define S_FUEL_NS 72     // 夜战点（开幕即夜战）一战的燃料百分点
#define S_FUEL_NS_U 73   //                         燃料单位数
#define S_AMMO_NS_U 74   //                         弹药单位数
#define S_UR_N 75        // 携带的洋上补给（装备 146）数量
#define S_UR_F 76        // 洋上补给 1 / 2 / 3 个时每次补的燃料单位数 floor(上限 × 0.25 / 0.36 / 0.47)
#define S_UR_A 79        //                              弹药单位数
#define S_DC_N 82        // 应急修理的数量（0~4），按发动顺序排：补强增设栏在前，其余按格位
#define S_DC_K 83        //   各自的种类：1 = 要员，2 = 女神
#define S_OBS_E16 87     // 观测项：1.6 × 装备索敌（制空确保时用）
#define S_OBS_E12 88     //         1.2 × 装备索敌（航空优势时用）
#define S_NLOS 89        // 素索敌（不含蓝字；弹着观测的舰队索敌用）
#define S_ADJAA 90       // 加重对空，下标 = 来袭飞机的对空射击回避等级（0~3：× 1 / 0.6 / 0.5 / 0.4，已取整）
#define S_FAA 94         // 舰队防空里本舰的部分
#define S_AARB 95        // 对空喷进弹幕的发动率（0 = 没有）
#define S_AACI_N 96      // 对空 CI 条目数
#define S_AACI_OFF 97    //   条目在表池里的下标（每条 AC_N 个数，按优先级排好）
#define S_PROF_OFF 98    // 熟练度表在表池里的下标（-1 = 没有）：[在机格掩码] × PR_N
#define S_AR 99          // 空袭点的消耗，每种 3 个数（燃料百分点、燃料单位、弹药单位）× K_ARKINDS 种（见 M_ARKIND）
// 第 4 块：反潜。反潜表按「在机格的位图」查（canAttackSub / canOASW / 攻击力里的装备对潜都只看哪些格还有飞机；旋翼机 / 对潜哨戒机
// 不参加航空战、机数不变，直接算进表里）：每个位图 AW_N 个数
#define S_ASW_OFF 105    // 反潜表在表池里的下标（-1 = 这艘舰任何时候都不能反潜）
#define S_ASW_SYN 106    // 装备协同倍率（声纳 / 爆雷投射机 / 爆雷）
#define S_ASW_ACC 107    // floor(80 + 2√Lv + 1.5√运 + 声纳 / 爆雷的命中项)
#define S_ASW_AR 108     // 爆雷的装甲减少量（Σ √(对潜 - 2) + 海防舰 1）（第 9 块之一起内核只在事件点用它：伤害走 S_ASW_ART 的表）
#define S_EVA_ASW 109    // 回避项（被反潜攻击时），下标 = 自己的阵型 - 1（还没乘梯形阵的后置倍率、没扣燃料惩罚）
#define S_FUEL_SUB 114   // 潜艇点（纯潜艇编成 / 按潜艇点计费的节点）一战的燃料百分点；弹药不消耗
#define S_FUEL_SUB_U 115 //                                                     燃料单位数
#define S_KCLS 116       // 击沉统计的类别（敌舰）：0 = 不计，1 = 补给舰（舰种 15），2 = 潜艇（13 / 14），3 = 空母（7 / 11 / 18）
// 第 5 块：陆上型 / PT / 空袭的特殊补正。敌舰用 S_INST ~ S_AIRDEP，我方用 S_AI_OFF ~ S_AMAGIRI
#define S_INST 117       // 敌舰：陆上型的种类（1 起；0 = 不是陆上型）。种类 = 引擎的 installType，一张图里出现的种类由编译层编号
#define S_PT_EVA 118     // 敌舰（PT 小鬼群）：PT 回避，下标 = 自己的阵型 - 1
#define S_AIRSP 123      // 敌舰：开幕空袭的特殊补正（空母棲姫 / 砲台小鬼）低 / 高两档，各 50%（0 = 没有）
#define S_AIRDEP 125     // 敌舰（集积地）：开幕空袭的补正低 / 高两档，各 50%（0 = 没有）
#define S_AI_OFF 127     // 我方：对陆表在表池里的下标（-1 = 这张图没有陆上型）：[陆上型种类 - 1] × AI_N
#define S_PT_ACCEQ 128   // 我方：打 PT 的命中倍率（装备补正 × 舰种补正 (× 0.7)）的精确值在表池里的下标：[昼 N, 昼 D, 夜 N, 夜 D] 各按 21 位拆三段（k_r63）；-1 = 图里没有 PT
                         // （第 9 块之一是 [昼 / 夜][base 0~191] 的 384 格表；第 9 块之一（续）改成存约分后的分子 / 分母、内核做一次整数除法——同样的精确值，表池省下 372 格 / 舰）
#define S_PT_ACCST 129   //       打 PT 的命中舰种补正（第 9 块之一起内核不再读，只留着给对照）
#define S_PT_DMGEQ 130   //       打 PT 的伤害装备补正（含武装大发的改修补正）
#define S_AMAGIRI 131    // 我方：天雾补正（天雾改二 / 改二丁自己 64、相邻的驱逐 / 海防 32）：打 PT 的命中项加值；> 0 的舰只要还有 PT 就先打 PT
// 第 6 块（上）：我方空母的夜间攻击（canAllyActAtNight 的三类）、蓝字加成的换格
#define S_NCV 132        // 我方：夜间攻击的类别（NCV_*；0 = 不是这三类。普通的我方空母是 0，夜战不行动）
#define S_NCV_OFF 133    //   按在机格位图查的表在表池里的下标：[位图] × NC_N
#define S_NCV_CI 134     //   夜间航空攻击的 CI 项的静态部分（运 / Lv 项；不含见张员）
#define S_NCV_ACC 135    //   2√Lv + 1.5√运 + 装备命中（不含夜战改修命中：夜间航空攻击 / Swordfish 夜战不算改修命中、不算口径适重）
#define S_NCV_BASE 136   //   夜间航空攻击基本攻击力的整数部分（对水面舰）：素火力 + 素雷装 + 蓝字雷装 + 蓝字爆装
#define S_NCV_BASEI 137  //   同上（对陆上型）：素火力 + 蓝字爆装
#define S_NSW_OFF 138    //   Swordfish 夜战的基本攻击力表在表池里的下标：[位图] × 8（对水面舰 × 夜间触接 4 档，对陆上型 × 4 档）
#define S_BONUSF 139     // 我方：蓝字加成要在候选的攻击机格之间换格（1 = 雷装，2 = 爆装）：给在机的、雷装 / 爆装最高的那一格
// 第 6 块（下）：伊势改二 / 日向改二的立体攻击、夜间瑞云 CI、潜水舰队攻击的一发（都只有我方）
#define S_ISE_OFF 140    // 立体攻击表在表池里的下标（0 = 没有）：[在机格位图] -> 1 = 瑞雲立体攻击可以判定 | 2 = 海空立体攻击可以判定
#define S_NZ_OFF 141     // 夜间瑞云 CI 表在表池里的下标（0 = 没有）：[在机格位图] -> 倍率（0 = 不判定）；另要没有中破
#define S_NZ_CI 142      //   夜间瑞云 CI 项的静态部分（运 / Lv 项 + 熟练见张员 8）
#define S_SUBF_DAY 143   // 潜水舰队攻击的一发（昼）：上限前攻击力 = 雷装 + 潜艇鱼雷的改修 + 5
#define S_SUBF_NIGHT 144 //   （夜）：火力 + 雷装 + 潜艇鱼雷的改修（不含夜间触接）
#define S_SUBF_ACCD 145  //   昼的命中项静态部分：85 + 2√Lv + 1.5√运 + 装备命中（夜的用 S_NCV_ACC）
#define S_SUBF_MULT 146  //   上限后倍率 1.2 + 0.04√Lv
#define S_SUBF_SHOTS 147 //   发数：1 = 一发，2 = 两发，3 = 一半的概率两发
// 第 7 块：警戒阵 / 敌联合舰队
#define S_EVX 148        // 回避项的备用列 × 5（炮击 / 雷击 / 夜战 / 夜战（自己开着探照灯）/ 被反潜）：阵型表的 FM_EC_* 指到这里时用
                         // （我方 = 梯形阵对敌联合舰队的回避补正；敌方 = 联合舰队阵型里单舰队阵型没有的回避补正）
#define S_VG_MAIN 153    // 自己的舰队用警戒阵时是不是主力舰（isVanguardMain：4~5 艘时前 2 艘，6 艘时前 3 艘……按舰队的总艘数，与沉没无关）
#define S_VG_DEFS 154    // 自己的舰队用警戒阵时被炮击 / 夜战 / 反潜攻击的命中倍率（getVanguardHitMult：按站位与舰种）
#define S_VG_DEFT 155    //   被雷击的命中倍率
#define S_VG_DD 156      // 舰种是驱逐舰（PT 小鬼群也是）：警戒阵的攻击者打它时命中再乘一个倍率（M_VG_DD）
#define S_CF_DAYBASE 157 // 我方：对敌联合舰队的昼战基本攻击力（S_DAY_BASE 里加了 Mod_CF 的那一份；敌方联合舰队的舰直接并进 S_DAY_BASE）
#define S_CF_DAYACC 158  //   命中项的静态部分（基本命中换成对联合舰队的值；敌方的并进 S_DAY_ACC）
#define S_CF_TORPBASE 159 //  雷击的基本攻击力（加了 Mod_CF；敌方的并进 S_TORP_BASE）
#define S_CF_TORPACC 160 //   雷击命中项的静态部分（基本命中换成对联合舰队的值）
#define S_KEY2 161       // 随机数流的舰键（第二份）：敌联合舰队的护卫舰 = 0x800000 + 护卫舰队里的站位（夜战对手是护卫舰队时引擎把它们重新编成
                         // 站位 0~5），其余的舰与 S_KEY 相同。内核按 s->kofs 取 S_KEY 或 S_KEY2
// 第 8 块（上）：基地航空队打这艘敌舰时用的静态量（只有敌舰；我方 = 0）
#define S_LB_T 162       // 陆航的目标类别（地图里每种（敌舰 id，单舰队 / 联合舰队主力 / 护卫）一类）：配装参数块里命中率表 LB_HIT 的列
#define S_LB_DC 163      // 伤害的类别：0~7 = 对舰（驱逐 / 轻巡 / 水母 / 重巡 / 战舰 / 空母 / 输送 / 其它，lbas.js 的 targetCat），8 = 陆上型，9 = 潜艇（反潜）
#define S_LB_M0 164      // 上限后的随机补正（bossModSpec / instModSpec）：取低档的概率 S_LB_MP，低档 S_LB_M0、高档 S_LB_M1（S_LB_MP = 0 = 没有）
#define S_LB_M1 165
#define S_LB_MP 166
// 第 8 块（下之一）：支援舰队打这艘敌舰时的回避项（只有敌舰；我方 = 0）：[0 炮击支援 / 1 雷击支援 / 2 航空支援][防守方的阵型行 1~6（单舰队）、7 = 敌联合舰队 / 对潜支援（回避补正 1.0）]，
// 编译层直接调引擎的 calcEvasionTerm（PT 小鬼群打炮击 / 雷击支援时用 ptEvaTerm）
#define S_SU_EVA 167
// 第 9 块之一：带装甲减少的反潜攻击的表在表池里的下标（-1 = 没有装甲减少）：见 k_apply_damage 的 art（我方在配装的表池、敌舰在地图的表池）
#define S_ASW_ART 188
// 第 9 块之一（续）：哪些量是两位以内的小数（编译层判定；内核按这些位选整数式还是浮点式——原来内核用单精度的容差猜（k_is2），x ≥ 256 时判错）
#define S_X2 189
#define X2_DAY 1         //   S_DAY_BASE
#define X2_CFDAY 2       //   S_CF_DAYBASE
#define X2_DAYFIT 4      //   S_DAY_FIT
#define X2_DAYFITACC 8   //   S_DAY_FITACC
#define X2_TORP 16       //   S_TORP_BASE
#define X2_CFTORP 32     //   S_CF_TORPBASE
#define X2_NIGHT 64      //   S_NIGHT_BASE（加夜间触接的 0 / 5 / 7 / 9 仍是两位小数）
#define X2_NFIT 128      //   S_NIGHT_FIT
#define X2_SWORD 256     //   Swordfish 夜战的基本攻击力表（S_NSW_OFF）的每一项
#define X2_NGEN 512      //   S_NGEN_MULT（通用夜战特殊攻击 / 潜艇专用 CI 的倍率）
#define X2_NDD 1024      //   S_NDD 第 k 条的倍率：X2_NDD << k（k = 0~3）
#define X2_NZ 16384      //   夜间瑞云 CI 的倍率表（S_NZ_OFF）的每一项
// 第 9 块之四（9d）：敌舰是不是击沉目标（编译层按出击选项 metricTargets.stypes 的舰种集合打标志，整批共用；没给 metricTargets = 0）。
// 内核把「结束时 hp <= 0 的带标志敌舰」按道中 / Boss 战分别计数（输出记录第 27 个字；同 sortie.js 的 trialMetrics.kills）
#define S_KTGT 190
#define S_NPS 191        // 飞机格数（0~K_NSLOT）：有搭载、并且在航空战 / 炮击 / 夜战里有作用的格
#define S_PS 192         // 每格 PS_N 个数
#define K_NSLOT 5
#define K_ARKINDS 2
#define PS_IDX 0         // 装备格位（随机数流的格位键，与 JS 引擎的 equips 下标一致）
#define PS_MAX 1         // 满载机数
#define PS_FLAGS 2       // PF_*
#define PS_APTAB 3       // 制空值表在表池里的下标：[机数 0~满载]
#define PS_STKTAB 4      // 空袭攻击力表（上限后取整）：[机数]；舰攻有两张，先 1.5 倍、后 0.8 倍。
                         // 蓝字加成要换格的候选格（S_BONUSF）后面再接一份「带蓝字加成」的（同样的张数）
#define PS_AAR 5         // 对空射击回避：加重对空等级 + 4 × 舰队防空等级
#define PS_AGUAR 6       // 保证击坠用的回避补正（1 = 不减）
#define PS_CT_TRIG 7     // 触接开始率的分子里本格的部分 floor(√机数 × 索敌)（舰攻为 0）
#define PS_LOS 8         // 装备的索敌值（触接选择率、弹着观测的舰队索敌）
#define PS_CT_MOD 9      // 触接成功时的倍率 × 100（112 / 117 / 120）
#define PS_NR_PROC 10    // 夜间触接的发动率
#define PS_NR_CLS 11     // 夜间触接的等级（0 / 1 / 2 = 命中 <= 1 / 2 / >= 3）
#define PS_STKRAW 12     // 空袭攻击力表（上限后、没有取整；布局同 PS_STKTAB）：只有图里有带空袭特殊补正的目标时才有（-1 = 没有）
#define PS_XTAB 13       // 第 6 块：噴式机（PF_JET）= 噴式强袭表 [0] 钢成本系数 × 10、[1 + 机数] 攻击力 floor(上限(爆装 × √机数 + 25))；
                         // 夜间机（PF_NIGHTP）= 夜间航空攻击表 [0] 对水面舰算进去的装备值（火力 + 雷装 + 爆装）、[1] 对陆上型的（火力 + 爆装）、
                         // [2 + 机数] 按机数的项 A × 机数 + B ×（火力 + 雷装 + 爆装 + 对潜）× √机数 + √改修；都不是则 -1
#define PS_BSTAT 14      // 蓝字加成的候选格：舰攻 = 雷装，其它攻击机 = 爆装（不是候选 = -1）
#define PS_CFTAB 15      // 第 7 块：对敌联合舰队的空袭攻击力表（只有我方、图里有敌联合舰队时才有；没有 = -1）：[0] = 一份表的长度 L，
                         // 然后是 [对主力][对护卫] 各一份、布局同 PS_STKTAB 的表（Mod_CF 在上限之前：主力 -10、护卫 -20）
#define PS_CFRAW 16      //   同上、没有取整的（布局同 PS_STKRAW；只有图里有带空袭特殊补正的目标时才有，没有 = -1）
#define PS_LBFP 17       // 第 8 块（上）：敌舰（图里有基地航空队时）= 陆航看到的敌方制空值表 [机数] floor(对空 × √机数)（侦察机也算；-1 = 没有）
#define PS_N 18
#define S_N (S_PS + K_NSLOT * PS_N)

#define PF_AIRCOMBAT 1   // 有制空值、第一阶段会被击坠（舰战 / 舰爆 / 舰攻 / 水爆 / 水战）
#define PF_ATTACK 2      // 第二阶段被对空射击、第三阶段攻击（舰爆 / 舰攻 / 水爆）
#define PF_LAUNCH 4      // 航空战里起飞（旋翼机 / 对潜哨戒机以外的所有飞机）
#define PF_CVATK 8       // 空母式炮击需要的攻击机（舰爆 / 舰攻）
#define PF_FIGHTER 16    // 舰上战斗机（战爆连合 CI 的「战」）
#define PF_REGDB 32      // 舰上爆击机
#define PF_TB 64         // 舰上攻击机
#define PF_CONTACT 128   // 触接机（舰侦 / 水侦 / 大艇 / 舰攻）
#define PF_OBS 256       // 水侦 / 水爆（弹着观测）
#define PF_NREC 512      // 夜侦
#define PF_AIDB 1024     // 对地舰爆（空母式炮击能不能打陆上型：canCarrierAttackInstallation）
#define PF_BLKDB 2048    // 不能对地的舰爆（含噴式战斗爆击机）：它还在机、又没有对地舰爆在机时，空母式炮击不选陆上型
// 第 6 块
#define PF_JET 4096      // 噴式机（我方空母）：参加噴式强袭、算钢成本
#define PF_JETF 8192     // 噴式战斗机（类型 56）：不在噴式强袭里攻击；战爆连合 CI 的「噴戦」
#define PF_JETB 16384    // 噴式战斗爆击机（类型 57）：第一阶段击坠 × 0.6；战爆连合 CI 的「噴爆」
#define PF_NIGHTP 32768  // 夜间机（夜战 / 夜攻 / 夜爆 / 光电管彗星 / 岩井爆战 / Swordfish）：算进夜间航空攻击的攻击力（表在 PS_XTAB）

#define SF_SHELL 1       // 能参加昼战炮击（射程 > 0）
#define SF_TORP 2        // 素雷装 > 0，能打闭幕雷击
#define SF_NIGHT 4       // 夜战能攻击（火力 + 雷装 > 0 等；空母：深海 nightattack 标志）
#define SF_HEAVY 8       // 是徹甲弹的重装甲目标（重巡 / 战舰 / 正规空母）
#define SF_SL_SMALL 16
#define SF_SL_LARGE 32
#define SF_STAR 64
#define SF_NEED_OPPSL 128 // 深海 nightattack=3：对面开探照灯才在夜战攻击
#define SF_RADAR 256      // 带电探（涡潮损失按带电探的舰数减轻）
#define SF_CARRIER 512    // 空母（空母式炮击：中破 / 没有攻击机就不能炮击；战爆连合 CI）
#define SF_CVB 1024       // 装甲空母：中破仍能炮击
#define SF_NONIGHT 2048   // 我方空母：夜战不能行动（判断「能不能进夜战」时不算数）
#define SF_SAIUN 4096     // 带彩云（T 字不利 -> 反航）
#define SF_SUB 8192       // 潜艇（SS / SSV）：不参加炮击，只能被反潜攻击打到，不会被空袭 / 雷击 / 炮击 / 夜战的水面攻击选中
#define SF_OPTORP 16384   // 能打开幕雷击（甲标的；Lv 10 以上的我方潜艇；深海按 canOpTorp 标志 / elite 以上的潜艇）
#define SF_CVL_NASW 32768 // 深海轻空母（夜战会行动、素对潜 > 0）：夜战里有潜艇就先打潜艇
// 第 5 块
#define SF_INST 65536     // 陆上型（敌）：雷击不选它；不被旗舰庇护、也不替旗舰挡；对陆补正按 S_INST 查
#define SF_PT 131072      // PT 小鬼群（敌）：命中 / 伤害用 PT 的公式
#define SF_NOCVCI 262144  // 空母式炮击、但不是空母（带舰攻 / 舰爆的补给舰、带攻击机的深海陆上型）：没有战爆连合 CI / 弹着观测，夜战按水面舰
#define SF_AMPSUB 524288  // 带内火艇的潜艇：对面还有陆上型时参加炮击，只打陆上型
#define SF_INST1ST 1048576 // 第百一号输送舰：还有陆上型就只打陆上型（炮击、夜战）
#define SF_AOCV 2097152   // 空母式炮击的补给舰：不能炮击（中破 / 攻击机打光）时，对面有潜艇而自己能反潜就仍然排队；反潜的判断在「不能炮击」之前
#define SF_CAMO 4194304   // 我方：装甲里已经含北方迷彩的 +3（只给事件点用）
// 第 8 块（下之二）：敌方一侧的玩家舰（演习的对手；引擎的 isEnemy = true、isAbyssal = false）。阵营上算敌方（随机数的舰键、选目标、士气 / 燃料 1.0、
// 没有击沉保护、没有熟练度）；舰的规则照玩家舰：航空战第一阶段的击坠式、防守时的舰队防空 / 保证击坠 / 固定击坠、夜间航空攻击 / Swordfish 夜战 / 夜间瑞云 CI。
// 编译层按玩家舰的规则算它的静态量（对空 CI 的行、加重对空、先制反潜、开幕雷击、改修 / 蓝字加成……）
#define SF_PSHIP 8388608
#define K_REALCV(fl) (((fl) & (SF_CARRIER | SF_NOCVCI)) == SF_CARRIER)

// 第 6 块：我方空母的夜间攻击。S_NCV 的位（静态）与按在机格位图查的表（S_NCV_OFF）的条目
#define NCV_AIR 1        // 可能做夜间航空攻击（夜战空母 / 带夜间作战航空要员的空母、しまね丸改）：还要「没有中破（装甲空母：没有大破）
                         // 并且有夜战 / 夜攻 / 夜爆在机」（NCF_AIR）
#define NCV_SWORD 2      // Ark Royal 带 Swordfish：还要「没有中破并且有 Swordfish 在机」（NCF_SWORD）
#define NCV_SHELL 4      // 能夜间炮击的空母（Graf Zeppelin、Saratoga、大鹰改二等）：照水面舰的夜战公式，中破也能打
#define NCV_GAMBIER 8    // Gambier Bay Mk.II：能做夜间航空攻击时，对面有潜艇就改打潜艇
#define NCV_ESCORT 16    // 大鹰改二 / 神鹰改二 / 云鹰改二 / 加贺改二护：能做夜间航空攻击而没有水面目标时，退回夜间反潜
#define NC_FLAGS 0       // NCF_*
#define NC_CI 1          // 夜袭 CI 的判定序列：按判定顺序每 3 位一项（M_NCVCI 的下标 + 1；0 = 结束）
#define NC_CNT 2         // 在机的夜间机格数（只给事件点用，编码见 kind 8）
#define NC_N 3
#define NCF_AIR 1        // 有夜战 / 夜攻 / 夜爆在机
#define NCF_SWORD 2      // 有 Swordfish 在机

// 对陆表的条目（我方每艘舰 × 每种陆上型一条；由编译层调引擎的 applyAntiInstallPreCap 等算好）
#define AI_DAY 0         // 昼战的基本攻击力（已含对陆补正；空母式是空母对陆的公式），下标 = min(在机的舰爆格数, 2)
#define AI_POST 3        // 集积地的上限后补正（不是集积地 = 1）
#define AI_NIGHT 4       // 夜战的基本攻击力（已含对陆补正；雷装只对北端上陸姫算），下标 = min(在机的舰爆格数, 2) × 4 + 夜间触接的档（0 没有 / 1 +5 / 2 +7 / 3 +9）
#define AI_NG_DEN 16     // 对这种陆上型的通用夜战特殊攻击（雷装当作没有；潜艇的专用 CI 不发动）：同 S_NGEN_*
#define AI_NG_FIXED 17
#define AI_NG_HITS 18
#define AI_NG_MULT 19
#define AI_NG_ACC 20
#define AI_FLAGS 21      // 1 = 驱逐专用 CI 对它也判定（要带主炮）
#define AI_DAY_CF 22     // 第 7 块：昼战的基本攻击力（对敌联合舰队里的陆上型：Mod_CF 加在对陆补正之前），下标同 AI_DAY
// 第 9 块之一（续）：集积地的上限后补正的精确值 m = N / D（编译层用 BigInt 照 calcDepotPostCapMult 算出的约分后的分子 / 分母，各 < 2^62），
// 各按 21 位拆成三段存（低段在前；每段 < 2^21，float 能精确存放）。AI_POST 的浮点值只用来给精确算法一个初始估计（不是集积地：N = D = 1）
#define AI_PN 25
#define AI_PD 28
#define AI_X2 31         // 第 9 块之一（续）：两位小数的位（编译层判定，逐项）：位 0~2 = AI_DAY[0~2]、3~5 = AI_DAY_CF[0~2]、6~17 = AI_NIGHT[0~11]、18 = AI_NG_MULT
#define AI_N 32

// 反潜表的条目
#define AW_FLAGS 0       // AWF_*
#define AW_DAY 1         // 上限前攻击力的基本部分 2√素对潜 + 1.5 × 装备对潜 + 改修 + 种别常数（8 / 13），昼战（先制反潜 / 炮击）
#define AW_NIGHT 2       //   同上，夜战（有的舰夜里改用爆雷：常数 13）
#define AW_N 3
#define AWF_DAY 1        // 昼战炮击里能打潜艇（没有中破）
#define AWF_DAY_CH 2     //   中破 / 大破时
#define AWF_NIGHT 4      // 夜战里能打潜艇（没有中破）
#define AWF_NIGHT_CH 8   //   中破时
#define AWF_OASW 16      // 能先制反潜
#define AWF_PROF 32      // 炮击里的反潜是航空攻击（我方）：熟练度的命中 / 暴击率 / 暴击伤害生效
#define AWF_SURF1ST 64   // 铃谷 / 熊野航改二：还有水面舰时先打水面舰

// 表池里的对空 CI 条目、熟练度条目
#define AC_PRIO 0        // 判定优先级（小的先掷）
#define AC_PROB 1
#define AC_K100 2        // 变动补正 × 100
#define AC_A 3           // 保证击坠 = floor(A × 回避补正) + B
#define AC_B 4
#define AC_ID 5
#define AC_N 6
#define PR_ACC 0         // 熟练度命中
#define PR_CRIT 1        // 熟练度暴击率（空袭 / 非 CI 的炮击）
#define PR_CDMG 2        // 熟练度暴击伤害倍率
#define PR_CV 3          // 战爆连合 CI 时的（暴击率，暴击伤害倍率）× K_NCVCI 种（顺序同 M_CVCI）
#define K_NCVCI 6
#define PR_N (PR_CV + 2 * K_NCVCI)

// ---- 地图参数块（一批共用）----
#define M_NNODES 0
#define M_ENG 1          // 4 ×（累计概率，倍率）
#define M_FORM 9         // K_NFORM 行 × FM_N。行号（内核里的阵型号）：1~6 = 单舰队的阵型（6 = 警戒阵），7~10 = 敌联合舰队的
                         // 第一 ~ 第四警戒航行序列（引擎的 11~14；主力 / 护卫用同一行），11 = 我方梯形阵对敌联合舰队（allyFormVsCF）
#define K_NFORM 11
#define FM_SHELL 0
#define FM_SHELLACC 1
#define FM_TORP 2
#define FM_TORPACC 3
#define FM_NIGHT 4
#define FM_NIGHTACC 5
#define FM_FLAGPROT 6
#define FM_FLEETAA 7     // 舰队防空的阵型补正 × 100（第 9 块之一起存整数：补正都是两位小数）
#define FM_ASW 8         // 反潜的攻击力补正
#define FM_ASWACC 9      // 反潜的命中补正
#define FM_ASWEVAPOST 10 // 被反潜攻击时回避项的后置倍率（梯形阵 1.4，其余 1）
// 第 7 块：用这个阵型防守时，各种回避项在舰的参数块里的下标（S_EVA_* 的某一列或 S_EVX 的备用列；回避补正相同的阵型共用一列）
#define FM_EC_SHELL 11
#define FM_EC_TORP 12
#define FM_EC_NIGHT 13
#define FM_EC_NIGHTSL 14
#define FM_EC_ASW 15
#define FM_EC_PT 16      // PT 回避（S_PT_EVA 的某一列）
#define FM_N 17
#define M_RW (M_FORM + K_NFORM * FM_N)   // 资源权重：油、弹、钢、铝（逐场成本用）
#define M_OPT_UR (M_RW + 4)        // 1 = Boss 战前使用洋上补给
#define M_TPNODE (M_RW + 5)        // 运输血条的揚陆点：-2 = 这张图没有运输血条，-1 = Boss / 终点，>= 0 = 节点下标
#define M_AMMOMOD (M_RW + 6)       // 弹药补正 floor(弹药 %) / 50：[0~49]（只有带装甲减少的反潜攻击用浮点算伤害时查它）
#define M_PTAIR (M_AMMOMOD + 50)   // 空袭打 PT 的补正：概率，取到的值，否则的值（rollPtAirMod）
// 第 7 块：警戒阵的攻击方补正（引擎写在各攻击函数里的常数；编译层让引擎真的打一次核对过）：[0 主力舰 / 1 警戒舰] × VG_N，
// 然后是「目标是驱逐舰」时命中再乘的倍率 × 3（炮击 / 雷击 / 夜战）
#define M_VG (M_PTAIR + 3)
#define VG_SHELL 0       // 昼战炮击的攻击力补正（代替阵型的）
#define VG_SHELLACC 1    //   命中补正
#define VG_TORPACC 2     // 雷击的命中补正（攻击力照阵型表）
#define VG_ASW 3         // 反潜的攻击力补正
#define VG_ASWACC 4      //   命中补正（不被阵型相克抵消）
#define VG_NIGHT 5       // 夜战的攻击力补正
#define VG_NIGHTACC 6    //   命中补正
#define VG_N 7
#define M_VG_DD (M_VG + 2 * VG_N)
// 敌联合舰队的常数（constants.js 的 CF_BATTLE）
#define M_CF (M_VG_DD + 3)
#define CF_AAMOD 0       // 对空射击的 Mod_CF × 100（主力 / 护卫）：比例击坠 floor(加重对空 × Mod_CF / 400 × 机数)、固定击坠 floor(和 × Mod_CF × K × 0.75 / 8)
#define CF_AAMODF 2      //   同上的浮点值（第 9 块之一起内核不再读：双精度版也用整数式）
#define CF_SELSHELL 4    // 「对两个舰队的炮击」里先选主力舰队的概率
#define CF_SELTORP 5     // 闭幕雷击里先选主力舰队的概率
#define CF_AIRACC 6      // 我方空袭的基本命中（对主力 / 对护卫）
#define CF_NS 8          // 夜战对手的得分 × 10：门槛、无伤 / 小破、中破、护卫旗舰活着
#define CF_AIRTB 12      // 舰攻打联合舰队里的陆上型（雷装当 0）的上限前攻击力：[对主力 1.5 倍 / 0.8 倍][对护卫 1.5 倍 / 0.8 倍]
#define CF_N 16
#define M_NODES (M_CF + CF_N)      // 每个节点 ND_N 个数
#define ND_TYPE 0        // 0 = 道中战，1 = Boss，2 = 不战斗的经过点（空白 / 资源点；资源收入由 JS 按经过次数另算），
                         // 3 = 夜战点（开幕即夜战），4 = 涡潮，5 = 空袭点，6 = 航空战点（两轮航空战）
#define ND_DEADEND 1
#define ND_NIGHT 2       // 道中点进夜战：1 = 节点自带，2 = 用户选项指定的（抽到纯潜艇编成时不进）
#define ND_NCOMPS 3
#define ND_COMPOFF 4     // 该节点第一个敌编成块在地图参数块里的下标
#define ND_WTOTAL 5      // 敌编成权重合计
#define ND_GOAL 6        // 不战斗的终点（到达即算过关，如 1-6 的 N）
#define ND_BEFOREGOAL 7  // 紧挨终点的战斗点：僚舰大破也可以进击（旗舰大破仍然撤退）
// 涡潮节点复用三个槽位：
#define ND_WP_AMMO 3     //   1 = 掉弹药，0 = 掉燃料
#define ND_WP_TAB 4      //   损失表在地图参数块里的下标：[强涡潮 0/1][带电探舰数 0~6][现有单位数 0~K_UMAX-1] -> 损失的单位数
#define ND_WP_STRONG 5   //   强涡潮的概率（没有强弱之分时为 0）
// 空袭点复用一个槽位：
#define ND_ARKIND 2      //   消耗的种类（S_AR 的下标）
#define ND_COSTK 8       // 油弹消耗的算法：0 = 抽到纯潜艇编成时按潜艇点（燃料 8%、弹药 0），1 = 总是按普通战斗（Boss / normalCost），
                         // 2 = 总是按潜艇点（6-3 的 B）。空袭点 / 夜战点有自己的消耗，不看它
#define ND_N 9
#define K_MAXNODES 40
// 航空战用的小表
#define M_AIRC (M_NODES + K_MAXNODES * ND_N)   // 制空状态 1~5 各 2 个数：C / 3、C / 4（我方第一阶段击坠率用）
#define M_OBS (M_AIRC + 10)      // 弹着观测 5 种 × 4 个数（种别系数、威力倍率、命中倍率、发数），按判定顺序
#define M_CVCI (M_OBS + 20)      // 战爆连合 CI K_NCVCI 种 × 3 个数（种别系数、威力倍率、命中倍率），按判定顺序：
                                 // 噴戦噴爆噴爆、噴戦噴爆、噴戦爆攻、战爆攻、爆爆攻、爆攻
#define M_NCVCI (M_CVCI + 3 * K_NCVCI)   // 夜袭 CI（rollCarrierNightCI）出现的（种别系数，倍率）对，最多 7 种；各舰按位图存判定序列（NC_CI）
#define M_ISE (M_NCVCI + 14)     // 立体攻击（第 6 块下）：瑞雲立体攻击的（种别系数，威力倍率，命中倍率），海空立体攻击的同三项
#define M_NZ (M_ISE + 6)         // 夜间瑞云 CI：种别系数、命中倍率
// 第 9 块之一：舰队防空的回避补正 × 100（AAR_FLEET：[飞机的舰队防空回避等级 0~3]）。原来的表 M_FAT（floor(舰队防空 × 回避补正)，舰队防空 0~255 一格，
// 照 JS 的双精度式算、超过 255 截断）去掉了，改成内核里的整数式 k_fat（数学上的精确值，没有上限）
#define M_AARF (M_NZ + 2)
// 第 8 块（上）：基地航空队的地图级常数（与配装无关）
#define K_LBFPMAX 1024                   // 一个基地的制空值之和（陆偵补正之前）的上限（编译层检查）
#define M_LBFPM (M_AARF + 4)    // floor(和 × 陆偵的制空补正)：[0 = × 1.15 / 1 = × 1.18][和 0~K_LBFPMAX-1]，编译层照 JS 用双精度算
#define M_LBROT (M_LBFPM + 2 * K_LBFPMAX) // 旋翼机 / 连络机的第一阶段击坠系数（ROTOR_K）：[制空状态 1~5] × (K1, K2)
#define M_LBRL (M_LBROT + 10)            // 基地空袭的资源损失 round(0.9 × 伤害 + 0.1)：[伤害 0~199]
#define K_LBRF 2
#define M_LBRF (M_LBRL + 200)            // 基地空袭发生率的路线系数（routeFactors）：K_LBRF ×（系数，节点下标 × 4（-1 = 空））：
                                         // 进 Boss 之前经过了其中任何一个节点就乘这个系数；系数 0 = 没有这一条
#define K_LBRC 4                         // 基地空袭的敌编成数上限
#define K_LBRS 24                        // 一个空袭编成里带飞机的格数上限
#define M_LBRCN (M_LBRF + 5 * K_LBRF)    // 基地空袭的敌编成数（0 = 这张图（这个海域阶段）没有基地空袭）
#define M_LBRC (M_LBRCN + 1)             // 每个编成 RC_N 个数
#define RC_CUMW 0        // 累计权重
#define RC_EFP 1         // 敌方制空值（编成满载，Σ floor(对空 × √机数)）
#define RC_NS 2          // 带飞机的格数（引擎的 eSlots：按舰、按格位）
#define RC_SL 3          // 每格 RQ_N 个数
#define RQ_N0 0          //   机数
#define RQ_S 1           //   max(爆装, 雷装)
#define RQ_TAB 2         //   floor(S × √机数 + 25) 的表在地图参数块里的下标（[机数]）
#define RQ_N 3
#define RC_N (RC_SL + K_LBRS * RQ_N)
// 第 8 块（下之一）：支援舰队的地图级常数：航空支援 / 对潜支援的基本命中（AIR_SUPPORT_ACC / ASW_SUPPORT_ACC），
// 然后是暴击率 floor(c × √(上限后的命中项)) + 1 的表 [c：0 炮击支援 1.0 / 1 雷击支援 1.2 / 2 航空支援 / 3 对潜支援][命中项 0~96]（编译层照 JS 用双精度算）
#define M_SU (M_LBRC + K_LBRC * RC_N)
#define M_SUCRIT (M_SU + 2)
// 第 8 块（下之二）：1 = 演习（pvp.js 的一场单独的战斗：编译层编成「出击点 -> 节点 0（Boss）」的一个节点的图，节点 0 的唯一敌编成是对手；
// 对手的阵型、进不进夜战、我方开战时的 HP 在配装参数块的 L_PVP，见 k_sim_one）
#define M_PVP (M_SUCRIT + 4 * 97)
// 第 9 块之五（9e）：经验校准（useEmpirical）的「深海潜艇在梯形阵的雷击命中补正」× 10000（combat.js runTorpedoPhase 的 getEmpiricalEnemyEchelonTorpAcc：
// 敌方、深海舰、潜艇、攻击方阵型 4 时把阵型的雷击命中补正换成它）；0 = 不换（useEmpirical = false 或引擎没有这个校准值）
#define M_ETORP4 (M_PVP + 1)
#define M_COMPS (M_ETORP4 + 1)
// 敌编成块
#define C_CUMW 0         // 累计权重
#define C_NSHIPS 1       // 用到的站位数（单舰队 = 舰数；敌联合舰队 = 6 + 护卫的舰数：主力在站位 0~5、护卫在 6~11，主力不满 6 艘时中间空着）
#define C_HASBB 2        // 有战舰（敌联合舰队：主力舰队里有）
#define C_NFORMS 3
#define C_FORMS 4        // 5 ×（阵型，累计概率）。阵型是引擎的编号：1~6，敌联合舰队 11~14
#define C_PURESUB 14     // 1 = 全是潜艇（潜艇点的消耗、不进夜战的判断；敌联合舰队：主力和护卫都算）
#define C_ALLPT 15       // 全是 PT 小鬼群（specialAttacks.js 的 isPtImp：旗舰的特殊攻击不发动）：位 0 = 整个敌舰队，
                         // 位 1 = 敌联合舰队的主力，位 2 = 护卫（特殊攻击看的是这一轮炮击 / 夜战面对的那个舰队）
#define C_EXIST 16       // 存在的敌舰（站位的位图）
#define C_CF 17          // 敌联合舰队：主力的舰数（0 = 单舰队）
#define C_CTORD 18       // 触接机的判定顺序（命中高的在前，同命中按舰 / 格的顺序）：舰 × 8 + 飞机格序号，-1 结束
#define K_MAXCT 24
#define C_SHIPS (C_CTORD + K_MAXCT)
#define K_NE 12          // 敌方的站位数上限（第 7 块：敌联合舰队 6 + 6）
#define C_N (C_SHIPS + K_NE * S_N)

// ---- 配装参数块（每个配装一块）----
#define L_NSHIPS 0
#define L_NIGHT_BOSS 1
#define L_RETREAT 2      // 道中有舰大破就撤退
#define L_HASBB 3
#define L_COND 4         // 6 个初始士气
#define L_FORM 10        // 每个节点我方想用的阵型（1~6；6 = 警戒阵）。合法性按当时还浮着的舰数在内核里修正：<= 3 艘只能单纵，轮型要 >= 5 艘
// 分歧状态表（js/routes.js 探测得到）：状态 0 = 出击点。每个状态 RS_N 个数：所在节点（出击点为 -1），然后 K_MAXEXIT ×（累计概率，下一状态；-1 = 无路）。
// 用「状态」而不是「节点」做下标，是因为有的分歧取决于之前走过哪里：同一个节点在不同来路下是不同的状态。
#define K_MAXSTATES 32
#define K_MAXEXIT 4
#define K_NVCAP 2        // 第 9 块之一：同一个战斗点在一场出击里最多进几次（战斗骰子的根按进入次数 nv 取；超过的路线由编译层拒绝）
#define RS_N (1 + 2 * K_MAXEXIT)
#define L_ROUTE (L_FORM + K_MAXNODES)
#define L_SHIPS (L_ROUTE + K_MAXSTATES * RS_N)
// 成本表（js/cost.js 生成）：每艘舰按结束时的 HP 查。每个 HP 值 K_COSTW 个数：是否用桶（0 / 1）、自然入渠折合桶数、综合成本里的修理部分。
// 修理用的油 / 钢是 floor(损伤 × 燃料上限 × 0.032 / 0.06)，在内核里用整数算，不占表。
#define K_COSTW 3
#define K_COSTROWS 768   // 6 艘舰的 (最大 HP + 1) 之和的上限
#define L_COST (L_SHIPS + 6 * S_N)
// K_UMAX = 燃料 / 弹药上限（整数单位）+ 1 的上限：第 6 块（下）从 256 加到 416（大和改二重的弹药上限 400）。
// （第 9 块之一：原来这里有燃料百分比表 L_FPCT（[舰][单位数] = (单位数 / 上限) × 100，编译层照 JS 用双精度算），去掉了——燃料惩罚按整数单位精确算）
#define K_UMAX 416
#define L_DETECT (L_COST + K_COSTROWS * K_COSTW)   // 索敌失败的概率：[存活舰的位图 0~63]
#define L_CTORD (L_DETECT + 64)       // 我方触接机的判定顺序（同 C_CTORD）
#define L_HIST (L_CTORD + K_MAXCT)    // 史实补正：[节点][舰] 的攻击力倍率（1 = 没有）
// 表池：我方各舰的制空值表 / 空袭攻击力表（按机数）、对空 CI 条目、熟练度表、反潜表、对陆表。舰的参数块里存的是相对配装参数块开头的下标。
// 敌舰的同类表放在地图参数块的末尾，下标相对地图参数块开头。
// 第 6 块（下）：舰娘特殊攻击 / 潜水舰队攻击的方案（编译层探测引擎的 rollFlagshipTouch / rollKongouTouch / rollSubFleetAttack 得到）
#define L_SP (L_HIST + K_MAXNODES * 6)
#define SP_ON 0          // 1 = 这支舰队有可能发动特殊攻击 / 潜水舰队攻击（0 = 内核完全不走这些分支）
#define SP_SUP 1         // 潜水舰补给物资的数量（0 = 没有；255 = 不限）
#define SP_SUBFORMS 2    // 潜水舰队攻击：能发动的我方阵型（位图，位 f = 阵型 f；0 = 静态条件不满足：旗舰是 Lv 30 以上的潜水母舰、2 / 3 号舰是潜艇）
#define SP_SUBHAS4 3     //   4 号舰是潜艇
#define SP_SUBRATE 4     //   发动率（%）× 3：攻击的两艘 =（2 号，4 号）/（3 号，4 号）/（2 号，3 号）
#define SP_NPLAN 7       // 旗舰的特殊攻击方案数（0~K_NPLAN），按判定顺序（大和三舰在二舰之前；金刚级的夜战突击排在最后）
#define SP_PLANS 8       // 每条 TP_N 个数
#define K_NPLAN 2
#define TP_KIND 0        // 种类：1 Nelson、2 长门、3 Colorado、4 大和三舰、5 大和二舰、6 Richelieu、7 Queen Elizabeth、8 金刚级夜战突击
#define TP_FORMS 1       // 能发动的我方阵型（位图，位 f = 阵型 f）
#define TP_PHASE 2       // 1 = 昼战能发动 | 2 = 夜战能发动
#define TP_RATE 3        // 发动率（%，引擎的整数值；k_rnd × 100 < 它 = 发动）
#define TP_THR 4         // 6 艘舰各自允许的最重损伤（0 无伤 / 1 小破 / 2 中破 / 3 大破；4 = 沉了也行）
#define TP_NSHOT 10      // 发数（2 或 3）
#define TP_ATK 11        // 各发的攻击者站位 × 3
#define TP_MULT 14       // 各发的倍率：[交战形态 0 同航 / 1 反航 / 2 T 有利 / 3 T 不利] × 3 发
#define TP_ACC 26        // 命中倍率
#define TP_PART 27       // 参加的舰（位图）：发动前要够弹药、发动后多扣弹药
#define TP_NEED 28       // 发动前的弹药门槛（百分点）× 3：昼战 / 夜战 / 夜战点
#define TP_EXTRA 31      // 发动后多扣的弹药（百分点）× 5：普通战斗只打昼战 / 带夜战 / 夜战点 / 按潜艇点计费只打昼战 / 带夜战
#define TP_X2 36         // 第 9 块之一（续）：1 = TP_MULT 全是两位小数（夜战一发的上限前攻击力可以走整数式；编译层判定）
#define TP_N 37
#define SP_N (SP_PLANS + K_NPLAN * TP_N)
// 第 8 块（上）：基地航空队（出击选项 lbas；lbas.js 的 prepareLbas 归一化之后的结果）。中队 = 一个出击的航空队（最多 K_LBSQ 个），每个 4 格；
// 「格」的全局编号 g = 中队 × 4 + 格。防空基地 / 其它基地（只在敌方空袭基地时出现）另放 K_LBXB 个
#define L_LB (L_SP + SP_N)
#define K_LBSQ 3
#define K_LBSL 12
#define K_LBXB 4
#define K_LBT 64         // 目标类别数的上限（S_LB_T）
#define LB_ON 0          // 1 = 这个配装带基地航空队（0 = 内核完全不走陆航的分支）
#define LB_NSQ 1         // 出击的中队数（0~K_LBSQ）
#define LB_NX 2          // 防空 + 其它基地的数目（0~K_LBXB；防空基地在前）
#define LB_RP 3          // 基地空袭的发生率（这个海域阶段 / lbas.raid 的模式；0 = 不发生）
#define LB_RRF 4         // 1 = 发生率乘路线系数（M_LBRF；raid = 'on' 时不乘）
#define LB_DFP 5         // 防空基地的制空值（空袭时防空基地的机数总是出击开始时的机数，所以是常数）
#define LB_SFUEL 6       // 出击消耗（出击开始时按机数一次算好）：燃料、弹药
#define LB_SAMMO 7
#define LB_NDSL 8        // 防空基地的格（引擎的 defSlots：按基地、按格位，有飞机的格）个数
#define LB_DSL 9         //   各自的位置：基地 × 4 + 格（基地是 LB_XB 的下标）× 16
#define LB_SQ 25         // 每个中队 LQ_N 个数
#define LQ_T0 0          //   第一 / 第二波的目标节点下标（-1 = 没有）
#define LQ_T1 1
#define LQ_FOCUS 2       //   1 = 集中（两波同一个节点：第二波开始时机数回到第一波之前）
#define LQ_CORD 3        //   触接的候选顺序（命中高的在前，同命中按格位）× 4：格位
#define LQ_N 7
#define LB_SL (LB_SQ + K_LBSQ * LQ_N)    // 每格 LS_N 个数
#define LS_FL 0          // LSF_*
#define LS_N0 1          // 出击开始时的机数（countPolicy；配置转换中 = 0）
#define LS_MAX 2         // 表的机数上限（= 出击开始时的机数）
#define LS_FPT 3         // 出击制空值表 [机数] floor((对空 + ★ + 1.5 × 迎击) × √机数 + 熟练度)（lbasSortieSlotFP）
#define LS_LBRF 4        // 陆偵的制空补正：0 没有、1 = × 1.15、2 = × 1.18（M_LBFPM 的行 + 1）
#define LS_LBRA 5        // 陆偵的攻击补正：0 没有、1 = × 1.125、2 = × 1.15
#define LS_STEEL 6       // 噴式机每波的钢 ceil(18 × 系数)（0 = 不是）
#define LS_AAR 7         // 对空射击回避：加重对空等级 + 4 × 舰队防空等级（同 PS_AAR）
#define LS_CTT 8         // 触接开始率的分子里本格的部分 floor(√机数 × 索敌) 的表 [机数]（-1 = 不是触发机种）
#define LS_LOS 9         // 索敌（触接的选择率）
#define LS_CTM 10        // 触接成功时的倍率（1.12 / 1.17 / 1.20）
#define LS_CRIT 11       // 暴击率（熟练度 + 1）
#define LS_CDMG 12       // 暴击伤害的熟练度倍率
#define LS_PACC 13       // 熟练度命中（噴式强袭的命中用）
#define LS_LBB 14        // 上限后的陆攻补正（1.8 / 1）
#define LS_ASWLO 15      // 反潜的随机补正 Mod_ASW ~ U(LO, HI)
#define LS_ASWHI 16
#define LS_DTR 17        // 伤害表的行数（1 = 中队里没有陆偵，3 = 按陆偵的攻击补正 0 / 1 / 2 分行）
#define LS_JAT 18        // 噴式强袭的攻击力表 [机数]（-1 = 不参加）
#define LS_DT 19         // 伤害表 × 10（伤害类别 S_LB_DC 0~9；-1 = 打不了）：类别 0~8 = [行][机数] floor(上限 220 后)，
                         // 类别 9（反潜）= [机数] (对潜 + 0.66√★) × √(1.8 × 机数) + 25（还要乘 Mod_ASW、陆偵补正）
#define LS_N 29
#define LSF_ON 1         // 这一格有飞机
#define LSF_ASW 2        // 能反潜（素对潜 7 以上，不是战斗机）
#define LSF_ATK 4        // 攻击机（陆攻 / 大型陆上机 / 舰攻 / 舰爆 / 水爆 / 噴式 / 隼 20 战队）
#define LSF_JA 8         // 噴式强袭（类型 57 / 58）
#define LSF_JETB 16      // 类型 57：第一阶段击坠 × 0.6
#define LSF_ROTOR 32     // 旋翼机 / 连络机（隼 20 战队除外）：第一阶段击坠按 ROTOR_K
#define LSF_CTRIG 64     // 触接的触发机种（舰侦 / 水侦 / 大艇 / 陆偵）
#define LSF_CCAND 128    // 触接的候选（触发机种 + 舰攻）
#define LSF_RECON 256    // 侦察机（基地空袭的地上击破每次至多 1 架）
#define LSF_LBR 512      // 陆偵（LS_LBRF / LS_LBRA 生效）
#define LB_XB (LB_SL + K_LBSL * LS_N)    // 防空 / 其它基地：每个 LX_N 个数
#define LX_KIND 0        // 0 没有、1 防空、2 其它
#define LX_ACT 1         // 基地的行动（3 = 退避：不受地上击破）
#define LX_SL 2          // 每格 LXS_N 个数
#define LXS_N0 0         //   出击开始时的机数
#define LXS_FL 1         //   LSF_ON / LSF_JETB / LSF_ROTOR / LSF_RECON
#define LXS_AB 2         //   对爆击机的击坠范围（%）：确保 / 优势时（低，高），均势时（低，高）；0 / 0 = 没有
#define LXS_N 6
#define LX_N (LX_SL + 4 * LXS_N)
#define LB_HIT (LB_XB + K_LBXB * LX_N)   // 命中率 [格 g][目标类别 S_LB_T]（lbasHitRates 的 hitPct，编译层直接调引擎算）
#define LB_N (LB_HIT + K_LBSL * K_LBT)
// 第 8 块（下之一）：支援舰队（出击选项 support；support.js 的 prepareSupport 之后的结果）。两支：[0] 道中支援、[1] 决战支援，各最多 6 艘
#define L_SU (L_LB + LB_N)
#define SU_ON 0          // 1 = 这个配装带支援舰队（0 = 内核完全不走支援的分支）
#define SU_K 1           // 每支舰队 SK_N 个数
#define K_SUSH 6
#define SK_ON 0          //   1 = 有这支舰队
#define SK_TYPE 1        //   支援的种类：1 炮击、2 雷击（长距离雷击）、3 航空、4 对潜（没有潜艇的点按航空支援打水面舰）
#define SK_ARR 2         //   到达率（0~1）
#define SK_NS 3          //   舰数
#define SK_FUEL 4        //   每次出击的消耗（不论到没到）：燃料、弹药（fullCostOf：已经按已婚 85 折）
#define SK_AMMO 5
#define SK_SH 6          //   每艘 SH_N 个数
#define SH_ATK 0         //     炮击 / 雷击支援里会出手（炮击：gunBase 不是 null；雷击：雷装 > 0）
#define SH_POW 1         //     炮击支援的攻击力 floor(上限 170 后(基本攻击力 × 交战形态 × 阵型))：[交战形态 0~3（s->engId）/ 4 = 夜战点（1.0）][我方阵型行 1~6、7 = 敌联合舰队]
#define SH_PTP 36        //     同上打 PT 小鬼群：floor(calcPtPower(攻击力, 支援舰, 'shell'))
#define SH_ACC 71        //     命中项 floor(命中的基本项 × (阵型的命中补正 × 士气))：[我方阵型行 1~6、7 = 敌联合舰队]（雷击支援用雷击的值）
#define SH_SL 78         //     每格 SL_N 个数（格 = 装备的格位 0~4）
#define SL_FL 0          //       SLF_*
#define SL_MAX 1         //       出击开始时的机数
#define SL_FPT 2         //       第一阶段的制空值表 floor(对空 × √机数) [机数]（在支援舰队的表池里，下标相对配装参数块开头；-1 = 没有）
#define SL_AAR 3         //       对空射击回避：加重对空等级 + 4 × 舰队防空等级（同 PS_AAR）
#define SL_PT 4          //       航空支援的攻击力表 floor(上限 170 后) [机数]：舰攻两份（× 0.8、× 1.5），其它一份（-1 = 不攻击水面舰）
#define SL_PTA 5         //       对潜支援的攻击力表 floor(上限 170 后(floor(floor(0.6 × 对潜) × √机数 + 3))) [机数]（-1 = 不参加对潜支援）
#define SL_N 6
#define SH_N (SH_SL + K_NSLOT * SL_N)
#define SK_N (SK_SH + K_SUSH * SH_N)
#define SU_POOL (SU_K + 2 * SK_N)        // 支援舰队的表池
#define K_SUPOOL 3072
#define SU_N (SU_POOL + K_SUPOOL)
#define SLF_ON 1         // 这一格有飞机
#define SLF_S1S 2        // 航空支援的第一阶段参加（制空值、被击坠）：isAirCombatPlane，旋翼机 / 对潜哨戒机除外
#define SLF_S1A 4        // 对潜支援的第一阶段参加：对潜 1 以上的舰攻 / 舰爆 / 水侦 / 水战 / 水爆 / 旋翼机 / 对潜哨戒机 / 大艇
#define SLF_ATS 8        // 航空支援的攻击机（舰爆 / 舰攻 / 水爆 / 噴式战斗爆击机）
#define SLF_ATA 16       // 对潜支援的攻击机（同 SLF_S1A）
#define SLF_TB 32        // 舰攻（攻击力 × 0.8 / 1.5 各一半；不选陆上型）
#define SLF_JETB 64      // 噴式战斗爆击机（类型 57）：第一阶段击坠 × 0.6
// 第 8 块（下之二）：演习（地图参数块 M_PVP = 1 时才用）。我方阵型 = L_FORM 的第 0 个（编译层已经按舰数修正：<= 3 艘单纵、轮型要 >= 5 艘）
#define L_PVP (L_SU + SU_N)
#define PV_EF 0          // 对手的阵型（引擎的编号 1~6：pvpEnemyFormation 的自动选择或手动指定）
#define PV_NIGHT 1       // 1 = 进夜战（runPvp 的 night 'on'；'off' = 0）
#define PV_HP0 2         // 我方 6 艘开战时的 HP（快照 HP；fullHp 时 = 最大 HP）
#define PV_N 8
// 第 9 块之二（9b）：不撤退时按幸存舰重判分歧。L_RMIX = 表池里 32 格的索引表的下标（0 = 没有展开：只走 L_ROUTE）：[存活位图 >> 1]（旗舰总在）→ 这一类分歧表的
// 行指针表的下标（-1 = 与满编同一类：走 L_ROUTE）；行指针表 [状态] → 这一行（RS_N 个数，格式同 L_ROUTE）的下标。各表共用 L_ROUTE 的状态编号
#define L_RMIX (L_PVP + PV_N)
// 第 9 块之四（9d）：出发时的状态（JS 的 fullHpStart = false，命令行 sim --current-hp）。ST_ON = 0：满状态出发（HP = 最大 HP、油弹满载；原来的写法）；
// ST_ON = 1：每艘舰按 ST_HP（出发时的 HP，1~最大 HP）、ST_FU / ST_AM（出发时的燃料 / 弹药，整数单位）出发。补给成本从出发时的量算起（sortie.js 的 startFuelPct / startAmmoPct），
// 修理照 JS 按「最大 HP − 结束时的 HP」（出发前就有的损伤也算）。舰载机 / 陆航的机数不在这里：出发时的机数就是配装的 slotPlanes / 陆航的 startCounts（满不满状态都一样）
#define L_ST (L_RMIX + 1)
#define ST_ON 0
#define ST_HP 1          // 6 个
#define ST_FU 7          // 6 个
#define ST_AM 13         // 6 个
#define ST_N 19
#define K_POOL 8192
#define L_POOL (L_ST + ST_N)
#define L_N (L_POOL + K_POOL)

// ---- 每场出击的输出 ----
// 两种取法：只要第 0 个字（K_OUT_FLAGS，寻优器的胜率类目标够用），或完整记录 K_OUT 个 u32。
//   [0] bit0 到达 Boss | bit1 道中撤退 | bit2 走进死路 | bit3 Boss 旗舰击沉 | bits4-6 Boss 评价（0 SS,1 S,2 A,3 B,4 C,5 D,6 E；7 = 没到）
//       | bit7 Boss 打了夜战 | bits8-11 战斗次数 | bits12-17 结束时所在节点（63 = 没离开出击点）
//       | bits18-23 结束时大破的舰（位图）| bits24-29 结束时击沉的舰（位图）
//   [1] 第 1~4 号舰结束时的 HP（各 8 位）
//   [2] 第 5~6 号舰 HP | bits16-23 Boss 战击沉敌舰数 | bits24-26 第一战评价（7 = 没打）| bits27-30 用掉的应急修理数
//   [3][4] 进入过的节点（位图，节点下标 0~39）
//   [5]~[8] 各节点的战斗评价：每个节点 3 位、每个字 10 个节点；0 = 没在这里打，1~7 = 评价 + 1
//   [9] 补给：燃料（低 16 位，有符号）| 弹药（高 16 位，有符号）。有舰击沉时可能为负（沉没舰返还它当时带着的油弹）
//   [10] 修理：燃料（低 16 位）| 钢（高 16 位；不含噴式强袭的钢）
//   [11] 资源成本 × 64（有符号定点数）= 权重油 ×（补给油 + 修理油）+ 权重弹 × 补给弹 + 权重钢 ×（修理钢 + 噴式强袭的钢）+ 权重铝 × 5 × 损失的飞机数
//   [12] 综合成本 × 64 = 资源成本 + 桶与自然入渠的折价
//   [13] bits0-3 用桶数 | bits4-31 自然入渠折合桶数 × 2^20
//   [14] bits0-11 损失的飞机数（结束时还浮着的舰；铝 = × 5）| bits12-14 Boss 战的制空状态（1 确保 ~ 5 丧失；0 = 没有：没到 / 终点 / 夜战点）
//        | bits15-21 航空战里击沉的敌舰数（全程合计）| bits22-25 索敌失败的战斗数
//   [15] bits0-9 航空战里我方受到的伤害（全程合计，封顶 1023）| bits10-21 航空战里给敌方造成的伤害（封顶 4095）
//        | bits22-26 我方对空 CI 发动的次数 | bits27-31 敌方对空 CI 发动的次数
//   [16] 按类别的击沉数（周常任务用）：道中 bits0-6 补给舰 | bits7-13 潜艇 | bits14-20 空母；Boss 战 bits21-23 补给舰 | bits24-26 潜艇 | bits27-29 空母
//   [17] bit0 到过运输血条的揚陆点 | bits1-6 到达揚陆点时还在队里、没有大破的舰（位图；运输量由 JS 按它查表，再按 Boss 评价折算）
//        | bits7-15 我方反潜攻击造成的伤害（先制 / 炮击 / 夜战点；全程合计，封顶 511）| bits16-24 我方开幕雷击造成的伤害（封顶 511）
//        | bits25-31 我方在先制反潜 + 开幕雷击里受到的伤害（封顶 127）
//   [18] 第 6 块：bits0-11 噴式强袭用掉的钢（全程合计，封顶 4095）| bits12-21 噴式强袭造成的伤害（封顶 1023）
//        | bits22-31 能在夜战行动的我方空母（S_NCV != 0 的舰）在夜战里造成的伤害（封顶 1023）
//   [19] 第 6 块（下）：bits0-3 旗舰的特殊攻击（整次出击至多一次）的种类（TP_KIND 的 1~7；0 = 没有发动）| bits4-9 发动时所在的节点
//        | bit10 在 Boss 战发动 | bits11-12 金刚级夜战突击的次数（0~3）| bit13 其中有一次在 Boss 战 | bits14-17 潜水舰队攻击发动过的战斗数
//        | bits18-31 特殊攻击 / 潜水舰队攻击各发造成的伤害（全程合计，封顶 16383）
//   [20] bits0-7 立体攻击（瑞雲 / 海空）发动的次数（封顶 255）| bits8-15 夜间瑞云 CI 发动的次数（封顶 255）
//        | 第 7 块：bits16-19 对敌联合舰队的战斗里夜战打主力舰队的次数（封顶 15）| bits20-23 夜战打护卫舰队的次数（封顶 15）
//        | 第 8 块（下之二）：bits24-29 演习里「开战前没有大破、结束时大破或击沉」的我方舰（位图）| bit30 = 这是演习的记录（M_PVP；出击恒为 0）
//   演习（M_PVP = 1）的记录：那一场战斗记成 Boss 战——第 0 个字 bit0 = 1、评价 / 敌旗舰击沉 / 夜战 / 结束时大破 / 击沉的舰照常，战斗次数 1，
//   第 2 个字的 Boss 战击沉敌舰数与用掉的应急修理（演习里恒为 0：应急修理不发动），第 14 个字的 Boss 战制空状态；成本的字照算（演习不扣，忽略）
//   第 8 块（上）：基地航空队（不带陆航的配装这三个字恒为 0）
//   [21] 陆航的资源：bits0-11 燃料（出击消耗 + 补充 3 / 架 + 空袭的燃料损失，封顶 4095）| bits12-19 弹药（出击消耗，封顶 255）
//        | bits20-31 铝（补充 5 / 架 + 空袭的铝损失，封顶 4095）——已经含在第 11 / 12 个字的成本里；第 9 个字的补给不含它（同 JS 的 fuelCost / ammoCost）
//   [22] bits0-10 陆航的钢（噴式机每波，封顶 2047）| bits11-22 陆航（各波 + 噴式强袭）给敌方造成的伤害（全程，封顶 4095）
//        | bits23-27 陆航击沉的敌舰数（封顶 31）| bits28-30 执行了的波数（0~6）| bit31 发生了基地空袭
//   [23] bits0-10 基地空袭的资源损失（封顶 2047）| bit11 损失的是燃料（0 = 铝）| bits12-21 陆航的噴式强袭造成的伤害（封顶 1023）
//        | bits22-24 陆航触接成功的波数（0~6）| bits25-31 基地空袭的地上击破数（封顶 127）
//   第 8 块（下之一）：支援舰队（不带支援的配装这三个字恒为 0）
//   [24] bits0-11 支援舰队的燃料（道中 + 决战每次出击的消耗，不论到没到；封顶 4095）| bits12-23 弹药（封顶 4095）
//        | bits24-27 道中支援的到达判定次数（封顶 15）| bits28-31 道中支援到达的次数（封顶 15）
//   [25] bits0-11 支援舰队被击坠的飞机（两支合计，封顶 4095；铝 = × 5）| bits12-23 道中支援给敌方的伤害（封顶 4095）| bits24-29 道中支援的击沉数（封顶 63）
//        | bit30 决战支援做了到达判定 | bit31 决战支援到达了
//   [26] bits0-11 决战支援的伤害（封顶 4095）| bits12-17 决战支援的击沉数（封顶 63）| bit18 决战支援击沉了敌旗舰 | bits19-31 支援的攻击命中的次数（两支合计，封顶 8191）
//   支援的燃料 / 弹药 / 铝已经含在第 11 / 12 个字（资源成本 / 综合成本）里；第 9 个字的补给不含它（同 JS 的 fuelCost / ammoCost 不含 supportCost）
//   第 9 块之四（9d）：击沉目标（出击选项 metricTargets.stypes：任意敌方舰种的集合；没给时恒为 0）
//   [27] bits0-9 道中击沉的目标舰数（全程合计，封顶 1023）| bits10-14 Boss 战击沉的目标舰数（封顶 31；敌联合舰队最多 12）| bits15-31 是 0
//        口径同 sortie.js 的 trialMetrics.kills：每场战斗结束时 hp <= 0 的敌舰（主力 + 护卫；击沉它的是谁——炮击 / 雷击 / 航空战 / 陆航 / 支援——都算），
//        舰种在集合里就数；scope = all → 道中 + Boss，route → 道中，boss → Boss（由 JS 一侧合成）
//   第 9 块之六（9f）：支援的攻击次数（不带支援的配装恒为 0；第 26 个字的「命中次数（两支合计）」照旧）
//   [28] bits0-8 道中支援的攻击次数（全程合计）| bits9-17 道中支援的命中次数 | bits18-23 决战支援的攻击次数 | bits24-29 决战支援的命中次数 | bits30-31 是 0
//        口径同 support.js 的 ctx.shots / ctx.hits（hitRatePct = 命中 / 攻击）：炮击支援 = 每艘出手的舰（gunBase 不是 null）一次、雷击支援 = 雷装 > 0 的舰一次；
//        航空 / 对潜支援 = 第二阶段之后还有飞机、锁定到了目标的攻击机格一次；命中 = 掷中了（目标已经被先结算的一发击沉也算）。
//        不会封顶：道中支援一场出击至多 13 次到达 × 30 格 = 390 < 511，决战支援只有 Boss 一次 × 30 < 63
//   第 9 块之六（9f）：陆航各目标节点的敌方制空值（不带陆航的配装恒为 0）
//   [29]~[34] 目标槽 j = 0~5（各中队的目标按（中队，波）的顺序去重后的第 j 个节点；编译层的 meta.lbas.fpNodes[j]）：
//        bits0-14 这一节点陆航打之前的敌方制空值（JS runNodeLbas 的 nodeRec.efpBefore）| bits15-29 打之后（efpAfter）| bit30 这一场在这个节点执行了陆航
//        （= JS 的 lbas.nodes 里有这个节点：第一次进这个战斗点、有没用过的波、不是夜战点）| bit31 是 0。编译层保证制空值不超过 32767（不会封顶）
#define K_OUT 35
#define K_OUT_SU2 28
#define K_OUT_LBFP 29
#define K_LBND 6
#define K_OUT_FLAGS 1

// ---- 第 9 块之七（9g）：报告模式（run 的 full = 2）——每场在主记录（K_OUT 个字，与 full = 1 逐位相同）之后另写 K_REP 个字的「报告记录」 ----
// 报告记录只是把内核本来就算出来的量记下来（不取随机数、不改任何状态），所以开不开报告模式，主记录逐场相同；寻优器不用它。
// 给 sortie.js runMonteCarlo 的报告类字段用（topPaths、nodeStats 的索敌失败、kills.byStype、effectiveFormations、洋上補給 / 沉没返还、陆航 / 支援的报告）。
// 解码的参考实现：js/compile.js 的 reportDecoder（按场解码成 simulateOneSortie 的单场对象里缺的那几项）。各段（字的下标 = RP_* + …）：
//   [RP_HDR]   bits0-3 走过的步数（visited 的长度，含再访；0~14）| bits4-7 战斗数（0~14）| bits8-9 用掉的洋上補給（applyUnderwayReplenishment 的 n：0~3）
//              | bit10 进 Boss 时掷过基地空袭（地图这个阶段有空袭编成）| bits11-13 基地空袭的制空状态（1~5；0 = 没有发生）| bits14-25 基地空袭的基地伤害之和（各基地封顶 199 之后）
//   [RP_REF]   沉没舰返还的油弹（sunkRefund）：bits0-15 燃料 | bits16-31 弹药
//   [RP_PATH]  3 个字：走过的节点按顺序（含再访），每个 6 位、每字 5 个（第 k 步 = 第 k / 5 个字的 bits 6 × (k % 5)）
//   [RP_BAT]   每场战斗 2 个字（按战斗的顺序，至多 14 场）：
//              a：bits0-5 节点 | bits6-8 评价（0 SS ~ 6 E）| bit9 索敌失败 | bits10-12 我方实际的阵型 | bits13-14 阵型修正（0 = 照想用的阵型；1 = <= 3 艘强制单纵；2 = 轮型不足 5 艘）
//                 | bits15-22 敌编成的序号（节点里的第几个，编译层的 compShips 的下标）| bit23 这一战做了支援的到达判定 | bit24 支援到达了
//              b：bits0-11 这一战结束时沉没的敌舰（站位的位图：主力 0~5、护卫 6~11）| bits12-25 支援这一战给敌方的伤害（封顶 16383）| bits26-29 支援这一战的击沉数
//   [RP_LBW]   陆航各波（q = 中队 × 2 + 波，至多 6 波）各 3 个字：
//              a：bits0-2 结果（0 没到 / 1 执行了 / 2 敌方已全灭（stopped）/ 3 对面只剩潜艇、没有能反潜的格（pureSub）/ 4 全部格都是 0 架（empty）/ 5 目标是不战斗的点或夜战点（wasted））
//                 | bits3-5 制空状态 | bit6 触接成功 | bit7 击沉了敌旗舰 | bits8-15 第一阶段的损失 | bits16-23 第二阶段的损失 | bits24-27 击沉数
//              b：bits0-11 出击制空值（lbasSortieFP，封顶 4095）| bits12-27 伤害（封顶 65535）；c：bits0-14 这一波之前的敌方制空值 | bits15-29 之后
//   [RP_LBN]   陆航各目标槽 j（同输出记录第 29 + j 个字）各 2 个字：a：bits0-15 这一节点陆航（噴式强袭 + 各波）给敌方的伤害（封顶 65535）| bits16-19 击沉数
//              | bit20 噴式强袭执行了 | bits21-24 噴式强袭的击沉数；b：bits0-15 噴式强袭的伤害 | bits16-25 噴式强袭第二阶段的损失
//   [RP_LBRET] 3 个字：出击中队各格回来时的机数（格 g = 中队 × 4 + 格，每个 6 位、每字 5 个）
//   [RP_LBX]   bits0-11 出击中队各格全灭过（位图）| bits12-21 基地空袭里防空基地的第一阶段损失
//   [RP_SU]    2 个字：道中支援 bits0-15 被击坠的飞机 | bits16-23 击沉敌旗舰的次数；决战支援 bits0-15 被击坠的飞机
#define K_REP 69
#define RP_HDR 0
#define RP_REF 1
#define RP_PATH 2
#define RP_BAT 5
#define K_REP_BAT 14
#define RP_LBW 33
#define RP_LBN 51
#define RP_LBRET 63
#define RP_LBX 66
#define RP_SU 67

typedef struct {
  u32 st, root;
  int na, ne;
  int ctx;         // 当前战斗的上下文编号（节点 / 敌编成 / 双方阵型），只给事件点用
  int ahp[6], ehp[K_NE], acond[6], adealt[6], ataiha0[6], astart[6], estart[K_NE];
  int afu[6], aau[6];      // 燃料：现有的整数单位；弹药：现有量 × 100（百分之一单位：特殊攻击多扣的弹药按百分点算，不是整数单位）
                           // （第 9 块之一：原来另有浮点的燃料百分比 afuel（回避惩罚用）和双精度版的弹药百分比 aapct，都去掉了——燃料惩罚按整数单位精确算，见 k_hcap）
  int abf[6], aba[6];      // 本场战斗开始时的油弹（沉没时按它返还）
  int arf[6], ara[6];      // 已沉没舰返还的油弹
  int auf[6], aua[6];      // 洋上补给补进来的油弹（照实从母港扣）
  int adc[6];              // 各舰已用掉的应急修理（位图，对应 S_DC_K 的顺序）
  int dcUsed;              // 用掉的应急修理总数
  int apl[6 * K_NSLOT];    // 我方各舰各飞机格的现有机数（整场出击累计损失）
  int epl[K_NE * K_NSLOT]; // 敌方（每战重置）
  int airSunk, airDmgA, airDmgE, aaciA, aaciE;   // 航空战的统计（输出记录第 14 / 15 个字）
  u32 asub, esub;          // 潜艇的位图（我方整场不变，敌方每战重算）
  u32 einst, ept;          // 敌方陆上型 / PT 的位图（每战重算）
  float ahist[6];          // 我方各舰在当前节点的史实补正倍率
  int kR[3], kB[3];        // 按类别的击沉数：道中 / Boss 战
  int ktR, ktB;            // 第 9 块之四：击沉的目标舰（S_KTGT）数：道中 / Boss 战
  int aswDmg, otDmg, openTaken;   // 反潜 / 开幕雷击的统计（输出记录第 17 个字）
  int jetSteel, jetDmg, ncvDmg;   // 噴式强袭的钢 / 伤害、空母夜间攻击的伤害（输出记录第 18 个字）
  // 第 6 块（下）：特殊攻击。整次出击共用的状态（createSortieSpecialState）、本场战斗的状态（createBattleContext）、统计
  int touchUsed, kongouUses, subSup;                      // 旗舰的特殊攻击已经用过 / 金刚级夜战突击的次数 / 剩下的潜水舰补给物资
  int btPlan, subDayUsed, subNightUsed, subConsumed;      // 本场：要多扣弹药的方案（-1 = 没有）、潜水舰队攻击昼 / 夜各一次、物资本场只扣一次
  int engId, curNode, isBoss;                             // 本场的交战形态（0 同航 / 1 反航 / 2 T 有利 / 3 T 不利）、节点、是不是 Boss 战
  int spKind, spNode, spBoss, kgUses, kgBoss, subBattles, spDmg, iseCnt, nzCnt;   // 输出记录第 19 / 20 个字
  // 第 7 块：敌联合舰队 / 警戒阵。eex = 存在的敌舰；etm / esm = 当前阶段能被我方选中的敌舰 / 会出手的敌舰（单舰队 = 全部）。
  // 引擎的阶段上下文 CFX：cfPick = 这个阶段我方选目标走 pickTargetCF，cfRate = 先选主力舰队的概率（< 0 = 不选舰队），
  // cfFs = 旗舰庇护的替身只在主力舰队里找；cfShell / cfTorp / cfAir = 炮击 / 雷击 / 航空战的联合舰队补正；cfNasw = 夜战里的反潜是完整伤害。
  // kofs = 随机数流的舰键取哪一份（S_KEY；夜战对手是护卫舰队时 S_KEY2：护卫的舰搬到站位 0~5，键跟着变）。
  // ecol[防守方 0 我 / 1 敌][0 炮击 1 雷击 2 夜战 3 夜战（开着探照灯）4 被反潜 5 PT 回避] = 这场战斗里各种回避项在舰的参数块里的下标
  // （阵型表的 FM_EC_*，开战时取一次）。eHi = 上一场用过站位 6~11（下一场开战时要把它们清掉）。
  // eallpt = 当前面对的敌舰队清一色 PT；shNo = 本场已经打过的炮击轮数；afId = 我方阵型（引擎的编号：特殊攻击的条件看它）；
  // phOff = 事件点的阶段偏移（联合舰队的三轮炮击）；cfSeq = 事件点：联合舰队这场战斗的阶段序号；cfNM / cfNE = 输出记录第 20 个字
  u32 eex, etm, esm;
  int cfOn, cfPick, cfFs, cfShell, cfTorp, cfAir, cfNasw, eallpt, shNo, afId, phOff, cfSeq, cfNM, cfNE, kofs, eHi;
  int ecol[12];
  float cfRate;
  // 第 8 块（上）：基地航空队。lbc = 各格现在的机数（整场出击）、lbp = 集中时第一波之前的机数（lbPre = 已经记下的中队位图）、
  // lbx = 防空 / 其它基地各格的机数、lbDone = 已经用掉的波（位 = 中队 × 2 + 波）；elbs = 这一战里被陆航击沉的敌舰（航空战的舰队防空 / 对空 CI 照算）；
  // 其余是输出记录第 21~23 个字的统计
  int lbc[K_LBSL], lbp[K_LBSL], lbx[K_LBXB * 4];
  u32 lbDone, lbPre, elbs;
  int lbSteel, lbDmg, lbKills, lbWaves, lbJaDmg, lbCt, lbRaid, lbRaidLoss, lbRaidFuel, lbGround;
  // 第 8 块（下之一）：支援舰队。spl = 两支舰队各舰各格现在的机数（整场出击：途中不补）；suArr = 这一战到达的舰队（0 没有 / 1 道中 / 2 决战）；
  // 其余是输出记录第 24~26 个字的统计
  int spl[2 * K_SUSH * K_NSLOT];
  int suArr, suNAtt, suNArr, suNDmg, suNKill, suBAtt, suBArr, suBDmg, suBKill, suBFlag, suLost, suHits;
  // 第 9 块之六（9f）：支援的攻击 / 命中次数按道中 / 决战分开（输出记录第 28 个字）；陆航各目标槽打之前 / 之后的敌方制空值与「执行了」的位图（第 29~34 个字）
  int suNSh, suNHt, suBSh, suBHt;
  int lbFpB[K_LBND], lbFpA[K_LBND];
  u32 lbFpOn;
  // 第 9 块之七（9g）：报告模式。rep = 1 时 rp 指向这一场的报告记录（K_REP 个字，开头清零），各处把本来就算出来的量记进去；rep = 0 时 rp 不用
  KO rp;
  int rep;
} Sim;

// ---- 随机数：Mulberry32；流的选取与 JS rng.createKeyedCombatRng 同构（root 由场次 + 节点决定，流由「阶段 + 舰」决定）----
KFN u32 k_fmix(u32 h) { h ^= h >> 16; h *= 0x85ebca6bu; h ^= h >> 13; h *= 0xc2b2ae35u; h ^= h >> 16; return h; }
KFN u32 k_next(Sim* s) { s->st += 0x6d2b79f5u; u32 t = s->st; t = (t ^ (t >> 15)) * (t | 1u); t = (t + (t ^ (t >> 7)) * (t | 61u)) ^ t; return t ^ (t >> 14); }
KFN float k_rnd(Sim* s) { return (float)(k_next(s) >> 8) * 5.9604644775390625e-8f; }   // [0,1)，乘的是 2^-24（精确）
// 注意：每次调用都从头开始这条流。同一场战斗里同一个（阶段 + 格位，舰）只能 k_use 一次，否则会重复同一串随机数。
KFN void k_use(Sim* s, u32 phaseSlot, u32 shipKey) { s->st = k_fmix(k_fmix(s->root ^ ((shipKey + 1u) * 0x9e3779b1u)) ^ ((phaseSlot + 1u) * 0x85ebca77u)); }
// randInt(0, mx)：mx <= 0 时不取随机数（与 JS 一致）
KFN int k_randint0(Sim* s, int mx) {
  if (mx <= 0) return 0;
  u32 n = (u32)mx + 1u; u32 u = k_next(s);
  return n < 256u ? (int)(((u >> 8) * n) >> 24) : (int)(((u >> 16) * n) >> 16);
}
// 环境随机数（分歧 / 敌编成 / 敌阵型 / 交战形态 / 强涡潮 / 索敌）：只由（种子，场次，步数，用途）决定，各配装同一场看到同一个环境
//   用途 k：0 分歧，1 敌编成，2 敌阵型，3 交战形态，4 强涡潮，5 索敌判定（引擎里是独立的 detectRng 流）
KFN float k_env(u32 seed, u32 trial, u32 step, u32 k) {
  u32 h = k_fmix(k_fmix((seed ^ 0x9e3779b9u) * 2654435761u + (trial + 1u) * 2246822519u) ^ ((step * 8u + k + 1u) * 0x85ebca77u));
  return (float)(h >> 8) * 5.9604644775390625e-8f;
}

// ---- 小工具 ----
KFN int k_dstate(int hp, int mx) { if (hp <= 0) return 4; if (4 * hp <= mx) return 3; if (2 * hp <= mx) return 2; if (4 * hp <= 3 * mx) return 1; return 0; }
KFN int k_isqrt(float x) { if (x <= 0.0f) return 0; int q = (int)KSQRT(x); while ((float)((q + 1) * (q + 1)) <= x) q++; while ((float)(q * q) > x) q--; return q; }
// 带小数的平方根（第 5 块：PT 的伤害公式、夜战打集积地时超过上限的部分）。结果后面还要参加浮点运算再取整，所以各设备必须逐位相同：
// 单精度版不用设备的 sqrt 的末位——把 x 放大成 46~48 位的整数 N = x × 2^(2k)，用 64 位整数求 r = floor(√N)（先用 sqrt 估一个值，
// 再用整数乘法校正），按 N - r² > r 向上进一位，得到「正确舍入」的 24 位结果 r × 2^-k。双精度版（K_F64，只在 CPU 上跑）直接用 sqrt。
KFN float k_fsqrt(float x) {
  if (x <= 0.0f) return 0.0f;
  if (K_F64) return KSQRT(x);
  float m = x; int j = 0;                                  // m = x × 2^j 落在 [2^23, 2^24)：是整数，可以精确地转成整数
  while (m < 8388608.0f && j < 200) { m = m * 2.0f; j++; }
  while (m >= 16777216.0f) { m = m * 0.5f; j--; }
  int t = 23 + ((j + 23) & 1);                             // 再左移 t 位：指数 j + t 是偶数，N 落在 [2^46, 2^48)
  u64 N = ((u64)m) << t;
  u64 r = (u64)KSQRT((float)N);
  while (r * r > N) r--;
  while ((r + 1u) * (r + 1u) <= N) r++;
  if (N - r * r > r) r++;                                  // (r + 0.5)² = r² + r + 0.25：余数超过 r 就进位（不会正好相等）
  float q = (float)r; int h = (j + t) / 2;                 // 结果 = r × 2^-h（h 可能为负；乘 2 的幂是精确的）
  while (h > 0) { q = q * 0.5f; h--; }
  while (h < 0) { q = q * 2.0f; h++; }
  return q;
}
// floor(c * sqrt(h))，c = c100 / 100（暴击系数 1.3 / 1.5 / 1.5 + 夜间触接的 0.07 ~ 0.21）。用乘法校正，不依赖开方的末位舍入；
// 系数按百分之一的整数传：1.3 在单精度里比 1.3 略小，h = 100（熟练度命中把 h 推过 96 之后才出现）时 1.3² × 100 会算成 168.99998、
// 结果少 1。写成 c100² × h 与 10000 × q² 比较，整点上两边都是精确的。
// 第 5 块：双精度版（K_F64，对拍用）照 JS 的写法直接算 floor(c × sqrt(h))。h 不是整数、数学上正好落在边界上时（例：燃料上限 90 的舰
// 扣过 8% 之后 h = 484 / 9，1.5 × √h 正好是 11），双精度的 h 比真值略小，「用乘法校正」的写法得 10，而 JS 的 sqrt 舍入后得 11——
// 逐事件对拍查出来的（飞龙改三）。单精度版仍用下面的校正写法（各设备逐位相同）。
KFN int k_floor_csqrt(int c100, float h) {
  if (h <= 0.0f) return 0;
  if (K_F64) {
    float c = c100 == 110 ? 1.1f : (c100 == 130 ? 1.3f : (c100 == 150 ? 1.5f : (c100 == 157 ? 1.5f + 0.07f : (c100 == 164 ? 1.5f + 0.14f : 1.5f + 0.21f))));
    return (int)KFLOOR(c * KSQRT(h));
  }
  float cc = (float)(c100 * c100) * h; int q = (int)((float)c100 * KSQRT(h) * 0.01f);
  while ((float)((q + 1) * (q + 1)) * 10000.0f <= cc) q++;
  while (q > 0 && (float)(q * q) * 10000.0f > cc) q--;
  return q;
}
// floor(软上限后的攻击力)：超过上限的部分开方。双精度版照 JS 的写法 floor(上限 + sqrt(超出部分))（超出部分比完全平方数略小一点时，
// JS 的 sqrt 会舍入成整数；单精度版用整数校正的开方）
KFN int k_capfloor(float pre, float cap) {
  if (K_F64) return pre > cap ? (int)KFLOOR(cap + KSQRT(pre - cap)) : (int)KFLOOR(pre);
  return pre > cap ? (int)cap + k_isqrt(pre - cap) : (int)KFLOOR(pre);
}
KFN float k_morale_atk(int cond, int isTorp) {
  if (isTorp) return cond >= 50 ? 1.3f : (cond >= 30 ? 1.0f : (cond >= 20 ? 0.7f : 0.35f));
  return cond >= 50 ? 1.2f : (cond >= 30 ? 1.0f : (cond >= 20 ? 0.8f : 0.5f));
}
KFN float k_morale_def(int cond) { return cond >= 50 ? 0.7f : (cond >= 30 ? 1.0f : (cond >= 20 ? 1.2f : 1.4f)); }
// 第 9 块之一：整数比例运算（「两位小数」的系数 × 100 当整数用，按数学上的精确值取整；用户 2026-12-19 定：不再复现 JS 双精度的落点误差）
KFN int k_r100(float x) { return (int)(x * 100.0f + 0.5f); }   // 两位小数的正数 × 100（参数块里的单精度表值舍入到最近的整数；编译层核对过都是两位小数）
KFN int k_morale_atk100(int cond, int isTorp) {
  if (isTorp) return cond >= 50 ? 130 : (cond >= 30 ? 100 : (cond >= 20 ? 70 : 35));
  return cond >= 50 ? 120 : (cond >= 30 ? 100 : (cond >= 20 ? 80 : 50));
}
KFN int k_morale_def10(int cond) { return cond >= 50 ? 7 : (cond >= 30 ? 10 : (cond >= 20 ? 12 : 14)); }
KFN i64 k_fdiv(i64 a, i64 b) { i64 q = a / b; return q * b > a ? q - 1 : q; }   // floor(a / b)，b > 0（a 可以是负数）
// （第 9 块之一的 k_is2——用单精度的容差猜 x 是不是两位小数——第 9 块之一（续）去掉了：x ≥ 256 时 x × 100 的单精度误差超过容差，两位小数被判成「不是」。
//  现在由编译层判定、放在 S_X2 / AI_X2 / TP_X2 的位里）
KFN int k_r100s(float x) { return (int)KFLOOR(x * 100.0f + 0.5f); }   // 两位小数（可以是负数）× 100
// floor(软上限后(x))，x = PN / PD ≥ 0（有理数的精确值）：x > cap 时 cap + floor(√(x − cap))，√ 的整数部分用整数比较求（q² × PD ≤ PN − cap × PD）
KFN int k_capq(i64 PN, i64 PD, int cap) {
  if (PN <= (i64)cap * PD) return PN <= 0 ? 0 : (int)(PN / PD);
  i64 R = PN - (i64)cap * PD; int q = k_isqrt((float)(R / PD));
  while ((i64)(q + 1) * (q + 1) * PD <= R) q++;
  while (q > 0 && (i64)q * q * PD > R) q--;
  return cap + q;
}
// floor(y × num / den)（y ≥ 0 是浮点，num / den 是小整数）：先用乘法估一个 q，再用整数 × 浮点的精确比较校正（q × den ≤ y × num < (q + 1) × den；
// y × num 与 q × den 都在单精度能精确表示的范围里比较——不做浮点除法、不乘 0.1 这种不精确的常数）
KFN int k_floor_frac(float y, int num, int den) {
  float yn = y * (float)num; int q = (int)(yn * (den == 10 ? 0.1f : 0.01f));   // （估计值；den 只有 10 / 100）
  while (q > 0 && (float)(q * den) > yn) q--;
  while ((float)((q + 1) * den) <= yn) q++;
  return q;
}
// 第 9 块之一（续）：集积地的上限后补正 m = N / D 的精确整数运算（N、D < 2^62；u64 × u64 的 128 位乘积用 32 位分段算，各设备逐位相同、不用编译器内建函数）。
// 要的量都是「满足 (q × A + B) × D ≤ C × N 的最大整数 q」的形式：先给一个浮点的估计，再用 128 位的精确比较上下校正（估计差几格也只是多比几次）
KFN void k_mul64(u64 a, u64 b, u64* hi, u64* lo) {
  u64 a0 = a & 0xffffffffu; u64 a1 = a >> 32; u64 b0 = b & 0xffffffffu; u64 b1 = b >> 32;
  u64 p00 = a0 * b0; u64 p01 = a0 * b1; u64 p10 = a1 * b0; u64 p11 = a1 * b1;
  u64 mid = (p00 >> 32) + (p01 & 0xffffffffu) + (p10 & 0xffffffffu);
  *lo = (p00 & 0xffffffffu) | (mid << 32);
  *hi = p11 + (p01 >> 32) + (p10 >> 32) + (mid >> 32);
}
KFN int k_le128(u64 a, u64 b, u64 c, u64 d) { u64 h1 = 0; u64 l1 = 0; u64 h2 = 0; u64 l2 = 0; k_mul64(a, b, &h1, &l1); k_mul64(c, d, &h2, &l2); return h1 < h2 || (h1 == h2 && l1 <= l2); }
// 满足 (q × A + B) × Dd ≤ C × Nn 的最大的 q ≥ 0（q = 0 时不比：右边小于左边的 B 项时也返回 0——调用方按「≤ 0」处理）。e = 估计值。
// 要求 q × A + B ≥ 0（q ≥ 1）、两边的乘积 < 2^128（调用方按各自的上界保证）
KFN int k_qmax(int e, u64 A, i64 B, u64 Dd, u64 C, u64 Nn) {
  int q = e < 0 ? 0 : e;
  while (q > 0 && !k_le128((u64)((i64)q * (i64)A + B), Dd, C, Nn)) q--;
  while (k_le128((u64)((i64)(q + 1) * (i64)A + B), Dd, C, Nn)) q++;
  return q;
}
// 对陆表里拆成三段的 N / D
KFN u64 k_r63(KP p) { return (u64)(int)p[0] + ((u64)(int)p[1] << 21) + ((u64)(int)p[2] << 42); }
// 8 × 32 位的无符号大整数（256 位，低位在前）：只给夜战超过上限的那一支用（比较 U² × PD 与 N² × RN，约 180 位）
KFN void k_bn_set(u32* r, u64 hi, u64 lo) { r[0] = (u32)lo; r[1] = (u32)(lo >> 32); r[2] = (u32)hi; r[3] = (u32)(hi >> 32); for (int i = 4; i < 8; i++) r[i] = 0u; }
KFN void k_bn_mul(u32* r, const u32* a, const u32* b) {   // r = a × b（截到 256 位；r 不能与 a / b 是同一个数组）
  for (int i = 0; i < 8; i++) r[i] = 0u;
  for (int i = 0; i < 8; i++) {
    if (a[i] == 0u) continue;
    u64 c = 0;
    for (int j = 0; i + j < 8; j++) { u64 t = (u64)a[i] * (u64)b[j] + (u64)r[i + j] + c; r[i + j] = (u32)t; c = t >> 32; }
  }
}
KFN int k_bn_le(const u32* a, const u32* b) { for (int i = 7; i >= 0; i--) if (a[i] != b[i]) return a[i] < b[i]; return 1; }
// 夜战打集积地、上限前攻击力 PN / PD 超过上限 cap 时：q ≤ (cap + √((PN − cap × PD) / PD)) × N / D ？（RN = PN − cap × PD > 0）
// ⇔ U = q × D − cap × N ≤ 0，或 U² × PD ≤ N² × RN（U < 2^76，两边 < 2^180）
KFN int k_dep_capq_le(u64 q, u64 N, u64 D, u64 RN, u64 PD, u64 cap) {
  u64 h1 = 0; u64 l1 = 0; u64 h2 = 0; u64 l2 = 0;
  k_mul64(q, D, &h1, &l1); k_mul64(cap, N, &h2, &l2);
  if (h1 < h2 || (h1 == h2 && l1 <= l2)) return 1;
  u64 lo = l1 - l2; u64 hi = h1 - h2 - (l1 < l2 ? (u64)1 : (u64)0);
  u32 U[8]; u32 X[8]; u32 Y[8]; u32 Z[8];
  k_bn_set(U, hi, lo); k_bn_mul(X, U, U); k_bn_set(Y, (u64)0, PD); k_bn_mul(Z, X, Y);   // Z = U² × PD
  k_bn_set(U, (u64)0, N); k_bn_mul(X, U, U); k_bn_set(Y, (u64)0, RN); k_bn_mul(U, X, Y); // U = N² × RN
  return k_bn_le(Z, U);
}
// 夜战打集积地：floor(上限后(PN / PD) × N / D)（PN、PD 是上限前攻击力的有理数，上限 360）。ef = 浮点估计
KFN int k_dep_night(i64 PN, i64 PD, u64 N, u64 D, float ef) {
  if (PN <= 0) return 0;
  if (PN <= 360 * PD) return k_qmax((int)ef, (u64)PD, (i64)0, D, (u64)PN, N);
  u64 RN = (u64)(PN - 360 * PD); int q = (int)ef; if (q < 0) q = 0;
  while (q > 0 && !k_dep_capq_le((u64)q, N, D, RN, (u64)PD, (u64)360)) q--;
  while (k_dep_capq_le((u64)(q + 1), N, D, RN, (u64)PD, (u64)360)) q++;
  return q;
}
// 伤害（V 是有理数时）：满足 (q × 5·10^9 + C6 × mA × 100) × D ≤ F × h4 × mA × N 的最大 q ≥ 0（见 k_apply_damage_q）
KFN int k_dep_dmg(u64 F, u64 N, u64 D, u64 h4, u64 mA, u64 C6, int e) { return k_qmax(e, (u64)5000000000, (i64)(C6 * mA * (u64)100), D, F * h4 * mA, N); }
KFN u32 k_alive(const int* hp, int n) { u32 m = 0u; for (int i = 0; i < n; i++) if (hp[i] > 0) m |= 1u << i; return m; }

// pickShip（keyed 版）：一次抽取给每个候选一个优先级，取最大者——别的舰退出候选不会改变本次选择
KFN int k_pick(Sim* s, u32 mask, KP D) {
  // （第 7 块：舰键取 s->kofs 那一份——平时 S_KEY；站位 6~11 只有敌联合舰队才有，单独一段循环，前 6 艘的循环与原来相同）
  u32 u = k_next(s); int best = -1; u32 bp = 0u; int ko = s->kofs;
  int n = (mask >> 6) != 0u ? K_NE : 6;
  for (int i = 0; i < n; i++) if ((mask >> i) & 1u) {
    u32 h = k_fmix(u ^ (((u32)D[i * S_N + ko] + 1u) * 0x9e3779b1u));
    if (best < 0 || h > bp) { bp = h; best = i; }
  }
  return best;
}
// 旗舰庇护：选中的是旗舰（陆上型旗舰除外）时，pool 里无伤的僚舰（陆上型除外）按阵型概率替它挡。inst = 防守方陆上型的位图
KFN int k_protect(Sim* s, int p, u32 pool, KP D, const int* dhp, float flagProtect, u32 inst) {
  if (p == 0 && !(inst & 1u)) {
    u32 prot = 0u;
    int n = (pool >> 6) != 0u ? K_NE : 6;
    for (int i = 1; i < n; i++) if (((pool >> i) & 1u) && !((inst >> i) & 1u) && k_dstate(dhp[i], (int)D[i * S_N + S_MAXHP]) == 0) prot |= 1u << i;
    if (prot != 0u && k_rnd(s) < flagProtect) return k_pick(s, prot, D);
  }
  return p;
}
// pickTarget：探照灯吸引（小 1 次 / 大 2 次重抽）+ 旗舰庇护（无伤僚舰按阵型概率替旗舰挡）。
// 第 7 块：mode = 1 防守方用警戒阵（drawOne：候选 2 艘以上时，抽到主力舰就再抽一次——再抽到谁算谁）；
// mode = 2 敌联合舰队的阶段（pickTargetCF）：这个阶段要选舰队的话先掷一次（抽到的舰队没有候选就换另一个），在那个舰队里均匀抽；
// 抽到主力旗舰时的替身从主力舰队（cfFs）或全部候选里找。没有警戒阵的加权、没有探照灯
#define K_PKM(s, atkSide, defForm) (((atkSide) == 0 && (s)->cfPick) ? 2 : ((defForm) == 6 ? 1 : 0))
KFN int k_pick_target(Sim* s, u32 mask, KP D, const int* dhp, float flagProtect, int sl, int slLarge, u32 inst, int mode) {
  // （写成一个循环、k_pick 在这里只出现一次：这个函数在十几个调用点内联，k_pick 多出现一次，显卡上的代码就多十几份）
  u32 pool = mask; u32 ppool = mask; int extra = 0; int vg = 0;
  if (mode == 2) {
    if (s->cfRate >= 0.0f) { u32 mains = mask & 63u; u32 escs = mask & ~63u; if (k_rnd(s) < s->cfRate) pool = mains != 0u ? mains : escs; else pool = escs != 0u ? escs : mains; }
    if (s->cfFs) ppool = mask & 63u;
  } else {
    vg = mode == 1 && (mask & (mask - 1u)) != 0u;
    if (sl >= 0 && ((mask >> sl) & 1u)) extra = slLarge ? 2 : 1;       // 探照灯：第一次没抽到探照灯舰就再抽（小 1 次 / 大 2 次），抽到为止
  }
  int p = -1;
  for (int r = 0; r <= extra; r++) {
    // drawOne：抽一次；防守方用警戒阵、抽到的是主力舰时再抽一次
    for (int q = 0; q < 2; q++) { p = k_pick(s, pool, D); if (!vg || q == 1 || D[p * S_N + S_VG_MAIN] == 0.0f) break; }
    if (p == sl) break;
  }
  return k_protect(s, p, ppool, D, dhp, flagProtect, inst);
}
// 天雾补正的舰（pickAmagiriPtTarget）：只要还有 PT 就在 PT 里选；旗舰庇护的替身从全部水面舰里找。pts = 活着的 PT，surf = 活着的水面舰
KFN int k_pick_pt(Sim* s, u32 pts, u32 surf, KP D, const int* dhp, float flagProtect, u32 inst) {
  return k_protect(s, k_pick(s, pts, D), surf, D, dhp, flagProtect, inst);
}

// calcHitAndCrit 的掷骰部分：0 = 未命中，1 = 命中，2 = 暴击。profAcc / profCrit = 舰载机熟练度的命中 / 暴击率加值（没有则 0）
// 第 9 块之一：整数式（数学上的精确值）。acc = 命中项（已取整），eva = 回避项（表值，整数）；我方被攻击时回避项再减燃料惩罚 75 − fuelPct
// （fuelPct = 100 × fu / fmax < 75 时；fmax = 0 = 没有惩罚：敌舰），然后 × post10 / 10（梯形阵被反潜 1.4）；h = min(max(acc − 回避项, 10) × dm10 / 10, 96)
// 写成分数 HN / HD（HD = fmax × 100）。原来燃料百分比是浮点累计（JS 也是：6.666…% × n、单精度另有舍入），回避的燃料惩罚卡在整数边界上时差 1
KFN void k_hcap(int acc, int eva, int fu, int fmax, int post10, int dm10, i64* HN, i64* HD) {
  int F = fmax > 0 ? fmax : 1;
  i64 e = (i64)eva * F; if (fmax > 0 && 100 * fu < 75 * fmax) e -= (i64)(75 * fmax - 100 * fu);
  e = e * post10;                                       // 回避项 × F × 10
  i64 D = (i64)F * 10;
  i64 x = (i64)acc * D - e; if (x < 10 * D) x = 10 * D;
  i64 hn = x * dm10; i64 hd = D * 10; if (hn > 96 * hd) hn = 96 * hd;
  *HN = hn; *HD = hd;
}
// 命中率 floor(h) + 熟练度命中 + 1，暴击率 floor(c × √(h + 熟练度命中)) + 1 + 熟练度暴击率：c100² × (HN + 熟练度命中 × HD) 与 10000 q² HD 比较（整数）。
// 双精度版（K_F64）的暴击率仍照 JS 的写法 floor(c × sqrt(h))（k_floor_csqrt 的双精度那一支：对拍要用，JS 引擎删除时一起去掉）
KFN int k_hitcrit(Sim* s, int acc, int eva, int fu, int fmax, int post10, int dm10, int critC100, int profAcc, int profCrit, int phase, int side, int ai, int ti) {
  i64 HN = 0; i64 HD = 1; k_hcap(acc, eva, fu, fmax, post10, dm10, &HN, &HD);
  int hitPct = (int)(HN / HD) + profAcc + 1;
  int cb;
  if (K_F64) cb = k_floor_csqrt(critC100, (float)HN / (float)HD + (float)profAcc);
  else {
    i64 G = HN + (i64)profAcc * HD; i64 C2 = (i64)critC100 * critC100;
    int q = (int)((float)critC100 * KSQRT((float)(HN / HD + profAcc)) * 0.01f);
    while ((i64)10000 * (q + 1) * (q + 1) * HD <= C2 * G) q++;
    while (q > 0 && (i64)10000 * q * q * HD > C2 * G) q--;
    cb = q;
  }
  int critPct = cb + 1 + profCrit;
  K_EVT(1, phase, side, ai, ti, hitPct, critPct);
  float roll = k_rnd(s) * 100.0f;
  return roll < (float)critPct ? 2 : (roll < (float)hitPct ? 1 : 0);
}

// 打 PT 小鬼群的命中判定（calcHitAndCrit 的 PT 分支；只有我方打敌方）。accTerm = 平常的命中项（已含天雾补正）；
// kind = 1 炮击 / 2 雷击 / 3 夜战：PT 命中项 = floor(floor(命中项 × 0.42 + 24) × 装备补正 × 舰种补正 ×（夜战 0.7）)，雷击没有后面三项；
// 命中率 = max(0, min(max(PT 命中项 - PT 回避, -1), 96) + 熟练度命中 + 1)，没有 10% 的下限；暴击率不超过命中率。照 JS 的运算顺序写
// （第 7 块：ptc = PT 回避在目标参数块里的下标——阵型表的 FM_EC_PT）
// 第 9 块之一：floor(命中项 × 0.42 + 24) 用整数式；装备补正 × 舰种补正（× 0.7）是几个两位小数的连乘（分母最大到 10^14），
// 由编译层用 BigInt 按 base（0~K_PTB-1）算成精确的表（S_PT_ACCEQ 是表在表池里的下标：[昼 / 夜][base]）。
// 第 9 块之一（续）：表换成倍率的约分后的分子 N / 分母 D（N < 2^54），floor(base × N / D) 用 64 位整数算（k_fdiv）——同样是精确值
KFN int k_hitcrit_pt(Sim* s, KP FP, int accTerm, KP A, KP T, int ptc, int kind, int critC100, float profAcc, float profCrit, int phase, int side, int ai, int ti) {
  int base = (accTerm * 42 + 2400) / 100; int termi = base;
  if (kind != 2) { KP Q = FP + (int)A[S_PT_ACCEQ] + (kind == 3 ? 6 : 0); termi = (int)k_fdiv((i64)base * (i64)k_r63(Q), (i64)k_r63(Q + 3)); }
  float term = (float)termi;
  float ph = term - T[ptc]; if (ph < -1.0f) ph = -1.0f; if (ph > 96.0f) ph = 96.0f;
  float hitPct = ph + profAcc + 1.0f; if (hitPct < 0.0f) hitPct = 0.0f;
  float critPct = (float)k_floor_csqrt(critC100, ph + profAcc) + 1.0f + profCrit; if (critPct > hitPct) critPct = hitPct;
  K_EVT(1, phase, side, ai, ti, hitPct, critPct);
  float roll = k_rnd(s) * 100.0f;
  return roll < critPct ? 2 : (roll < hitPct ? 1 : 0);
}
// PT 的伤害公式（calcPtPower）：X = floor(上限后) × 观测 / CI 倍率 × 史实补正（调用方算好），攻击力 = (0.3X + √X + 10) × 装备补正 ×（夜战 0.6）；
// 雷击没有装备补正
KFN float k_pt_power(float X, KP A, int kind) {
  float base = 0.3f * X + k_fsqrt(X) + 10.0f;
  if (kind == 2) return base;
  base = base * A[S_PT_DMGEQ];
  return kind == 3 ? base * 0.6f : base;
}

// 我方第 i 艘舰的 floor(弹药 %)：由整数（百分之一单位）精确得出
KFN int k_ammo_pct(Sim* s, KP FP, int i) { return s->aau[i] / (int)FP[L_SHIPS + i * S_N + S_AMAX]; }

// 应急修理。which = 0：被击沉时发动（顺序：补强增设栏在前，其余按格位）；which = 1：大破的旗舰带着它进击，下一战开始时发动
// （要员优先于女神）。要员：击沉时回到 max(1, floor(最大 HP × 0.2))，旗舰进击时回到 max(现有, floor(最大 HP × 0.5))；
// 女神：HP、燃料、弹药全满（飞机不补）。返回是否发动。
KFN int k_damecon(Sim* s, int i, KP A, int which) {
  int n = (int)A[S_DC_N]; int pick = -1;
  if (which == 1) { for (int k = 0; k < n; k++) if (!((s->adc[i] >> k) & 1) && (int)A[S_DC_K + k] == 1) { pick = k; break; } }
  if (pick < 0) { for (int k = 0; k < n; k++) if (!((s->adc[i] >> k) & 1)) { pick = k; break; } }
  if (pick < 0) return 0;
  s->adc[i] |= 1 << pick; s->dcUsed++;
  int mx = (int)A[S_MAXHP];
  if ((int)A[S_DC_K + pick] == 2) { s->ahp[i] = mx; s->afu[i] = (int)A[S_FMAX]; s->aau[i] = (int)A[S_AMAX] * 100; }
  else if (which == 0) { int h = mx / 5; s->ahp[i] = h < 1 ? 1 : h; }
  else { int h = mx / 2; if (h > s->ahp[i]) s->ahp[i] = h; }
  return 1;
}
KFN int k_has_damecon(Sim* s, int i, KP A) { int n = (int)A[S_DC_N]; for (int k = 0; k < n; k++) if (!((s->adc[i] >> k) & 1)) return 1; return 0; }

// 第 9 块之一（续）：k_apply_damage 的后半（擦伤、击沉保护、应急修理、扣血）。dmg = 装甲乱数 / 弹药补正之后的伤害（≤ 0 = 擦伤）
KFN int k_dmg_tail(Sim* s, int side, int ti, KP T, int h, int dmg) {
  if (dmg <= 0) {
    dmg = (6 * h + 8 * k_randint0(s, h - 1)) / 100;     // floor(hp*0.06 + rand*0.08)，整数运算
    if (dmg <= 0) return 0;
  }
  if (side == 1 && dmg >= h) {
    int started = s->ataiha0[ti]; int cond = s->acond[ti];
    if (ti == 0 || (!started && cond >= 20)) {
      if (h > 1) { dmg = (5 * h + 3 * k_randint0(s, h - 1)) / 10; if (dmg >= h) dmg = h - 1; }   // floor(hp*0.5 + rand*0.3)
      else dmg = 0;
    } else if (!started && cond < 20) dmg = h - 1;
  }
  if (dmg > h) dmg = h;
  if (side == 0) { s->ehp[ti] = h - dmg; }
  else {
    s->ahp[ti] = h - dmg;
    if (h - dmg <= 0 && k_damecon(s, ti, T, 0)) s->ataiha0[ti] = 0;   // 被击沉 -> 应急修理发动，之后按「开战时未大破」对待
  }
  return dmg;
}
// applyDamage：装甲乱数、弹药补正、擦伤、击沉保护、应急修理。side = 0 我方打敌方，1 敌方打我方。返回实际伤害。
// p100 = 上限后的攻击力 × 100（弹着观测 / 战爆 CI 的倍率乘在取整之后，对非重装甲目标不再取整，所以攻击力可以有两位小数）；
// 装甲最多一位小数，所以 (攻击力 - 装甲×0.7 - 乱数×0.6) × 弹药补正 用「百分之一」的整数来算：
// 单精度下十分位的和恰好落在整数上的情形很常见（每 10 次约 1 次），用浮点会在这些边界上随机多 / 少 1 点伤害。
// ar = 爆雷的装甲减少量（只有反潜攻击有；0 = 没有）。减过之后装甲是 √ 出来的无理数，没有「百分之一」的整数写法，所以这一支
// 照 JS 的运算顺序用浮点：floor((攻击力 - (装甲 × 0.7 + 乱数 × 0.6)) × 弹药补正)，攻击力必须是整数（p100 是 100 的倍数）；
// ammoMod = 弹药补正（调用方给：>= 50% 时 1，否则查 M_AMMOMOD），只有浮点那一支看它。
// 第 5 块：pw = 攻击力的浮点值，hist = 攻击方的史实补正倍率（applyDamage 里乘；打 PT 时调用方已经乘进 X，这里给 1），
// fm != 0 = 攻击力不是「百分之一」的整数（PT 的公式、特殊攻击的倍率；集积地的上限后补正第 9 块之一（续）起走 k_apply_damage_q 的精确值）。fm 时走浮点那一支：
// floor((pw × hist - (装甲 × 0.7 + 乱数 × 0.6)) × 弹药补正)，照 JS 的运算顺序。
// （第 9 块之一：上面 ar 的那一支改成了整数比较（art）、史实补正改在整数那一支里算；P6 >= 0 = 调用方直接给攻击力 × 10^6 的整数（陆航一击 / 对潜支援）。
//  hist = 1、fm = 0、没有 art、P6 < 0 时与原来逐位相同）
// 第 9 块之一：art = 带装甲减少的反潜攻击的攻击方的表（在表池里；0 = 没有装甲减少）：[0] round(ar × 1000)（只给事件点用）、[1] ceil(10 ar)、
// [2 + 2m] / [3 + 2m] = floor(700000 × ar × m) 的高 / 低两段（÷ 2^20 / 余数；m = floor(弹药 %) 封顶 50，0~50）。装甲减少 ar = Σ √(对潜 − 2) 是无理数，
// 原来照 JS 的运算顺序用浮点算；现在用整数比较的写法给精确值：装甲 = max(1, A − ar)，X = (攻击力 × 史实补正 − 0.7 装甲 − 0.6 乱数) × m / 50，
// X × 5·10^7 = (P − 70000 A10 − 600000 r) m + 700000 ar m（P = 上限后攻击力 × 100 × 史实补正 × 10^4，A10 = 装甲 × 10）——左边整数部分加上一个 [0, 1) 的小数
// 不会越过 5·10^7 的倍数，所以 700000 ar m 只要整数部分（表值）。A − ar < 1 ⇔ ceil(10 ar) > A10 − 10；floor(A − ar) = floor((A10 − ceil(10 ar)) / 10)
KFN int k_apply_damage(Sim* s, int side, int ti, KP T, int p100, int ammoPct, int phase, int ai, KP art, float ammoMod, float pw, float hist, int fm, i64 P6) {
  int h = side == 0 ? s->ehp[ti] : s->ahp[ti];
  if (h <= 0) return 0;
  int dmg = 0;
  if (art != 0) {
    i64 P = (i64)p100 * (int)(hist * 10000.0f + 0.5f);   // 攻击力 × 史实补正 × 10^6（史实补正最多四位小数：编译层核对过）
    K_EVT(2, phase, side, ai, ti, (int)((P + 5000) / 10000), ammoPct + 128 * (int)art[0] + ((side == 1 && ((int)T[S_FLAGS] & SF_CAMO)) ? 4194304 : 0));
    int a10 = (int)(T[S_ARMOR] * 10.0f + 0.5f); if (a10 < 10) a10 = 10;
    int arc = (int)art[1]; int m = ammoPct < 50 ? ammoPct : 50;
    i64 X;
    if (arc > a10 - 10) X = (P - 700000) * m;                              // 装甲减到 1 以下：装甲 = 1，乱数的范围 0
    else {
      int r = k_randint0(s, (a10 - arc) / 10 - 1);
      X = (P - (i64)70000 * a10 - (i64)600000 * r) * m + (i64)art[2 + 2 * m] * 1048576 + (i64)art[3 + 2 * m];
    }
    if (X > 0) dmg = (int)(X / 50000000);
  } else if (fm) {
    float sp = pw * hist;
    K_EVT(2, phase, side, ai, ti, (int)(sp * 100.0f + 0.5f), ammoPct + (side == 1 && ((int)T[S_FLAGS] & SF_CAMO) ? 4194304 : 0));
    float arm = T[S_ARMOR]; if (arm < 1.0f) arm = 1.0f;
    float def = arm * 0.7f + (float)k_randint0(s, (int)KFLOOR(arm) - 1) * 0.6f;
    float x = (sp - def) * ammoMod;
    if (x > 0.0f) dmg = (int)KFLOOR(x);
  } else {
    // 第 9 块之一：史实补正（两位小数的倍率，几组重叠时相乘：最多四位小数）也在这一支用整数算：P = 攻击力 × 100 × 史实补正 × 10^4（× 10^6 的整数），
    // X = (P − 70000 × 装甲 × 10 − 600000 × 乱数) / 10^6 × floor(弹药 %) / 50（原来 hist ≠ 1 时照 JS 的运算顺序走浮点那一支）
    // （P6 >= 0：调用方直接给攻击力 × 10^6——陆航一击 / 对潜支援的攻击力带多位小数，第 9 块之一）
    i64 P = P6 >= 0 ? P6 : (i64)p100 * (int)(hist * 10000.0f + 0.5f);
    K_EVT(2, phase, side, ai, ti, (int)((P + 5000) / 10000), ammoPct + (side == 1 && ((int)T[S_FLAGS] & SF_CAMO) ? 4194304 : 0));
    int a10 = (int)(T[S_ARMOR] * 10.0f + 0.5f); if (a10 < 10) a10 = 10;
    i64 x = P - (i64)70000 * a10 - (i64)600000 * k_randint0(s, a10 / 10 - 1);
    if (x > 0) {
      if (ammoPct < 50) dmg = (int)((x * ammoPct) / 50000000);   // × floor(弹药 %) / 50
      else dmg = (int)(x / 1000000);
    }
  }
  return k_dmg_tail(s, side, ti, T, h, dmg);
}
// 第 9 块之一（续）：我方打集积地（昼战、没有暴击、不是重装甲目标）时攻击力是有理数 V = F × N / (10^4 × D)（F = floor(上限后) × 观测倍率 × 100 × 徹甲弹 × 100，
// m = N / D 是上限后补正）：伤害 floor((V × 史实补正 − 0.7 装甲 − 0.6 乱数) × floor(弹药 %) / 50) 用精确比较求——
// 令 mA = min(弹药 %, 50)、h4 = 史实补正 × 10^4、C6 = 70000 × 装甲 × 10 + 600000 × 乱数：伤害 = 满足 (q × 5·10^9 + C6 × mA × 100) × D ≤ F × h4 × mA × N 的最大 q
// （mA = 50 时就是 q ≤ V × 史实补正 − 0.7 装甲 − 0.6 乱数）。est = 攻击力的浮点估计（V × 史实补正前的值）。乱数、擦伤、保护与 k_apply_damage 的整数那一支同一个顺序
KFN int k_apply_damage_q(Sim* s, int ti, KP T, u64 F, u64 N, u64 D, int ammoPct, int phase, int ai, float hist, float est) {
  int h = s->ehp[ti];
  if (h <= 0) return 0;
  u64 h4 = (u64)(int)(hist * 10000.0f + 0.5f);
  K_EVT(2, phase, 0, ai, ti, k_qmax((int)(est * hist * 100.0f + 0.5f), (u64)2000000, (i64)-1000000, D, (u64)2 * F * h4, N), ammoPct);   // round(V × 史实补正 × 100)
  int a10 = (int)(T[S_ARMOR] * 10.0f + 0.5f); if (a10 < 10) a10 = 10;
  int r = k_randint0(s, a10 / 10 - 1);
  u64 mA = (u64)(ammoPct < 50 ? ammoPct : 50);
  u64 C6 = (u64)70000 * (u64)a10 + (u64)600000 * (u64)r;
  int e = (int)((est * hist - ((float)a10 * 0.07f + (float)r * 0.6f)) * (float)(int)mA * 0.02f);
  return k_dmg_tail(s, 0, ti, T, h, k_dep_dmg(F, N, D, h4, mA, C6, e));
}

// 弹药补正 floor(弹药 %) / 50（>= 50% 时 1）
KFN float k_ammomod(KP MP, int ammo) { return ammo < 50 ? MP[M_AMMOMOD + ammo] : 1.0f; }

// 一侧第 i 艘舰的参数指针与动态状态
#define K_SHIP(side, FP, CP, i) ((side) == 0 ? (FP) + L_SHIPS + (i) * S_N : (CP) + C_SHIPS + (i) * S_N)
#define K_FORMV(MP, id, f) ((MP)[M_FORM + ((id) - 1) * FM_N + (f)])
// 第 9 块之一：舰队防空（去掉 255 的上限，整数式 = 数学上的精确值）。
//   k_fleet_aa：floor(阵型补正 × 各舰的舰队防空之和)，补正 × 100 存在阵型表里（FM_FLEETAA）；
//   k_fat：floor(舰队防空 × 回避补正)，舰队防空 = FA × (玩家舰防守 2 / 1.3 | 深海舰 2)：玩家 floor(FA × af100 / 65)，深海 floor(FA × af100 / 50)。
//   JS 是双精度的 Math.floor(FA × (2 / 1.3) × af)，在 41 个（FA ≤ 255 的）格子上比精确值少 1（FA 是 13 的倍数等，见 README「第 9 块之一」）
KFN int k_fleet_aa(KP MP, int form, int sum) { return (sum * (int)K_FORMV(MP, form, FM_FLEETAA)) / 100; }
KFN int k_fat(KP MP, int FA, int pdef, int lv) { int a100 = (int)MP[M_AARF + lv]; return pdef ? (FA * a100) / 65 : (FA * a100) / 50; }

// ================================================================ 航空战
// 一艘舰的飞机格现状：返回在机格的位图（熟练度表的下标）；orf = 在机格的 PF_* 之并，nDb / nTb = 在机的舰爆 / 舰攻格数
KFN int k_slot_scan(const int* pl, KP A, int i, int* orf, int* nDb, int* nTb) {
  int nps = (int)A[S_NPS]; int m = 0; int f = 0; int db = 0; int tb = 0;
  for (int k = 0; k < nps; k++) if (pl[i * K_NSLOT + k] > 0) {
    int pf = (int)A[S_PS + k * PS_N + PS_FLAGS]; m |= 1 << k; f |= pf;
    if (pf & PF_REGDB) db++;
    if (pf & PF_TB) tb++;
  }
  *orf = f; *nDb = db; *nTb = tb;
  return m;
}
// calcCarrierProfBonuses（我方）：which = 0 空袭 / 非 CI 的炮击，1~3 = 战爆连合 CI 的种类。表由编译层按在机格位图算好
// 第 9 块之一：都是整数——命中 / 暴击率本来就是整数；暴击伤害倍率存 × 600000（K_CDM：非 CI 是 round(…, 4 位小数)，战爆 CI 是 1 + 0.106 × 平均 / 10 + …，
// 平均的分母 1~6 格：× 600000 都是整数，编译层核对过）。暴击 floor(攻击力 × 1.5 × 倍率) = floor(攻击力 × cd6 / 400000)（k_crit）
#define K_CDM 600000
KFN void k_prof(KP FP, KP A, int mask, int which, int* acc, int* crit, int* cd6) {
  int off = (int)A[S_PROF_OFF];
  if (off < 0) { *acc = 0; *crit = 0; *cd6 = K_CDM; return; }
  KP R = FP + off + mask * PR_N;
  *acc = (int)R[PR_ACC];
  if (which == 0) { *crit = (int)R[PR_CRIT]; *cd6 = (int)R[PR_CDMG]; }
  else { *crit = (int)R[PR_CV + 2 * (which - 1)]; *cd6 = (int)R[PR_CV + 2 * (which - 1) + 1]; }
}
// floor(攻击力 × 1.5 × 熟练度的暴击伤害倍率)：攻击力 = p / 100（p = 攻击力 × 100，整数），倍率 = cd6 / K_CDM；返回 × 100 的整数（取整后的值 × 100）
KFN i64 k_crit100(i64 p100, int cd6) { return ((p100 * 3 * cd6) / ((i64)2 * K_CDM * 100)) * 100; }
// 攻击力本身是浮点（PT 的公式、集积地的上限后补正、特殊攻击的倍率：无理数 / 多位小数）时的暴击 floor(pf × 1.5 × cd6 / K_CDM)：
// 只有 pf × (3 cd6) 这一次乘法有舍入，之后 floor(y / (2 K_CDM)) = floor(y) / (2 K_CDM)（整数除法，精确）。没有熟练度（cd6 = K_CDM）时照原来的 floor(pf × 1.5)
KFN float k_crit_f(float pf, int cd6) { if (cd6 == K_CDM) return KFLOOR(pf * 1.5f); return (float)((i64)KFLOOR(pf * (float)(3 * cd6)) / ((i64)2 * K_CDM)); }
// 昼战打集积地：V = F × N / (10^4 × D)；重装甲取整 floor(V)，暴击 floor(V × cd6 / 400000)（= floor(V × 1.5 × 熟练度倍率)）。
// 返回取整过的整数；两样都没有（V 还是有理数）时返回 -1。ef = V 的浮点估计
KFN int k_dep_day(u64 F, u64 N, u64 D, int heavy, int crit, int cd6, float ef) {
  int V = -1;
  if (heavy) V = k_qmax((int)ef, (u64)10000, (i64)0, D, F, N);
  if (crit) {
    if (V >= 0) V = (int)(k_crit100((i64)V * 100, cd6) / 100);
    else V = k_qmax((int)(ef * 1.5f * (float)cd6 * 1.6666666e-6f), (u64)4000000000, (i64)0, D, F * (u64)cd6, N);
  }
  return V;
}
// calcFleetAirPower + 「有没有飞机起飞 / 有没有带制空值的飞机」
KFN_BIG int k_airpower(Sim* s, KP FP, KP MP, KP CP, int side, int* hasAC, int* launch) {
  const int* hp = side == 0 ? s->ahp : s->ehp; const int* pl = side == 0 ? s->apl : s->epl; int n = side == 0 ? s->na : s->ne;
  KP TB = side == 0 ? FP : MP; int fp = 0; int ac = 0; int la = 0;
  for (int i = 0; i < n; i++) if (hp[i] > 0) {
    KP A = K_SHIP(side, FP, CP, i); int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) {
      int c = pl[i * K_NSLOT + k]; if (c <= 0) continue;
      KP P = A + S_PS + k * PS_N; int f = (int)P[PS_FLAGS];
      if (f & PF_LAUNCH) la = 1;
      if (f & PF_AIRCOMBAT) { ac = 1; fp += (int)TB[(int)P[PS_APTAB] + c]; }
    }
  }
  *hasAC = ac; *launch = la;
  return fp;
}
// resolveStage2：对空射击。atkSide = 飞机一方；noAtk = 这一方的飞机没有起飞（索敌失败）——对空 CI 照样掷，只是没有飞机可打
KFN_BIG void k_stage2(Sim* s, KP FP, KP MP, KP CP, int atkSide, int defForm, u32 skW, int noAtk) {
  int defSide = 1 - atkSide;
  const int* dhp = defSide == 0 ? s->ahp : s->ehp; int nd = defSide == 0 ? s->na : s->ne;
  const int* ahp = atkSide == 0 ? s->ahp : s->ehp; int nat = atkSide == 0 ? s->na : s->ne;
  int* pl = atkSide == 0 ? s->apl : s->epl;
  u32 dmask = k_alive(dhp, nd); if (dmask == 0u) return;
  KP D0 = K_SHIP(defSide, FP, CP, 0); KP DT = defSide == 0 ? FP : MP;
  // 第 8 块（下之二）：防守的舰是玩家舰（我方，或演习的对手）时用玩家的式子：舰队防空 × 2 / 1.3、没有对空 CI 时保证击坠 1、固定击坠 / 10
  // （引擎的 playerDef = !isAbyssal(活着的第一艘防守舰)；一支舰队全是玩家舰或全是深海舰，看 0 号舰的标志就够了）
  int pdef = defSide == 0 || ((int)D0[S_FLAGS] & SF_PSHIP) != 0;
  // 第 8 块（上）：这一战里被基地航空队击沉的敌舰仍算进舰队防空、仍能发动对空 CI（不会被选成迎击舰；引擎的 aaPool / _lbasSunk）
  u32 pmask = dmask | (defSide == 1 ? s->elbs : 0u);
  int sum = 0; for (int i = 0; i < nd; i++) if ((pmask >> i) & 1u) sum += (int)D0[i * S_N + S_FAA];
  int FA = k_fleet_aa(MP, defForm, sum);   // （第 9 块之一：整数式，没有 255 的上限）
  // rollAACI：全舰队的（舰，对空 CI）候选按优先级（同优先级按站位）逐个掷，第一个成功的生效
  k_use(s, (2u + skW) * 16u + (defSide == 0 ? 1u : 2u), 0u);
  int ptr[K_NE]; for (int i = 0; i < K_NE; i++) ptr[i] = 0;
  int got = 0; int K100 = 100; int gA = 0; int gB = 0;
  // 第 7 块：敌联合舰队防空（CFX.air）：比例 / 固定击坠各乘 Mod_CF（迎击舰在主力 0.8、在护卫 0.48）；舰队防空是 12 艘之和 × 联合舰队阵型的补正
  int cfAA = defSide == 1 && s->cfAir;
  for (;;) {
    int best = -1; float bp = 0.0f;
    for (int i = 0; i < nd; i++) if (((pmask >> i) & 1u) && ptr[i] < (int)D0[i * S_N + S_AACI_N]) {
      float p = DT[(int)D0[i * S_N + S_AACI_OFF] + ptr[i] * AC_N + AC_PRIO];
      if (best < 0 || p < bp) { best = i; bp = p; }
    }
    if (best < 0) break;
    KP E = DT + (int)D0[best * S_N + S_AACI_OFF] + ptr[best] * AC_N; ptr[best]++;
    if (k_rnd(s) < E[AC_PROB]) {
      got = 1; K100 = (int)E[AC_K100]; gA = (int)E[AC_A]; gB = (int)E[AC_B];
      K_EVT(6, 0, defSide, best, 0, E[AC_ID], K100);
      break;
    }
  }
  if (defSide == 0) s->aaciA += got; else s->aaciE += got;
  if (noAtk) return;
  for (int ai = 0; ai < nat; ai++) if (ahp[ai] > 0) {
    KP A = K_SHIP(atkSide, FP, CP, ai); int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) {
      int c = pl[ai * K_NSLOT + k]; KP P = A + S_PS + k * PS_N;
      if (c <= 0 || !((int)P[PS_FLAGS] & PF_ATTACK)) continue;
      k_use(s, (3u + skW) * 16u + (u32)P[PS_IDX], (u32)A[S_KEY]);
      int di = k_pick(s, dmask, D0); KP T = D0 + di * S_N;
      int aar = (int)P[PS_AAR]; int adj = (int)T[S_ADJAA + (aar & 3)]; float ag = P[PS_AGUAR];
      // 保证击坠：对空 CI 发动时双方都有 floor(A × 回避补正) + B；没有发动时只有我方防空有 1（回避补正 < 1 则为 0）
      int loss;
      if (got) loss = ag == 1.0f ? gA + gB : (gA * k_r100(ag)) / 100 + gB;   // （第 9 块之一：floor(A × 回避补正) 的整数式）
      else loss = (pdef && ag == 1.0f) ? 1 : 0;
      int fl = k_fat(MP, FA, pdef, aar >> 2);
      K_EVT(3, (int)P[PS_IDX] + (skW ? 8 : 0), atkSide, ai, di, adj * 1024 + fl, loss * 1024 + K100);
      if (cfAA) {
        // floor(加重对空 × Mod_CF / 400 × 机数)、floor(和 × Mod_CF × K × 0.75 / 8)：整数式（固定击坠的整数式与 JS 的双精度结果处处相同，
        // 编译层验过；比例击坠在极少数（加重对空，机数）上 JS 比精确值少 1——第 9 块之一起单 / 双精度版都给精确值，同 floor(加重对空 / 400 × 机数)）
        int rl = di >= 6; int m100 = (int)MP[M_CF + CF_AAMOD + rl];
        if (k_rnd(s) < 0.5f) loss += (adj * c * m100) / 40000;   // （第 9 块之一：双精度版也用精确值）
        if (k_rnd(s) < 0.5f) loss += ((adj + fl) * m100 * K100 * 3) / 320000;
      } else {
      if (k_rnd(s) < 0.5f) loss += (adj * c) / 400;                                   // 比例击坠 floor(加重对空 / 400 × 机数)
      if (k_rnd(s) < 0.5f) {                                                          // 固定击坠
        int sm = adj + fl;
        loss += pdef ? (sm * K100) / 1000 : (sm * K100 * 3) / 3200;                   // 玩家舰 floor(和 × K / 10)，深海舰 floor(和 × K × 0.75 / 8)
      }
      }
      int r = c - loss; pl[ai * K_NSLOT + k] = r < 0 ? 0 : r;
    }
  }
}
// rollContact：返回触接倍率 × 100（100 = 没有触接）。st = 这一侧的制空状态
KFN_BIG int k_contact(Sim* s, KP FP, KP CP, int side, int st, int aboard) {
  if (st == 3 || st == 5 || aboard) return 100;
  const int* hp = side == 0 ? s->ahp : s->ehp; const int* pl = side == 0 ? s->apl : s->epl;
  KP ORD = side == 0 ? FP + L_CTORD : CP + C_CTORD;
  int trig = 0; int n = 0;
  for (int k = 0; k < K_MAXCT; k++) {
    int e = (int)ORD[k]; if (e < 0) break;
    int i = e >> 3; int sl = e & 7;
    if (hp[i] <= 0 || pl[i * K_NSLOT + sl] <= 0) continue;
    n++; trig += (int)K_SHIP(side, FP, CP, i)[S_PS + sl * PS_N + PS_CT_TRIG];
  }
  if (n == 0) return 100;
  float td = st == 1 ? 25.0f : (st == 2 ? 40.0f : 55.0f);
  if (k_rnd(s) * td >= (float)(1 + trig)) return 100;
  float sd = st == 1 ? 14.0f : (st == 2 ? 16.0f : 18.0f);
  for (int k = 0; k < K_MAXCT; k++) {
    int e = (int)ORD[k]; if (e < 0) break;
    int i = e >> 3; int sl = e & 7;
    if (hp[i] <= 0 || pl[i * K_NSLOT + sl] <= 0) continue;
    KP P = K_SHIP(side, FP, CP, i) + S_PS + sl * PS_N;
    if (k_rnd(s) * sd < P[PS_LOS]) return (int)P[PS_CT_MOD];
  }
  return 100;
}
// collectStrikes：一方的每个攻击机格先锁定目标（双方都锁定完才开始结算）。tg = 目标（-1 = 不攻击），cn = 锁定时的机数，
// pm = 各舰当时的在机格位图（熟练度按它算）。返回攻击的格数
KFN_BIG int k_lock_strikes(Sim* s, KP FP, KP MP, KP CP, int side, int defForm, u32 skW, int* tg, int* cn, int* pm) {
  const int* ahp = side == 0 ? s->ahp : s->ehp; int n = side == 0 ? s->na : s->ne;
  const int* dhp = side == 0 ? s->ehp : s->ahp; int nd = side == 0 ? s->ne : s->na;
  const int* pl = side == 0 ? s->apl : s->epl;
  int nsl = side == 0 ? 6 : K_NE;
  for (int i = 0; i < nsl * K_NSLOT; i++) { tg[i] = -1; cn[i] = 0; }
  for (int i = 0; i < nsl; i++) pm[i] = 0;
  u32 dmask = k_alive(dhp, nd) & ~(side == 0 ? s->esub : s->asub); if (dmask == 0u) return 0;   // 空袭不选潜艇；没有水面舰就没有空袭
  KP D0 = K_SHIP(1 - side, FP, CP, 0); int cnt = 0;
  for (int ai = 0; ai < n; ai++) if (ahp[ai] > 0) {
    KP A = K_SHIP(side, FP, CP, ai); int nps = (int)A[S_NPS]; int m = 0;
    for (int k = 0; k < nps; k++) if (pl[ai * K_NSLOT + k] > 0) m |= 1 << k;
    pm[ai] = m;
    for (int k = 0; k < nps; k++) {
      int c = pl[ai * K_NSLOT + k]; KP P = A + S_PS + k * PS_N;
      if (c <= 0 || !((int)P[PS_FLAGS] & PF_ATTACK)) continue;
      k_use(s, (5u + skW) * 16u + (u32)P[PS_IDX], (u32)A[S_KEY]);
      tg[ai * K_NSLOT + k] = k_pick_target(s, dmask, D0, dhp, K_FORMV(MP, defForm, FM_FLAGPROT), -1, 0, side == 0 ? s->einst : 0u, K_PKM(s, side, defForm));
      cn[ai * K_NSLOT + k] = c; cnt++;
    }
  }
  return cnt;
}
// resolveStrikes：结算一方的空袭。ct100 = 这一方的触接倍率 × 100；aarb = 我方对空喷进弹幕成功的舰（位图，只对敌方的空袭有效）
KFN_BIG void k_resolve_strikes(Sim* s, KP FP, KP MP, KP CP, int side, u32 skW, const int* tg, const int* cn, const int* pm, int ct100, u32 aarb) {
  int n = side == 0 ? s->na : s->ne; const int* dhp = side == 0 ? s->ehp : s->ahp;
  KP D0 = K_SHIP(1 - side, FP, CP, 0); KP TB = side == 0 ? FP : MP;
  for (int ai = 0; ai < n; ai++) {
    KP A = K_SHIP(side, FP, CP, ai); int nps = (int)A[S_NPS];
    // 第 6 块：蓝字雷装 / 爆装加成给「锁定目标时在机的、雷装 / 爆装最高的那一格」（同值取靠前的；collectStrikes 的规则）
    // （第 8 块下之二：演习的对手是玩家舰，同样换格；深海舰的 S_BONUSF 恒为 0）
    int bT = -1; int bB = -1;
    if ((int)A[S_BONUSF] != 0) {
      int bf = (int)A[S_BONUSF]; float bestT = -1.0f; float bestB = -1.0f;
      for (int k = 0; k < nps; k++) if ((pm[ai] >> k) & 1) {
        KP P = A + S_PS + k * PS_N; float bs = P[PS_BSTAT]; if (bs < 0.0f) continue;
        if ((int)P[PS_FLAGS] & PF_TB) { if ((bf & 1) && bs > bestT) { bestT = bs; bT = k; } }
        else if ((bf & 2) && bs > bestB) { bestB = bs; bB = k; }
      }
    }
    for (int k = 0; k < nps; k++) {
      int ti = tg[ai * K_NSLOT + k]; if (ti < 0) continue;
      KP P = A + S_PS + k * PS_N;
      k_use(s, (6u + skW) * 16u + (u32)P[PS_IDX], (u32)A[S_KEY]);
      if (dhp[ti] <= 0) continue;                                   // 目标已被同一轮先结算的空袭击沉
      if (side == 1 && ((aarb >> ti) & 1u)) continue;               // 喷进弹幕成功：这一轮空袭对它无效
      KP T = D0 + ti * S_N;
      // 第 7 块：我方空袭打敌联合舰队（CFX.air）：基本命中 115（主力）/ 80（护卫），攻击力里的 Mod_CF 在上限之前（查 PS_CFTAB 的表）
      int cfa = side == 0 && s->cfAir; int crl = ti >= 6;
      // 第 9 块之一：h = min(max(基本命中 − (回避项 − 燃料惩罚), 10) × 防御士气, 96) 用整数式（k_hcap：燃料按整数单位精确算）
      i64 HN = 0; i64 HD = 1;
      k_hcap(cfa ? (int)MP[M_CF + CF_AIRACC + crl] : 95, (int)T[S_EVA_AIR], side == 1 ? s->afu[ti] : 0, side == 1 ? (int)T[S_FMAX] : 0, 10, side == 1 ? k_morale_def10(s->acond[ti]) : 10, &HN, &HD);
      int pacc = 0; int pcr = 0; int pcd6 = K_CDM;
      if (side == 0) k_prof(FP, A, pm[ai], 0, &pacc, &pcr, &pcd6);
      float hitPct = (float)((int)(HN / HD) + pacc + 1); float critPct = (float)(pcr + 1);
      int phase = 5 + (skW ? 8 : 0) + 16 * (int)P[PS_IDX];
      K_EVT(1, phase, side, ai, ti, hitPct, critPct);
      float roll = k_rnd(s) * 100.0f;
      if (roll >= hitPct) continue;
      int crit = roll < critPct;
      int off = (int)P[PS_STKTAB]; int tb15 = 1;
      if (((int)P[PS_FLAGS] & PF_TB) && !(k_rnd(s) < 0.5f)) { off += (int)P[PS_MAX] + 1; tb15 = 0; }   // 舰攻：1.5 倍 / 0.8 倍各半
      if (k == bT || k == bB) off += (((int)P[PS_FLAGS] & PF_TB) ? 2 : 1) * ((int)P[PS_MAX] + 1);       // 带蓝字加成的那一份表
      int pw;
      int tfl = side == 0 ? (int)T[S_FLAGS] : 0;
      int tbInst = (tfl & SF_INST) && ((int)P[PS_FLAGS] & PF_TB);
      int rawo = (int)P[PS_STKRAW] + (off - (int)P[PS_STKTAB]); float tbi = tb15 ? 37.5f : 20.0f;
      if (cfa) {
        // 对敌联合舰队：换成带 Mod_CF 的那一份表（[0] = 一份的长度，然后 [对主力][对护卫]，各自的布局同原表）
        int rel = off - (int)P[PS_STKTAB]; int cb = (int)P[PS_CFTAB]; int cr = (int)P[PS_CFRAW];
        off = cb + 1 + crl * (int)TB[cb] + rel;
        if (cr >= 0) rawo = cr + 1 + crl * (int)TB[cr] + rel;
        tbi = MP[M_CF + CF_AIRTB + crl * 2 + (tb15 ? 0 : 1)];
      }
      if (side == 0 && (tbInst || T[S_AIRDEP] > 0.0f || T[S_AIRSP] > 0.0f || (tfl & SF_PT))) {
        // 第 5 块（只有我方的空袭）：对陆上型舰攻的雷装当 0（上限前 = 机种倍率 × 25）；集积地 / 空母棲姫 / 砲台小鬼另有随机补正，
        // 乘在取整之前（各掷一次，顺序：集积地 -> 特殊补正）；PT 的补正乘在取整之后、触接倍率之前。照 JS 的运算顺序用浮点
        int base;
        if (T[S_AIRDEP] > 0.0f || T[S_AIRSP] > 0.0f) {
          float raw = tbInst ? tbi : TB[rawo + cn[ai * K_NSLOT + k]];
          if (T[S_AIRDEP] > 0.0f) raw = raw * (k_rnd(s) < 0.5f ? T[S_AIRDEP] : T[S_AIRDEP + 1]);
          if (T[S_AIRSP] > 0.0f) raw = raw * (k_rnd(s) < 0.5f ? T[S_AIRSP] : T[S_AIRSP + 1]);
          base = (int)KFLOOR(raw);
        } else base = tbInst ? (int)KFLOOR(tbi) : (int)TB[off + cn[ai * K_NSLOT + k]];
        if (tfl & SF_PT) {
          // 第 9 块之一：floor(floor(上限后) × 0.5 / 0.8 × 触接倍率) 的整数式（两个两位小数）
          float pm = k_rnd(s) < MP[M_PTAIR] ? MP[M_PTAIR + 1] : MP[M_PTAIR + 2];
          pw = (base * k_r100(pm) * ct100) / 10000;
        } else pw = (base * ct100) / 100;
      } else pw = ((int)TB[off + cn[ai * K_NSLOT + k]] * ct100) / 100;                    // floor(floor(上限后) × 触接倍率)
      if (crit) pw = (int)(k_crit100((i64)pw * 100, pcd6) / 100);   // （第 9 块之一：floor(× 1.5 × 熟练度倍率) 的整数式）
      int ammo = side == 0 ? k_ammo_pct(s, FP, ai) : 100;
      int dealt = k_apply_damage(s, side, ti, T, pw * 100, ammo, phase, ai, 0, k_ammomod(MP, ammo), (float)pw, side == 0 ? s->ahist[ai] : 1.0f, 0, -1);
      if (side == 0) s->adealt[ai] += dealt;
    }
  }
}
// runAerialCombat：返回制空状态（1 确保 ~ 5 丧失）。isRaid = 空袭点（我方不攻击、不被对空射击）；wave = 第几轮（航空战点有两轮）；
// aboard = 索敌失败，我方飞机留在舰上（不起飞、不损失）
KFN int k_air(Sim* s, KP FP, KP MP, KP CP, int af, int ef, int isRaid, int wave, int aboard) {
  int na = s->na; int ne = s->ne; u32 skW = wave >= 2 ? 8u : 0u;
  int aHas = 0; int aLaunch = 0; int eHas = 0; int eLaunch = 0; int aFP = 0;
  if (!aboard) aFP = k_airpower(s, FP, MP, CP, 0, &aHas, &aLaunch);
  int eFP = k_airpower(s, FP, MP, CP, 1, &eHas, &eLaunch);
  if (!aLaunch && !eLaunch) return 3;            // 双方都没有飞机起飞：不发生航空战，按均势
  if (!aHas && !eHas) return 1;                  // 只有侦察机：敌方制空值 0 -> 确保
  int st;
  if (eFP == 0) st = 1; else if (aFP >= 3 * eFP) st = 1; else if (2 * aFP >= 3 * eFP) st = 2; else if (3 * aFP > 2 * eFP) st = 3; else if (3 * aFP > eFP) st = 4; else st = 5;
  K_EVT(4, wave, 0, st, 0, aFP, eFP);
  int ehp0[K_NE]; int ahp0[6];
  for (int i = 0; i < 6; i++) ahp0[i] = s->ahp[i];
  for (int i = 0; i < K_NE; i++) ehp0[i] = s->ehp[i];
  // 第一阶段：我方 floor(机数 × (rand(0, C/3) + C/4) / 10)，敌方 floor(机数 × (0.035 × randInt(0, 11-C) + 0.065 × randInt(0, 11-C)))
  if (aHas) {
    float c3 = MP[M_AIRC + (st - 1) * 2]; float c4 = MP[M_AIRC + (st - 1) * 2 + 1];
    for (int i = 0; i < na; i++) if (s->ahp[i] > 0) {
      KP A = K_SHIP(0, FP, CP, i); int nps = (int)A[S_NPS];
      for (int k = 0; k < nps; k++) {
        int c = s->apl[i * K_NSLOT + k]; KP P = A + S_PS + k * PS_N;
        if (c <= 0 || !((int)P[PS_FLAGS] & PF_AIRCOMBAT)) continue;
        k_use(s, (1u + skW) * 16u + (u32)P[PS_IDX], (u32)A[S_KEY]);
        int jb = ((int)P[PS_FLAGS] & PF_JETB) != 0;                      // 第 6 块：噴式战斗爆击机的第一阶段击坠 × 0.6
        int loss = k_floor_frac((float)c * (k_rnd(s) * c3 + c4), jb ? 6 : 1, jb ? 100 : 10);   // （第 9 块之一：floor(y / 10 [× 0.6]) 的整数比较）
        int r = c - loss; s->apl[i * K_NSLOT + k] = r < 0 ? 0 : r;
      }
    }
  }
  if (eHas) {
    int mc = st == 1 ? 10 : (st == 2 ? 8 : (st == 3 ? 6 : (st == 4 ? 4 : 1)));
    // 第 8 块（下之二）：敌方一侧的玩家舰（演习的对手）照我方的式子，用它自己那一侧的制空状态（6 - st）的 C；噴式战斗爆击机 × 0.6
    float c3e = MP[M_AIRC + (5 - st) * 2]; float c4e = MP[M_AIRC + (5 - st) * 2 + 1];
    for (int i = 0; i < ne; i++) if (s->ehp[i] > 0) {
      KP A = K_SHIP(1, FP, CP, i); int nps = (int)A[S_NPS]; int psh = ((int)A[S_FLAGS] & SF_PSHIP) != 0;
      for (int k = 0; k < nps; k++) {
        int c = s->epl[i * K_NSLOT + k]; KP P = A + S_PS + k * PS_N;
        if (c <= 0 || !((int)P[PS_FLAGS] & PF_AIRCOMBAT)) continue;
        k_use(s, (1u + skW) * 16u + (u32)P[PS_IDX], (u32)A[S_KEY]);
        int loss;
        if (psh) {
          int jb = ((int)P[PS_FLAGS] & PF_JETB) != 0;
          loss = k_floor_frac((float)c * (k_rnd(s) * c3e + c4e), jb ? 6 : 1, jb ? 100 : 10);
        } else {
          int a = k_randint0(s, mc); int b = k_randint0(s, mc);
          loss = (c * (7 * a + 13 * b)) / 200;     // 整数式与 JS 的双精度结果在机数 <= 255 时处处相同（编译层验过）
        }
        int r = c - loss; s->epl[i * K_NSLOT + k] = r < 0 ? 0 : r;
      }
    }
  }
  // 第二阶段：对空射击
  if (!isRaid) k_stage2(s, FP, MP, CP, 0, ef, skW, aboard);
  k_stage2(s, FP, MP, CP, 1, af, skW, 0);
  // 第三阶段：触接 -> 双方锁定目标 -> 对空喷进弹幕 -> 结算（我方先、敌方后；同一轮里被击沉的舰照样攻击）
  k_use(s, (4u + skW) * 16u + 1u, 0u);
  int aCt = isRaid ? 100 : k_contact(s, FP, CP, 0, st, aboard);
  k_use(s, (4u + skW) * 16u + 2u, 0u);
  int eCt = k_contact(s, FP, CP, 1, 6 - st, 0);
  int atg[6 * K_NSLOT]; int acn[6 * K_NSLOT]; int apm[6]; int etg[K_NE * K_NSLOT]; int ecn[K_NE * K_NSLOT]; int epm[K_NE];
  int nA = 0;
  if (!isRaid && !aboard) nA = k_lock_strikes(s, FP, MP, CP, 0, ef, skW, atg, acn, apm);
  int nE = k_lock_strikes(s, FP, MP, CP, 1, af, skW, etg, ecn, epm);
  u32 aarb = 0u;
  if (nE > 0) for (int i = 0; i < na; i++) if (s->ahp[i] > 0) {
    KP A = K_SHIP(0, FP, CP, i);
    if (A[S_AARB] > 0.0f) { k_use(s, (7u + skW) * 16u, (u32)A[S_KEY]); if (k_rnd(s) < A[S_AARB]) aarb |= 1u << i; }
  }
  if (nA > 0) k_resolve_strikes(s, FP, MP, CP, 0, skW, atg, acn, apm, aCt, 0u);
  if (nE > 0) k_resolve_strikes(s, FP, MP, CP, 1, skW, etg, ecn, epm, eCt, aarb);
  for (int i = 0; i < K_NE; i++) {
    if (ehp0[i] > 0 && s->ehp[i] <= 0) s->airSunk++;
    if (ehp0[i] > s->ehp[i]) s->airDmgE += ehp0[i] - s->ehp[i];
  }
  for (int i = 0; i < 6; i++) if (ahp0[i] > s->ahp[i]) s->airDmgA += ahp0[i] - s->ahp[i];
  return st;
}

// runFleetJetAssault（第 6 块）：我方空母的噴式机在航空战之前先攻击一次（空袭点、夜战点没有；索敌失败也照常发生）。
// 没有水面目标就不发生、也不花钢。整个阶段只用一条随机数流（阶段 48）。顺序照引擎：
//   钢 = Σ ceil(开始时的机数 × 系数 / 10)（噴式战斗机也算）→ 对空射击（没有对空 CI、没有保证击坠；迎击舰在活着的敌舰里均匀取，
//   两次各 50% 的击坠照敌方防空的公式，飞机的对空射击回避照常）→ 各格锁定目标（旗舰庇护照常）→ 依次结算：
//   命中率 floor(clamp(95 - 回避项, 10, 96)) + 熟练度命中 + 1，暴击率 = 熟练度暴击率 + 1，攻击力查表 floor(上限 170 (爆装 × √机数 + 25))，
//   打 PT 再 floor(× 0.5 / 0.8)，暴击 floor(× 1.5 × 熟练度倍率)；没有触接。熟练度按对空射击之后的在机格算。
KFN void k_jet_assault(Sim* s, KP FP, KP MP, KP CP, int ef) {
  int na = s->na; int ne = s->ne; int any = 0;
  for (int i = 0; i < na; i++) if (s->ahp[i] > 0) {
    KP A = FP + L_SHIPS + i * S_N; int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) if (s->apl[i * K_NSLOT + k] > 0 && ((int)A[S_PS + k * PS_N + PS_FLAGS] & PF_JET)) any = 1;
  }
  if (!any) return;
  u32 emask = k_alive(s->ehp, ne); u32 surf = emask & ~s->esub;
  if (surf == 0u) return;
  k_use(s, 48u * 16u, 0u);
  KP D0 = K_SHIP(1, FP, CP, 0);
  // 第 8 块（下之二）：防守的是演习的对手（玩家舰）时用玩家的式子：舰队防空 × 2 / 1.3、固定击坠 / 10（引擎 runFleetJetAssault 的 playerDef）
  int pd = ((int)D0[S_FLAGS] & SF_PSHIP) != 0;
  int sum = 0; for (int i = 0; i < ne; i++) if (s->ehp[i] > 0) sum += (int)D0[i * S_N + S_FAA];
  int FA = k_fleet_aa(MP, ef, sum);
  int steel = 0;
  for (int i = 0; i < na; i++) if (s->ahp[i] > 0) {
    KP A = FP + L_SHIPS + i * S_N; int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) {
      int c = s->apl[i * K_NSLOT + k]; KP P = A + S_PS + k * PS_N;
      if (c <= 0 || !((int)P[PS_FLAGS] & PF_JET)) continue;
      int k10 = (int)FP[(int)P[PS_XTAB]];
      if (k10 > 0) steel += (c * k10 + 9) / 10;
    }
  }
  s->jetSteel += steel;
  // 对空射击（敌方防空）：噴式战斗机不在此列
  for (int i = 0; i < na; i++) if (s->ahp[i] > 0) {
    KP A = FP + L_SHIPS + i * S_N; int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) {
      int c = s->apl[i * K_NSLOT + k]; KP P = A + S_PS + k * PS_N; int pf = (int)P[PS_FLAGS];
      if (c <= 0 || !(pf & PF_JET) || (pf & PF_JETF)) continue;
      int di = k_pick(s, emask, D0); KP T = D0 + di * S_N;
      int aar = (int)P[PS_AAR]; int adj = (int)T[S_ADJAA + (aar & 3)];
      int fl = k_fat(MP, FA, pd, aar >> 2);
      K_EVT(3, (int)P[PS_IDX] + 16, 0, i, di, adj * 1024 + fl, 100);
      int loss = 0;
      if (k_rnd(s) < 0.5f) loss += (adj * c) / 400;
      if (k_rnd(s) < 0.5f) loss += pd ? (adj + fl) / 10 : ((adj + fl) * 300) / 3200;   // floor(和 / 10)（玩家舰）/ floor(和 × 0.75 / 8)
      int r = c - loss; s->apl[i * K_NSLOT + k] = r < 0 ? 0 : r;
    }
  }
  // 锁定目标
  int tg[6 * K_NSLOT]; int pmv[6];
  for (int i = 0; i < 6 * K_NSLOT; i++) tg[i] = -1;
  for (int i = 0; i < 6; i++) pmv[i] = 0;
  for (int i = 0; i < na; i++) if (s->ahp[i] > 0) {
    KP A = FP + L_SHIPS + i * S_N; int nps = (int)A[S_NPS]; int m = 0;
    for (int k = 0; k < nps; k++) if (s->apl[i * K_NSLOT + k] > 0) m |= 1 << k;
    pmv[i] = m;
    for (int k = 0; k < nps; k++) {
      int pf = (int)A[S_PS + k * PS_N + PS_FLAGS];
      if (s->apl[i * K_NSLOT + k] <= 0 || !(pf & PF_JET) || (pf & PF_JETF)) continue;
      tg[i * K_NSLOT + k] = k_pick_target(s, surf, D0, s->ehp, K_FORMV(MP, ef, FM_FLAGPROT), -1, 0, s->einst, K_PKM(s, 0, ef));
    }
  }
  // 结算（目标已经被先结算的格击沉时，引擎照样掷骰，只是不再造成伤害）
  for (int i = 0; i < na; i++) {
    KP A = FP + L_SHIPS + i * S_N; int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) {
      int ti = tg[i * K_NSLOT + k]; if (ti < 0) continue;
      KP P = A + S_PS + k * PS_N; KP T = D0 + ti * S_N; int c = s->apl[i * K_NSLOT + k];
      float h = 95.0f - T[S_EVA_AIR]; if (h < 10.0f) h = 10.0f; if (h > 96.0f) h = 96.0f;
      int pacc = 0; int pcr = 0; int pcd6 = K_CDM;
      k_prof(FP, A, pmv[i], 0, &pacc, &pcr, &pcd6);
      float hitPct = KFLOOR(h) + (float)pacc + 1.0f; float critPct = (float)(pcr + 1);
      int phase = 11 + 16 * (int)P[PS_IDX];
      if (s->ehp[ti] > 0) { K_EVT(1, phase, 0, i, ti, hitPct, critPct); }
      float roll = k_rnd(s) * 100.0f;
      if (roll >= hitPct) continue;
      int crit = roll < critPct;
      int pw = (int)FP[(int)P[PS_XTAB] + 1 + c];
      if ((int)T[S_FLAGS] & SF_PT) pw = (pw * k_r100(k_rnd(s) < MP[M_PTAIR] ? MP[M_PTAIR + 1] : MP[M_PTAIR + 2])) / 100;   // （第 9 块之一：floor(× 0.5 / 0.8) 的整数式）
      if (crit) pw = (int)(k_crit100((i64)pw * 100, pcd6) / 100);
      int ammo = k_ammo_pct(s, FP, i);
      int dealt = k_apply_damage(s, 0, ti, T, pw * 100, ammo, phase, i, 0, k_ammomod(MP, ammo), (float)pw, s->ahist[i], 0, -1);
      s->adealt[i] += dealt; s->jetDmg += dealt;
    }
  }
}

// ================================================================ 反潜（第 4 块）
// 反潜表里本舰当前的 AWF_* 标志（表按在机格的位图查）。没有表 = 任何时候都不能反潜
KFN int k_asw_fl(Sim* s, KP FP, KP MP, KP A, int side, int i) {
  int off = (int)A[S_ASW_OFF]; if (off < 0) return 0;
  const int* pl = side == 0 ? s->apl : s->epl; int nps = (int)A[S_NPS]; int m = 0;
  for (int k = 0; k < nps; k++) if (pl[i * K_NSLOT + k] > 0) m |= 1 << k;
  return (int)(side == 0 ? FP : MP)[off + m * AW_N + AW_FLAGS];
}
// doASWAttack。ph = 4 先制反潜 / 6 炮击里的反潜 / 7 夜战点的反潜（事件点的 phase 也用它）。调用前已经 k_use 过、目标已经选好。
// 攻击力 = (基本部分 × 装备协同 × 阵型 × 交战形态 × 损伤) 过上限 170 后取整；暴击 floor(× 1.5 × 熟练度倍率)；
// 命中项 = floor(S_ASW_ACC × 阵型 × 士气)，暴击系数 1.1；回避项 = (被反潜的回避项 - 燃料惩罚) × 梯形阵的后置倍率。照 JS 的运算顺序写
KFN_BIG void k_asw_attack(Sim* s, KP FP, KP MP, KP CP, int side, int ai, int ti, int atkForm, int defForm, float engMod, int ph) {
  KP A = K_SHIP(side, FP, CP, ai); KP T = K_SHIP(1 - side, FP, CP, ti);
  int orf = 0; int nDb = 0; int nTb = 0;
  int pm = k_slot_scan(side == 0 ? s->apl : s->epl, A, ai, &orf, &nDb, &nTb);
  KP R = (side == 0 ? FP : MP) + (int)A[S_ASW_OFF] + pm * AW_N;
  int awf = (int)R[AW_FLAGS];
  float formAcc = K_FORMV(MP, atkForm, FM_ASWACC);
  if ((atkForm == 2 && defForm == 5) || (atkForm == 4 && defForm == 1) || (atkForm == 5 && defForm == 4)) formAcc = 1.0f;
  // 第 7 块：攻击方用警戒阵 = 命中 / 攻击力补正按「主力舰 / 警戒舰」换（命中的不被阵型相克抵消）；
  // 防守方用警戒阵 = 命中项多一层 floor(floor(基本项) × 按站位的倍率)
  float formAsw = K_FORMV(MP, atkForm, FM_ASW);
  if (atkForm == 6) { KP V = MP + M_VG + (A[S_VG_MAIN] != 0.0f ? 0 : VG_N); formAcc = V[VG_ASWACC]; formAsw = V[VG_ASW]; }
  // 第 9 块之一：命中项 floor(floor(基本项) × 阵型 × 士气)（阵型 / 士气都是两位小数）、回避项的燃料惩罚与梯形阵的 × 1.4 都用整数式（数学上的精确值）
  int accB = (int)A[S_ASW_ACC]; if (defForm == 6) accB = (accB * k_r100(T[S_VG_DEFS])) / 100;
  int accTerm = (int)(((i64)accB * k_r100(formAcc) * (side == 0 ? k_morale_atk100(s->acond[ai], 0) : 100)) / 10000);
  int eph = ph == 6 ? ph + s->phOff : ph;                // 事件点的阶段（联合舰队的三轮炮击各加一个偏移）
  int post10 = (int)(K_FORMV(MP, defForm, FM_ASWEVAPOST) * 10.0f + 0.5f);
  int pacc = 0; int pcr = 0; int pcd6 = K_CDM;
  if (ph == 6 && side == 0 && (awf & AWF_PROF)) k_prof(FP, A, pm, 0, &pacc, &pcr, &pcd6);
  int r = k_hitcrit(s, accTerm, (int)T[s->ecol[(1 - side) * 6 + 4]], side == 1 ? s->afu[ti] : 0, side == 1 ? (int)T[S_FMAX] : 0, post10,
                    side == 1 ? k_morale_def10(s->acond[ti]) : 10, 110, pacc, pcr, eph, side, ai, ti);
  if (r == 0) return;
  int d = k_dstate(side == 0 ? s->ahp[ai] : s->ehp[ai], (int)A[S_MAXHP]);
  float dmgMod = d == 2 ? 0.7f : (d == 3 ? 0.4f : 1.0f);
  float pre = R[ph == 7 ? AW_NIGHT : AW_DAY] * A[S_ASW_SYN] * formAsw * engMod * dmgMod;
  int fp = k_capfloor(pre, 170.0f);
  if (r == 2) fp = (int)(k_crit100((i64)fp * 100, pcd6) / 100);
  int ammo = side == 0 ? k_ammo_pct(s, FP, ai) : 100;
  int dealt = k_apply_damage(s, side, ti, T, fp * 100, ammo, eph, ai, (int)A[S_ASW_ART] >= 0 ? (side == 0 ? FP : MP) + (int)A[S_ASW_ART] : 0, ammo < 50 ? MP[M_AMMOMOD + ammo] : 1.0f, (float)fp, side == 0 ? s->ahist[ai] : 1.0f, 0, -1);
  if (side == 0) { s->adealt[ai] += dealt; s->aswDmg += dealt; }
  else if (ph == 4) s->openTaken += dealt;
}

// ================================================================ 昼战
// calcFleetObsLoS：floor(√A + 0.1 × A)，A = 存活舰的素索敌 + 在机的水侦 / 水爆的 索敌 × floor(√机数)。整数运算（与 JS 的双精度结果相同）
KFN int k_obs_los(Sim* s, KP FP, KP CP, int side) {
  const int* hp = side == 0 ? s->ahp : s->ehp; const int* pl = side == 0 ? s->apl : s->epl; int n = side == 0 ? s->na : s->ne;
  int a = 0;
  // （第 7 块：敌联合舰队的舰炮击时，舰队索敌按这一轮炮击面对的那个敌舰队算——引擎传进去的 atkFleet）
  for (int i = 0; i < n; i++) if (hp[i] > 0 && (side == 0 || ((s->etm >> i) & 1u))) {
    KP A = K_SHIP(side, FP, CP, i); int nps = (int)A[S_NPS]; a += (int)A[S_NLOS];
    for (int k = 0; k < nps; k++) {
      int c = pl[i * K_NSLOT + k]; KP P = A + S_PS + k * PS_N;
      if (c > 0 && ((int)P[PS_FLAGS] & PF_OBS)) a += (int)P[PS_LOS] * k_isqrt((float)c);
    }
  }
  if (a <= 0) return 0;
  int q = a / 10; int r = a - 10 * q; int m = k_isqrt((float)a);
  if ((10 * (m + 1) - r) * (10 * (m + 1) - r) <= 100 * a) m++;      // floor(√A + r / 10)
  return q + m;
}
// canCarrierShell：空母式炮击要「没有中破（装甲空母：没有大破）并且还有舰爆 / 舰攻在机」（深海陆上型：还有带雷装 / 爆装的飞机在机）
KFN int k_cv_can_shell(int fl, int d, int orf) { return d < ((fl & SF_CVB) ? 3 : 2) && (orf & PF_CVATK) != 0; }

// doDayShellAttack。side = 攻击方（0 我方）；airState = 本场的制空状态（我方视角）
// 第 6 块（下）：tTi >= 0 = 舰娘特殊攻击的一发（引擎的 touch 参数）：目标已经选好（tTi），不看能不能炮击 / 反潜优先，倍率 tMult 乘在上限之后
// （代替弹着观测 / CI；徹甲弹的倍率照乘），命中倍率 tAcc，只有一发，失手 = 擦伤。平常的攻击 tTi = -1
KFN void k_day_attack(Sim* s, KP FP, KP MP, KP CP, int side, int ai, int atkForm, int defForm, float engMod, int airState, int tTi, float tMult, float tAcc) {
  int* ahp = side == 0 ? s->ahp : s->ehp; int* dhp = side == 0 ? s->ehp : s->ahp; int nd = side == 0 ? s->ne : s->na;
  if (ahp[ai] <= 0) return;
  KP A = K_SHIP(side, FP, CP, ai); int fl = (int)A[S_FLAGS];
  int d = k_dstate(ahp[ai], (int)A[S_MAXHP]);
  int orf = 0; int nDb = 0; int nTb = 0; int pm = 0;
  if ((int)A[S_NPS] > 0) pm = k_slot_scan(side == 0 ? s->apl : s->epl, A, ai, &orf, &nDb, &nTb);
  int cvCan = (fl & SF_CARRIER) ? k_cv_can_shell(fl, d, orf) : 1;
  if (tTi < 0 && !cvCan && !(fl & SF_AOCV)) return;                  // 排进队列之后中破 / 飞机打光：轮空（空母式的补给舰先看能不能反潜）
  u32 dsub = side == 0 ? s->esub : s->asub; u32 inst = side == 0 ? s->einst : 0u;
  u32 mask = k_alive(dhp, nd); if (side == 0) mask &= s->etm; if (mask == 0u) return;   // （第 7 块：敌联合舰队 = 这一轮炮击面对的那个舰队）
  KP D0 = K_SHIP(1 - side, FP, CP, 0);
  float fprot = K_FORMV(MP, defForm, FM_FLAGPROT); int pkm = K_PKM(s, side, defForm);
  u32 subs = mask & dsub; mask &= ~dsub;
  int ti = tTi; int ph = (tTi >= 0 ? 12 : 1) + s->phOff;
  // 第 5 块：天雾改二 / 改二丁和相邻的驱逐 / 海防，只要还有 PT 就先打 PT（在潜艇优先之前）
  if (tTi < 0 && side == 0 && A[S_AMAGIRI] > 0.0f && (mask & s->ept) != 0u) ti = k_pick_pt(s, mask & s->ept, mask, D0, dhp, fprot, inst);
  if (ti < 0) {
    if (subs != 0u && (int)A[S_ASW_OFF] >= 0 && !(fl & SF_SUB)) {
      // 对面还有潜艇：能反潜的舰必须打潜艇（铃谷 / 熊野航改二例外：还有水面舰就先打水面舰）
      int awf = k_asw_fl(s, FP, MP, A, side, ai);
      if ((awf & (d >= 2 ? AWF_DAY_CH : AWF_DAY)) && !((awf & AWF_SURF1ST) && mask != 0u)) {
        int si = k_pick_target(s, subs, D0, dhp, fprot, -1, 0, inst, pkm);
        k_asw_attack(s, FP, MP, CP, side, ai, si, atkForm, defForm, engMod, 6);
        return;
      }
    }
    if (!cvCan) return;                                              // 空母式的补给舰：不能炮击、也没有潜艇可打
    // 目标范围：带内火艇的潜艇只打陆上型；第百一号输送舰先打陆上型；空母式炮击没有对地舰爆在机、却有别的舰爆在机时不打陆上型
    if (fl & SF_SUB) mask &= inst;
    else if ((fl & SF_INST1ST) && (mask & inst) != 0u) mask &= inst;
    else if ((fl & SF_CARRIER) && !(orf & PF_AIDB) && (orf & PF_BLKDB)) mask &= ~inst;
    if (mask == 0u) return;                                          // 只剩潜艇而自己不能反潜（或没有能打的目标）：轮空
    ti = k_pick_target(s, mask, D0, dhp, fprot, -1, 0, inst, pkm);
  }
  KP T = D0 + ti * S_N; int tfl = (int)T[S_FLAGS];
  int isPt = side == 0 && (tfl & SF_PT) != 0; int icls = side == 0 ? (int)T[S_INST] : 0;
  float hist = side == 0 ? s->ahist[ai] : 1.0f;
  // （第 9 块之一：命中的阵型补正存成 × 10000 的整数 f4——警戒阵打驱逐舰时是两个两位小数的乘积）
  float formAcc = K_FORMV(MP, atkForm, FM_SHELLACC); int f4 = k_r100(formAcc) * 100;
  if ((atkForm == 2 && defForm == 5) || (atkForm == 4 && defForm == 1) || (atkForm == 5 && defForm == 4)) { formAcc = 1.0f; f4 = 10000; }
  // 第 7 块：攻击方用警戒阵 = 攻击力 / 命中补正按「主力舰 / 警戒舰」换，打驱逐舰（含 PT）命中再乘一个倍率
  float formShell = K_FORMV(MP, atkForm, FM_SHELL);
  if (atkForm == 6) {
    KP V = MP + M_VG + (A[S_VG_MAIN] != 0.0f ? 0 : VG_N); formShell = V[VG_SHELL]; formAcc = V[VG_SHELLACC];
    f4 = k_r100(V[VG_SHELLACC]) * 100;
    if (T[S_VG_DD] != 0.0f) { formAcc = formAcc * MP[M_VG_DD]; f4 = k_r100(V[VG_SHELLACC]) * k_r100(MP[M_VG_DD]); }
  }
  float dmgMod = d == 2 ? 0.7f : (d == 3 ? 0.4f : 1.0f);
  // 对陆：基本攻击力（含对陆补正）与集积地的上限后补正查对陆表
  // 第 7 块：我方打敌联合舰队（CFX.shell）= 基本攻击力里多一个 Mod_CF、基本命中换成对联合舰队的值（敌方的已经并进它的参数）
  int cfa = side == 0 && s->cfShell;
  float dayBase = cfa ? A[S_CF_DAYBASE] : A[S_DAY_BASE]; float dayAcc = cfa ? A[S_CF_DAYACC] : A[S_DAY_ACC]; float post = 1.0f;
  u64 dN = 1; u64 dD = 1;   // （第 9 块之一（续）：集积地的上限后补正的精确值 N / D）
  int x2 = (int)A[S_X2]; int bq = (x2 & (cfa ? X2_CFDAY : X2_DAY)) != 0;   // （第 9 块之一（续）：基本攻击力是不是两位小数——编译层判定）
  if (icls > 0) { KP R = FP + (int)A[S_AI_OFF] + (icls - 1) * AI_N; dayBase = R[(cfa ? AI_DAY_CF : AI_DAY) + (nDb > 2 ? 2 : nDb)]; post = R[AI_POST]; dN = k_r63(R + AI_PN); dD = k_r63(R + AI_PD); bq = ((int)R[AI_X2] >> ((cfa ? 3 : 0) + (nDb > 2 ? 2 : nDb))) & 1; }
  float preCap = dayBase * formShell * engMod * dmgMod + A[S_DAY_FIT];
  int heavy = (tfl & SF_HEAVY) != 0;
  float apPow = heavy ? A[S_AP_POW] : 1.0f; float apAcc = heavy ? A[S_AP_ACC] : 1.0f;
  // 弹着观测 / 战爆连合 CI：这一侧制空确保 / 优势、自己没有大破
  int sideAir = side == 0 ? airState : 6 - airState;
  int hits = 1; float postMult = 1.0f; float accMult = 1.0f; int cv = 0;
  if (tTi >= 0) { postMult = tMult; accMult = tAcc; }
  else if ((sideAir == 1 || sideAir == 2) && d < 3) {
    int isCv = (fl & SF_CARRIER) != 0; int obsMask = (int)A[S_OBS_MASK];
    // 第 6 块（下）：伊势改二 / 日向改二的立体攻击（getIseDayCISetup：主炮 + 在机的瑞云系 2 格 / 彗星 634 空系 2 格），先于弹着观测判定
    int ise = (!isCv && side == 0 && (int)A[S_ISE_OFF] > 0) ? (int)FP[(int)A[S_ISE_OFF] + pm] : 0;
    // （战爆连合 CI 对陆上型不发动；空母式炮击的补给舰 / 深海陆上型、潜艇既没有 CI 也没有弹着观测：它们的 obsMask 是 0）
    // 第 6 块：候选种类按判定顺序（位 0~5）：噴戦噴爆噴爆、噴戦噴爆、噴戦爆攻、战爆攻、爆爆攻、爆攻。「爆」只算舰上爆击机，
    // 「战」只算舰上战斗机；噴式的三种要有噴式战斗机在机
    int elig = 0;
    if (K_REALCV(fl) && icls == 0) {
      int nJf = 0; int nJb = 0;
      if (orf & PF_JET) {
        const int* jpl = side == 0 ? s->apl : s->epl; int jn = (int)A[S_NPS];
        for (int k = 0; k < jn; k++) if (jpl[ai * K_NSLOT + k] > 0) { int pf = (int)A[S_PS + k * PS_N + PS_FLAGS]; if (pf & PF_JETF) nJf++; if (pf & PF_JETB) nJb++; }
      }
      int ba = nDb >= 1 && nTb >= 1;
      if (nJf >= 1 && nJb >= 2) elig |= 1;
      if (nJf >= 1 && nJb >= 1) elig |= 2;
      if (nJf >= 1 && ba) elig |= 4;
      if ((orf & PF_FIGHTER) && ba) elig |= 8;
      if (nDb >= 2 && nTb >= 1) elig |= 16;
      if (ba) elig |= 32;
      K_EVT(10, 1, side, ai, ti, elig, 0);
    }
    int need = isCv ? elig != 0 : (ise != 0 || (obsMask != 0 && (orf & PF_OBS) != 0));
    if (need || K_EVT_ON) {
      int F = k_obs_los(s, FP, CP, side);
      // 第 9 块之一：观测项 floor(floor(√运) + 10 + (确保：0.7 × (舰队索敌 + 1.6 × 装备索敌) + 10 | 优势：0.6 × (舰队索敌 + 1.2 × 装备索敌))) + 旗舰 15 的整数式
      // （装备索敌是整数：S_OBS_E16 / E12 × 10 = 16 / 12 × 装备索敌，编译层核对过；0.7 × 1.6 = 1.12、0.6 × 1.2 = 0.72 都写成整数比例）
      int oL = (int)A[S_OBS_L] + 10 + (ai == 0 ? 15 : 0);
      float ot = (float)(oL + (sideAir == 1 ? 10 + (70 * F + 7 * (int)(A[S_OBS_E16] * 10.0f + 0.5f)) / 100 : (60 * F + 6 * (int)(A[S_OBS_E12] * 10.0f + 0.5f)) / 100));
      K_EVT(5, 1, side, ai, ti, ot, sideAir);
      if (isCv && need) {
        for (int t = 0; t < K_NCVCI; t++) {
          if (((elig >> t) & 1) && k_rnd(s) * MP[M_CVCI + t * 3] < ot) { cv = t + 1; postMult = MP[M_CVCI + t * 3 + 1]; accMult = MP[M_CVCI + t * 3 + 2]; break; }
        }
      } else if (!isCv && need) {
        // 瑞雲立体攻击 -> 海空立体攻击（各掷一次）-> 没有发动、并且有水侦 / 水爆在机时才是弹着观测
        int iseFired = 0;
        if (ise) {
          K_EVT(11, 1, side, ai, ti, ise, 0);
          if ((ise & 1) && k_rnd(s) * MP[M_ISE] < ot) { postMult = MP[M_ISE + 1]; accMult = MP[M_ISE + 2]; iseFired = 1; }
          else if ((ise & 2) && k_rnd(s) * MP[M_ISE + 3] < ot) { postMult = MP[M_ISE + 4]; accMult = MP[M_ISE + 5]; iseFired = 1; }
          s->iseCnt += iseFired;
        }
        if (!iseFired && obsMask != 0 && (orf & PF_OBS) != 0) for (int e = 0; e < 5; e++) if ((obsMask >> e) & 1) {
          KP O = MP + M_OBS + e * 4;
          if (k_rnd(s) * O[0] < ot) { postMult = O[1]; accMult = O[2]; hits = (int)O[3]; break; }
        }
      }
    }
  }
  int special = tTi >= 0 || postMult > 1.0f || hits > 1;
  int pacc = 0; int pcr = 0; int pcd6 = K_CDM;
  if (side == 0 && (fl & SF_CARRIER)) k_prof(FP, A, pm, cv, &pacc, &pcr, &pcd6);
  // （天雾补正只在打 PT 时加进命中项：引擎加在取整之前，这里加在取整之后——整数加法与取整可交换）
  // 第 7 块：防守方用警戒阵 = floor(floor(基本项) × 按站位的倍率)（基本项已经取整过）
  // 第 9 块之一：命中项 floor((基本项 × 阵型 × 士气 + 口径适重) × 观测 / CI × 徹甲弹) 用整数式：基本项（已取整）、口径适重是整数，
  // 倍率都是两位小数（阵型 f4 是 × 10000；士气、观测 / CI / 特殊攻击的命中倍率、徹甲弹 × 100）——合起来 × 10^10
  int accB = (int)dayAcc + (isPt ? (int)A[S_AMAGIRI] : 0);
  if (defForm == 6) accB = (accB * k_r100(T[S_VG_DEFS])) / 100;
  // （口径适重的命中补正可能不是两位小数——√ 门数、× 0.8 的减成：那时这一项保留原来的浮点式）
  // （第 9 块之一（续）：是不是两位小数由编译层判定（X2_DAYFITACC）；原来在这里用单精度的容差判断）
  float fitf = A[S_DAY_FITACC]; int fit100 = k_r100s(fitf);
  int accTerm;
  if (x2 & X2_DAYFITACC) {
    i64 an = ((i64)accB * f4 * (side == 0 ? k_morale_atk100(s->acond[ai], 0) : 100) + (i64)fit100 * 10000) * k_r100(accMult) * k_r100(apAcc);
    accTerm = (int)k_fdiv(an, (i64)100000 * 100000);
  } else accTerm = (int)KFLOOR(((float)accB * formAcc * (side == 0 ? k_morale_atk(s->acond[ai], 0) : 1.0f) + fitf) * (accMult * apAcc));
  int evaBase = (int)T[(defForm == 4 && atkForm == 2) ? S_EVA_SHELL + 5 : s->ecol[(1 - side) * 6]];
  int ptc = s->ecol[11];
  // 第 9 块之一：上限前的攻击力 = 基本攻击力 × 阵型 × 交战形态 × 损伤 + 口径适重——基本攻击力 / 口径适重是两位以内的小数（没有 √★ 的改修）时用整数式
  // （数学上的精确值；倍率都是两位小数：阵型 / 交战形态 × 100、损伤 × 10），否则保留浮点式（k_capfloor）
  int fp;
  if (bq && (x2 & X2_DAYFIT))
    fp = k_capq((i64)k_r100s(dayBase) * k_r100(formShell) * k_r100(engMod) * (d == 2 ? 7 : (d == 3 ? 4 : 10)) + (i64)k_r100s(A[S_DAY_FIT]) * 100000, (i64)10000000, 220);
  else fp = k_capfloor(preCap, 220.0f);
  int ammo = side == 0 ? k_ammo_pct(s, FP, ai) : 100; float am = k_ammomod(MP, ammo);
  for (int h = 0; h < hits; h++) {
    if (dhp[ti] <= 0) break;
    int r;
    if (isPt) r = k_hitcrit_pt(s, FP, accTerm, A, T, ptc, 1, 130, (float)pacc, (float)pcr, ph, side, ai, ti);
    else {
      // 回避的燃料惩罚每一发都按当时的燃料算（第一发击沉、女神发动后燃料回满；引擎是每次命中判定现算的）
      r = k_hitcrit(s, accTerm, evaBase, side == 1 ? s->afu[ti] : 0, side == 1 ? (int)T[S_FMAX] : 0, 10, side == 1 ? k_morale_def10(s->acond[ti]) : 10, 130, pacc, pcr, ph, side, ai, ti);
    }
    int dealt = 0;
    if (r == 0) { if (special) dealt = k_apply_damage(s, side, ti, T, 0, ammo, ph, ai, 0, am, 0.0f, hist, 0, -1); }   // 弹着观测 / CI / 特殊攻击失手 = 擦伤
    else if (!isPt && post == 1.0f && tTi < 0) {
      // 第 9 块之一：floor(上限后) × 观测 / CI 倍率 × 徹甲弹倍率（只对重装甲目标；都是两位小数）→ 重装甲取整 → 暴击 floor(× 1.5 × 熟练度倍率)：整数式
      // （原来照 JS 的运算顺序用浮点乘：整数 × 两位小数落在整数上时，单精度给哪一边不定、JS 的双精度常常少 1——例：90 × 1.3 = 116.99999…）
      i64 P = (i64)fp * k_r100(postMult) * (heavy ? k_r100(apPow) : 100);   // × 10^4
      if (heavy) P = (P / 10000) * 10000;
      i64 p100 = P / 100;
      if (r == 2) p100 = k_crit100(p100, pcd6);
      dealt = k_apply_damage(s, side, ti, T, (int)p100, ammo, ph, ai, 0, am, (float)p100 * 0.01f, hist, 0, -1);
    } else if (!isPt && tTi < 0) {
      // 第 9 块之一（续）：打集积地 = floor(上限后) × 观测 / CI 倍率 × 徹甲弹倍率 × 上限后补正 m（照 JS 的顺序：之后重装甲取整、暴击 floor(× 1.5 × 熟练度倍率)）的精确值。
      // V = F × N / (10^4 × D)，F = floor(上限后) × 观测倍率 × 100 ×（徹甲弹倍率 × 100 | 100）（< 2^24）；取整过的量用整数那一支，没取整的伤害用 k_apply_damage_q
      u64 F = (u64)fp * (u64)k_r100(postMult) * (u64)(heavy ? k_r100(apPow) : 100);
      float ef = (float)fp * postMult * apPow * post;   // （浮点估计：只给精确算法起步）
      int V = k_dep_day(F, dN, dD, heavy, r == 2, pcd6, ef);
      if (V >= 0) dealt = k_apply_damage(s, side, ti, T, V * 100, ammo, ph, ai, 0, am, (float)V, hist, 0, -1);
      else dealt = k_apply_damage_q(s, ti, T, F, dN, dD, ammo, ph, ai, hist, ef);
    } else {
      // floor(上限后) × 观测倍率 × 徹甲弹倍率；对重装甲目标取整；暴击 floor(× 1.5 × 熟练度倍率)。照 JS 的运算顺序。
      // PT：X = floor(上限后) × 观测倍率 × 史实补正 进 PT 的公式（没有徹甲弹倍率），史实补正不再乘第二次；集积地：再乘上限后补正
      // （第 9 块之一：这一支只剩打 PT、舰娘特殊攻击的一发（含特殊攻击打集积地）——特殊攻击的倍率是无理数 / 多位小数，保留浮点；第 9 块之一（续）起平常打集积地走上面的精确值）
      float pf = isPt ? k_pt_power((float)fp * postMult * hist, A, 1) : (float)fp * postMult * apPow;
      if (post != 1.0f) pf = pf * post;
      if (heavy) pf = KFLOOR(pf);
      if (r == 2) pf = k_crit_f(pf, pcd6);
      // （特殊攻击的倍率是若干个小数的连乘，攻击力不是「百分之一」的整数：走浮点那一支）
      dealt = k_apply_damage(s, side, ti, T, (int)(pf * 100.0f + 0.5f), ammo, ph, ai, 0, am, pf, isPt ? 1.0f : hist, isPt || post != 1.0f || tTi >= 0, -1);
    }
    if (side == 0) { s->adealt[ai] += dealt; if (tTi >= 0) s->spDmg += dealt; }
  }
}

// ================================================================ 第 6 块（下）：舰娘特殊攻击 / 潜水舰队攻击
// 一条旗舰特殊攻击方案现在能不能判定（rollFlagshipTouch / rollKongouTouch 里掷骰之前的全部条件）。P = 方案，af = 我方阵型，
// night = 在夜战里，needIdx = 弹药门槛的档（0 昼 / 1 夜 / 2 夜战点）。
//   我方：各舰的损伤不超过方案里各自的上限（旗舰小破以下——金刚级是中破以下；僚舰按种类；Nelson 的僚舰大破也行）；
//         旗舰的 7 种要 6 艘水面舰都在（没有潜艇），金刚级要 5 艘以上的水面舰；参加的舰弹药够；
//   敌方：还有活着的水面舰；旗舰的 7 种另要「不是清一色的 PT 小鬼群」
KFN int k_plan_ok(Sim* s, KP FP, KP CP, KP P, int af, int night, int needIdx) {
  int kind = (int)P[TP_KIND]; int na = s->na;
  if (!(((int)P[TP_FORMS] >> af) & 1) || !((int)P[TP_PHASE] & (night ? 2 : 1))) return 0;
  if ((k_alive(s->ehp, s->ne) & s->etm & ~s->esub) == 0u) return 0;   // （第 7 块：敌联合舰队 = 这一轮炮击 / 夜战面对的那个舰队）
  int surf = 0;
  for (int i = 0; i < na; i++) {
    int d = k_dstate(s->ahp[i], (int)FP[L_SHIPS + i * S_N + S_MAXHP]);
    if (d > (int)P[TP_THR + i]) return 0;
    if (d < 4 && !((s->asub >> i) & 1u)) surf++;
  }
  if (kind <= 7) { if (surf < 6 || s->eallpt) return 0; }
  else if (surf < 5) return 0;
  int need = (int)P[TP_NEED + needIdx]; int part = (int)P[TP_PART];
  if (need > 0) for (int i = 0; i < na; i++) if (((part >> i) & 1) && s->aau[i] < need * (int)FP[L_SHIPS + i * S_N + S_AMAX]) return 0;
  return 1;
}
// 旗舰回合的特殊攻击判定（tryDaySpecialAttack / tryNightSpecial）：旗舰的特殊攻击（整次出击共用一次）-> 金刚级的夜战突击（每次出击 3 次，
// 只有夜战）-> 潜水舰队攻击（昼 / 夜每场各一次，要有潜水舰补给物资）。每条够条件的方案各掷一次，第一条成功的发动。
// 返回 0 = 没有发动（旗舰照常行动）；1 = 特殊攻击；2 = 潜水舰队攻击。发动时填好各发的攻击者 sa[]、倍率 sm[]、发数 *nsh、命中倍率 *sacc，
// 并记下出击 / 本场的状态。调用前随机数流已经选好（昼 = 旗舰这一回合的流，夜 = 阶段 43）
KFN int k_special_roll(Sim* s, KP FP, KP CP, int af, int night, int nightStart, int* sa, float* sm, int* nsh, float* sacc) {
  KP SP = FP + L_SP; int np = (int)SP[SP_NPLAN]; int needIdx = night ? (nightStart ? 2 : 1) : 0; int na = s->na;
  for (int p = 0; p < np; p++) {
    KP P = SP + SP_PLANS + p * TP_N; int kind = (int)P[TP_KIND];
    if (kind <= 7 ? s->touchUsed != 0 : s->kongouUses >= 3) continue;
    if (!k_plan_ok(s, FP, CP, P, af, night, needIdx)) continue;
    K_EVT(13, night ? 3 : 1 + s->phOff, 0, 0, 0, P[TP_RATE], kind);
    if (!(k_rnd(s) * 100.0f < P[TP_RATE])) continue;
    if (kind <= 7) { s->touchUsed = 1; s->spKind = kind; s->spNode = s->curNode; s->spBoss = s->isBoss; }
    else { s->kongouUses++; s->kgUses++; if (s->isBoss) s->kgBoss = 1; }
    s->btPlan = p;
    int n = (int)P[TP_NSHOT];
    for (int k = 0; k < n; k++) { sa[k] = (int)P[TP_ATK + k]; sm[k] = P[TP_MULT + s->engId * 3 + k]; }
    *nsh = n; *sacc = P[TP_ACC];
    return 1;
  }
  // 潜水舰队攻击（rollSubFleetAttack）：旗舰是潜水母舰（Lv 30 以上，中破以下），2 / 3 号舰是活着的潜艇（4 号舰是活着的潜艇时也算），
  // 这两三艘里小破以下的至少 2 艘；梯形 / 单横阵；对面有能打的目标（昼战不打陆上型）。
  // 攻击的两艘：2 / 3 / 4 号都是潜艇时是 2 号与 4 号（其中中破以上的换成 3 号，只要 3 号没有中破），否则是 2 号与 3 号
  if (night ? s->subNightUsed : s->subDayUsed) return 0;
  if (s->subSup <= 0 || !(((int)SP[SP_SUBFORMS] >> af) & 1) || na < 3) return 0;
  if (k_dstate(s->ahp[0], (int)FP[L_SHIPS + S_MAXHP]) > 2 || s->ahp[1] <= 0 || s->ahp[2] <= 0) return 0;
  int d1 = k_dstate(s->ahp[1], (int)FP[L_SHIPS + S_N + S_MAXHP]); int d2 = k_dstate(s->ahp[2], (int)FP[L_SHIPS + 2 * S_N + S_MAXHP]);
  int has4 = (int)SP[SP_SUBHAS4] && na > 3 && s->ahp[3] > 0; int d3 = has4 ? k_dstate(s->ahp[3], (int)FP[L_SHIPS + 3 * S_N + S_MAXHP]) : 4;
  if ((d1 <= 1) + (d2 <= 1) + (has4 && d3 <= 1) < 2) return 0;
  int a0 = 1; int a1 = 2; int pair = 2;
  if (has4) {
    a1 = 3;
    if (d1 >= 2 && d2 < 2) a0 = 2;
    if (d3 >= 2 && d2 < 2) a1 = 2;
    if (a0 == a1) { a0 = 1; a1 = 3; }
    pair = a0 == 2 ? 1 : (a1 == 2 ? 2 : 0);
  }
  u32 tm = k_alive(s->ehp, s->ne) & s->etm & ~s->esub; if (!night) tm &= ~s->einst;
  if (tm == 0u) return 0;
  K_EVT(13, night ? 3 : 1 + s->phOff, 0, 0, 0, SP[SP_SUBRATE + pair], 9);
  if (!(k_rnd(s) * 100.0f < SP[SP_SUBRATE + pair])) return 0;
  if (night) s->subNightUsed = 1; else s->subDayUsed = 1;
  if (!s->subConsumed) { s->subConsumed = 1; if (s->subSup < 255) s->subSup--; s->subBattles++; }
  // 各打 1 或 2 发：Lv 75 以上带潜艇电探必定 2 发，不带的一半概率 2 发（每艘掷一次，在开打之前）
  int n = 0;
  for (int q = 0; q < 2; q++) {
    int a = q == 0 ? a0 : a1; KP A = FP + L_SHIPS + a * S_N; int md = (int)A[S_SUBF_SHOTS];
    int c = md == 2 ? 2 : ((md == 3 && k_rnd(s) < 0.5f) ? 2 : 1);
    for (int k = 0; k < c; k++) { sa[n] = a; sm[n] = A[S_SUBF_MULT]; n++; }
  }
  *nsh = n; *sacc = 1.0f;
  return 2;
}
// 特殊攻击 / 潜水舰队攻击的一发选目标（executeSpecialPlan）：每一发各自在活着的水面舰里选（潜水舰队攻击的昼战不打陆上型：noInst）；
// 第百一号输送舰还有陆上型就只打陆上型；夜战照常受探照灯吸引。返回目标；-2 = 这一发的攻击者已经不在（跳过这一发）；
// -1 = 没有目标了（剩下的各发都取消）
KFN int k_special_target(Sim* s, KP FP, KP MP, KP CP, int ai, int ef, int noInst, int sl, int slLarge) {
  if (s->ahp[ai] <= 0) return -2;
  u32 mask = k_alive(s->ehp, s->ne) & s->etm & ~s->esub; if (noInst) mask &= ~s->einst;
  if (mask == 0u) return -1;
  if (((int)FP[L_SHIPS + ai * S_N + S_FLAGS] & SF_INST1ST) && (mask & s->einst) != 0u) mask &= s->einst;
  return k_pick_target(s, mask, K_SHIP(1, FP, CP, 0), s->ehp, K_FORMV(MP, ef, FM_FLAGPROT), sl, slLarge, s->einst, K_PKM(s, 0, ef));
}
// doSubFleetAttackShot：潜水舰队攻击的一发。昼 = 雷击的攻击力（雷装 + 改修 + 5，中破 × 0.8、大破 0，上限 180）与雷击的命中式（暴击系数 1.5）；
// 夜 = 火力 + 雷装 + 改修 + 夜间触接（中破 × 0.7、大破 × 0.4，上限 360）与夜战的命中式（没有探照灯 / 口径适重 / 改修命中的项，目标的探照灯也不算）。
// 都没有阵型 / 交战形态的攻击力补正；倍率 mult（1.2 + 0.04√Lv）乘在上限取整之后；失手 = 擦伤；暴击 floor(× 1.5)；打 PT 用 PT 的公式。
// 照 JS 的运算顺序写。star = 我方的照明弹（夜），nrPow / nrAcc / nrCrit = 夜间触接
KFN void k_subf_shot(Sim* s, KP FP, KP MP, KP CP, int ai, int ti, int af, int ef, int night, float mult, float nrPow, float nrAcc, int nrCrit, int star) {
  KP A = FP + L_SHIPS + ai * S_N; KP T = K_SHIP(1, FP, CP, ti);
  int d = k_dstate(s->ahp[ai], (int)A[S_MAXHP]); int isPt = ((int)T[S_FLAGS] & SF_PT) != 0; int ph = night ? 16 : 15 + s->phOff;
  int ptc = s->ecol[11];
  float atkMorale = k_morale_atk(s->acond[ai], night ? 0 : 1);
  int fpow; int r;
  if (night) {
    fpow = k_capfloor((A[S_SUBF_NIGHT] + nrPow) * (d == 2 ? 0.7f : (d == 3 ? 0.4f : 1.0f)), 360.0f);
    float baseSum = (star ? 74.0f : 69.0f) * nrAcc + A[S_NCV_ACC] + (isPt ? A[S_AMAGIRI] : 0.0f);
    // （夜战的命中项里有 2√Lv + 1.5√运：无理数，保留浮点乘法再取整——第 9 块之一）
    int accTerm = (int)KFLOOR(baseSum * K_FORMV(MP, af, FM_NIGHTACC) * atkMorale);
    r = isPt ? k_hitcrit_pt(s, FP, accTerm, A, T, ptc, 3, 150 + nrCrit, 0.0f, 0.0f, ph, 0, ai, ti)
             : k_hitcrit(s, accTerm, (int)T[s->ecol[8]], 0, 0, 10, 10, 150 + nrCrit, 0, 0, ph, 0, ai, ti);
  } else {
    float pre = A[S_SUBF_DAY] * (d == 2 ? 0.8f : (d == 3 ? 0.0f : 1.0f)); float powAcc;
    if (pre > 180.0f) {
      if (K_F64) { float pc = 180.0f + KSQRT(pre - 180.0f); fpow = (int)KFLOOR(pc); powAcc = KFLOOR(0.2f * pc); }   // （双精度版照 JS 的写法，同 k_torp_exec）
      else { int q = k_isqrt(pre - 180.0f); fpow = 180 + q; powAcc = (float)(36 + q / 5); }
    }
    else { fpow = (int)KFLOOR(pre); powAcc = KFLOOR(0.2f * pre); }
    // 第 9 块之一：floor(floor(基本项) × 阵型 × 士气) 的后一半用整数式（基本项里有 √Lv：取整之前保留浮点）
    int accB = (int)KFLOOR(A[S_SUBF_ACCD] + powAcc);
    int accTerm = (int)(((i64)accB * k_r100(K_FORMV(MP, af, FM_TORPACC)) * k_morale_atk100(s->acond[ai], 1)) / 10000);
    r = isPt ? k_hitcrit_pt(s, FP, accTerm, A, T, ptc, 2, 150, 0.0f, 0.0f, ph, 0, ai, ti)
             : k_hitcrit(s, accTerm, (int)T[s->ecol[7]], 0, 0, 10, 10, 150, 0, 0, ph, 0, ai, ti);
  }
  int ammo = k_ammo_pct(s, FP, ai); float am = k_ammomod(MP, ammo); float hist = s->ahist[ai]; int dealt;
  if (r == 0) dealt = k_apply_damage(s, 0, ti, T, 0, ammo, ph, ai, 0, am, 0.0f, hist, 0, -1);
  else {
    // PT：X = floor(上限后) × 倍率 × 史实补正 进 PT 的公式（昼 = 雷击的那一支，没有装备补正；夜 = 夜战的那一支）
    float pf = isPt ? k_pt_power((float)fpow * mult * hist, A, night ? 3 : 2) : (float)fpow * mult;
    if (r == 2) pf = KFLOOR(pf * 1.5f);
    dealt = k_apply_damage(s, 0, ti, T, (int)(pf * 100.0f + 0.5f), ammo, ph, ai, 0, am, pf, isPt ? 1.0f : hist, 1, -1);
  }
  s->adealt[ai] += dealt; s->spDmg += dealt;
}

// zendQsort（PHP 的快排，比较函数在射程相同时随机）——排序结果的分布依赖具体算法，所以照搬
KFN int k_range_cmp(Sim* s, float rx, float ry) { return rx == ry ? (k_rnd(s) < 0.5f ? 1 : -1) : (ry > rx ? 1 : -1); }
KFN void k_zsort(Sim* s, int* a, const float* r, int n) {
  if (n < 2) return;
  int bs[8]; int es[8]; bs[0] = 0; es[0] = n - 1;
  for (int loop = 0; loop >= 0; --loop) {
    int begin = bs[loop]; int end = es[loop];
    while (begin < end) {
      int m = begin + ((end - begin) >> 1); int t = a[begin]; a[begin] = a[m]; a[m] = t;
      int s1 = begin + 1; int s2 = end;
      for (;;) {
        for (; s1 < s2 && k_range_cmp(s, r[a[begin]], r[a[s1]]) > 0; s1++) {}
        for (; s2 >= s1 && k_range_cmp(s, r[a[s2]], r[a[begin]]) > 0; s2--) {}
        if (s1 >= s2) break;
        t = a[s1]; a[s1] = a[s2]; a[s2] = t; s1++; s2--;
      }
      t = a[begin]; a[begin] = a[s2]; a[s2] = t;
      int p = s2;
      if (p - begin <= end - p) { if (p + 1 < end) { bs[loop] = p + 1; es[loop++] = end; } end = p - 1; }
      else { if (p - 1 > begin) { bs[loop] = begin; es[loop++] = p - 1; } begin = p + 1; }
    }
  }
}
// 一艘舰在炮击轮开始时能不能排进队列：水面舰看射程，空母看 canCarrierShell。dInst / dSub = 对面还有活着的陆上型 / 潜艇
// （带内火艇的潜艇：对面有陆上型才排；空母式炮击的补给舰不能炮击时：对面有潜艇而自己能反潜就仍然排）
KFN int k_can_enroll(Sim* s, KP FP, KP MP, KP A, int side, int i, int hp, int dInst, int dSub) {
  if (hp <= 0) return 0;
  int fl = (int)A[S_FLAGS];
  if (fl & SF_SUB) return (fl & SF_AMPSUB) && dInst;     // 潜艇不参加炮击，除非带着内火艇而对面有陆上型
  if (!(fl & SF_CARRIER)) return (fl & SF_SHELL) != 0;
  int orf = 0; int nDb = 0; int nTb = 0;
  k_slot_scan(side == 0 ? s->apl : s->epl, A, i, &orf, &nDb, &nTb);
  int d = k_dstate(hp, (int)A[S_MAXHP]);
  if (k_cv_can_shell(fl, d, orf)) return 1;
  if (!(fl & SF_AOCV) || !dSub || (int)A[S_ASW_OFF] < 0) return 0;
  return (k_asw_fl(s, FP, MP, A, side, i) & (d >= 2 ? AWF_DAY_CH : AWF_DAY)) != 0;
}

// runShellingRound。第 7 块：这一轮是本场的第几轮由 s->shNo 数（引擎的 shellRoundNo：真的开打了才加一——对单舰队就是 0、1；
// 敌联合舰队最多三轮：对护卫 / 对主力 / 对两个舰队，前面的轮没打时后面的轮号往前挪）。敌联合舰队时面对的敌舰 = s->etm、出手的敌舰 = s->esm，
// 面对的那个舰队全灭时这一轮结束
KFN void k_shell_round(Sim* s, KP FP, KP MP, KP CP, int af, int ef, float engMod, int byRange, int airState) {
  u32 ea = k_alive(s->ehp, s->ne) & s->etm; u32 aa = k_alive(s->ahp, s->na);
  if (ea == 0u || aa == 0u) return;
  int roundNo = s->shNo < 3 ? s->shNo : 3; s->shNo++;
  u32 skR = (u32)(24 + 2 * roundNo) * 16u;
  k_use(s, skR, 0u);
  int aq[6]; int eq[K_NE]; float ar[6]; float er[K_NE]; int nqa = 0; int nqe = 0;
  for (int i = 0; i < s->na; i++) { KP A = K_SHIP(0, FP, CP, i); ar[i] = A[S_RANGE]; if (k_can_enroll(s, FP, MP, A, 0, i, s->ahp[i], (ea & s->einst) != 0u, (ea & s->esub) != 0u)) aq[nqa++] = i; }
  if (byRange) k_zsort(s, aq, ar, nqa);
  for (int i = 0; i < s->ne; i++) { KP A = K_SHIP(1, FP, CP, i); er[i] = A[S_RANGE]; if (((s->esm >> i) & 1u) && k_can_enroll(s, FP, MP, A, 1, i, s->ehp[i], 0, (aa & s->asub) != 0u)) eq[nqe++] = i; }
  if (byRange) k_zsort(s, eq, er, nqe);
  int mx = nqa > nqe ? nqa : nqe;
  for (int i = 0; i < mx; i++) {
    if (s->cfOn && (k_alive(s->ehp, s->ne) & s->etm) == 0u) break;
    if (i < nqa) {
      k_use(s, skR + 16u, (u32)K_SHIP(0, FP, CP, aq[i])[S_KEY]);
      // 第 6 块（下）：旗舰的回合先判定特殊攻击 / 潜水舰队攻击（在旗舰自己的反潜优先之前）。发动了 = 旗舰这一回合被占用，各发由参加的舰
      // 各自照平常的炮击公式打（参加的僚舰自己的回合照常）；没有发动 = 旗舰照常行动（nsh = 1、不是特殊攻击的一发）
      int typ = 0; int nsh = 1; int sa[4]; float sm[4]; float sacc = 1.0f;
      if (aq[i] == 0 && (int)FP[L_SP + SP_ON] && s->ahp[0] > 0) typ = k_special_roll(s, FP, CP, s->afId, 0, 0, sa, sm, &nsh, &sacc);
      for (int k = 0; k < nsh; k++) {
        int a2 = aq[i]; int ti = -1; float tm = 1.0f;
        if (typ) {
          a2 = sa[k]; tm = sm[k];
          ti = k_special_target(s, FP, MP, CP, a2, ef, typ == 2, -1, 0);
          if (ti == -2) continue;
          if (ti < 0) break;
        }
        if (typ == 2) k_subf_shot(s, FP, MP, CP, a2, ti, af, ef, 0, tm, 0.0f, 1.0f, 0, 0);
        else k_day_attack(s, FP, MP, CP, 0, a2, af, ef, engMod, airState, ti, tm, sacc);
      }
    }
    if (i < nqe) { k_use(s, skR + 16u, (u32)K_SHIP(1, FP, CP, eq[i])[S_KEY]); k_day_attack(s, FP, MP, CP, 1, eq[i], ef, af, engMod, airState, -1, 1.0f, 1.0f); }
  }
}

// 先制反潜（simulateBattle 的第 2 步）：对面有潜艇时，能先制反潜的舰按射程排队（同射程用 PHP 快排的随机规则，与炮击第一轮相同），
// 双方交替出手；每次出手时从还活着的潜艇里选目标（旗舰庇护照常）
KFN_BIG void k_oasw(Sim* s, KP FP, KP MP, KP CP, int af, int ef, float engMod) {
  // （第 7 块：敌联合舰队只有护卫舰队参加先制反潜——我方只打护卫里的潜艇（s->etm），敌方只有护卫的舰出手（s->esm））
  u32 esubs = k_alive(s->ehp, s->ne) & s->etm & s->esub; u32 asubs = k_alive(s->ahp, s->na) & s->asub;
  if (esubs == 0u && asubs == 0u) return;
  k_use(s, 16u * 16u, 0u);
  int aq[6]; int eq[K_NE]; float ar[6]; float er[K_NE]; int nqa = 0; int nqe = 0;
  for (int i = 0; i < 6; i++) ar[i] = 0.0f;
  for (int i = 0; i < K_NE; i++) er[i] = 0.0f;
  if (esubs != 0u) {
    for (int i = 0; i < s->na; i++) { KP A = K_SHIP(0, FP, CP, i); ar[i] = A[S_RANGE]; if (s->ahp[i] > 0 && (k_asw_fl(s, FP, MP, A, 0, i) & AWF_OASW)) aq[nqa++] = i; }
    k_zsort(s, aq, ar, nqa);
  }
  if (asubs != 0u) {
    for (int i = 0; i < s->ne; i++) { KP A = K_SHIP(1, FP, CP, i); er[i] = A[S_RANGE]; if (s->ehp[i] > 0 && ((s->esm >> i) & 1u) && (k_asw_fl(s, FP, MP, A, 1, i) & AWF_OASW)) eq[nqe++] = i; }
    k_zsort(s, eq, er, nqe);
  }
  int mx = nqa > nqe ? nqa : nqe;
  for (int q = 0; q < mx; q++) {
    if (q < nqa && s->ahp[aq[q]] > 0) {
      u32 sm = k_alive(s->ehp, s->ne) & s->etm & s->esub;
      k_use(s, 16u * 16u, (u32)K_SHIP(0, FP, CP, aq[q])[S_KEY]);
      if (sm != 0u) k_asw_attack(s, FP, MP, CP, 0, aq[q], k_pick_target(s, sm, K_SHIP(1, FP, CP, 0), s->ehp, K_FORMV(MP, ef, FM_FLAGPROT), -1, 0, s->einst, K_PKM(s, 0, ef)), af, ef, engMod, 4);
    }
    if (q < nqe && s->ehp[eq[q]] > 0) {
      u32 sm = k_alive(s->ahp, s->na) & s->asub;
      k_use(s, 16u * 16u, (u32)K_SHIP(1, FP, CP, eq[q])[S_KEY]);
      if (sm != 0u) k_asw_attack(s, FP, MP, CP, 1, eq[q], k_pick_target(s, sm, K_SHIP(0, FP, CP, 0), s->ahp, K_FORMV(MP, af, FM_FLAGPROT), -1, 0, 0u, K_PKM(s, 1, af)), ef, af, engMod, 4);
    }
  }
}

// runTorpedoPhase（开幕 / 闭幕）：双方先各自锁定目标，再依次结算；锁定后被击沉的舰仍然发射。潜艇和陆上型不会被雷击选中。
// skT = 随机数流的阶段偏移（开幕 0，闭幕 2）；dmgMod = 开幕雷击的损伤补正（中破 0.8，大破 0：只剩擦伤），闭幕恒为 1
KFN void k_torp_exec(Sim* s, KP FP, KP MP, KP CP, int side, int ai, int ti, int atkForm, int defForm, float engMod, float dmgMod, u32 skT) {
  KP A = K_SHIP(side, FP, CP, ai); KP T = K_SHIP(1 - side, FP, CP, ti);
  int ph = skT == 0u ? 8 : 2;
  k_use(s, (18u + skT) * 16u, (u32)A[S_KEY]);
  int th = side == 0 ? s->ehp[ti] : s->ahp[ti];
  if (th <= 0) return;                                   // 目标已被同阶段先前的鱼雷击沉：这一发不产生任何效果
  // 第 7 块：我方打敌联合舰队（CFX.torp）= 攻击力里多一个 Mod_CF、基本命中换成对联合舰队的值（敌方的已经并进它的参数）
  int cft = side == 0 && s->cfTorp;
  float pre = (cft ? A[S_CF_TORPBASE] : A[S_TORP_BASE]) * K_FORMV(MP, atkForm, FM_TORP) * engMod * dmgMod;
  int fpow; float powAcc;
  float tb = cft ? A[S_CF_TORPBASE] : A[S_TORP_BASE];
  if ((int)A[S_X2] & (cft ? X2_CFTORP : X2_TORP)) {   // （第 9 块之一（续）：是不是两位小数由编译层判定）
    // 第 9 块之一：雷击的基本攻击力没有 √★ 的改修（两位以内的小数）时，上限前 = 基本 × 阵型 × 交战形态 × 损伤（都是两位小数）用整数式：
    // floor(软上限后) 与命中项里的 floor(0.2 × 攻击力)（上限后 = 180 + floor(√(x − 180)) → 36 + floor(√… / 5)）都是精确值
    i64 PN = (i64)k_r100s(tb) * k_r100(K_FORMV(MP, atkForm, FM_TORP)) * k_r100(engMod) * (int)(dmgMod * 10.0f + 0.5f); i64 PD = 10000000;
    fpow = k_capq(PN, PD, 180);
    powAcc = (float)(fpow > 180 ? 36 + (fpow - 180) / 5 : (int)((PN * 2) / (PD * 10)));
  } else if (pre > 180.0f) {
    if (K_F64) { float pc = 180.0f + KSQRT(pre - 180.0f); fpow = (int)KFLOOR(pc); powAcc = KFLOOR(0.2f * pc); }   // （双精度版照 JS 的写法，同 k_capfloor）
    else { int q = k_isqrt(pre - 180.0f); fpow = 180 + q; powAcc = (float)(36 + q / 5); }
  }
  else { fpow = (int)KFLOOR(pre); powAcc = KFLOOR(0.2f * pre); }
  // 第 7 块：攻击方用警戒阵 = 命中补正按「主力舰 / 警戒舰」换（攻击力照阵型表），打驱逐舰再乘一个倍率；
  // 防守方用警戒阵 = floor(floor(基本项) × 按站位的倍率)
  // 第 9 块之一：基本项 floor(…) 里有 √Lv（取整之前保留浮点）；之后的 × 警戒阵 / 阵型 / 士气（两位小数，阵型 f4 × 10000）用整数式
  int f4 = k_r100(K_FORMV(MP, atkForm, FM_TORPACC)) * 100;
  // 第 9 块之五（9e）：useEmpirical 时深海潜艇在梯形阵（单舰队的阵型 4）的雷击命中补正换成经验校准值（编译层给 × 10000 的整数；JS 同样只换 formTorpAcc）
  if (side == 1 && atkForm == 4 && MP[M_ETORP4] > 0.0f && ((int)A[S_FLAGS] & SF_SUB) && !((int)A[S_FLAGS] & SF_PSHIP)) f4 = (int)(MP[M_ETORP4] + 0.5f);
  if (atkForm == 6) f4 = k_r100(MP[M_VG + (A[S_VG_MAIN] != 0.0f ? 0 : VG_N) + VG_TORPACC]) * (T[S_VG_DD] != 0.0f ? k_r100(MP[M_VG_DD + 1]) : 100);
  int accB = (int)KFLOOR((cft ? A[S_CF_TORPACC] : A[S_TORP_ACC]) + powAcc);
  if (defForm == 6) accB = (accB * k_r100(T[S_VG_DEFT])) / 100;
  int accTerm = (int)(((i64)accB * f4 * (side == 0 ? k_morale_atk100(s->acond[ai], 1) : 100)) / 1000000);
  int isPt = side == 0 && ((int)T[S_FLAGS] & SF_PT) != 0;
  int r = isPt ? k_hitcrit_pt(s, FP, accTerm, A, T, s->ecol[11], 2, 150, 0.0f, 0.0f, ph, side, ai, ti)
               : k_hitcrit(s, accTerm, (int)T[s->ecol[(1 - side) * 6 + 1]], side == 1 ? s->afu[ti] : 0, side == 1 ? (int)T[S_FMAX] : 0, 10,
                           side == 1 ? k_morale_def10(s->acond[ti]) : 10, 150, 0, 0, ph, side, ai, ti);
  if (r == 0) return;
  int ammo = side == 0 ? k_ammo_pct(s, FP, ai) : 100; float hist = side == 0 ? s->ahist[ai] : 1.0f;
  int dealt;
  if (isPt) {
    // PT：X = floor(上限后) × 史实补正，攻击力 = 0.3X + √X + 10（没有装备补正），暴击 floor(× 1.5)
    float pf = k_pt_power((float)fpow * hist, A, 2);
    if (r == 2) pf = KFLOOR(pf * 1.5f);
    dealt = k_apply_damage(s, side, ti, T, (int)(pf * 100.0f + 0.5f), ammo, ph, ai, 0, k_ammomod(MP, ammo), pf, 1.0f, 1, -1);
  } else {
    int fp = fpow; if (r == 2) fp = (3 * fp) / 2;
    dealt = k_apply_damage(s, side, ti, T, fp * 100, ammo, ph, ai, 0, k_ammomod(MP, ammo), (float)fp, hist, 0, -1);
  }
  if (side == 0) { s->adealt[ai] += dealt; if (skT == 0u) s->otDmg += dealt; }
  else if (skT == 0u) s->openTaken += dealt;
}
// 一艘舰这一轮雷击的损伤补正；< 0 = 不发射。开幕：要有 SF_OPTORP，大破也发射（攻击力 0）；闭幕：素雷装 > 0 且没有中破
KFN float k_torp_mod(KP A, int hp, int opening) {
  if (hp <= 0) return -1.0f;
  int d = k_dstate(hp, (int)A[S_MAXHP]); int fl = (int)A[S_FLAGS];
  if (opening) return !(fl & SF_OPTORP) ? -1.0f : (d >= 3 ? 0.0f : (d == 2 ? 0.8f : 1.0f));
  return (d >= 2 || !(fl & SF_TORP)) ? -1.0f : 1.0f;
}
KFN void k_torp_phase(Sim* s, KP FP, KP MP, KP CP, int af, int ef, float engMod, int opening) {
  // （第 7 块：敌联合舰队时出手的敌舰 = s->esm——开幕全部、闭幕只有护卫；我方的目标是两个舰队的全部水面舰）
  int at[6]; int et[K_NE]; float adm[6]; float edm[K_NE];
  u32 skT = opening ? 0u : 2u;
  u32 em = k_alive(s->ehp, s->ne) & s->etm & ~s->esub & ~s->einst;
  for (int i = 0; i < s->na; i++) {
    at[i] = -1; KP A = K_SHIP(0, FP, CP, i); adm[i] = k_torp_mod(A, s->ahp[i], opening);
    if (em == 0u || adm[i] < 0.0f) continue;
    k_use(s, (17u + skT) * 16u, (u32)A[S_KEY]);
    at[i] = k_pick_target(s, em, K_SHIP(1, FP, CP, 0), s->ehp, K_FORMV(MP, ef, FM_FLAGPROT), -1, 0, s->einst, K_PKM(s, 0, ef));
  }
  u32 am = k_alive(s->ahp, s->na) & ~s->asub;
  for (int i = 0; i < s->ne; i++) {
    et[i] = -1; KP A = K_SHIP(1, FP, CP, i); edm[i] = ((s->esm >> i) & 1u) ? k_torp_mod(A, s->ehp[i], opening) : -1.0f;
    if (am == 0u || edm[i] < 0.0f) continue;
    k_use(s, (17u + skT) * 16u, (u32)A[S_KEY]);
    et[i] = k_pick_target(s, am, K_SHIP(0, FP, CP, 0), s->ahp, K_FORMV(MP, af, FM_FLAGPROT), -1, 0, 0u, K_PKM(s, 1, af));
  }
  for (int i = 0; i < s->na; i++) if (at[i] >= 0) k_torp_exec(s, FP, MP, CP, 0, i, at[i], af, ef, engMod, adm[i], skT);
  for (int i = 0; i < s->ne; i++) if (et[i] >= 0) k_torp_exec(s, FP, MP, CP, 1, i, et[i], ef, af, engMod, edm[i], skT);
}

// ---- 第 6 块：我方空母的夜间攻击 ----
// canAllyActAtNight：我方第 i 艘舰现在能不能在夜战行动（进不进夜战的判定用）。空母按当时的损伤与在机格现算：
// 能夜间炮击的空母总是能；夜间航空攻击要「没有中破（装甲空母：没有大破）+ 有夜战 / 夜攻 / 夜爆在机」；
// Ark Royal 要「没有中破 + 有 Swordfish 在机」；其余空母不能。不是空母的舰只要没有大破就能
KFN int k_ally_night_can(Sim* s, KP FP, KP A, int i) {
  int hp = s->ahp[i]; int mx = (int)A[S_MAXHP];
  if (hp <= 0 || 4 * hp <= mx) return 0;
  int fl = (int)A[S_FLAGS];
  if (fl & SF_NONIGHT) return 0;
  if (!K_REALCV(fl)) return 1;
  int ncv = (int)A[S_NCV];
  if (ncv & NCV_SHELL) return 1;
  int nps = (int)A[S_NPS]; int m = 0;
  for (int k = 0; k < nps; k++) if (s->apl[i * K_NSLOT + k] > 0) m |= 1 << k;
  int nfl = (int)FP[(int)A[S_NCV_OFF] + m * NC_N + NC_FLAGS]; int d = k_dstate(hp, mx);
  if ((ncv & NCV_AIR) && (nfl & NCF_AIR) && d < ((fl & SF_CVB) ? 3 : 2)) return 1;
  if ((ncv & NCV_SWORD) && (nfl & NCF_SWORD) && d < 2) return 1;
  return 0;
}
// doCarrierNightAirAttack：夜间航空攻击（只打水面舰；调用前已经 k_use 过）。pm = 在机格位图，mask = 活着的水面目标。
// 基本攻击力 = 整数部分（素火力 + 素雷装 + 蓝字 + 各夜间机格的装备值）+ Σ 各格按机数的项（按格位顺序加）+ 夜间触接；对陆上型不算雷装。
// 夜袭 CI 按位图存好的序列逐个掷（上限前的倍率）；不吃交战形态、口径适重、改修命中、对陆补正、集积地补正；熟练度的命中 / 暴击率 /
// 暴击伤害照空袭；CI 失手 = 擦伤。照 JS 的运算顺序写
// 第 8 块（下之二）：side = 1 = 演习的对手（敌方一侧的玩家舰）的夜间航空攻击：表在地图参数块的表池里，没有熟练度（引擎 calcCarrierProfBonuses
// 对 isEnemy 给 0）、攻击方的士气 / 弹药 / 史实补正都是 1，目标（我方）照常有防御士气和燃料惩罚
KFN void k_cv_night_air(Sim* s, KP FP, KP MP, KP CP, int side, int ai, int atkForm, int defForm, int hasSL, int hasStar, int oppSL, int oppSLLarge, int oppStar,
                            float nrPow, float nrAcc, int nrCrit, int pm, u32 mask) {
  int* dhp = side == 0 ? s->ehp : s->ahp; const int* apl = side == 0 ? s->apl : s->epl; KP TB = side == 0 ? FP : MP;
  KP A = K_SHIP(side, FP, CP, ai); KP D0 = K_SHIP(1 - side, FP, CP, 0);
  int d = k_dstate(side == 0 ? s->ahp[ai] : s->ehp[ai], (int)A[S_MAXHP]);
  int ti = k_pick_target(s, mask, D0, dhp, K_FORMV(MP, defForm, FM_FLAGPROT), oppSL, oppSLLarge, side == 0 ? s->einst : 0u, K_PKM(s, side, defForm));
  KP T = D0 + ti * S_N; int tfl = (int)T[S_FLAGS];
  // 第 7 块：警戒阵。攻击方 = 攻击力 / 命中补正按「主力舰 / 警戒舰」换，打驱逐舰命中再乘一个倍率；防守方 = 命中项乘按站位的倍率（夜战不取整）
  float formN = K_FORMV(MP, atkForm, FM_NIGHT); float formAcc = K_FORMV(MP, atkForm, FM_NIGHTACC);
  if (atkForm == 6) {
    KP V = MP + M_VG + (A[S_VG_MAIN] != 0.0f ? 0 : VG_N); formN = V[VG_NIGHT]; formAcc = V[VG_NIGHTACC];
    if (T[S_VG_DD] != 0.0f) formAcc = formAcc * MP[M_VG_DD + 2];
  }
  float vm = defForm == 6 ? T[S_VG_DEFS] : 1.0f;
  int isPt = side == 0 && (tfl & SF_PT) != 0; int vsInst = side == 0 && (tfl & SF_INST) != 0;
  int isum = (int)A[vsInst ? S_NCV_BASEI : S_NCV_BASE]; float sm = 0.0f; int nps = (int)A[S_NPS];
  for (int k = 0; k < nps; k++) {
    int c = apl[ai * K_NSLOT + k]; KP P = A + S_PS + k * PS_N;
    if (c <= 0 || !((int)P[PS_FLAGS] & PF_NIGHTP)) continue;
    KP X = TB + (int)P[PS_XTAB];
    isum += (int)X[vsInst ? 1 : 0]; sm = sm + X[2 + c];
  }
  float base = (float)isum + sm + nrPow;
  K_EVT(9, 9, side, ai, ti, (int)(base * 100.0f + 0.5f), vsInst);
  float ciScore = A[S_NCV_CI] + (ai == 0 ? 15.0f : 0.0f) + (d == 2 ? 18.0f : 0.0f) + (hasSL ? 7.0f : 0.0f) + (hasStar ? 4.0f : 0.0f)
    - (oppSL >= 0 ? 5.0f : 0.0f) - (oppStar ? 10.0f : 0.0f);
  KP NR = TB + (int)A[S_NCV_OFF] + pm * NC_N;
  K_EVT(8, 9, side, ai, ti, ciScore, NR[NC_CNT]);
  float mult = 1.0f;
  for (int q = (int)NR[NC_CI]; q > 0; q >>= 3) {
    KP E = MP + M_NCVCI + ((q & 7) - 1) * 2;
    if (k_rnd(s) * E[0] < ciScore) { mult = E[1]; break; }
  }
  int special = mult > 1.0f;
  float nightDmgMod = d == 2 ? 0.7f : 1.0f;                       // （只有装甲空母中破还能打）
  int fpow = k_capfloor(base * mult * formN * nightDmgMod, 360.0f);
  int pacc = 0; int pcr = 0; int pcd6 = K_CDM;
  if (side == 0) k_prof(FP, A, pm, 0, &pacc, &pcr, &pcd6);
  int tgtSL = dhp[ti] >= 2 && ((tfl & (SF_SL_SMALL | SF_SL_LARGE)) != 0);
  float baseSum = (hasStar ? 74.0f : 69.0f) * nrAcc + A[S_NCV_ACC] + (isPt ? A[S_AMAGIRI] : 0.0f);
  int accTerm = (int)KFLOOR(baseSum * vm * formAcc * (side == 0 ? k_morale_atk(s->acond[ai], 0) : 1.0f) * 1.0f + (hasSL ? 7.0f : 0.0f));   // （夜战的命中项：无理数，保留浮点）
  int ammo = side == 0 ? k_ammo_pct(s, FP, ai) : 100; float am = k_ammomod(MP, ammo); float hist = side == 0 ? s->ahist[ai] : 1.0f;
  int r = isPt ? k_hitcrit_pt(s, FP, accTerm, A, T, s->ecol[11], 3, 150 + nrCrit, (float)pacc, (float)pcr, 9, 0, ai, ti)
               : k_hitcrit(s, accTerm, (int)T[s->ecol[(1 - side) * 6 + (tgtSL ? 3 : 2)]], side == 1 ? s->afu[ti] : 0, side == 1 ? (int)T[S_FMAX] : 0, 10,
                           side == 1 ? k_morale_def10(s->acond[ti]) : 10, 150 + nrCrit, pacc, pcr, 9, side, ai, ti);
  int dealt = 0;
  if (r == 0) { if (special) dealt = k_apply_damage(s, side, ti, T, 0, ammo, 9, ai, 0, am, 0.0f, hist, 0, -1); }
  else if (isPt) {
    float pf = k_pt_power((float)fpow * hist, A, 3);
    if (r == 2) pf = k_crit_f(pf, pcd6);
    dealt = k_apply_damage(s, 0, ti, T, (int)(pf * 100.0f + 0.5f), ammo, 9, ai, 0, am, pf, 1.0f, 1, -1);
  } else {
    int fp = fpow; if (r == 2) fp = (int)(k_crit100((i64)fp * 100, pcd6) / 100);   // （第 9 块之一：整数式）
    dealt = k_apply_damage(s, side, ti, T, fp * 100, ammo, 9, ai, 0, am, (float)fp, hist, 0, -1);
  }
  if (side == 0) { s->adealt[ai] += dealt; s->ncvDmg += dealt; }
}

// 夜战里对选好的目标 ti 打一次（引擎的 resolveNightHit × 发数）。mult / ciAcc = CI 的威力倍率（上限前）/ 命中倍率，hits = 发数，
// special = 失手算擦伤（CI / 连击 / 特殊攻击的一发 / 夜间瑞云 CI），star = 这一次按「我方照明弹已投下」算命中（74）；d = 攻击者的损伤
// （大破只有特殊攻击的一发才会走到这里：× 0.4）；sword / pmn = Swordfish 夜战与在机格位图；nph = 事件点的阶段；toSp = 伤害记进特殊攻击的统计
KFN void k_night_hit(Sim* s, KP FP, KP MP, KP CP, int side, int ai, int ti, int atkForm, int defForm, int hasSL, int star,
                     float nrPow, float nrAcc, int nrCrit, int hits, float mult, int mx2, float ciAcc, int special, int d, int sword, int pmn, int ncv, int nph, int toSp) {
  int* dhp = side == 0 ? s->ehp : s->ahp;
  KP A = K_SHIP(side, FP, CP, ai); KP T = K_SHIP(1 - side, FP, CP, ti); int tfl = (int)T[S_FLAGS];
  int isPt = side == 0 && (tfl & SF_PT) != 0; int icls = side == 0 ? (int)T[S_INST] : 0;
  KP R = icls > 0 ? FP + (int)A[S_AI_OFF] + (icls - 1) * AI_N : A;
  float hist = side == 0 ? s->ahist[ai] : 1.0f;
  int th0 = dhp[ti];
  int tgtSL = th0 >= 2 && (((int)T[S_FLAGS] & (SF_SL_SMALL | SF_SL_LARGE)) != 0);
  float nightDmgMod = d == 2 ? 0.7f : (d == 3 ? 0.4f : 1.0f);
  // 对陆上型：基本攻击力查对陆表（按夜间触接的档）；集积地：floor(上限后 × 上限后补正)，超过上限的那部分开方要带小数
  float nbase = A[S_NIGHT_BASE] + nrPow; int aiq = 0;   // （aiq = 对陆表里夜战基本攻击力的下标：两位小数的位用）
  int nri = nrPow >= 9.0f ? 3 : (nrPow >= 7.0f ? 2 : (nrPow >= 5.0f ? 1 : 0));
  // Swordfish 夜战：素火力 + 夜间触接 + 在机的 Swordfish 的（火力 + 雷装 + √改修）（对陆上型不算雷装；没有对陆补正 / 集积地补正 / 口径适重）
  // （第 8 块下之二：演习的对手的 Swordfish 夜战——表在地图参数块的表池里）
  if (sword) nbase = (side == 0 ? FP : MP)[(int)A[S_NSW_OFF] + pmn * 8 + (icls > 0 ? 4 : 0) + nri];
  else if (icls > 0) {
    int orf = 0; int nDb = 0; int nTb = 0;
    if ((int)A[S_NPS] > 0) k_slot_scan(side == 0 ? s->apl : s->epl, A, ai, &orf, &nDb, &nTb);
    aiq = (nDb > 2 ? 2 : nDb) * 4 + nri; nbase = R[AI_NIGHT + aiq];
  }
  // 第 7 块：警戒阵。攻击方 = 攻击力 / 命中补正按「主力舰 / 警戒舰」换，打驱逐舰（含 PT）命中再乘一个倍率；
  // 防守方 = 命中项乘按站位的倍率（夜战的式子没有中间的取整）
  float formN = K_FORMV(MP, atkForm, FM_NIGHT); float formAcc = K_FORMV(MP, atkForm, FM_NIGHTACC);
  if (atkForm == 6) {
    KP V = MP + M_VG + (A[S_VG_MAIN] != 0.0f ? 0 : VG_N); formN = V[VG_NIGHT]; formAcc = V[VG_NIGHTACC];
    if (T[S_VG_DD] != 0.0f) formAcc = formAcc * MP[M_VG_DD + 2];
  }
  float vm = defForm == 6 ? T[S_VG_DEFS] : 1.0f;
  float pre = nbase * mult * formN * nightDmgMod + (sword ? 0.0f : A[S_NIGHT_FIT]);
  // 第 9 块之一：夜战的上限前攻击力（基本攻击力 + 夜间触接）× CI 倍率 × 阵型 × 损伤 + 口径适重：都是两位以内的小数时用整数式（例：雪風改的 126 / 125——
  // JS 双精度 / 单精度在整数 × 小数倍率落在整数上时的落点），否则（改修的 √★、特殊攻击的倍率……）保留浮点式
  float nfit = sword ? 0.0f : A[S_NIGHT_FIT]; int fpow;
  // （第 9 块之一（续）：基本攻击力 / CI 倍率 / 口径适重是不是两位小数由编译层判定——S_X2 / AI_X2 的位与调用方给的 mx2；阵型的夜战补正编译层核对过是两位小数）
  int x2 = (int)A[S_X2];
  int nq = (sword ? (x2 & X2_SWORD) != 0 : (icls > 0 ? (((int)R[AI_X2] >> (6 + aiq)) & 1) != 0 : (x2 & X2_NIGHT) != 0)) && mx2 && (sword || (x2 & X2_NFIT) != 0);
  i64 nPN = nq ? (i64)k_r100s(nbase) * k_r100(mult) * k_r100(formN) * (d == 2 ? 7 : (d == 3 ? 4 : 10)) + (i64)k_r100s(nfit) * 100000 : 0; i64 nPD = 10000000;
  if (nq) fpow = k_capq(nPN, nPD, 360);
  else fpow = k_capfloor(pre, 360.0f);
  if (icls > 0 && !sword && R[AI_POST] != 1.0f) {
    // 集积地：floor(上限后 × 上限后补正)（JS 的顺序：上限后没有取整就乘）。第 9 块之一（续）：上限前是有理数 PN / PD 时取精确值——
    // 不超过上限：满足 q × PD × D ≤ PN × N 的最大 q；超过上限：q ≤ (360 + √((PN − 360 PD) / PD)) × N / D 的最大 q（k_dep_capq_le，256 位的比较）。
    // 上限前不是两位以内的小数（nq = 0：带 √★ 的改修、舰娘特殊攻击的多位小数 / 无理数倍率）时保留浮点
    float ef = (pre > 360.0f ? 360.0f + k_fsqrt(pre - 360.0f) : pre) * R[AI_POST];
    fpow = nq ? k_dep_night(nPN, nPD, k_r63(R + AI_PN), k_r63(R + AI_PD), ef) : (int)KFLOOR(ef);
  }
  float atkMorale = side == 0 ? k_morale_atk(s->acond[ai], 0) : 1.0f;
  float baseSum = (star ? 74.0f : 69.0f) * nrAcc + (sword ? A[S_NCV_ACC] : A[S_NIGHT_ACC]) + (isPt ? A[S_AMAGIRI] : 0.0f);
  int accTerm = (int)KFLOOR(baseSum * vm * formAcc * atkMorale * ciAcc + (hasSL ? 7.0f : 0.0f) + (sword ? 0.0f : A[S_NIGHT_FITACC]));   // （夜战的命中项：无理数，保留浮点）
  // Swordfish 夜战：熟练度只影响暴击率与暴击伤害（不加命中）
  int spa = 0; int spcr = 0; int spcd6 = K_CDM;
  if (sword && side == 0) k_prof(FP, A, pmn, 0, &spa, &spcr, &spcd6);   // （演习的对手：熟练度 0，引擎给 0）
  int evaBase = (int)T[s->ecol[(1 - side) * 6 + (tgtSL ? 3 : 2)]];
  int ptc = s->ecol[11];
  int ammo = side == 0 ? k_ammo_pct(s, FP, ai) : 100; float am = k_ammomod(MP, ammo);
  for (int h = 0; h < hits; h++) {
    if (dhp[ti] <= 0) break;
    int r;
    if (isPt) r = k_hitcrit_pt(s, FP, accTerm, A, T, ptc, 3, 150 + nrCrit, 0.0f, (float)spcr, nph, side, ai, ti);
    else {
      // 燃料惩罚每一发都按当时的燃料算：第一发把目标击沉、女神发动后燃料回满，第二发打的是「满油」的目标
      // （逐事件对拍查出来的：引擎的回避项是在每次命中判定里现算的）
      r = k_hitcrit(s, accTerm, evaBase, side == 1 ? s->afu[ti] : 0, side == 1 ? (int)T[S_FMAX] : 0, 10, side == 1 ? k_morale_def10(s->acond[ti]) : 10, 150 + nrCrit, 0, spcr, nph, side, ai, ti);
    }
    int dealt = 0;
    if (r == 0) { if (special) dealt = k_apply_damage(s, side, ti, T, 0, ammo, nph, ai, 0, am, 0.0f, hist, 0, -1); }   // CI / 连击 / 特殊攻击失手 = 擦伤
    else if (isPt) {
      // PT：X = floor(上限后) × 史实补正，攻击力 = (0.3X + √X + 10) × 装备补正 × 0.6，暴击 floor(× 1.5 × 熟练度倍率（只有 Swordfish 夜战不是 1）)
      float pf = k_pt_power((float)fpow * hist, A, 3);
      if (r == 2) pf = k_crit_f(pf, spcd6);
      dealt = k_apply_damage(s, side, ti, T, (int)(pf * 100.0f + 0.5f), ammo, nph, ai, 0, am, pf, 1.0f, 1, -1);
    } else {
      int fp = fpow;
      if (r == 2) fp = sword ? (int)(k_crit100((i64)fp * 100, spcd6) / 100) : (3 * fp) / 2;   // （第 9 块之一：Swordfish 的 × 熟练度倍率也用整数式）
      dealt = k_apply_damage(s, side, ti, T, fp * 100, ammo, nph, ai, 0, am, (float)fp, hist, 0, -1);
    }
    if (side == 0) { s->adealt[ai] += dealt; if (ncv != 0) s->ncvDmg += dealt; if (toSp) s->spDmg += dealt; }
  }
}
// runNightBattle 里的 doNightAttack。nrPow / nrAcc / nrCrit = 夜间触接的攻击力加值 / 命中倍率 / 暴击系数加值 × 100（只有我方有）
// 第 4 块：对面有潜艇时，夜战能反潜的舰先打潜艇——普通夜战只造成擦伤（攻击力记 1），夜战点是正常的反潜攻击（engMod = 交战形态）；
// 不能反潜的舰只在水面舰里选目标。潜艇自己照常打水面舰（后期型鱼雷的专用 CI 由编译层放进通用 CI 的参数里）。
// 第 5 块：天雾补正的舰先打 PT（在潜艇优先之前）；第百一号输送舰先打陆上型；对陆上型：基本攻击力查对陆表（含对陆补正，雷装只对
// 北端上陸姫算）、通用 CI 把雷装当作没有、潜艇的专用 CI 不发动、驱逐专用 CI 要带主炮、集积地乘上限后补正；打 PT 用 PT 的命中 / 伤害公式。
// 第 6 块（下）：tTi >= 0 = 舰娘特殊攻击的一发（引擎的 touchShot）：目标已经选好，倍率 tMult 是上限前的 CI 倍率、命中倍率 tAcc，一发，失手 = 擦伤，
// 大破的僚舰也打（× 0.4）；不重新选随机数流（接着阶段 43 的流用）。平常的攻击 tTi = -1。
// 夜间瑞云 CI（getNightZuiunSetup：轻巡 / 航巡 / 航战 / 水母，没有中破，主炮 2 + 在机的夜间瑞云）：在反潜优先之前判定；发动 = 两发各自重新选目标
// （上限前的倍率 1.24 ~ 1.36，命中倍率 1.05），并给己方投下照明弹——返回 1 通知调用方（之后我方的攻击 / 敌方的 CI 项都按有照明弹算）
KFN int k_night_attack(Sim* s, KP FP, KP MP, KP CP, int side, int ai, int atkForm, int defForm, int hasSL, int hasStar, int oppSL, int oppSLLarge, int oppStar,
                       float nrPow, float nrAcc, int nrCrit, int nightStart, float engMod, int tTi, float tMult, float tAcc, int tX2) {
  int* ahp = side == 0 ? s->ahp : s->ehp; int* dhp = side == 0 ? s->ehp : s->ahp; int nd = side == 0 ? s->ne : s->na;
  KP A = K_SHIP(side, FP, CP, ai); int amax = (int)A[S_MAXHP]; int fl = (int)A[S_FLAGS];
  int d = k_dstate(ahp[ai], amax);
  if (d >= 4 || (d >= 3 && tTi < 0)) return 0;           // 击沉 / 大破不行动（特殊攻击的一发：大破也打）
  if (tTi < 0) k_use(s, 44u * 16u, (u32)A[s->kofs]);   // （第 7 块：夜战对手是护卫舰队时敌舰的键按夜战里的站位——S_KEY2）
  u32 dsub = side == 0 ? s->esub : s->asub;
  u32 mask = k_alive(dhp, nd);
  KP D0 = K_SHIP(1 - side, FP, CP, 0);
  u32 subs = mask & dsub; mask &= ~dsub;
  u32 inst = side == 0 ? s->einst : 0u; float fprot = K_FORMV(MP, defForm, FM_FLAGPROT); int pkm = K_PKM(s, side, defForm);
  float hist = side == 0 ? s->ahist[ai] : 1.0f;
  int ti = tTi; int zu = 0; float zmult = 1.0f;
  // 第 6 块：我方空母。普通空母不行动；三类能行动的（S_NCV）按当时的损伤 / 在机格现判，顺序照引擎：
  //   夜间航空攻击（能做时：Gambier Bay Mk.II 对面有潜艇就打潜艇；有水面目标就做夜间航空攻击；否则大鹰改二等退回夜间反潜，其余轮空）
  //   -> Ark Royal 的 Swordfish 夜战（不打潜艇、不看火力 + 雷装）-> 能夜间炮击的空母（照水面舰的流程，能夜间反潜的先打潜艇）
  // 第 8 块（下之二）：pls = 玩家舰（我方，或演习的对手 SF_PSHIP）——空母的三类夜间攻击、夜间瑞云 CI 照玩家舰的规则（引擎的 !isAbyssal）；
  // 对手的表在地图参数块的表池里（TBN）、在机数是 s->epl
  int pls = side == 0 || (fl & SF_PSHIP) != 0; KP TBN = side == 0 ? FP : MP; const int* apln = side == 0 ? s->apl : s->epl;
  int ncv = pls ? (int)A[S_NCV] : 0; int sword = 0; int pmn = 0; int nsub = 0;
  if (tTi >= 0) { if (ncv != 0 || K_REALCV(fl)) return 0; }   // （特殊攻击的参加舰不会是空母：编译层检查过）
  else {
  if (pls && K_REALCV(fl) && ncv == 0) return 0;
  if (ncv != 0) {
    int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) if (apln[ai * K_NSLOT + k] > 0) pmn |= 1 << k;
    int nfl = (int)TBN[(int)A[S_NCV_OFF] + pmn * NC_N + NC_FLAGS];
    if ((ncv & NCV_AIR) && (nfl & NCF_AIR) && d < ((fl & SF_CVB) ? 3 : 2)) {
      if ((ncv & NCV_GAMBIER) && subs != 0u) nsub = 1;
      else if (mask != 0u) { k_cv_night_air(s, FP, MP, CP, side, ai, atkForm, defForm, hasSL, hasStar, oppSL, oppSLLarge, oppStar, nrPow, nrAcc, nrCrit, pmn, mask); return 0; }
      else if (subs != 0u && (ncv & NCV_ESCORT)) nsub = 1;
      else return 0;
    } else if (K_REALCV(fl)) {
      if ((ncv & NCV_SWORD) && (nfl & NCF_SWORD) && d < 2) sword = 1;
      else if (!(ncv & NCV_SHELL)) return 0;
    }
  }
  // 第 6 块（下）：夜间瑞云 CI 的判定（有水面目标、没有中破、在机的夜间瑞云够；CI 项 = 运 / Lv 项 + 旗舰 15 + 熟练见张员 8
  // - 己方探照灯 10 - 己方照明弹 10 - 对面探照灯 5 - 对面照明弹 10，种别系数 135）。发动了就不再看 PT 优先 / 反潜优先
  // （第 8 块下之二：演习的对手也判定——引擎的 getNightZuiunSetup 不看阵营；发动了给对手那一侧投照明弹）
  if (pls && !sword && mask != 0u && (int)A[S_NZ_OFF] > 0 && d < 2) {
    int pz = 0; int nz = (int)A[S_NPS];
    for (int k = 0; k < nz; k++) if (apln[ai * K_NSLOT + k] > 0) pz |= 1 << k;
    float zm = TBN[(int)A[S_NZ_OFF] + pz];
    if (zm > 0.0f) {
      float zs = A[S_NZ_CI] + (ai == 0 ? 15.0f : 0.0f) - (hasSL ? 10.0f : 0.0f) - (hasStar ? 10.0f : 0.0f) - (oppSL >= 0 ? 5.0f : 0.0f) - (oppStar ? 10.0f : 0.0f);
      K_EVT(12, 3, side, ai, 0, zs, (int)(zm * 100.0f + 0.5f));
      if (k_rnd(s) * MP[M_NZ] < zs) { zu = 1; zmult = zm; }
    }
  }
  // 天雾补正的舰先打 PT（引擎里这一步在「空母不行动」之后、潜艇优先之前；随机数在这里取，之后即使不能攻击也已经取过）
  if (!zu && side == 0 && A[S_AMAGIRI] > 0.0f && !K_REALCV(fl) && (mask & s->ept) != 0u) ti = k_pick_pt(s, mask & s->ept, mask, D0, dhp, fprot, inst);
  if (!zu && ti < 0 && subs != 0u && !sword) {
    // 判断顺序照引擎：深海轻空母（夜战会行动、素对潜 > 0）先打潜艇 -> 「对面开探照灯才攻击」的舰 -> canAttackSubAtNight
    // （深海空母不在此列；我方走到这里的空母是能夜间炮击的那一类，照反潜表判）
    int doSub = nsub;
    if (doSub) {}
    else if (fl & SF_CVL_NASW) doSub = 1;
    else if ((fl & SF_NEED_OPPSL) && oppSL < 0) return 0;
    else if ((pls || !K_REALCV(fl)) && (k_asw_fl(s, FP, MP, A, side, ai) & (d >= 2 ? AWF_NIGHT_CH : AWF_NIGHT))) doSub = 1;
    if (doSub) {
      int si = k_pick_target(s, subs, D0, dhp, fprot, -1, 0, inst, pkm);
      int h0 = dhp[si];
      // （第 7 块：对敌联合舰队的昼战之后的夜战里，反潜也是完整的伤害——CFX.nightAswFull；交战形态倍率是调用方给的 1）
      if (nightStart || s->cfNasw) k_asw_attack(s, FP, MP, CP, side, ai, si, atkForm, defForm, engMod, 7);
      else {
        int ammoS = side == 0 ? k_ammo_pct(s, FP, ai) : 100;
        int dealt = k_apply_damage(s, side, si, D0 + si * S_N, 100, ammoS, 7, ai, 0, k_ammomod(MP, ammoS), 1.0f, hist, 0, -1);
        if (side == 0) s->adealt[ai] += dealt;
      }
      if (side == 0 && ncv != 0) s->ncvDmg += h0 - dhp[si];
      return 0;
    }
  }
  }
  if ((fl & SF_NEED_OPPSL) && oppSL < 0) return 0;
  if (!sword && !(fl & SF_NIGHT)) return 0;              // 火力 + 雷装为 0；空母：能夜间炮击的我方空母 / 有 nightattack 标志的深海空母才有这个标志
  if (mask == 0u) return 0;                              // 没有水面目标
  int nph = tTi >= 0 ? 14 : (sword ? 10 : 3);
  if (zu) {
    // 夜间瑞云 CI：两发，每一发在当时还活着的水面舰里重新选目标（同一艘可以挨两发；第一发击沉了就换目标）；命中按有照明弹算
    if (side == 0) s->nzCnt++;   // （输出记录第 20 个字：我方的次数）
    for (int h = 0; h < 2; h++) {
      u32 zmask = k_alive(dhp, nd) & ~dsub; if (zmask == 0u) break;
      int zt = k_pick_target(s, zmask, D0, dhp, fprot, oppSL, oppSLLarge, inst, pkm);
      k_night_hit(s, FP, MP, CP, side, ai, zt, atkForm, defForm, hasSL, 1, nrPow, nrAcc, nrCrit, 1, zmult, ((int)A[S_X2] & X2_NZ) != 0, MP[M_NZ + 1], 1, d, 0, pmn, ncv, 3, 0);
    }
    return 1;
  }
  if (ti < 0) {
    u32 pool = ((fl & SF_INST1ST) && (mask & inst) != 0u) ? (mask & inst) : mask;
    ti = k_pick_target(s, pool, D0, dhp, fprot, oppSL, oppSLLarge, inst, pkm);
  }
  int hits = 1; float mult = 1.0f; float ciAcc = 1.0f; int special = 1; int mx2 = 1;   // （mx2 = 倍率是两位小数：第 9 块之一（续），编译层判定）
  if (tTi >= 0) { mult = tMult; ciAcc = tAcc; mx2 = tX2; }
  else {
    KP T = D0 + ti * S_N;
    int icls = side == 0 ? (int)T[S_INST] : 0;
    KP R = icls > 0 ? FP + (int)A[S_AI_OFF] + (icls - 1) * AI_N : A;
    float ciScore = A[S_CI_BASE] + (ai == 0 ? 15.0f : 0.0f) + (d == 2 ? 18.0f : 0.0f) + (hasSL ? 7.0f : 0.0f) + (hasStar ? 4.0f : 0.0f)
      - (oppSL >= 0 ? 5.0f : 0.0f) - (oppStar ? 10.0f : 0.0f);
    int got = 0;
    int ndd = (icls > 0 && !((int)R[AI_FLAGS] & 1)) ? 0 : (int)A[S_NDD_N];   // 对陆上型：驱逐专用 CI 要带主炮
    for (int k = 0; k < ndd && !got; k++) {
      KP E = A + S_NDD + k * 4;
      if (k_rnd(s) * E[0] < ciScore) { got = 1; mult = E[1]; ciAcc = E[2]; hits = (E[3] > 0.0f && k_rnd(s) < E[3]) ? 2 : 1; mx2 = ((int)A[S_X2] & (X2_NDD << k)) != 0; }
    }
    if (!got) {
      // 通用 CI：对陆上型用对陆表里的那一份（雷装当作没有；潜艇的专用 CI 不发动）
      KP G = icls > 0 ? R + AI_NG_DEN : A + S_NGEN_DEN;
      float den = G[0]; float fx = G[1];
      if (den > 0.0f) { if (k_rnd(s) * den < ciScore) got = 2; }
      else if (fx > 0.0f) { if (k_rnd(s) < fx) got = 2; }
      if (got == 2) { hits = (int)G[2]; mult = G[3]; ciAcc = G[4]; mx2 = icls > 0 ? (((int)R[AI_X2] >> 18) & 1) != 0 : ((int)A[S_X2] & X2_NGEN) != 0; }
    }
    special = (mult > 1.0f) || (hits > 1);
  }
  k_night_hit(s, FP, MP, CP, side, ai, ti, atkForm, defForm, hasSL, hasStar, nrPow, nrAcc, nrCrit, hits, mult, mx2, ciAcc, special, d, sword, pmn, ncv, nph, tTi >= 0);
  return 0;
}
KFN int k_active_sl(KP FP, KP CP, int side, const int* hp, int n, int* isLarge) {
  for (int i = 0; i < n; i++) if (hp[i] >= 2 && ((int)K_SHIP(side, FP, CP, i)[S_FLAGS] & SF_SL_LARGE)) { *isLarge = 1; return i; }
  for (int i = 0; i < n; i++) if (hp[i] >= 2 && ((int)K_SHIP(side, FP, CP, i)[S_FLAGS] & SF_SL_SMALL)) { *isLarge = 0; return i; }
  *isLarge = 0; return -1;
}
KFN int k_star(Sim* s, KP FP, KP CP, int side, const int* hp, int n) {
  for (int i = 0; i < n; i++) if (hp[i] >= 5 && ((int)K_SHIP(side, FP, CP, i)[S_FLAGS] & SF_STAR) && k_rnd(s) < 0.70f) return 1;
  return 0;
}
// airState = 本场的制空状态（夜间触接的条件：确保 / 优势 / 劣势，或者夜战点）；engMod = 交战形态（只有夜战点的反潜攻击用）
KFN void k_night(Sim* s, KP FP, KP MP, KP CP, int af, int ef, int airState, int nightStart, float engMod) {
  k_use(s, 40u * 16u, 0u);
  int aLarge = 0; int eLarge = 0;
  int aSL = k_active_sl(FP, CP, 0, s->ahp, s->na, &aLarge);
  int eSL = k_active_sl(FP, CP, 1, s->ehp, s->ne, &eLarge);
  k_use(s, 41u * 16u + 1u, 0u); int aStar = k_star(s, FP, CP, 0, s->ahp, s->na);
  k_use(s, 41u * 16u + 2u, 0u); int eStar = k_star(s, FP, CP, 1, s->ehp, s->ne);
  // 夜间触接（只有我方）：每架在机的夜侦各掷一次，取攻击力加值最大的
  k_use(s, 42u * 16u, 0u);
  float nrPow = 0.0f; float nrAcc = 1.0f; int nrCrit = 0;
  if (nightStart || airState == 1 || airState == 2 || airState == 4) {
    for (int i = 0; i < s->na; i++) if (s->ahp[i] > 0) {
      KP A = K_SHIP(0, FP, CP, i); int nps = (int)A[S_NPS];
      for (int k = 0; k < nps; k++) {
        KP P = A + S_PS + k * PS_N;
        if (s->apl[i * K_NSLOT + k] <= 0 || !((int)P[PS_FLAGS] & PF_NREC)) continue;
        if (k_rnd(s) < P[PS_NR_PROC]) {
          int c = (int)P[PS_NR_CLS]; float pb = c == 2 ? 9.0f : (c == 1 ? 7.0f : 5.0f);
          if (pb > nrPow) { nrPow = pb; nrAcc = c == 2 ? 1.20f : (c == 1 ? 1.15f : 1.10f); nrCrit = c == 2 ? 21 : (c == 1 ? 14 : 7); }
        }
      }
    }
  }
  for (int i = 0; i < 6; i++) {
    if (i < s->na) {
      // 第 6 块（下）：旗舰的回合先判定特殊攻击（旗舰的 7 种 -> 金刚级夜战突击 -> 潜水舰队攻击；旗舰要活着、没有大破），用阶段 43 的流。
      // 发动了 = 旗舰这一回合被占用，各发由参加的舰照平常的夜战公式打；没有发动 = 旗舰照常行动。
      // 夜间瑞云 CI 发动时给己方投照明弹（aStar），之后我方的攻击、敌方的 CI 项都按它算
      int typ = 0; int nsh = 1; int sa[4]; float sm[4]; float sacc = 1.0f;
      if (i == 0 && (int)FP[L_SP + SP_ON] && s->ahp[0] > 0 && 4 * s->ahp[0] > (int)FP[L_SHIPS + S_MAXHP]) {
        k_use(s, 43u * 16u, 0u);
        typ = k_special_roll(s, FP, CP, s->afId, 1, nightStart, sa, sm, &nsh, &sacc);
      }
      for (int k = 0; k < nsh; k++) {
        int a2 = i; int ti = -1; float tm = 1.0f;
        if (typ) {
          a2 = sa[k]; tm = sm[k];
          ti = k_special_target(s, FP, MP, CP, a2, ef, 0, eSL, eLarge);
          if (ti == -2) continue;
          if (ti < 0) break;
        }
        if (typ == 2) k_subf_shot(s, FP, MP, CP, a2, ti, af, ef, 1, tm, nrPow, nrAcc, nrCrit, aStar);
        else if (k_night_attack(s, FP, MP, CP, 0, a2, af, ef, aSL >= 0, aStar, eSL, eLarge, eStar, nrPow, nrAcc, nrCrit, nightStart, engMod, ti, tm, sacc, typ == 1 ? (int)FP[L_SP + SP_PLANS + s->btPlan * TP_N + TP_X2] : 1)) aStar = 1;
      }
    }
    // （第 8 块下之二：演习的对手的夜间瑞云 CI 发动时给对手那一侧投照明弹）
    if (i < s->ne && k_night_attack(s, FP, MP, CP, 1, i, ef, af, eSL >= 0, eStar, aSL, aLarge, aStar, 0.0f, 1.0f, 0, nightStart, engMod, -1, 1.0f, 1.0f, 1)) eStar = 1;
  }
}

// calcVictoryRank（整数运算版）：0 SS, 1 S, 2 A, 3 B, 4 C, 5 D, 6 E。isRaid = 空袭点：只看我方受到的伤害占比
KFN int k_rank(Sim* s, int flagMax, int isRaid) {
  int aInit = 0, eInit = 0, taken = 0, dealt = 0, aSunk = 0, eSunk = 0;
  for (int i = 0; i < s->na; i++) { aInit += s->astart[i]; int t = s->astart[i] - s->ahp[i]; if (t > 0) taken += t; if (s->ahp[i] <= 0) aSunk++; }
  int Ne = 0;   // （第 7 块：敌联合舰队时站位不一定连续，只数存在的舰；12 艘的战果判定照同一套规则）
  for (int i = 0; i < s->ne; i++) if ((s->eex >> i) & 1u) { Ne++; eInit += s->estart[i]; int t = s->estart[i] - s->ehp[i]; if (t > 0) dealt += t; if (s->ehp[i] <= 0) eSunk++; }
  if (isRaid) {
    if (taken == 0) return 0;
    if (aInit <= 0) return 1;
    int p = 100 * taken;                                 // 受伤占比 % 与 5 / 10 / 20 / 50 / 80 比较
    return p < 5 * aInit ? 1 : (p < 10 * aInit ? 2 : (p < 20 * aInit ? 3 : (p < 50 * aInit ? 4 : (p < 80 * aInit ? 5 : 6))));
  }
  int flagSunk = s->ehp[0] <= 0;
  int effOk = eInit > 0 && 2000 * dealt >= eInit;       // 我方造成的伤害 >= 0.05%
  // 伤害比 = (dealt / eInit) / (taken / aInit)；x = dealt * aInit，y = taken * eInit
  int x = dealt * aInit; int y = taken * eInit;
  int ratioGe25 = effOk && (taken == 0 || aInit == 0 || 10 * x >= 25 * y);
  int ratioGt25 = effOk && (taken == 0 || aInit == 0 || 10 * x > 25 * y);
  int ratioGe10 = effOk && (taken == 0 || aInit == 0 || x >= y);
  if (eSunk == Ne && aSunk == 0) return taken == 0 ? 0 : 1;
  if (aSunk == 0 && Ne > 1 && eSunk >= (Ne * 2) / 3) return 2;
  if (aSunk == 0 && flagSunk) return 3;
  if (aSunk > 0 && (eSunk == Ne || (flagSunk && aSunk < eSunk))) return 3;
  if (!flagSunk && s->na == 1 && s->ahp[0] > 0 && 4 * s->ahp[0] <= flagMax) return 6;   // 只有一艘舰且旗舰大破、敌旗舰未沉 -> E
  if (aSunk > 0 && effOk && ratioGe25) return 3;
  if (aSunk == 0 && effOk && ratioGt25 && ratioGe25) return 3;
  if (flagSunk && aSunk >= eSunk) return 4;
  if (effOk && (ratioGe10 || (aSunk == 0 && 2 * dealt >= eInit))) return 4;
  int eThresh = s->na == 1 ? 1 : (s->na * 2) / 3;
  if (!flagSunk && aSunk > 0 && aSunk >= eThresh) return 6;
  return 5;
}

// 第 7 块：把敌方站位 0~5 与 6~11 的动态状态（HP、飞机）对调——夜战对手是护卫舰队时，引擎把护卫的舰重新编成站位 0~5、护卫旗舰当旗舰；
// 对调之后夜战的全部代码照常按站位 0~5 走（参数指针另加 6 艘的偏移），打完再调回来
KFN void k_eswap(Sim* s) {
  for (int i = 0; i < 6; i++) {
    int t = s->ehp[i]; s->ehp[i] = s->ehp[i + 6]; s->ehp[i + 6] = t;
    for (int k = 0; k < K_NSLOT; k++) { int u = s->epl[i * K_NSLOT + k]; s->epl[i * K_NSLOT + k] = s->epl[(i + 6) * K_NSLOT + k]; s->epl[(i + 6) * K_NSLOT + k] = u; }
  }
}

// ================================================================ 第 8 块（上）：基地航空队（lbas.js 的 runNodeLbas / runJetAssault / runWave / runRaid）
// 随机数：JS 用整次出击一条的陆航流（rng.createLbasRng）；内核照前几块的办法在这一战的根上按「阶段 + 格（+ 波 / 中队 / 敌舰）」取 keyed 流
// （阶段 52~60：各波的第一阶段 / 敌方第一阶段 / 触接 / 第二阶段 / 锁定目标 / 结算，噴式强袭的第二阶段 / 锁定 / 结算；61~63：基地空袭）。
// 事件点：kind 16 = 一波的制空（phase = 128 + 中队 × 2 + 波，ai = 制空状态，ti = 触接用的状态，a = 基地制空值，b = 敌方制空值）、
// kind 17 = 第二阶段的对空射击（phase = 128 / 160 + 格，ti = 迎击舰，a = 加重对空 × 1024 + floor(舰队防空 × 回避补正)）、
// kind 18 = 触接的判定（phase = 128 + 波，ai = 状态，ti = 候选格数，a = 1 + 触发值之和）、kind 19 = 基地空袭（phase 0 发生率 × 10^6、
// 1 发生了：ai = 敌编成，ti = 制空状态，a = 敌方 / b = 防空基地的制空值、2 各攻击机格的攻击力 floor(S × √机数 + 25)：ai = 格，a = 攻击力，b = 机数）；
// 命中 / 伤害（kind 1 / 2）的 phase：128 + 格 = 对舰 / 对陆的一击，144 + 格 = 反潜（伤害里有随机的 Mod_ASW，对拍时伤害值不比），160 + 格 = 噴式强袭
#define K_LBS(FP, g) ((FP) + L_LB + LB_SL + (g) * LS_N)
// calcAirState：敌方制空值 0 -> 确保
KFN int k_lb_state(int fp, int efp) {
  if (efp == 0) return 1;
  if (fp >= 3 * efp) return 1; if (2 * fp >= 3 * efp) return 2; if (3 * fp > 2 * efp) return 3; if (3 * fp > efp) return 4; return 5;
}
KFN int k_lb_mc(int st) { return st == 1 ? 10 : (st == 2 ? 8 : (st == 3 ? 6 : (st == 4 ? 4 : 1))); }   // 11 - C
// ownStage1Loss：floor(机数 × (U(0, C/3) + C/4) / 10)；类型 57 再 × 0.6；旋翼机 / 连络机 floor(机数 × (K1 × U(0, C/3) + K2 × C/4) / 10)
// （第 9 块之一：「/ 10」「× 0.6」用 k_floor_frac 的整数比较，不再乘单精度的 0.1）
KFN int k_lb_loss1(Sim* s, KP MP, int fl, int n, int st) {
  float c3 = MP[M_AIRC + (st - 1) * 2]; float c4 = MP[M_AIRC + (st - 1) * 2 + 1]; int l;
  if (fl & LSF_ROTOR) l = k_floor_frac((float)n * (MP[M_LBROT + (st - 1) * 2] * (k_rnd(s) * c3) + MP[M_LBROT + (st - 1) * 2 + 1] * c4), 1, 10);
  else l = k_floor_frac((float)n * (k_rnd(s) * c3 + c4), (fl & LSF_JETB) ? 6 : 1, (fl & LSF_JETB) ? 100 : 10);
  return l > n ? n : (l < 0 ? 0 : l);
}
// 基地的出击制空值 floor(Σ 各格 × 陆偵的制空补正)（lbasSortieFP；补正后的取整查表）
KFN int k_lb_fp(KP FP, KP MP, const int* cnt, int sq) {
  int sum = 0; int lb = 0;
  for (int k = 0; k < 4; k++) {
    KP P = K_LBS(FP, sq * 4 + k); int c = cnt[k];
    if (c <= 0 || !((int)P[LS_FL] & LSF_ON)) continue;
    sum += (int)FP[(int)P[LS_FPT] + c]; int r = (int)P[LS_LBRF]; if (r > lb) lb = r;
  }
  return lb == 0 ? sum : (int)MP[M_LBFPM + (lb - 1) * K_LBFPMAX + sum];
}
// enemyFleetFP：活着的敌舰（两个舰队）的每个飞机格 floor(对空 × √机数)（侦察机也算；现在的机数）
KFN int k_lb_efp(Sim* s, KP MP, KP CP) {
  int e = 0;
  for (int i = 0; i < s->ne; i++) if (s->ehp[i] > 0) {
    KP A = CP + C_SHIPS + i * S_N; int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) { int c = s->epl[i * K_NSLOT + k]; if (c > 0) e += (int)MP[(int)A[S_PS + k * PS_N + PS_LBFP] + c]; }
  }
  return e;
}
// stage2Loss：迎击舰在活着的敌舰里均匀取；两次各 50%：比例击坠 floor(加重对空 × Mod_CF / 400 × 机数)、固定击坠 floor((加重对空 + floor(舰队防空 × 回避补正)) × Mod_CF × 0.75 / 8)
// （没有对空 CI、没有保证击坠）。整数式同航空战（第 3 / 7 块验过）；FA = 这一节点陆航开始时的 floor(阵型补正 × 全部敌舰的舰队防空之和)
KFN int k_lb_stage2(Sim* s, KP MP, KP CP, KP P, int n, int g, int ph, int FA) {
  u32 al = k_alive(s->ehp, s->ne); if (al == 0u || n <= 0) return 0;
  KP D0 = CP + C_SHIPS;
  int di = k_pick(s, al, D0); KP T = D0 + di * S_N;
  int aar = (int)P[LS_AAR]; int adj = (int)T[S_ADJAA + (aar & 3)];
  int fl = k_fat(MP, FA, 0, aar >> 2);
  K_EVT(17, ph, 0, g, di, adj * 1024 + fl, 0);
  int loss = 0;
  if (s->cfOn) {
    int rl = di >= 6; int m100 = (int)MP[M_CF + CF_AAMOD + rl];
    if (k_rnd(s) < 0.5f) loss += (adj * n * m100) / 40000;   // （第 9 块之一：双精度版也用精确值）
    if (k_rnd(s) < 0.5f) loss += ((adj + fl) * m100 * 300) / 320000;
  } else {
    if (k_rnd(s) < 0.5f) loss += (adj * n) / 400;
    if (k_rnd(s) < 0.5f) loss += ((adj + fl) * 300) / 3200;
  }
  return loss > n ? n : loss;
}
// pickLbasTarget。单舰队：活着的潜艇 / 水面舰里照 pickTarget 选（旗舰庇护、敌警戒阵的重抽）。敌联合舰队：先掷舰队（主力 45%），
// 舰队里的候选按飞机定（能反潜而那个舰队有潜艇 -> 潜艇，否则攻击机 -> 水面舰）；抽到的舰队没有候选就换另一个；均匀抽；
// 抽到主力旗舰时按阵型的旗舰庇护率从主力的候选里找替身。返回 -1 = 没有目标
KFN int k_lb_pick(Sim* s, KP MP, KP CP, int efr, int wantSub, int aswCap, int atk) {
  u32 al = k_alive(s->ehp, s->ne); KP D0 = CP + C_SHIPS; float fpr = K_FORMV(MP, efr, FM_FLAGPROT);
  if (!s->cfOn) {
    u32 cand = al & (wantSub ? s->esub : ~s->esub);
    if (cand == 0u) return -1;
    return k_pick_target(s, cand, D0, s->ehp, fpr, -1, 0, s->einst, efr == 6 ? 1 : 0);
  }
  u32 subs = al & s->esub; u32 surf = al & ~s->esub;
  u32 mC = (aswCap && (subs & 63u) != 0u) ? (subs & 63u) : (atk ? (surf & 63u) : 0u);
  u32 eC = (aswCap && (subs & ~63u) != 0u) ? (subs & ~63u) : (atk ? (surf & ~63u) : 0u);
  int wm = k_rnd(s) < 0.45f; u32 pool = wm ? mC : eC;
  if (pool == 0u) pool = wm ? eC : mC;
  if (pool == 0u) return -1;
  int p = k_pick(s, pool, D0);
  if (p == 0 && !(s->einst & 1u)) {
    u32 prot = 0u; int ps = (int)(s->esub & 1u);
    for (int i = 1; i < 6; i++) if (((mC >> i) & 1u) && !((s->einst >> i) & 1u) && (int)((s->esub >> i) & 1u) == ps && k_dstate(s->ehp[i], (int)D0[i * S_N + S_MAXHP]) == 0) prot |= 1u << i;
    if (prot != 0u && k_rnd(s) < fpr) return k_pick(s, prot, D0);
  }
  return p;
}
// strike：命中率查表（编译层调 lbasHitRates），一次掷骰（< 暴击率 = 暴击，< 命中率 = 命中）。
// 对舰 / 对陆：floor(上限 220 后) × 触接 × 陆攻 1.8 ×（敌联合舰队 1.1）× 上限后的随机补正，暴击 floor(× 1.5 × 熟练度倍率)；
// 反潜：floor((对潜项 × √(1.8 n) + 25) × Mod_ASW × 陆偵) 过上限，floor(× 暴击 1.5 × 熟练度倍率) × 触接 × 陆攻补正。照 JS 的运算顺序写
KFN void k_lb_strike(Sim* s, KP FP, KP CP, int g, int ti, int n, int lbr, float ct) {
  KP P = K_LBS(FP, g); KP T = CP + C_SHIPS + ti * S_N;
  int asw = (int)((s->esub >> ti) & 1u); int ph = (asw ? 144 : 128) + g;
  float hit = FP[L_LB + LB_HIT + g * K_LBT + (int)T[S_LB_T]]; float crit = P[LS_CRIT];
  int h0 = s->ehp[ti];
  if (h0 > 0) { K_EVT(1, ph, 0, g, ti, hit, crit); }
  float roll = k_rnd(s) * 100.0f;
  if (roll >= hit) return;
  int cr = roll < crit; int mx = (int)P[LS_MAX]; float pw;
  if (asw) {
    float lo = P[LS_ASWLO]; float m = lo + k_rnd(s) * (P[LS_ASWHI] - lo);
    float lv = lbr == 0 ? 1.0f : (lbr == 1 ? 1.125f : 1.15f);
    float pre = KFLOOR(FP[(int)P[LS_DT + 9] + n] * m * lv);
    float cap = pre > 220.0f ? 220.0f + k_fsqrt(pre - 220.0f) : pre;
    pw = KFLOOR(cap * (cr ? 1.5f * P[LS_CDMG] : 1.0f)) * ct * P[LS_LBB];
  } else {
    int row = (int)P[LS_DTR] > 1 ? lbr : 0;
    int fc = (int)FP[(int)P[LS_DT + (int)T[S_LB_DC]] + row * (mx + 1) + n];
    int bm100 = 100; if (T[S_LB_MP] > 0.0f) bm100 = k_r100(k_rnd(s) < T[S_LB_MP] ? T[S_LB_M0] : T[S_LB_M1]);
    // 第 9 块之一：攻击力 × 10^6 = floor(上限后) × 触接 100 × 陆攻 10 × 联合 10 × 随机补正 100（原来照 JS 的运算顺序用浮点乘）
    i64 P6 = (i64)fc * k_r100(ct) * (int)(P[LS_LBB] * 10.0f + 0.5f) * (s->cfOn ? 11 : 10) * bm100;
    if (cr) P6 = ((P6 * 3 * k_r100(P[LS_CDMG])) / ((i64)200 * 1000000)) * 1000000;
    int d0 = k_apply_damage(s, 0, ti, T, 0, 100, ph, g, 0, 1.0f, 0.0f, 1.0f, 0, P6);
    s->lbDmg += d0; if (h0 > 0 && s->ehp[ti] <= 0) s->lbKills++;
    return;
  }
  int d = k_apply_damage(s, 0, ti, T, (int)(pw * 100.0f + 0.5f), 100, ph, g, 0, 1.0f, pw, 1.0f, 1, -1);
  s->lbDmg += d; if (h0 > 0 && s->ehp[ti] <= 0) s->lbKills++;
}
// rollLbasContact：确保 / 优势 / 劣势（均势 = 这一节点之前最近的非均势波的状态）才判定；开始率 (1 + Σ floor(√n × 索敌)) / 25 / 40 / 55，
// 候选（触发机种 + 舰攻）按命中从高到低各掷一次选择率 索敌 / 14 / 16 / 18。返回倍率（1 = 没有）
KFN float k_lb_contact(Sim* s, KP FP, const int* cnt, int sq, int eff, int q) {
  if (eff != 1 && eff != 2 && eff != 4) return 1.0f;
  int sum = 0; int nc = 0;
  for (int k = 0; k < 4; k++) {
    KP P = K_LBS(FP, sq * 4 + k); int fl = (int)P[LS_FL];
    if (cnt[k] <= 0 || !(fl & LSF_CCAND)) continue;
    nc++; if (fl & LSF_CTRIG) sum += (int)FP[(int)P[LS_CTT] + cnt[k]];
  }
  if (nc == 0) return 1.0f;
  K_EVT(18, 128 + q, 0, eff, nc, 1 + sum, 0);
  float td = eff == 1 ? 25.0f : (eff == 2 ? 40.0f : 55.0f);
  if (k_rnd(s) * td >= (float)(1 + sum)) return 1.0f;
  float sd = eff == 1 ? 14.0f : (eff == 2 ? 16.0f : 18.0f);
  KP Q = FP + L_LB + LB_SQ + sq * LQ_N;
  for (int j = 0; j < 4; j++) {
    int k = (int)Q[LQ_CORD + j]; KP P = K_LBS(FP, sq * 4 + k);
    if (cnt[k] <= 0 || !((int)P[LS_FL] & LSF_CCAND)) continue;
    if (k_rnd(s) * sd < P[LS_LOS]) return P[LS_CTM];
  }
  return 1.0f;
}
// runWave：q = 中队 × 2 + 波。返回这一波的制空状态（同一节点后面的均势波看它）
KFN int k_lb_wave(Sim* s, KP FP, KP MP, KP CP, int q, int efr, int FA, const int* prev, int np) {
  int sq = q >> 1; KP Q = FP + L_LB + LB_SQ + sq * LQ_N; int* cnt = s->lbc + sq * 4; u32 kw = 0x780000u + (u32)q * 16u;
  // 集中的第二波：机数回到第一波之前（第一波的损失白白补回；噴式强袭 / 空袭的损失不补）
  if ((q & 1) && (int)Q[LQ_FOCUS] && ((s->lbPre >> sq) & 1u)) { for (int k = 0; k < 4; k++) cnt[k] = s->lbp[sq * 4 + k]; }
  else { for (int k = 0; k < 4; k++) s->lbp[sq * 4 + k] = cnt[k]; s->lbPre |= 1u << sq; }
  s->lbWaves++;
  for (int k = 0; k < 4; k++) if (cnt[k] > 0) s->lbSteel += (int)K_LBS(FP, sq * 4 + k)[LS_STEEL];
  // 第一阶段
  int fp = k_lb_fp(FP, MP, cnt, sq); int efp = k_lb_efp(s, MP, CP); int st = k_lb_state(fp, efp);
  int eff = st;
  if (st == 3) { eff = 5; for (int k = np - 1; k >= 0; k--) if (prev[k] != 3) { eff = prev[k]; break; } }
  K_EVT(16, 128 + q, 0, st, eff, fp, efp);
  // 第 9 块之七（9g）：报告模式记这一波的量（JS runWave 的 rec：第一 / 第二阶段的损失、全灭过的格、伤害 / 击沉 / 敌旗舰、打之后的敌方制空值）
  int lost1 = 0, lost2 = 0; u32 wipe = 0u; int dmg0 = s->lbDmg, kill0 = s->lbKills, flag0 = s->ehp[0] > 0;
  for (int k = 0; k < 4; k++) {
    int fl = (int)K_LBS(FP, sq * 4 + k)[LS_FL];
    if (cnt[k] <= 0 || !(fl & LSF_ON)) continue;
    k_use(s, 52u * 16u + (u32)k, kw); int l1 = k_lb_loss1(s, MP, fl, cnt[k], st); cnt[k] -= l1; lost1 += l1;
    if (cnt[k] == 0) wipe |= 1u << (sq * 4 + k);
  }
  int mc = k_lb_mc(st);
  for (int i = 0; i < s->ne; i++) if (s->ehp[i] > 0) {
    int nps = (int)CP[C_SHIPS + i * S_N + S_NPS];
    for (int k = 0; k < nps; k++) {
      int c = s->epl[i * K_NSLOT + k]; if (c <= 0) continue;
      k_use(s, 53u * 16u + (u32)k, 0x790000u + (u32)q * 16u + (u32)i);
      int a = k_randint0(s, mc); int b = k_randint0(s, mc);
      int r = c - (c * (7 * a + 13 * b)) / 200; s->epl[i * K_NSLOT + k] = r < 0 ? 0 : r;
    }
  }
  // 触接
  k_use(s, 54u * 16u, kw); float ct = k_lb_contact(s, FP, cnt, sq, eff, q); if (ct > 1.0f) s->lbCt++;
  // 第二阶段（各格的任务在这一波开始时定）
  u32 al = k_alive(s->ehp, s->ne); int subsA = (al & s->esub) != 0u; int surfA = (al & ~s->esub) != 0u;
  int role[4];
  for (int k = 0; k < 4; k++) {
    int fl = (int)K_LBS(FP, sq * 4 + k)[LS_FL]; role[k] = 0;
    if (cnt[k] > 0 && (fl & LSF_ON)) { if ((fl & LSF_ASW) && subsA) role[k] = 2; else if ((fl & LSF_ATK) && surfA) role[k] = 1; }
  }
  for (int k = 0; k < 4; k++) if (role[k]) {
    k_use(s, 55u * 16u + (u32)k, kw); int l2 = k_lb_stage2(s, MP, CP, K_LBS(FP, sq * 4 + k), cnt[k], sq * 4 + k, 128 + sq * 4 + k, FA); cnt[k] -= l2; lost2 += l2;
    if (cnt[k] == 0) wipe |= 1u << (sq * 4 + k);
  }
  // 第三阶段：陆偵的攻击补正（第二阶段之后还有飞机的陆偵里最大的）、各格先锁定目标，再按格位依次结算
  int lbr = 0;
  for (int k = 0; k < 4; k++) { KP P = K_LBS(FP, sq * 4 + k); if (cnt[k] > 0 && ((int)P[LS_FL] & LSF_LBR) && (int)P[LS_LBRA] > lbr) lbr = (int)P[LS_LBRA]; }
  int tg[4];
  for (int k = 0; k < 4; k++) {
    tg[k] = -1; int fl = (int)K_LBS(FP, sq * 4 + k)[LS_FL];
    if (role[k] && cnt[k] > 0) { k_use(s, 56u * 16u + (u32)k, kw); tg[k] = k_lb_pick(s, MP, CP, efr, role[k] == 2, (fl & LSF_ASW) != 0, (fl & LSF_ATK) != 0); }
  }
  for (int k = 0; k < 4; k++) if (tg[k] >= 0) { k_use(s, 57u * 16u + (u32)k, kw); k_lb_strike(s, FP, CP, sq * 4 + k, tg[k], cnt[k], lbr, ct); }
  if (s->rep) {
    int dw = s->lbDmg - dmg0; int kw2 = s->lbKills - kill0; int efa = k_lb_efp(s, MP, CP);
    KO W = s->rp + RP_LBW + q * 3;
    W[0] = 1u | ((u32)st << 3) | ((u32)(ct > 1.0f) << 6) | ((u32)(flag0 && s->ehp[0] <= 0) << 7) | ((u32)(lost1 > 255 ? 255 : lost1) << 8)
      | ((u32)(lost2 > 255 ? 255 : lost2) << 16) | ((u32)(kw2 > 15 ? 15 : kw2) << 24);
    W[1] = (u32)(fp > 4095 ? 4095 : fp) | ((u32)(dw > 65535 ? 65535 : dw) << 12);
    W[2] = (u32)(efp > 32767 ? 32767 : efp) | ((u32)(efa > 32767 ? 32767 : efa) << 15);
    s->rp[RP_LBX] |= wipe;
  }
  return st;
}
// runJetAssault：这一节点有波的中队（sqm）的噴式机（类型 57 / 58）一起先打一次：第二阶段 -> 锁定目标（水面舰）-> 结算。
// 命中 floor(clamp(95（敌联合舰队：主力 115 / 护卫 80）- 回避项, 10, 96)) + 熟练度命中 + 1，暴击 1%；攻击力 floor(上限 170(爆装 × √n + 25))（查表），暴击 floor(× 1.5)
KFN void k_lb_jet(Sim* s, KP FP, KP MP, KP CP, u32 sqm, int efr, int FA, int slot) {
  int ng = (int)FP[L_LB + LB_NSQ] * 4; int tg[K_LBSL]; int any = 0;
  int lost = 0; u32 wipe = 0u; int dmg0 = s->lbJaDmg, kill0 = s->lbKills;   // （第 9 块之七：报告模式用）
  for (int g = 0; g < K_LBSL; g++) tg[g] = -1;
  for (int g = 0; g < ng; g++) {
    KP P = K_LBS(FP, g);
    if (!((sqm >> (g >> 2)) & 1u) || !((int)P[LS_FL] & LSF_JA) || s->lbc[g] <= 0) continue;
    any = 1; k_use(s, 58u * 16u + (u32)(g & 3), 0x7A0000u + (u32)(g >> 2));
    int l = k_lb_stage2(s, MP, CP, P, s->lbc[g], g, 160 + g, FA); s->lbc[g] -= l; lost += l;
    if (s->lbc[g] == 0) wipe |= 1u << g;
  }
  if (!any) return;
  for (int g = 0; g < ng; g++) {
    if (!((sqm >> (g >> 2)) & 1u) || !((int)K_LBS(FP, g)[LS_FL] & LSF_JA) || s->lbc[g] <= 0) continue;
    k_use(s, 59u * 16u + (u32)(g & 3), 0x7A0000u + (u32)(g >> 2)); tg[g] = k_lb_pick(s, MP, CP, efr, 0, 0, 1);
  }
  KP D0 = CP + C_SHIPS;
  for (int g = 0; g < ng; g++) {
    int ti = tg[g]; if (ti < 0) continue;
    KP P = K_LBS(FP, g); KP T = D0 + ti * S_N; int h0 = s->ehp[ti];
    k_use(s, 60u * 16u + (u32)(g & 3), 0x7A0000u + (u32)(g >> 2));
    float h = (s->cfOn ? MP[M_CF + CF_AIRACC + (ti >= 6 ? 1 : 0)] : 95.0f) - T[S_EVA_AIR]; if (h < 10.0f) h = 10.0f; if (h > 96.0f) h = 96.0f;
    float hit = KFLOOR(h) + P[LS_PACC] + 1.0f;
    if (h0 > 0) { K_EVT(1, 160 + g, 0, g, ti, hit, 1); }
    float roll = k_rnd(s) * 100.0f;
    if (roll >= hit) continue;
    int pw = (int)FP[(int)P[LS_JAT] + s->lbc[g]];
    if (roll < 1.0f) pw = (3 * pw) / 2;
    int d = k_apply_damage(s, 0, ti, T, pw * 100, 100, 160 + g, g, 0, 1.0f, (float)pw, 1.0f, 0, -1);
    s->lbDmg += d; s->lbJaDmg += d; if (h0 > 0 && s->ehp[ti] <= 0) s->lbKills++;
  }
  // 第 9 块之七（9g）：报告模式记这一节点的噴式强袭（JS runJetAssault 的 rec：伤害 / 击沉 / 第二阶段的损失；state.ja[节点]）
  if (s->rep && slot >= 0 && slot < K_LBND) {
    int dj = s->lbJaDmg - dmg0, kj = s->lbKills - kill0;
    s->rp[RP_LBN + slot * 2] |= (1u << 20) | ((u32)(kj > 15 ? 15 : kj) << 21);
    s->rp[RP_LBN + slot * 2 + 1] = (u32)(dj > 65535 ? 65535 : dj) | ((u32)(lost > 1023 ? 1023 : lost) << 16);
    s->rp[RP_LBX] |= wipe;
  }
}
// runNodeLbas：这一节点有没用过的波时，噴式强袭（还有活着的水面舰时）-> 各波按（中队，波）的顺序（敌方全灭就停；对面只剩潜艇时没有能反潜的格的中队不出；
// 全部格都是 0 架的中队不出）。返回 1 = 陆航把敌舰全部击沉（引擎的 lbasAllSunk）
KFN int k_lb_node(Sim* s, KP FP, KP MP, KP CP, int efr) {
  int nsq = (int)FP[L_LB + LB_NSQ]; u32 pend = 0u;
  for (int q = 0; q < 2 * nsq; q++) if ((int)FP[L_LB + LB_SQ + (q >> 1) * LQ_N + LQ_T0 + (q & 1)] == s->curNode && !((s->lbDone >> q) & 1u)) pend |= 1u << q;
  if (pend == 0u) return 0;
  s->lbDone |= pend;
  // 第 9 块之六（9f）：这一节点的目标槽（各中队的目标按（中队，波）的顺序去重后的序号，编译层的 meta.lbas.fpNodes）与陆航打之前的敌方制空值（JS runNodeLbas 的 nodeRec.efpBefore）
  int slot = -1, nds = 0;
  for (int q = 0; q < 2 * nsq && slot < 0; q++) {
    int t = (int)FP[L_LB + LB_SQ + (q >> 1) * LQ_N + LQ_T0 + (q & 1)]; int seen = 0;
    for (int r = 0; r < q; r++) if ((int)FP[L_LB + LB_SQ + (r >> 1) * LQ_N + LQ_T0 + (r & 1)] == t) seen = 1;
    if (!seen) { if (t == s->curNode) slot = nds; nds++; }
  }
  int efp0 = k_lb_efp(s, MP, CP);
  int sum = 0; for (int i = 0; i < s->ne; i++) if ((s->eex >> i) & 1u) sum += (int)CP[C_SHIPS + i * S_N + S_FAA];
  int FA = k_fleet_aa(MP, efr, sum);
  u32 al = k_alive(s->ehp, s->ne);
  // 第 9 块之七（9g）：报告模式记这一节点陆航开始时敌方的 HP 之和与已沉的舰数（JS runNodeLbas 的 hp0 / kills0：nodeRec.damage / kills = 之后的差）
  int hpN0 = 0, deadN0 = 0;
  if (s->rep) for (int i = 0; i < s->ne; i++) { if (s->ehp[i] > 0) hpN0 += s->ehp[i]; else if ((s->eex >> i) & 1u) deadN0++; }
  if (al != 0u && (al & ~s->esub) != 0u) {
    u32 sqm = 0u; for (int q = 0; q < 6; q++) if ((pend >> q) & 1u) sqm |= 1u << (q >> 1);
    k_lb_jet(s, FP, MP, CP, sqm, efr, FA, slot);
  }
  int prev[6]; int np = 0;
  for (int q = 0; q < 6; q++) if ((pend >> q) & 1u) {
    int sq = q >> 1; u32 a = k_alive(s->ehp, s->ne);
    if (a == 0u) { if (s->rep) s->rp[RP_LBW + q * 3] = 2u; continue; }   // （报告：stopped）
    const int* cnt = ((q & 1) && (int)FP[L_LB + LB_SQ + sq * LQ_N + LQ_FOCUS] && ((s->lbPre >> sq) & 1u)) ? s->lbp + sq * 4 : s->lbc + sq * 4;
    int any = 0; int anyAsw = 0;
    for (int k = 0; k < 4; k++) if (cnt[k] > 0) { any = 1; if ((int)K_LBS(FP, sq * 4 + k)[LS_FL] & LSF_ASW) anyAsw = 1; }
    if ((a & ~s->esub) == 0u && !anyAsw) { if (s->rep) s->rp[RP_LBW + q * 3] = 3u; continue; }   // （报告：pureSub）
    if (!any) { if (s->rep) s->rp[RP_LBW + q * 3] = 4u; continue; }                                // （报告：empty）
    prev[np] = k_lb_wave(s, FP, MP, CP, q, efr, FA, prev, np); np++;
  }
  if (slot >= 0 && slot < K_LBND) { s->lbFpB[slot] = efp0; s->lbFpA[slot] = k_lb_efp(s, MP, CP); s->lbFpOn |= 1u << slot; }   // （nodeRec.efpAfter：各波之后）
  if (s->rep && slot >= 0 && slot < K_LBND) {
    int hpN1 = 0, deadN1 = 0;
    for (int i = 0; i < s->ne; i++) { if (s->ehp[i] > 0) hpN1 += s->ehp[i]; else if ((s->eex >> i) & 1u) deadN1++; }
    int dn = hpN0 - hpN1, kn = deadN1 - deadN0;
    s->rp[RP_LBN + slot * 2] |= (u32)(dn > 65535 ? 65535 : dn) | ((u32)(kn > 15 ? 15 : kn) << 16);
  }
  s->elbs = s->eex & ~k_alive(s->ehp, s->ne);
  return k_alive(s->ehp, s->ne) == 0u;
}
// runRaid（敌方空袭基地，[APPROX]）：进 Boss 时掷一次（整次出击至多一次）。v0 / v1 = 进 Boss 之前经过的节点（路线系数用）
KFN void k_lb_raid(Sim* s, KP FP, KP MP, u32 v0, u32 v1) {
  int nc = (int)MP[M_LBRCN]; float p = FP[L_LB + LB_RP];
  if (s->rep && nc > 0) s->rp[RP_HDR] |= 1u << 10;   // （第 9 块之七：报告——这一场进 Boss 时掷过基地空袭，同 JS 的 state.raid 不是 null）
  if (nc <= 0 || !(p > 0.0f)) return;
  if ((int)FP[L_LB + LB_RRF]) for (int r = 0; r < K_LBRF; r++) {
    KP R = MP + M_LBRF + 5 * r; if (!(R[0] > 0.0f)) continue;
    int hit = 0;
    for (int k = 1; k <= 4; k++) { int nd = (int)R[k]; if (nd >= 0 && (nd < 32 ? ((v0 >> nd) & 1u) : ((v1 >> (nd - 32)) & 1u))) hit = 1; }
    if (hit) p = p * R[0];
  }
  K_EVT(19, 0, 0, 0, 0, (int)(p * 1000000.0f + 0.5f), 0);
  k_use(s, 61u * 16u, 0x7B0000u);
  if (!(k_rnd(s) < p)) return;
  s->lbRaid = 1;
  float r = k_rnd(s) * MP[M_LBRC + (nc - 1) * RC_N + RC_CUMW]; int ci = nc - 1;
  for (int c = 0; c < nc; c++) if (r <= MP[M_LBRC + c * RC_N + RC_CUMW]) { ci = c; break; }
  KP RC = MP + M_LBRC + ci * RC_N; int efp = (int)RC[RC_EFP]; int dfp = (int)FP[L_LB + LB_DFP];
  int st = k_lb_state(dfp, efp);
  K_EVT(19, 1, 0, ci, st, efp, dfp);
  int nsq = (int)FP[L_LB + LB_NSQ]; int nx = (int)FP[L_LB + LB_NX];
  // 防空基地的第一阶段损失
  int defLost = 0;
  for (int b = 0; b < nx; b++) {
    KP X = FP + L_LB + LB_XB + b * LX_N; if ((int)X[LX_KIND] != 1) continue;
    for (int k = 0; k < 4; k++) {
      int fl = (int)X[LX_SL + k * LXS_N + LXS_FL]; int n = s->lbx[b * 4 + k];
      if (n <= 0 || !(fl & LSF_ON)) continue;
      k_use(s, 62u * 16u + (u32)k, 0x7B0000u + (u32)b); int l = k_lb_loss1(s, MP, fl, n, st); s->lbx[b * 4 + k] -= l; defLost += l;
    }
  }
  // 敌机：比例损失（有防空基地的格时）+ 第 j 个攻击机格对第 j 个防空格的对爆击机击坠
  int ns = (int)RC[RC_NS]; int en[K_LBRS]; int nds = (int)FP[L_LB + LB_NDSL];
  for (int j = 0; j < K_LBRS; j++) en[j] = j < ns ? (int)RC[RC_SL + j * RQ_N + RQ_N0] : 0;
  if (nds > 0) {
    int mc = k_lb_mc(st);
    for (int j = 0; j < ns; j++) {
      int n = en[j]; if (n <= 0) continue;
      k_use(s, 63u * 16u + (u32)(j & 15), 0x7B0010u + (u32)(j >> 4));
      int a = k_randint0(s, mc); int b = k_randint0(s, mc); int l = (n * (7 * a + 13 * b)) / 200; n -= l > n ? n : l;
      if (j < nds && st <= 3) {
        int d = (int)FP[L_LB + LB_DSL + j]; KP XS = FP + L_LB + LB_XB + (d >> 2) * LX_N + LX_SL + (d & 3) * LXS_N + LXS_AB + (st == 3 ? 2 : 0);
        if (s->lbx[d] > 0 && XS[1] > 0.0f && n > 0) { int l2 = k_floor_frac((float)n * (XS[0] + k_rnd(s) * (XS[1] - XS[0])), 1, 100); n -= l2 > n ? n : l2; }
      }
      en[j] = n;
    }
  }
  // 基地的损伤：每个还有飞机的攻击机格打一个均匀抽到的基地（没有飞机的基地也算）
  int nb = nsq + nx; int dmg[K_LBSQ + K_LBXB];
  for (int k = 0; k < K_LBSQ + K_LBXB; k++) dmg[k] = 0;
  if (st != 1 && nb > 0) for (int j = 0; j < ns; j++) {
    KP RS = RC + RC_SL + j * RQ_N; int n = en[j];
    if (n <= 0 || !(RS[RQ_S] > 0.0f)) continue;
    int A = (int)MP[(int)RS[RQ_TAB] + n];
    K_EVT(19, 2, 0, j, 0, A, n);
    k_use(s, 63u * 16u + (u32)(j & 15), 0x7B0020u + (u32)(j >> 4));
    int k = k_randint0(s, nb - 1); int ra = k_randint0(s, 47);
    int dd = (int)k_fdiv((i64)10 * A - 336 - 6 * ra, 10); if (dd > 0) dmg[k] += dd;   // （第 9 块之一：floor(攻击力 − (0.7 × 48 + 0.6 × 乱数)) 的整数式）
  }
  int loss = 0;
  for (int k = 0; k < nb; k++) {
    if (dmg[k] > 199) dmg[k] = 199;
    // 地上击破：伤害 50 以上、不是退避的基地，1~4 架从第 1 格往后摊（每格至少留 1 架，侦察机每次至多 1 架）
    int act = k < nsq ? 1 : (int)FP[L_LB + LB_XB + (k - nsq) * LX_N + LX_ACT];
    if (dmg[k] >= 50 && act != 3) {
      k_use(s, 62u * 16u + 8u + (u32)k, 0x7B0040u);
      int L = 1 + k_randint0(s, 3); int* cn = k < nsq ? s->lbc + k * 4 : s->lbx + (k - nsq) * 4;
      for (int i = 0; i < 4 && L > 0; i++) {
        int fl = k < nsq ? (int)K_LBS(FP, k * 4 + i)[LS_FL] : (int)FP[L_LB + LB_XB + (k - nsq) * LX_N + LX_SL + i * LXS_N + LXS_FL];
        if (!(fl & LSF_ON) || cn[i] <= 1) continue;
        int t = L; if (cn[i] - 1 < t) t = cn[i] - 1; if ((fl & LSF_RECON) && t > 1) t = 1;
        cn[i] -= t; L -= t; s->lbGround += t;
      }
    }
    if (dmg[k] > 0) { int v = (int)MP[M_LBRL + dmg[k]]; loss += v > 179 ? 179 : v; }
  }
  k_use(s, 61u * 16u + 1u, 0x7B0000u);
  s->lbRaidFuel = k_rnd(s) < 0.5f; s->lbRaidLoss = loss;
  // 第 9 块之七（9g）：报告——制空状态、基地伤害之和（各基地封顶 199 之后：JS rec.damage）、防空基地的第一阶段损失（rec.defLost）
  if (s->rep) {
    int D = 0; for (int k = 0; k < nb; k++) D += dmg[k];
    s->rp[RP_HDR] |= ((u32)st << 11) | ((u32)(D > 4095 ? 4095 : D) << 14);
    s->rp[RP_LBX] |= (u32)(defLost > 1023 ? 1023 : defLost) << 12;
  }
}

// ================================================================ 第 8 块（下之一）：支援舰队（support.js 的 battleHook / runSupport / runGunSupport / runAirSupport）
// 随机数：JS 是每场出击每支支援舰队两条流（到达 / 攻击：rng.createSupportRng）；内核照前几块的办法在这一战的根上按「阶段 + 舰 / 格」取 keyed 流
// （阶段 64 到达判定，65 / 66 炮击·雷击支援的选目标 + 命中 / 伤害，67~71 航空·对潜支援的我方第一阶段 / 敌方第一阶段 / 第二阶段 / 锁定目标 / 结算；
//  舰键 0x7C0000 + 舰队 × 256（+ 支援舰 × 16），敌方第一阶段 0x7C1000 + 舰队 × 256 + 敌舰）。事件点见文件头的 kind 20~23 与 phase 176~179。
#define K_SUK(FP, k) ((FP) + L_SU + SU_K + (k) * SK_N)
// battleHook 的到达判定：决战支援在 Boss；道中支援在 Boss 以外的昼战点 / 夜战点 / 航空战点（空袭点没有）；夜战点只有炮击 / 雷击支援、
// 航空战点只有航空 / 对潜支援（另一种连判定都不做）。到达率 = 引擎的 arrivalRate
KFN void k_su_arrive(Sim* s, KP FP, int ntype) {
  s->suArr = 0;
  int kd = ntype == 1 ? 1 : ((ntype == 0 || ntype == 3 || ntype == 6) ? 0 : -1);
  if (kd < 0) return;
  KP F = K_SUK(FP, kd); int ty = (int)F[SK_TYPE];
  if (!(int)F[SK_ON] || (ntype == 3 && ty > 2) || (ntype == 6 && ty <= 2)) return;
  float p = F[SK_ARR];
  K_EVT(20, kd, 0, 0, 0, (int)(p * 100.0f + 0.5f), 0);
  if (kd) s->suBAtt = 1; else s->suNAtt++;
  k_use(s, 64u * 16u + (u32)kd, 0x7C0000u);
  if (!(k_rnd(s) < p)) return;
  K_EVT(20, kd + 2, 0, 0, 0, (int)(p * 100.0f + 0.5f), 0);
  if (kd) s->suBArr = 1; else s->suNArr++;
  s->suArr = kd + 1;
}
// pickSupportTarget：单舰队照 pickTarget（旗舰庇护、敌警戒阵的重抽）；敌联合舰队：split < 0 = 在两个舰队的候选里均匀抽（航空支援），
// 否则先掷舰队（主力的概率 split：炮击 / 雷击 0.4、对潜 0.5），那个舰队没有候选就换另一个；主力里照 pickTarget（旗舰庇护），护卫里均匀抽
KFN int k_su_pick(Sim* s, KP MP, KP CP, int efr, u32 cand, float split) {
  if (cand == 0u) return -1;
  KP D0 = CP + C_SHIPS; float fpr = K_FORMV(MP, efr, FM_FLAGPROT);
  if (s->cfOn) {
    if (split < 0.0f) return k_pick(s, cand, D0);
    u32 mC = cand & 63u; u32 eC = cand & ~63u;
    int wm = k_rnd(s) < split; u32 pool = wm ? mC : eC;
    if (pool == 0u) { pool = wm ? eC : mC; wm = !wm; }
    if (!wm) return k_pick(s, pool, D0);
    cand = pool;
  }
  return k_pick_target(s, cand, D0, s->ehp, fpr, -1, 0, s->einst, (!s->cfOn && efr == 6) ? 1 : 0);
}
// runGunSupport：每艘出手的舰先选目标、掷命中（开战时活着的水面舰里选，陆上型也算），全部掷完再按舰的顺序结算（先结算的击沉了目标，后面打它的白打）。
// 命中项 = floor(命中的基本项 × (阵型的命中补正 × 士气))，敌警戒阵再 floor(× 被攻击时的命中倍率)；命中率 = clamp(命中项 − 回避项, 10, 96) + 1，
// 暴击率 = floor(1.0（雷击 1.2）× √(…)) + 1；攻击力查表（PT 小鬼群用 PT 的公式），暴击 floor(× 1.5)。雷击支援的攻击力是 0（只有擦伤）
KFN void k_su_gun(Sim* s, KP FP, KP MP, KP CP, int k, int afr, int efr, int eng5) {
  KP F = K_SUK(FP, k); int torp = (int)F[SK_TYPE] == 2; int ns = (int)F[SK_NS]; u32 kk = 0x7C0000u + (u32)k * 256u;
  u32 start = k_alive(s->ehp, s->ne) & ~s->esub;
  int row = s->cfOn ? 7 : afr; int erow = s->cfOn ? 7 : efr; int ph = torp ? 177 : 176;
  int tg[K_SUSH]; int hr[K_SUSH]; int pw[K_SUSH];
  for (int i = 0; i < ns; i++) {
    KP H = F + SK_SH + i * SH_N; tg[i] = -1; hr[i] = 0; pw[i] = 0;
    if (!(int)H[SH_ATK]) continue;
    k_use(s, 65u * 16u + (u32)i, kk);
    int ti = k_su_pick(s, MP, CP, efr, start, 0.4f); tg[i] = ti;
    if (k) s->suBSh++; else s->suNSh++;   // 第 9 块之六（9f）：攻击次数（support.js 的 ctx.shots++：start 不空，每艘出手的舰都选得到目标）
    KP T = CP + C_SHIPS + ti * S_N;
    int acc = (int)H[SH_ACC + row - 1];
    if (!s->cfOn && efr == 6) acc = (acc * k_r100(T[torp ? S_VG_DEFT : S_VG_DEFS])) / 100;   // （第 9 块之一：整数式）
    int hc = acc - (int)T[S_SU_EVA + (torp ? 7 : 0) + erow - 1]; if (hc < 10) hc = 10; if (hc > 96) hc = 96;
    int hp = hc + 1; int cp = (int)MP[M_SUCRIT + (torp ? 97 : 0) + hc];
    K_EVT(1, ph, 0, i, ti, hp, cp);
    float r = k_rnd(s) * 100.0f;
    hr[i] = r < (float)hp ? (r < (float)cp ? 2 : 1) : 0;
    pw[i] = torp ? 0 : (int)H[(((s->ept >> ti) & 1u) ? SH_PTP : SH_POW) + eng5 * 7 + row - 1];
  }
  for (int i = 0; i < ns; i++) {
    int ti = tg[i]; if (ti < 0 || hr[i] == 0) continue;
    s->suHits++; if (k) s->suBHt++; else s->suNHt++;
    int p = hr[i] == 2 ? (3 * pw[i]) / 2 : pw[i];
    k_use(s, 66u * 16u + (u32)i, kk);
    k_apply_damage(s, 0, ti, CP + C_SHIPS + ti * S_N, p * 100, 100, ph, i, 0, 1.0f, (float)p, 1.0f, 0, -1);
  }
}
// supportStage2Loss：迎击舰在活着的敌舰（两个舰队）里均匀取；两次各 50%：比例击坠 floor(加重对空 × Mod_CF / 400 × 机数)、
// 固定击坠 floor(floor((加重对空 + floor(舰队防空 × 回避补正)) × Mod_CF × 0.75 / 8) × 1/8)（AIR_SUPPORT_FIX；没有对空 CI / 保证击坠）。
// 整数式同陆航的第二阶段（第 9 块之一起双精度版也用整数式：比例击坠取精确值，不复现 JS 双精度少 1 的组合）
KFN int k_su_stage2(Sim* s, KP MP, KP CP, KP L, int n, int ph, int FA) {
  u32 al = k_alive(s->ehp, s->ne); if (al == 0u || n <= 0) return 0;
  KP D0 = CP + C_SHIPS;
  int di = k_pick(s, al, D0); KP T = D0 + di * S_N;
  int aar = (int)L[SL_AAR]; int adj = (int)T[S_ADJAA + (aar & 3)];
  int fl = k_fat(MP, FA, 0, aar >> 2);
  K_EVT(22, ph, 0, 0, di, adj * 1024 + fl, 0);
  int loss = 0;
  if (s->cfOn) {
    // （第 9 块之一：双精度版也用整数式——比例击坠取数学上的精确值，JS 双精度在 232 × 50 等组合上少 1 的不复现）
    int rl = di >= 6; int m100 = (int)MP[M_CF + CF_AAMOD + rl];
    if (k_rnd(s) < 0.5f) loss += (adj * n * m100) / 40000;
    if (k_rnd(s) < 0.5f) loss += (((adj + fl) * m100 * 300) / 320000) / 8;
  } else {
    if (k_rnd(s) < 0.5f) loss += (adj * n) / 400;
    if (k_rnd(s) < 0.5f) loss += (((adj + fl) * 300) / 3200) / 8;
  }
  return loss > n ? n : loss;
}
// runAirSupport（asw = 1：对潜支援哨戒，只打潜艇）：第一阶段（支援舰队的制空值不含熟练度 / 改修；敌方制空值按全部敌舰——已经沉了的也算——
// 的全部飞机格）-> 我方损失 floor(机数 × (U(0, C/3) + C/4) / 10)（类型 57 × 0.6，旋翼机不减）、敌方损失同陆航 -> 第二阶段（攻击机格，× 1/8）
// -> 各格锁定目标（舰攻不选陆上型）-> 按格的顺序结算：命中率 = clamp(基本命中 − 回避项, 10, 96) + 1（回避补正：复纵 1.1 / 轮型 1.6，
// 敌联合舰队 / 对潜 1.0），暴击率 floor(√(…)) + 1；攻击力查表，暴击 floor(× 1.5)；对潜再 × 1.75 × {1.2（40%）/ 1.5（10%）/ 2.0（50%）}（照 JS 的浮点式）
KFN void k_su_air(Sim* s, KP FP, KP MP, KP CP, int k, int asw, int efr) {
  KP F = K_SUK(FP, k); int ns = (int)F[SK_NS]; int* pl = s->spl + k * K_SUSH * K_NSLOT; u32 kk = 0x7C0000u + (u32)k * 256u;
  int f1 = asw ? SLF_S1A : SLF_S1S; int fa = asw ? SLF_ATA : SLF_ATS;
  int fp = 0;
  for (int i = 0; i < ns; i++) for (int j = 0; j < K_NSLOT; j++) {
    KP L = F + SK_SH + i * SH_N + SH_SL + j * SL_N; int n = pl[i * K_NSLOT + j];
    if (n > 0 && ((int)L[SL_FL] & f1)) fp += (int)FP[(int)L[SL_FPT] + n];
  }
  int efp = 0; int sum = 0;
  for (int e = 0; e < s->ne; e++) if ((s->eex >> e) & 1u) {
    KP A = CP + C_SHIPS + e * S_N; int nps = (int)A[S_NPS]; sum += (int)A[S_FAA];
    for (int q = 0; q < nps; q++) { int c = s->epl[e * K_NSLOT + q]; if (c > 0) efp += (int)MP[(int)A[S_PS + q * PS_N + PS_LBFP] + c]; }
  }
  int st = k_lb_state(fp, efp);
  K_EVT(21, asw, 0, st, 0, fp, efp);
  for (int i = 0; i < ns; i++) for (int j = 0; j < K_NSLOT; j++) {
    int fl = (int)F[SK_SH + i * SH_N + SH_SL + j * SL_N + SL_FL]; int n = pl[i * K_NSLOT + j];
    if (n <= 0 || !(fl & f1)) continue;
    k_use(s, 67u * 16u + (u32)j, kk + (u32)i * 16u);
    int l = k_lb_loss1(s, MP, (fl & SLF_JETB) ? LSF_JETB : 0, n, st); pl[i * K_NSLOT + j] = n - l; s->suLost += l; if (s->rep) s->rp[RP_SU + k] += (u32)l;
  }
  int mc = k_lb_mc(st);
  for (int e = 0; e < s->ne; e++) if ((s->eex >> e) & 1u) {
    int nps = (int)CP[C_SHIPS + e * S_N + S_NPS];
    for (int q = 0; q < nps; q++) {
      int c = s->epl[e * K_NSLOT + q]; if (c <= 0) continue;
      k_use(s, 68u * 16u + (u32)q, 0x7C1000u + (u32)k * 256u + (u32)e);
      int a = k_randint0(s, mc); int b = k_randint0(s, mc);
      int r = c - (c * (7 * a + 13 * b)) / 200; s->epl[e * K_NSLOT + q] = r < 0 ? 0 : r;
    }
  }
  // 第二阶段（舰队防空 = 全部敌舰之和 × 阵型补正，这一刻算）
  int FA = k_fleet_aa(MP, efr, sum);
  for (int i = 0; i < ns; i++) for (int j = 0; j < K_NSLOT; j++) {
    KP L = F + SK_SH + i * SH_N + SH_SL + j * SL_N; int n = pl[i * K_NSLOT + j];
    if (n <= 0 || !((int)L[SL_FL] & fa)) continue;
    k_use(s, 69u * 16u + (u32)j, kk + (u32)i * 16u);
    int l = k_su_stage2(s, MP, CP, L, n, i * 8 + j, FA); pl[i * K_NSLOT + j] = n - l; s->suLost += l; if (s->rep) s->rp[RP_SU + k] += (u32)l;
  }
  // 锁定目标，再按格的顺序结算
  int tg[K_SUSH * K_NSLOT];
  u32 al = k_alive(s->ehp, s->ne);
  for (int i = 0; i < ns; i++) for (int j = 0; j < K_NSLOT; j++) {
    KP L = F + SK_SH + i * SH_N + SH_SL + j * SL_N; int fl = (int)L[SL_FL]; int g = i * K_NSLOT + j;
    tg[g] = -1;
    if (pl[g] <= 0 || !(fl & fa)) continue;
    u32 cand = asw ? (al & s->esub) : (al & ~s->esub & ((fl & SLF_TB) ? ~s->einst : 0xFFFFFFFFu));
    k_use(s, 70u * 16u + (u32)j, kk + (u32)i * 16u);
    tg[g] = k_su_pick(s, MP, CP, efr, cand, asw ? 0.5f : -1.0f);
  }
  int base = (int)MP[M_SU + asw]; int ph = asw ? 179 : 178;
  for (int i = 0; i < ns; i++) for (int j = 0; j < K_NSLOT; j++) {
    int g = i * K_NSLOT + j; int ti = tg[g]; if (ti < 0) continue;
    KP L = F + SK_SH + i * SH_N + SH_SL + j * SL_N; int fl = (int)L[SL_FL]; int n = pl[g];
    KP T = CP + C_SHIPS + ti * S_N; int h0 = s->ehp[ti];
    int hc = base - (int)T[S_SU_EVA + 14 + ((s->cfOn || asw) ? 7 : efr) - 1]; if (hc < 10) hc = 10; if (hc > 96) hc = 96;
    int hp = hc + 1; int cp = (int)MP[M_SUCRIT + (asw ? 3 : 2) * 97 + hc];
    if (h0 > 0) { K_EVT(1, ph, 0, i * 8 + j, ti, hp, cp); }
    k_use(s, 71u * 16u + (u32)j, kk + (u32)i * 16u);
    if (k) s->suBSh++; else s->suNSh++;   // 第 9 块之六（9f）：攻击次数（support.js 的 ctx.shots++：锁定到了目标的格，目标已沉也算）
    float r = k_rnd(s) * 100.0f;
    if (r >= (float)hp) continue;
    s->suHits++; if (k) s->suBHt++; else s->suNHt++;
    int cr = r < (float)cp;
    if (asw) {
      int p = (int)FP[(int)L[SL_PTA] + n]; if (cr) p = (3 * p) / 2;
      // 第 9 块之一：攻击力 × 10^6 = p × 175 × {120 / 150 / 200} × 100（原来照 JS 的运算顺序用浮点乘、走浮点的伤害那一支）
      float u = k_rnd(s); i64 P6 = (i64)p * 175 * (u < 0.4f ? 120 : (u < 0.5f ? 150 : 200)) * 100;
      k_apply_damage(s, 0, ti, T, 0, 100, ph, i * 8 + j, 0, 1.0f, 0.0f, 1.0f, 0, P6);
    } else {
      int off = (int)L[SL_PT];
      if ((fl & SLF_TB) && !(k_rnd(s) < 0.5f)) off += (int)L[SL_MAX] + 1;   // 舰攻：先 × 0.8 的一份（Math.random() < 0.5），否则 × 1.5 的一份
      int p = (int)FP[off + n]; if (cr) p = (3 * p) / 2;
      k_apply_damage(s, 0, ti, T, p * 100, 100, ph, i * 8 + j, 0, 1.0f, (float)p, 1.0f, 0, -1);
    }
  }
}
// runSupport：这一战到达的支援舰队做什么——炮击 / 雷击支援：还有活着的水面舰、不是航空战点 -> 炮击支援；航空 / 对潜支援：不是夜战点时，
// 对潜支援而有活着的潜艇 -> 对潜，否则有活着的水面舰 -> 航空支援（打水面舰）。统计这一次给敌方的伤害 / 击沉（决战支援另记敌旗舰）
KFN void k_su_run(Sim* s, KP FP, KP MP, KP CP, int afr, int efr, int eng5, int nightStart, int aerial) {
  int k = s->suArr - 1; KP F = K_SUK(FP, k); int ty = (int)F[SK_TYPE];
  u32 al = k_alive(s->ehp, s->ne); int subs = (al & s->esub) != 0u; int surf = (al & ~s->esub) != 0u;
  int mode = 0;
  if (ty <= 2) { if (surf && !aerial) mode = 1; }
  else if (!nightStart) { if (ty == 4 && subs) mode = 3; else if (surf) mode = 2; }
  K_EVT(23, k, 0, ty, 0, mode, 0);
  if (mode == 0) return;
  int hp0 = 0; for (int e = 0; e < s->ne; e++) if (s->ehp[e] > 0) hp0 += s->ehp[e];
  if (mode == 1) k_su_gun(s, FP, MP, CP, k, afr, efr, eng5); else k_su_air(s, FP, MP, CP, k, mode == 3, efr);
  u32 al2 = k_alive(s->ehp, s->ne); int hp1 = 0; int kills = 0;
  for (int e = 0; e < s->ne; e++) { if (s->ehp[e] > 0) hp1 += s->ehp[e]; if (((al >> e) & 1u) && !((al2 >> e) & 1u)) kills++; }
  if (k) { s->suBDmg += hp0 - hp1; s->suBKill += kills; if ((al & 1u) && !(al2 & 1u)) s->suBFlag = 1; }
  else { s->suNDmg += hp0 - hp1; s->suNKill += kills; if (s->rep && (al & 1u) && !(al2 & 1u)) s->rp[RP_SU] += 1u << 16; }   // （第 9 块之七：报告——道中支援击沉敌旗舰的次数）
}

// simulateBattle + finishBattle。ntype = 节点类型（0 道中 / 1 Boss / 3 夜战点 / 5 空袭点 / 6 航空战点）；
// engDie = 交战形态的环境骰子，detDie = 索敌判定的环境骰子；subCost = 这一战按潜艇点扣油弹（燃料 8%、弹药 0）。
// 昼战的顺序：航空战 -> 先制反潜 -> 开幕雷击 -> 炮击第一轮 -> （有战舰）第二轮 -> 闭幕雷击 -> 夜战。
// 第 7 块：af / ef 是引擎的阵型编号（我方 1~6，敌方 1~6 / 敌联合舰队 11~14）；内核里的阵型行号 afr / efr 见 M_FORM。
// 敌联合舰队（simulateBattleVsCombined；只会出现在普通的昼战点 / Boss）：航空战（两个舰队）-> 先制反潜（只有护卫）-> 开幕雷击（打全部）->
// 对护卫的炮击（射程顺）-> 闭幕雷击（我方先选舰队，敌方只有护卫发射）-> 对主力的炮击（射程顺）-> （我方或敌主力有战舰）对两个舰队的炮击
// （站位顺，先选舰队，敌方只有主力出手）-> 夜战（对手 = 护卫或主力）。没有噴式强袭；进战斗的士气 -3 挪到昼战之后。
// 返回：评价 | 敌旗舰击沉 << 4 | 打了夜战 << 5 | 索敌失败 << 6 | 击沉敌舰数 << 8 | 制空状态（夜战点为 0）<< 16
KFN int k_battle(Sim* s, KP FP, KP MP, KP CP, int af, int ef, float engDie, float detDie, int enterNight, int ntype, int arKind, int subCost) {
  int na = s->na; int ne = (int)CP[C_NSHIPS]; s->ne = ne;
  int nightStart = ntype == 3; int isRaid = ntype == 5;
  int cf = (int)CP[C_CF];
  int afr = af; int efr = ef;
  if (cf) { efr = ef - 4; if (af == 4) afr = 11; }
  for (int i = 0; i < na; i++) {
    int mx = (int)K_SHIP(0, FP, CP, i)[S_MAXHP];
    s->ataiha0[i] = s->ahp[i] > 0 && 4 * s->ahp[i] <= mx;
    s->adealt[i] = 0;
    if (!cf) { int c = s->acond[i] - (nightStart ? 2 : (s->acond[i] < 30 ? 9 : 3)); s->acond[i] = c < 0 ? 0 : c; }
    s->astart[i] = s->ahp[i];
    s->abf[i] = s->afu[i]; s->aba[i] = s->aau[i];
  }
  // （站位 6~11 只有敌联合舰队用：上一场没用过、这一场也不用的话不必清）
  int nslot = (cf || s->eHi) ? K_NE : 6; s->eHi = cf != 0;
  for (int i = 0; i < nslot; i++) {
    int h = 0;
    if (i < ne) { KP E = K_SHIP(1, FP, CP, i); h = (int)E[S_MAXHP]; for (int k = 0; k < K_NSLOT; k++) s->epl[i * K_NSLOT + k] = (int)E[S_PS + k * PS_N + PS_MAX]; }
    s->ehp[i] = h; s->estart[i] = h;
  }
  u32 esub = 0u; u32 einst = 0u; u32 ept = 0u;
  for (int i = 0; i < ne; i++) {
    int efl = (int)K_SHIP(1, FP, CP, i)[S_FLAGS];
    if (efl & SF_SUB) esub |= 1u << i;
    if (efl & SF_INST) einst |= 1u << i;
    if (efl & SF_PT) ept |= 1u << i;
  }
  s->esub = esub; s->einst = einst; s->ept = ept;
  s->eex = (u32)CP[C_EXIST]; s->etm = 0xFFFu; s->esm = 0xFFFu; s->kofs = S_KEY;
  // 这场战斗里双方各种回避项的列（阵型表的 FM_EC_*）
  for (int d = 0; d < 2; d++) {
    KP FR = MP + M_FORM + ((d == 0 ? afr : efr) - 1) * FM_N;
    s->ecol[d * 6] = (int)FR[FM_EC_SHELL]; s->ecol[d * 6 + 1] = (int)FR[FM_EC_TORP]; s->ecol[d * 6 + 2] = (int)FR[FM_EC_NIGHT];
    s->ecol[d * 6 + 3] = (int)FR[FM_EC_NIGHTSL]; s->ecol[d * 6 + 4] = (int)FR[FM_EC_ASW]; s->ecol[d * 6 + 5] = (int)FR[FM_EC_PT];
  }
  s->cfOn = cf != 0; s->cfPick = 0; s->cfFs = 0; s->cfShell = 0; s->cfTorp = 0; s->cfAir = 0; s->cfNasw = 0; s->cfRate = -1.0f;
  int allpt = (int)CP[C_ALLPT]; s->eallpt = allpt & 1; s->shNo = 0; s->afId = af; s->phOff = 0; s->cfSeq = 0;
  // 交战形态；T 字不利时存活舰里有彩云（在机）就改成反航战的倍率
  // （第 6 块下：特殊攻击的倍率看交战形态的种类：s->engId = 0 同航 / 1 反航 / 2 T 有利 / 3 T 不利；彩云把 T 不利变成反航）
  float engMod = 1.0f; s->engId = 0;
  for (int k = 0; k < 4; k++) if (engDie < MP[M_ENG + 2 * k]) {
    engMod = MP[M_ENG + 2 * k + 1]; s->engId = k;
    if (k == 3) for (int i = 0; i < na; i++) if (s->ahp[i] > 0 && ((int)K_SHIP(0, FP, CP, i)[S_FLAGS] & SF_SAIUN)) { engMod = MP[M_ENG + 2 * 1 + 1]; s->engId = 1; }
    break;
  }
  s->btPlan = -1; s->subDayUsed = 0; s->subNightUsed = 0; s->subConsumed = 0; s->isBoss = ntype == 1;
  int didNight = 0; int airState = 1; int detectFail = 0; int goNight = nightStart;
  s->elbs = 0u;
  if (!nightStart) {
    // 第 8 块（上）：基地航空队（引擎的 preAirHook：进战斗的士气扣减、开战时的 HP 之后，航空战之前；夜战点没有）。陆航把敌舰全部击沉时（lbasAllSunk）
    // 这一战的其余部分都没有：我方有飞机起飞 = 制空确保，否则均势；不掷索敌；没有夜战。敌联合舰队的士气扣减照样在后面扣
    int lbAll = (int)FP[L_LB + LB_ON] ? k_lb_node(s, FP, MP, CP, efr) : 0;
    int aHas = 0; int aLaunch = 0;
    k_airpower(s, FP, MP, CP, 0, &aHas, &aLaunch);
    if (lbAll) {
      airState = aLaunch ? 1 : 3;
      if (cf) for (int i = 0; i < na; i++) { int c = s->acond[i] - (s->acond[i] < 30 ? 9 : 3); s->acond[i] = c < 0 ? 0 : c; }
    } else {
    // 索敌判定：有飞机可以起飞的舰队才掷；失败 = 这一战的航空战里我方飞机留在舰上（之后的炮击照常）
    if (aLaunch && detDie < FP[L_DETECT + (int)k_alive(s->ahp, na)]) detectFail = 1;
    // 航空战。敌联合舰队：制空 / 击坠 / 触接按两个舰队的全部飞机，敌方的对空射击乘 Mod_CF，我方的空袭在 12 艘里均匀选（主力旗舰的替身从全部候选里找）；
    // 没有噴式强袭
    if (cf) { K_EVT(15, s->cfSeq++, 0, 0, 0, 1, 0); s->cfPick = 1; s->cfAir = 1; }
    else if (!isRaid) k_jet_assault(s, FP, MP, CP, efr);
    airState = k_air(s, FP, MP, CP, afr, efr, isRaid, 1, detectFail);
    s->cfAir = 0;
    // 第 8 块（下之一）：支援舰队（引擎的 supportHook：昼战点 / Boss / 敌联合舰队 = 航空战之后、先制反潜之前；航空战点 = 两轮航空战之间；空袭点没有）
    if (s->suArr && !isRaid) k_su_run(s, FP, MP, CP, afr, efr, s->engId, 0, ntype == 6);
    if (ntype == 6) {
      if (k_alive(s->ehp, ne) != 0u && k_alive(s->ahp, na) != 0u) airState = k_air(s, FP, MP, CP, afr, efr, 0, 2, detectFail);
    } else if (!isRaid) {
      // 昼战的各阶段。单舰队：先制反潜 → 开幕雷击 → 炮击（射程顺）→ 炮击（站位顺；有战舰才有）→ 闭幕雷击。
      // 敌联合舰队：先制反潜（只有护卫舰队参加：我方只打护卫里的潜艇，护卫旗舰白天不算旗舰）→ 开幕雷击（我方打全部 12 艘，替身只在主力里找；
      // 敌方能打的都打）→ 对护卫的炮击（射程顺；护卫已经全灭就不打）→ 闭幕雷击（我方先选舰队：主力 35%；敌方只有护卫发射）→ 对主力的炮击（射程顺）
      // → 对两个舰队的炮击（站位顺；我方先选舰队：主力 61%；敌方只有主力出手；我方或敌主力舰队里有战舰才有）。
      // 单舰队照原来的写法各调一次（参数是常数，编译器能把各阶段特化）；联合舰队的六个阶段写成一个循环，让各阶段的大函数在这里各只多一个调用点
      // （它们都是内联的：多一个调用点 = 多一份代码——第一版把联合舰队的每个阶段各写一次调用，核显上整体慢了四分之一）
      int hasBB = (int)FP[L_HASBB] || (int)CP[C_HASBB];
      if (!cf) {
        k_oasw(s, FP, MP, CP, afr, efr, engMod);
        k_torp_phase(s, FP, MP, CP, afr, efr, engMod, 1);
        k_shell_round(s, FP, MP, CP, afr, efr, engMod, 1, airState);
        if (hasBB) k_shell_round(s, FP, MP, CP, afr, efr, engMod, 0, airState);
        k_torp_phase(s, FP, MP, CP, afr, efr, engMod, 0);
      } else for (int st = 0; st < 6; st++) {
        // kind：1 先制反潜，2 开幕雷击，3 闭幕雷击，4 炮击（射程顺），5 炮击（站位顺）
        int kind = st == 0 ? 1 : (st == 1 ? 2 : (st == 2 ? 4 : (st == 3 ? 3 : (st == 4 ? 4 : (hasBB ? 5 : 0)))));
        if (kind == 0) continue;
        K_EVT(15, s->cfSeq++, 0, 0, 0, st + 2, 0);
        // 这一阶段的上下文（引擎的 CFX）：能被选中的敌舰 / 会出手的敌舰、选不选舰队、替身从哪里找、联合舰队补正
        if (st == 0) { s->etm = 0xFC0u; s->esm = 0xFC0u; }
        else if (st == 1) { s->etm = 0xFFFu; s->esm = 0xFFFu; s->cfTorp = 1; s->cfFs = 1; }
        else if (st == 2) { s->cfTorp = 0; s->cfShell = 1; s->etm = 0xFC0u; s->esm = 0xFC0u; s->eallpt = (allpt >> 2) & 1; s->phOff = 16; }
        else if (st == 3) { s->cfShell = 0; s->cfTorp = 1; s->etm = 0xFFFu; s->cfRate = MP[M_CF + CF_SELTORP]; s->phOff = 0; }
        else if (st == 4) { s->cfTorp = 0; s->cfShell = 1; s->cfRate = -1.0f; s->etm = 0x3Fu; s->esm = 0x3Fu; s->eallpt = (allpt >> 1) & 1; s->phOff = 32; }
        else { s->etm = 0xFFFu; s->cfRate = MP[M_CF + CF_SELSHELL]; s->eallpt = allpt & 1; s->phOff = 48; }
        if (kind == 1) k_oasw(s, FP, MP, CP, afr, efr, engMod);
        else if (kind <= 3) k_torp_phase(s, FP, MP, CP, afr, efr, engMod, kind == 2);
        else k_shell_round(s, FP, MP, CP, afr, efr, engMod, kind == 4, airState);
      }
      if (cf) {
        s->cfShell = 0; s->cfTorp = 0; s->cfPick = 0; s->cfFs = 0; s->cfRate = -1.0f; s->etm = 0xFFFu; s->esm = 0xFFFu; s->phOff = 0; s->eallpt = allpt & 1;
        // 进战斗的士气扣减在昼战之后（对联合舰队的规则）
        for (int i = 0; i < na; i++) { int c = s->acond[i] - (s->acond[i] < 30 ? 9 : 3); s->acond[i] = c < 0 ? 0 : c; }
      }
    }
    }   // （lbAll 的 else）
    if (!isRaid && enterNight && k_alive(s->ehp, ne) != 0u) {
      for (int i = 0; i < na; i++) if (k_ally_night_can(s, FP, FP + L_SHIPS + i * S_N, i)) goNight = 1;   // （第 6 块：空母按当时的在机数 / 损伤现算）
    }
  }
  if (goNight) {
    // 夜战（夜战点 / 昼战之后）。
    // 敌联合舰队：对手是护卫还是主力（chooseCFNightOpponent）——主力全灭 -> 护卫；否则护卫的得分 =（护卫旗舰活着 1）+ 每艘（小破以下 1 / 中破 0.7 / 其余 0），
    // 得分 >= 3 -> 护卫，否则主力。另一个舰队退场。夜战里的反潜是完整的伤害，交战形态 1.0。
    // 对手是护卫时：护卫舰队搬到站位 0~5（护卫旗舰 = 旗舰），参数指针往后挪 6 艘，随机数流的舰键换成第二份
    didNight = 1;
    KP CPn = CP; int opp = 0; int ctx0 = s->ctx;
    // 第 8 块（下之一）：夜战点的支援（只有炮击 / 雷击支援；交战形态 1.0），在夜战之前
    if (nightStart && s->suArr) k_su_run(s, FP, MP, CP, afr, efr, 4, 1, 0);
    if (!nightStart) for (int i = 0; i < na; i++) { int c = s->acond[i] - 2; s->acond[i] = c < 0 ? 0 : c; }
    if (cf) {
      int sc = 999;
      if ((k_alive(s->ehp, ne) & 63u) == 0u) opp = 1;
      else {
        sc = s->ehp[6] > 0 ? (int)MP[M_CF + CF_NS + 3] : 0;
        for (int i = 6; i < ne; i++) if ((s->eex >> i) & 1u) { int d = k_dstate(s->ehp[i], (int)K_SHIP(1, FP, CP, i)[S_MAXHP]); sc += d <= 1 ? (int)MP[M_CF + CF_NS + 1] : (d == 2 ? (int)MP[M_CF + CF_NS + 2] : 0); }
        opp = sc >= (int)MP[M_CF + CF_NS];
      }
      K_EVT(14, 3, 0, 0, 0, opp, sc);
      K_EVT(15, s->cfSeq++, 0, 0, 0, 8 + opp, 0);
      s->cfNasw = 1;
      if (opp) {
        k_eswap(s); s->ne = ne - 6; s->esub = esub >> 6; s->einst = einst >> 6; s->ept = ept >> 6; s->kofs = S_KEY2; s->eallpt = (allpt >> 2) & 1; s->ctx = ctx0 + 268435456;
        CPn = CP + 6 * S_N; s->cfNE++;
      } else { s->ne = cf; s->eallpt = (allpt >> 1) & 1; s->cfNM++; }
    }
    if (nightStart) k_night(s, FP, MP, CPn, afr, efr, 1, 1, engMod); else k_night(s, FP, MP, CPn, afr, efr, airState, 0, 1.0f);
    if (cf) {
      if (opp) { k_eswap(s); s->esub = esub; s->einst = einst; s->ept = ept; s->kofs = S_KEY; s->ctx = ctx0; }
      s->ne = ne; s->cfNasw = 0;
    }
  }
  for (int i = 0; i < na; i++) {
    KP A = K_SHIP(0, FP, CP, i);
    // （第 9 块之一：燃料只按整数单位记——回避的燃料惩罚由单位数精确算出（k_hcap），不再另外浮点累计百分比；S_FUEL_DAY / S_FUEL_NS / S_FUEL_SUB / S_AR 的百分点不再读）
    int fuU; int amU;
    if (nightStart) { fuU = (int)A[S_FUEL_NS_U]; amU = (int)A[S_AMMO_NS_U]; }
    else if (isRaid) { fuU = (int)A[S_AR + arKind * 3 + 1]; amU = (int)A[S_AR + arKind * 3 + 2]; }
    else if (subCost) { fuU = (int)A[S_FUEL_SUB_U]; amU = 0; }      // 潜艇点：打了夜战也不扣弹药
    else { fuU = (int)A[S_FUEL_U]; amU = (int)(didNight ? A[S_AMMO_NIGHT_U] : A[S_AMMO_U]); }
    int fu = s->afu[i] - fuU; s->afu[i] = fu < 0 ? 0 : fu;
    // 第 6 块（下）：特殊攻击的参加舰多扣弹药（touchAmmoExtraPct：按百分点，不是整数单位），按这一战实际的消耗档取
    int ex = 0;
    if (s->btPlan >= 0) {
      KP P = FP + L_SP + SP_PLANS + s->btPlan * TP_N;
      if (((int)P[TP_PART] >> i) & 1) ex = (int)P[TP_EXTRA + (nightStart ? 2 : (subCost ? (didNight ? 4 : 3) : (didNight ? 1 : 0)))];
    }
    int au = s->aau[i] - amU * 100 - ex * (int)A[S_AMAX]; s->aau[i] = au < 0 ? 0 : au;   // （第 9 块之一：双精度版另外照 JS 累计的浮点弹药百分比 aapct 去掉了）
    // 本场沉没的舰：返还它开战时带着的油弹（引擎 Wave 62 的规则）
    if (s->astart[i] > 0 && s->ahp[i] <= 0) { s->arf[i] = s->abf[i]; s->ara[i] = s->aba[i] / 100; }   // （弹药是百分之一单位：返还 floor(单位数)）
  }
  int rank = k_rank(s, (int)K_SHIP(0, FP, CP, 0)[S_MAXHP], isRaid);
  int rankMorale = rank <= 1 ? 4 : (rank == 2 ? 3 : (rank == 3 ? 2 : (rank == 4 ? 1 : 0)));
  int flagBonus = rank <= 4 ? 3 : 0;
  int mvp = -1;
  if (rank != 6) { int best = -1; for (int i = 0; i < na; i++) if (s->adealt[i] > best) { best = s->adealt[i]; mvp = i; } }
  for (int i = 0; i < na; i++) {
    int c = s->acond[i] + rankMorale + (i == 0 ? flagBonus : 0) + (i == mvp ? 10 : 0);
    s->acond[i] = c < 0 ? 0 : (c > 100 ? 100 : c);
  }
  int eSunk = 0;
  for (int i = 0; i < ne; i++) if (((s->eex >> i) & 1u) && s->ehp[i] <= 0) {
    eSunk++;
    int kc = (int)K_SHIP(1, FP, CP, i)[S_KCLS];
    if (kc > 0) { if (ntype == 1) s->kB[kc - 1]++; else s->kR[kc - 1]++; }
    if ((int)K_SHIP(1, FP, CP, i)[S_KTGT]) { if (ntype == 1) s->ktB++; else s->ktR++; }   // （第 9 块之四：击沉目标）
  }
  return rank | ((s->ehp[0] <= 0) << 4) | (didNight << 5) | (detectFail << 6) | (eSunk << 8) | ((nightStart ? 0 : airState) << 16);
}

// simulateOneSortie。FP = 本配装的参数块，MP = 地图参数块；结果写进 o[0..K_OUT-1]
// 第 9 块之七（9g）：rp = 这一场的报告记录（K_REP 个字；0 = 不要报告）。报告只记录、不取随机数、不改状态：rp 给不给，o 逐位相同
KFN void k_sim_rep(KP FP, KP MP, u32 seed, u32 trial, u32* o, KO rp) {
  Sim s;
  s.rp = rp; s.rep = rp != 0;
  if (s.rep) for (int k = 0; k < K_REP; k++) rp[k] = 0u;
  int nvis = 0, urUsed = 0;
  int na = (int)FP[L_NSHIPS]; s.na = na; s.ne = 0; s.ctx = 0; s.dcUsed = 0;
  s.airSunk = 0; s.airDmgA = 0; s.airDmgE = 0; s.aaciA = 0; s.aaciE = 0;
  s.asub = 0u; s.esub = 0u; s.einst = 0u; s.ept = 0u; s.aswDmg = 0; s.otDmg = 0; s.openTaken = 0;
  s.jetSteel = 0; s.jetDmg = 0; s.ncvDmg = 0;
  s.touchUsed = 0; s.kongouUses = 0; s.subSup = (int)FP[L_SP + SP_SUP]; s.btPlan = -1; s.subDayUsed = 0; s.subNightUsed = 0; s.subConsumed = 0;
  s.engId = 0; s.curNode = 0; s.isBoss = 0; s.spKind = 0; s.spNode = 0; s.spBoss = 0; s.kgUses = 0; s.kgBoss = 0; s.subBattles = 0; s.spDmg = 0; s.iseCnt = 0; s.nzCnt = 0;
  s.eex = 0u; s.etm = 0xFFFu; s.esm = 0xFFFu; s.kofs = S_KEY; s.eHi = 0; s.cfOn = 0; s.cfPick = 0; s.cfFs = 0; s.cfShell = 0; s.cfTorp = 0; s.cfAir = 0; s.cfNasw = 0; s.eallpt = 0;
  for (int i = 0; i < 12; i++) s.ecol[i] = 0;
  s.shNo = 0; s.afId = 1; s.phOff = 0; s.cfSeq = 0; s.cfNM = 0; s.cfNE = 0; s.cfRate = -1.0f;
  for (int i = 0; i < 6; i++) s.ahist[i] = 1.0f;
  for (int k = 0; k < 3; k++) { s.kR[k] = 0; s.kB[k] = 0; }
  s.ktR = 0; s.ktB = 0;
  for (int i = 0; i < na; i++) if ((int)FP[L_SHIPS + i * S_N + S_FLAGS] & SF_SUB) s.asub |= 1u << i;
  int tpNode = (int)MP[M_TPNODE]; int tpLanded = 0; u32 tpMask = 0u;
  for (int i = 0; i < 6; i++) {
    s.ahp[i] = i < na ? (int)FP[L_SHIPS + i * S_N + S_MAXHP] : 0;
    s.acond[i] = (int)FP[L_COND + i]; s.adealt[i] = 0;
    s.afu[i] = i < na ? (int)FP[L_SHIPS + i * S_N + S_FMAX] : 0; s.aau[i] = i < na ? (int)FP[L_SHIPS + i * S_N + S_AMAX] * 100 : 0;
    s.abf[i] = 0; s.aba[i] = 0; s.arf[i] = 0; s.ara[i] = 0; s.auf[i] = 0; s.aua[i] = 0; s.adc[i] = 0; s.ataiha0[i] = 0; s.astart[i] = 0;
    for (int k = 0; k < K_NSLOT; k++) s.apl[i * K_NSLOT + k] = i < na ? (int)FP[L_SHIPS + i * S_N + S_PS + k * PS_N + PS_MAX] : 0;
  }
  for (int i = 0; i < K_NE; i++) { s.ehp[i] = 0; s.estart[i] = 0; for (int k = 0; k < K_NSLOT; k++) s.epl[i * K_NSLOT + k] = 0; }
  // 第 8 块（上）：基地航空队的出击状态（createSortieState）
  int lbOn = (int)FP[L_LB + LB_ON];
  s.lbDone = 0u; s.lbPre = 0u; s.elbs = 0u; s.lbSteel = 0; s.lbDmg = 0; s.lbKills = 0; s.lbWaves = 0; s.lbJaDmg = 0; s.lbCt = 0; s.lbRaid = 0; s.lbRaidLoss = 0; s.lbRaidFuel = 0; s.lbGround = 0;
  for (int g = 0; g < K_LBSL; g++) { s.lbc[g] = lbOn ? (int)FP[L_LB + LB_SL + g * LS_N + LS_N0] : 0; s.lbp[g] = 0; }
  for (int g = 0; g < K_LBXB * 4; g++) s.lbx[g] = lbOn ? (int)FP[L_LB + LB_XB + (g >> 2) * LX_N + LX_SL + (g & 3) * LXS_N + LXS_N0] : 0;
  // 第 8 块（下之一）：支援舰队的出击状态（createSortieState：两支舰队的机数，途中不补）
  int suOn = (int)FP[L_SU + SU_ON];
  s.suArr = 0; s.suNAtt = 0; s.suNArr = 0; s.suNDmg = 0; s.suNKill = 0; s.suBAtt = 0; s.suBArr = 0; s.suBDmg = 0; s.suBKill = 0; s.suBFlag = 0; s.suLost = 0; s.suHits = 0;
  s.suNSh = 0; s.suNHt = 0; s.suBSh = 0; s.suBHt = 0; s.lbFpOn = 0u;   // 第 9 块之六（9f）
  for (int j = 0; j < K_LBND; j++) { s.lbFpB[j] = 0; s.lbFpA[j] = 0; }
  for (int g = 0; g < 2 * K_SUSH * K_NSLOT; g++) s.spl[g] = suOn ? (int)FP[L_SU + SU_K + (g / (K_SUSH * K_NSLOT)) * SK_N + SK_SH + ((g / K_NSLOT) % K_SUSH) * SH_N + SH_SL + (g % K_NSLOT) * SL_N + SL_MAX] : 0;
  int cur = -1; int rs = 0; int reached = 0, retreated = 0, deadEnd = 0, battles = 0, bossRes = 0, firstRank = 7; int flagDcPending = 0; int detFails = 0;
  u32 vis0 = 0u, vis1 = 0u; u32 nr[4]; nr[0] = 0u; nr[1] = 0u; nr[2] = 0u; nr[3] = 0u;
  // 第 8 块（下之二）：演习（pvp.js runPvp 的一场 simulateBattle(ally, enemy, { practice: true, normalCost: true, enterNight, … })）。编译层把它编成「一个节点的图」：
  // 分歧表只有「出击点 -> 节点 0（Boss）」，节点 0 的唯一敌编成是对手（玩家舰，SF_PSHIP）；我方：满补给、应急修理不发动（S_DC_N = 0）、没有舰娘特殊攻击（SP_ON = 0）、
  // 不掷索敌（L_DETECT 全 0）、没有洋上补给（M_OPT_UR = 0）、没有陆航 / 支援。这里只另外处理：开战时的 HP、对手的阵型与进不进夜战（L_PVP；不看纯潜艇编成），
  // 以及「新增的大破 / 击沉」（k_battle 仍只有一个调用点）
  int pvp = (int)MP[M_PVP]; u32 pvNew = 0u;
  if (pvp) for (int i = 0; i < na; i++) s.ahp[i] = (int)FP[L_PVP + PV_HP0 + i];
  // 第 9 块之四（9d）：非满状态出发（sortie.js 的 fullHpStart = false：每艘舰按 shipDefs 的 hp / fuelPct / ammoPct 出发）。编译层保证 1 <= HP <= 最大 HP、油弹是整数单位
  int stOn = (int)FP[L_ST + ST_ON];
  if (stOn) for (int i = 0; i < na; i++) { s.ahp[i] = (int)FP[L_ST + ST_HP + i]; s.afu[i] = (int)FP[L_ST + ST_FU + i]; s.aau[i] = (int)FP[L_ST + ST_AM + i] * 100; }
  for (u32 step = 0u; step < 14u; step++) {
    // 分歧：按预先探明的状态表走。第 9 块之二：不撤退的配装有舰沉没之后按幸存舰换表（JS sortie.js 的 routeFleet；存活位图 = 这一步开始时还浮着的舰，
    // 旗舰总在）。没有舰沉没时 / 带撤退的配装走 L_ROUTE，随机数的用法不变
    KP R = FP + L_ROUTE + rs * RS_N;
    int rmix = (int)FP[L_RMIX];
    if (rmix > 0) { u32 am = k_alive(s.ahp, na); if (am & 1u) { int pt = (int)FP[rmix + (int)(am >> 1)]; if (pt >= 0) R = FP + (int)FP[pt + rs]; } }
    float u = k_env(seed, trial, step, 0u);
    int next = -1;
    for (int k = 0; k < K_MAXEXIT; k++) if (R[2 + 2 * k] >= 0.0f && u < R[1 + 2 * k]) { next = (int)R[2 + 2 * k]; break; }
    if (next < 0) { deadEnd = 1; break; }
    rs = next; cur = (int)FP[L_ROUTE + rs * RS_N];
    // 第 9 块之一：这是第几次进这个节点（JS sortie.js 的 nodeVisitCount：nv = 1, 2, …），战斗骰子的根按 nv 取。nv 封顶 K_NVCAP（= 2）：
    // 编译层在分歧状态表上枚举全部路径，有战斗点在一场出击里进超过 K_NVCAP 次的路线直接拒绝（引擎自带的 43 张图 + 测试图都是至多 1 次，见 README）
    int nv = 1 + (cur < 32 ? (int)((vis0 >> cur) & 1u) : (int)((vis1 >> (cur - 32)) & 1u));
    if (cur < 32) vis0 |= 1u << cur; else vis1 |= 1u << (cur - 32);
    KP N = MP + M_NODES + cur * ND_N; int ntype = (int)N[ND_TYPE];
    // 第 9 块之七（9g）：报告——走过的节点（按顺序、含再访：JS 的 visited）；陆航的波瞄准的是不战斗的点 / 夜战点时白白用掉（JS markWasted：结果 5）
    if (s.rep) {
      s.rp[RP_PATH + nvis / 5] |= (u32)cur << (6 * (nvis % 5)); nvis++;
      if (lbOn && (ntype == 2 || ntype == 3 || ntype == 4)) for (int q = 0; q < 2 * (int)FP[L_LB + LB_NSQ]; q++)
        if ((int)FP[L_LB + LB_SQ + (q >> 1) * LQ_N + LQ_T0 + (q & 1)] == cur && (s.rp[RP_LBW + q * 3] & 7u) == 0u) s.rp[RP_LBW + q * 3] = 5u;
    }
    // 运输血条：到达揚陆点（没指定就是 Boss / 终点）时记下还在队里、没有大破的舰；之后受的伤不影响运输量
    if (tpNode >= -1 && !tpLanded && (tpNode >= 0 ? cur == tpNode : (ntype == 1 || (int)N[ND_GOAL]))) {
      tpLanded = 1;
      for (int i = 0; i < na; i++) if (s.ahp[i] > 0 && 4 * s.ahp[i] > (int)FP[L_SHIPS + i * S_N + S_MAXHP]) tpMask |= 1u << i;
    }
    if (ntype == 4) {
      // 涡潮（applyWhirlpoolToFleet）：按带电探的存活舰数减轻；有强弱之分时先掷一次
      int radars = 0; for (int i = 0; i < na; i++) if (s.ahp[i] > 0 && ((int)FP[L_SHIPS + i * S_N + S_FLAGS] & SF_RADAR)) radars++;
      if (radars > 6) radars = 6;
      int strong = N[ND_WP_STRONG] > 0.0f && k_env(seed, trial, step, 4u) < N[ND_WP_STRONG];
      KP WT = MP + (int)N[ND_WP_TAB] + (strong * 7 + radars) * K_UMAX;
      for (int i = 0; i < na; i++) {
        if ((int)N[ND_WP_AMMO]) {
          // 弹药涡潮：引擎先把现有量取整成整数单位 round(上限 × 百分比 / 100)，再扣。没有发动过特殊攻击时现有量本来就是整数单位；
          // 多扣过弹药之后可能带小数：按精确值四舍五入（半个单位进位）——JS 在正好半个单位时的结果取决于它的浮点累计落在哪一侧
          // （例：上限 225，89.5 个单位在 JS 里可能是 89.49999999999999）。第 9 块之一起双精度版也走这个整数式（原来另照 JS 累计 aapct）
          int cu = (s.aau[i] + 50) / 100;
          cu -= (int)WT[cu]; s.aau[i] = cu * 100;
        }
        else s.afu[i] -= (int)WT[s.afu[i]];   // （燃料只记整数单位：燃料百分比 = 100 × 单位数 / 上限，回避惩罚现算——原来查编译层的百分比表 L_FPCT）
      }
      if ((int)N[ND_DEADEND]) { deadEnd = 1; break; }
      continue;
    }
    if (ntype == 2) {
      if ((int)N[ND_GOAL]) { reached = 1; bossRes = 1; break; }   // 不战斗的终点：算到达、评价记 S，旗舰击沉为否
      if ((int)N[ND_DEADEND]) { deadEnd = 1; break; }
      continue;
    }
    battles++;
    // 敌编成（按权重）与敌阵型
    int nc = (int)N[ND_NCOMPS]; KP CP = MP + (int)N[ND_COMPOFF]; int ci = 0;
    if (nc > 1) {
      float r = k_env(seed, trial, step, 1u) * N[ND_WTOTAL];
      ci = nc - 1;
      for (int k = 0; k < nc; k++) if (r <= MP[(int)N[ND_COMPOFF] + k * C_N + C_CUMW]) { ci = k; break; }
      CP = MP + (int)N[ND_COMPOFF] + ci * C_N;
    }
    int nf = (int)CP[C_NFORMS]; float uf = k_env(seed, trial, step, 2u);
    int ef = (int)CP[C_FORMS + 2 * (nf - 1)];
    for (int k = 0; k < nf; k++) if (uf < CP[C_FORMS + 2 * k + 1]) { ef = (int)CP[C_FORMS + 2 * k]; break; }
    if (pvp) ef = (int)FP[L_PVP + PV_EF];   // （演习：对手的阵型按配装给——自动选择看我方的编成）
    // 我方阵型：按还在舰队里的舰数做合法性修正（不撤退 / 带伤进击时有舰沉没，舰数会变少）
    int want = (int)FP[L_FORM + cur]; int afloat = 0;
    for (int i = 0; i < na; i++) if (s.ahp[i] > 0) afloat++;
    int af = afloat <= 3 ? 1 : ((want == 3 && afloat < 5) ? 1 : want);
    s.ctx = ((cur * 64 + ci) * 16 + ef) * 8 + af; s.curNode = cur;
    for (int i = 0; i < na; i++) s.ahist[i] = FP[L_HIST + cur * 6 + i];   // 史实补正按节点给
    int isBoss = ntype == 1;
    // 抽到纯潜艇编成：Boss 战 / 用户指定夜战的道中点不进夜战（单舰队夜战打潜艇只有擦伤）；节点自带的夜战照进。
    // 油弹：纯潜艇编成按潜艇点扣（Boss、标了 normalCost 的点除外），6-3 的 B 不管抽到什么都按潜艇点扣
    int pureSub = (int)CP[C_PURESUB]; int nn = ntype == 5 ? 0 : (int)N[ND_NIGHT]; int ck = (int)N[ND_COSTK];
    int enterNight = isBoss ? ((int)FP[L_NIGHT_BOSS] && !pureSub) : (nn == 1 || (nn == 2 && !pureSub));
    int subCost = ck == 2 || (ck == 0 && pureSub);
    if (pvp) enterNight = (int)FP[L_PVP + PV_NIGHT];   // （演习：照 night 选项，不看对手是不是纯潜艇）
    // 洋上补给：Boss 战前，存活舰带的补给数（最多算 3 个）决定比例；全员油弹都满时不用
    if (isBoss && (int)MP[M_OPT_UR]) {
      int n = 0, need = 0;
      for (int i = 0; i < na; i++) if (s.ahp[i] > 0) { KP A = FP + L_SHIPS + i * S_N; n += (int)A[S_UR_N]; if (s.afu[i] < (int)A[S_FMAX] || s.aau[i] < (int)A[S_AMAX] * 100) need = 1; }
      if (n > 3) n = 3;
      if (n > 0 && need) urUsed += n;   // （第 9 块之七：报告——JS applyUnderwayReplenishment 返回的 n）
      if (n > 0 && need) for (int i = 0; i < na; i++) if (s.ahp[i] > 0) {
        KP A = FP + L_SHIPS + i * S_N;
        int af2 = (int)A[S_UR_F + n - 1]; int room = (int)A[S_FMAX] - s.afu[i]; if (af2 > room) af2 = room;
        if (af2 > 0) { s.afu[i] += af2; s.auf[i] += af2; }
        // （弹药：先取整成整数单位再补，同涡潮；补不进去时现有量不动）
        int amax = (int)A[S_AMAX];
        int cu = (s.aau[i] + 50) / 100;
        int aa2 = (int)A[S_UR_A + n - 1]; room = amax - cu; if (aa2 > room) aa2 = room;
        if (aa2 > 0) { s.aau[i] = (cu + aa2) * 100; s.aua[i] += aa2; }
      }
    }
    // 大破的旗舰带着应急修理进击：在这一战开始时发动
    if (flagDcPending) { flagDcPending = 0; k_damecon(&s, 0, FP + L_SHIPS, 1); }
    s.root = k_fmix((seed ^ 0x1b873593u) * 0x9e3779b1u + (trial + 1u) * 0x85ebca77u + (((u32)cur + 1u) ^ ((u32)nv * 0x632be5abu)) * 0xc2b2ae3du);
    // 第 8 块（上）：敌方空袭基地（进 Boss 时；在 Boss 的陆航之前：地上击破会让 Boss 的波少几架）
    if (isBoss && lbOn) k_lb_raid(&s, FP, MP, cur < 32 ? vis0 & ~(1u << cur) : vis0, cur >= 32 ? vis1 & ~(1u << (cur - 32)) : vis1);
    // 第 8 块（下之一）：支援舰队的到达判定（battleHook；攻击在 k_battle 里）
    int suA0 = s.suNAtt + s.suBAtt, suR0 = s.suNArr + s.suBArr, suD0 = s.suNDmg + s.suBDmg, suK0 = s.suNKill + s.suBKill;   // （第 9 块之七：报告用）
    if (suOn) k_su_arrive(&s, FP, ntype); else s.suArr = 0;
    int res = k_battle(&s, FP, MP, CP, af, ef, k_env(seed, trial, step, 3u), k_env(seed, trial, step, 5u), enterNight, ntype, ntype == 5 ? (int)N[ND_ARKIND] : 0, subCost);
    // 第 9 块之七（9g）：报告——这一战（JS battleLog 的一条：节点 / 评价 / 索敌失败 / 实际阵型与修正的原因 / 沉没的敌舰；另记敌编成序号与这一战的支援）
    if (s.rep && battles <= K_REP_BAT) {
      u32 sunkE = 0u; for (int i = 0; i < s.ne; i++) if (((s.eex >> i) & 1u) && s.ehp[i] <= 0) sunkE |= 1u << i;
      int why = af == want ? 0 : (afloat <= 3 ? 1 : 2);
      int sd = s.suNDmg + s.suBDmg - suD0, sk = s.suNKill + s.suBKill - suK0;
      s.rp[RP_BAT + 2 * (battles - 1)] = (u32)cur | ((u32)(res & 7) << 6) | ((u32)((res >> 6) & 1) << 9) | ((u32)af << 10) | ((u32)why << 13)
        | ((u32)(ci > 255 ? 255 : ci) << 15) | ((u32)(s.suNAtt + s.suBAtt != suA0) << 23) | ((u32)(s.suNArr + s.suBArr != suR0) << 24);
      s.rp[RP_BAT + 2 * (battles - 1) + 1] = sunkE | ((u32)(sd > 16383 ? 16383 : sd) << 12) | ((u32)(sk > 15 ? 15 : sk) << 26);
    }
    if (battles == 1) firstRank = res & 7;
    if ((res >> 6) & 1) detFails++;
    nr[cur / 10] = (nr[cur / 10] & ~(7u << (3 * (cur % 10)))) | ((u32)((res & 7) + 1) << (3 * (cur % 10)));
    if (isBoss) { reached = 1; bossRes = res; break; }
    if ((int)N[ND_DEADEND]) { deadEnd = 1; break; }
    // 撤退判定：旗舰大破必撤，除非它带着没用过的应急修理（那就进击，下一战开始时发动）；
    // 僚舰大破且没有应急修理时撤退（紧挨终点的点除外）
    int flagTaiha = s.ahp[0] <= 0 || 4 * s.ahp[0] <= (int)FP[L_SHIPS + S_MAXHP];
    int flagDcAdvance = flagTaiha && s.ahp[0] > 0 && k_has_damecon(&s, 0, FP + L_SHIPS);
    int anyTaiha = 0;
    for (int i = 0; i < na; i++) if ((s.ahp[i] <= 0 || 4 * s.ahp[i] <= (int)FP[L_SHIPS + i * S_N + S_MAXHP]) && !k_has_damecon(&s, i, FP + L_SHIPS + i * S_N)) anyTaiha = 1;
    if ((flagTaiha && !flagDcAdvance) || (!(int)N[ND_BEFOREGOAL] && (int)FP[L_RETREAT] && anyTaiha)) { retreated = 1; break; }
    if (flagDcAdvance) flagDcPending = 1;
  }
  // 演习：我方新增的大破 / 击沉（开战前已经大破的不算：pvp.js 的 startTaiha）
  if (pvp) for (int i = 0; i < na; i++) {
    int mx = (int)FP[L_SHIPS + i * S_N + S_MAXHP]; int h0 = (int)FP[L_PVP + PV_HP0 + i]; int h = s.ahp[i];
    if (!(h0 <= 0 || 4 * h0 <= mx) && (h <= 0 || 4 * h <= mx)) pvNew |= 1u << i;
  }
  u32 taihaMask = 0u, sunkMask = 0u;
  for (int i = 0; i < na; i++) {
    if (s.ahp[i] <= 0) sunkMask |= 1u << i;
    else if (4 * s.ahp[i] <= (int)FP[L_SHIPS + i * S_N + S_MAXHP]) taihaMask |= 1u << i;
  }
  o[0] = (u32)reached | ((u32)retreated << 1) | ((u32)deadEnd << 2) | ((u32)((bossRes >> 4) & 1) << 3) | ((u32)(reached ? (bossRes & 7) : 7) << 4)
    | ((u32)((bossRes >> 5) & 1) << 7) | ((u32)battles << 8) | ((u32)(cur < 0 ? 63 : cur) << 12) | (taihaMask << 18) | (sunkMask << 24);
  o[1] = (u32)s.ahp[0] | ((u32)s.ahp[1] << 8) | ((u32)s.ahp[2] << 16) | ((u32)s.ahp[3] << 24);
  o[2] = (u32)s.ahp[4] | ((u32)s.ahp[5] << 8) | ((u32)((bossRes >> 8) & 255) << 16) | ((u32)firstRank << 24) | ((u32)(s.dcUsed & 15) << 27);
  o[3] = vis0; o[4] = vis1; o[5] = nr[0]; o[6] = nr[1]; o[7] = nr[2]; o[8] = nr[3];
  // 逐场成本（sortie.js 结尾那一段）：补给（整数单位，已婚 85 折，沉没舰返还）、修理油钢（整数）、桶与折合桶（查表）、
  // 飞机损失（只算结束时还浮着的舰；每架 5 铝）
  int fuelC = 0, ammoC = 0, repF = 0, repS = 0, buckets = 0, planes = 0; float natural = 0.0f, comp = 0.0f;
  for (int i = 0; i < na; i++) {
    KP A = FP + L_SHIPS + i * S_N; int fmax = (int)A[S_FMAX];
    if (s.ahp[i] <= 0) { fuelC += s.auf[i] - s.arf[i]; ammoC += s.aua[i] - s.ara[i]; continue; }
    int nps = (int)A[S_NPS];
    for (int k = 0; k < nps; k++) { int l = (int)A[S_PS + k * PS_N + PS_MAX] - s.apl[i * K_NSLOT + k]; if (l > 0) planes += l; }
    // 弹药：floor(消耗掉的单位数)。第 9 块之四：从出发时的量算起（满状态出发 = 上限）；非满出发时洋上补给 / 女神可能把量补到出发值以上，消耗为负（向下取整）。
    // 第 9 块之五（9e，用户 2026-12-20 定）：消耗为负时记 0、不再与洋上补给的量抵消，洋上补给一律照扣：max(0, 补给(消耗)) + 洋上补给（sortie.js 同时改了）。
    // 满状态出发时消耗 >= 0，与原来的 max(0, 补给 + 洋上补给) 逐位相同
    int f0 = stOn ? (int)FP[L_ST + ST_FU + i] : fmax; int a0 = stOn ? (int)FP[L_ST + ST_AM + i] : (int)A[S_AMAX];
    int lf = f0 - s.afu[i]; int dA = a0 * 100 - s.aau[i]; int la = dA >= 0 ? dA / 100 : -((99 - dA) / 100);
    if ((int)A[S_MARRIED]) { if (lf > 1) lf = (lf * 85) / 100; if (la > 1) la = (la * 85) / 100; }
    fuelC += (lf < 0 ? 0 : lf) + s.auf[i]; ammoC += (la < 0 ? 0 : la) + s.aua[i];   // 洋上补给照实从母港扣（不打折）
    int dmg = (int)A[S_MAXHP] - s.ahp[i];
    if (dmg > 0) {
      repF += (dmg * fmax * 32) / 1000; repS += (dmg * fmax * 60) / 1000;
      KP CT = FP + L_COST + ((int)A[S_COSTOFF] + s.ahp[i]) * K_COSTW;
      buckets += (int)CT[0]; natural += CT[1]; comp += CT[2];
    }
  }
  float resCost = MP[M_RW] * (float)(fuelC + repF) + MP[M_RW + 1] * (float)ammoC + MP[M_RW + 2] * (float)(repS + s.jetSteel) + MP[M_RW + 3] * (float)(5 * planes);
  // 第 8 块（上）：陆航的成本（finishSortie）：出击消耗 + 补充（出击开始时有、回来时缺的飞机：燃料 3、铝 5 / 架；防空 / 其它基地被空袭打掉的也算）
  // + 噴式机每波的钢 + 空袭的资源损失；按资源权重加进资源成本（JS：资源成本 + (油 × 燃料 + 弹 × 弹药 + 钢 × 钢 + 铝 × 铝)）
  int lbF = 0, lbA = 0, lbB = 0;
  if (lbOn) {
    int miss = 0; int ng = (int)FP[L_LB + LB_NSQ] * 4;
    for (int g = 0; g < ng; g++) { int d = (int)FP[L_LB + LB_SL + g * LS_N + LS_N0] - s.lbc[g]; if (d > 0) miss += d; }
    for (int g = 0; g < K_LBXB * 4; g++) { int d = (int)FP[L_LB + LB_XB + (g >> 2) * LX_N + LX_SL + (g & 3) * LXS_N + LXS_N0] - s.lbx[g]; if (d > 0) miss += d; }
    lbF = (int)FP[L_LB + LB_SFUEL] + 3 * miss + (s.lbRaid && s.lbRaidFuel ? s.lbRaidLoss : 0);
    lbA = (int)FP[L_LB + LB_SAMMO];
    lbB = 5 * miss + (s.lbRaid && !s.lbRaidFuel ? s.lbRaidLoss : 0);
    resCost = resCost + (MP[M_RW] * (float)lbF + MP[M_RW + 1] * (float)lbA + MP[M_RW + 2] * (float)s.lbSteel + MP[M_RW + 3] * (float)lbB);
  }
  // 第 8 块（下之一）：支援舰队的成本（finishSortie）：每支舰队每次出击的消耗（不论到没到）+ 被击坠的飞机 5 铝 / 架，按资源权重加在陆航之后
  int suF = 0, suA = 0;
  if (suOn) {
    for (int k = 0; k < 2; k++) { KP F = K_SUK(FP, k); if ((int)F[SK_ON]) { suF += (int)F[SK_FUEL]; suA += (int)F[SK_AMMO]; } }
    resCost = resCost + (MP[M_RW] * (float)suF + MP[M_RW + 1] * (float)suA + MP[M_RW + 3] * (float)(5 * s.suLost));
  }
  o[9] = ((u32)fuelC & 0xFFFFu) | (((u32)ammoC & 0xFFFFu) << 16);
  o[10] = ((u32)repF & 0xFFFFu) | (((u32)repS & 0xFFFFu) << 16);
  o[11] = (u32)(int)KFLOOR(resCost * 64.0f + 0.5f);
  o[12] = (u32)(int)KFLOOR((resCost + comp) * 64.0f + 0.5f);
  o[13] = (u32)buckets | ((u32)(int)KFLOOR(natural * 1048576.0f + 0.5f) << 4);
  o[14] = (u32)(planes > 4095 ? 4095 : planes) | ((u32)(reached ? ((bossRes >> 16) & 7) : 0) << 12) | ((u32)(s.airSunk & 127) << 15) | ((u32)(detFails & 15) << 22);
  o[15] = (u32)(s.airDmgA > 1023 ? 1023 : s.airDmgA) | ((u32)(s.airDmgE > 4095 ? 4095 : s.airDmgE) << 10) | ((u32)(s.aaciA & 31) << 22) | ((u32)(s.aaciE & 31) << 27);
  o[16] = (u32)(s.kR[0] > 127 ? 127 : s.kR[0]) | ((u32)(s.kR[1] > 127 ? 127 : s.kR[1]) << 7) | ((u32)(s.kR[2] > 127 ? 127 : s.kR[2]) << 14)
    | ((u32)(s.kB[0] > 7 ? 7 : s.kB[0]) << 21) | ((u32)(s.kB[1] > 7 ? 7 : s.kB[1]) << 24) | ((u32)(s.kB[2] > 7 ? 7 : s.kB[2]) << 27);   // （第 7 块：12 艘的敌联合舰队可能超过 7，封顶）
  o[17] = (u32)tpLanded | (tpMask << 1) | ((u32)(s.aswDmg > 511 ? 511 : s.aswDmg) << 7) | ((u32)(s.otDmg > 511 ? 511 : s.otDmg) << 16)
    | ((u32)(s.openTaken > 127 ? 127 : s.openTaken) << 25);
  o[18] = (u32)(s.jetSteel > 4095 ? 4095 : s.jetSteel) | ((u32)(s.jetDmg > 1023 ? 1023 : s.jetDmg) << 12) | ((u32)(s.ncvDmg > 1023 ? 1023 : s.ncvDmg) << 22);
  o[19] = (u32)(s.spKind & 15) | ((u32)(s.spNode & 63) << 4) | ((u32)(s.spBoss & 1) << 10) | ((u32)(s.kgUses & 3) << 11) | ((u32)(s.kgBoss & 1) << 13)
    | ((u32)(s.subBattles & 15) << 14) | ((u32)(s.spDmg > 16383 ? 16383 : s.spDmg) << 18);
  o[20] = (u32)(s.iseCnt > 255 ? 255 : s.iseCnt) | ((u32)(s.nzCnt > 255 ? 255 : s.nzCnt) << 8)
    | ((u32)(s.cfNM > 15 ? 15 : s.cfNM) << 16) | ((u32)(s.cfNE > 15 ? 15 : s.cfNE) << 20) | (pvNew << 24) | ((u32)pvp << 30);
  o[21] = (u32)(lbF > 4095 ? 4095 : lbF) | ((u32)(lbA > 255 ? 255 : lbA) << 12) | ((u32)(lbB > 4095 ? 4095 : lbB) << 20);
  o[22] = (u32)(s.lbSteel > 2047 ? 2047 : s.lbSteel) | ((u32)(s.lbDmg > 4095 ? 4095 : s.lbDmg) << 11) | ((u32)(s.lbKills > 31 ? 31 : s.lbKills) << 23)
    | ((u32)(s.lbWaves & 7) << 28) | ((u32)(s.lbRaid & 1) << 31);
  o[23] = (u32)(s.lbRaidLoss > 2047 ? 2047 : s.lbRaidLoss) | ((u32)(s.lbRaidFuel & 1) << 11) | ((u32)(s.lbJaDmg > 1023 ? 1023 : s.lbJaDmg) << 12)
    | ((u32)(s.lbCt > 7 ? 7 : s.lbCt) << 22) | ((u32)(s.lbGround > 127 ? 127 : s.lbGround) << 25);
  o[24] = (u32)(suF > 4095 ? 4095 : suF) | ((u32)(suA > 4095 ? 4095 : suA) << 12) | ((u32)(s.suNAtt > 15 ? 15 : s.suNAtt) << 24) | ((u32)(s.suNArr > 15 ? 15 : s.suNArr) << 28);
  o[25] = (u32)(s.suLost > 4095 ? 4095 : s.suLost) | ((u32)(s.suNDmg > 4095 ? 4095 : s.suNDmg) << 12) | ((u32)(s.suNKill > 63 ? 63 : s.suNKill) << 24)
    | ((u32)(s.suBAtt & 1) << 30) | ((u32)(s.suBArr & 1) << 31);
  o[26] = (u32)(s.suBDmg > 4095 ? 4095 : s.suBDmg) | ((u32)(s.suBKill > 63 ? 63 : s.suBKill) << 12) | ((u32)(s.suBFlag & 1) << 18) | ((u32)(s.suHits > 8191 ? 8191 : s.suHits) << 19);
  o[27] = (u32)(s.ktR > 1023 ? 1023 : s.ktR) | ((u32)(s.ktB > 31 ? 31 : s.ktB) << 10);   // 第 9 块之四：击沉目标（道中 / Boss 战）
  // 第 9 块之六（9f）：支援的攻击 / 命中次数（道中 / 决战分开）、陆航各目标槽的敌方制空值（打之前 / 之后 / 执行了）。封顶只是防御性的（见 K_OUT 的说明：到不了）
  o[K_OUT_SU2] = (u32)(s.suNSh > 511 ? 511 : s.suNSh) | ((u32)(s.suNHt > 511 ? 511 : s.suNHt) << 9) | ((u32)(s.suBSh > 63 ? 63 : s.suBSh) << 18) | ((u32)(s.suBHt > 63 ? 63 : s.suBHt) << 24);
  for (int j = 0; j < K_LBND; j++) {
    int b = s.lbFpB[j] > 32767 ? 32767 : s.lbFpB[j]; int a = s.lbFpA[j] > 32767 ? 32767 : s.lbFpA[j];
    o[K_OUT_LBFP + j] = (u32)b | ((u32)a << 15) | (((s.lbFpOn >> j) & 1u) << 30);
  }
  // 第 9 块之七（9g）：报告——步数 / 战斗数 / 洋上補給、沉没舰返还的油弹（JS sunkRefund：结束时沉着的舰在沉的那一战开战时带着的量）、陆航各格回来时的机数
  if (s.rep) {
    int rf = 0, ra = 0; for (int i = 0; i < na; i++) if (s.ahp[i] <= 0) { rf += s.arf[i]; ra += s.ara[i]; }
    s.rp[RP_HDR] |= (u32)nvis | ((u32)(battles > 15 ? 15 : battles) << 4) | ((u32)(urUsed > 3 ? 3 : urUsed) << 8);
    s.rp[RP_REF] = (u32)(rf > 65535 ? 65535 : rf) | ((u32)(ra > 65535 ? 65535 : ra) << 16);
    if (lbOn) for (int g = 0; g < (int)FP[L_LB + LB_NSQ] * 4; g++) { int c = s.lbc[g] > 63 ? 63 : (s.lbc[g] < 0 ? 0 : s.lbc[g]); s.rp[RP_LBRET + g / 5] |= (u32)c << (6 * (g % 5)); }
  }
}
// 主记录（o[0..K_OUT-1]）；不要报告（逐事件对拍 / 单双精度对照 / 命令行工具用）
KFN void k_sim_one(KP FP, KP MP, u32 seed, u32 trial, u32* o) { k_sim_rep(FP, MP, seed, trial, o, 0); }

// 一次调用 = nLoad 个配装 × nTrials 场；第 g 个工作项 = 配装 g / nTrials 的第 trial0 + g % nTrials 场。
// 每一场的结果只由（种子，场次序号，配装）决定：任意一段场次 [trial0, trial0 + n) 单独算与整段算逐场相同，N 场是 2N 场的前缀。
// full = 0：每场只写第 0 个字（步长 1）；full = 1：写完整记录（步长 K_OUT）；full = 2（第 9 块之七，报告模式）：完整记录 + 报告记录（步长 K_OUT + K_REP，
// 每场先是与 full = 1 逐位相同的 K_OUT 个字，后面 K_REP 个字的报告记录）
#ifdef __OPENCL_VERSION__
__kernel void run(__global uint* out, __global const float* FPall, __global const float* MP, uint seed, uint nTrials, uint nLoad, uint trial0, uint full) {
  uint g = (uint)get_global_id(0);
  if (g >= nTrials * nLoad) return;
  uint l = g / nTrials; uint t = g - l * nTrials;
  u32 o[K_OUT];
  uint st = full == 2u ? (uint)(K_OUT + K_REP) : (uint)K_OUT;
  k_sim_rep(FPall + l * L_N, MP, seed, trial0 + t, o, full == 2u ? out + g * st + K_OUT : (__global uint*)0);
  if (full) { for (int k = 0; k < K_OUT; k++) out[g * st + k] = o[k]; } else out[g] = o[0];
}
#endif
