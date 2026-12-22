---
name: brainoff
description: Use the local KanColle sortie simulator & optimizer (`poi-plugin-brainoff` / 「关闭大脑」) to simulate fleets, optimize fleet compositions & equipment loadouts across all 37 Phase 2 normal maps (1-1 to 7-5, incl. 5-6; 43 map ids with gauge splits), calculate practice (演习) odds, saury-event fishing routes, weekly kill quests, Land-Based Air Squadrons (基地航空队), and push recommended loadouts directly to POI's in-game one-click fleet & equipment filter (`plan.json`). Trigger whenever the user asks how to compose/equip a fleet, estimate Boss reach / S-rate / retreat / resource cost, or plan a sortie/practice in KanColle.
---
<!-- managed-by: {{PKG_NAME}}@{{PKG_VERSION}} -->

# 关闭大脑 (`brainoff`) — KanColle 出击模拟、配队寻优与 POI 一键筛选

本工具提供离线蒙特卡洛出击仿真、4 阶段全局配队与配装寻优、演习模拟、基地航空队规划，以及 POI 游戏内编成/改装一键筛选联动。

- CLI 入口：`node "{{CLI_PATH}}" <sim|opt|pvp|lbas|plan|server|install-skill|qual-reset> ...`
  - 若全局安装了 npm 包，也可直接运行 `brainoff <cmd> ...`。
  - 优先直接调用命令本身（不要用 `cd &&` 拼接），便于沙盒审批与前缀匹配；在 Windows PowerShell 中，含 `|`、`>`、`<` 的参数（如 `--require-group "阳炎|不知火>=2"`）请加引号。
- Web UI / HTTP API 入口：`node "{{SERVER_PATH}}"` → `http://127.0.0.1:3456`（也可在 POI「关闭大脑」插件面板直接点击「启动并打开模拟器」）。网页的「GPU 加速设置」只管网页，命令行见下文「计算引擎」。
- 完整参数说明：`node "{{CLI_PATH}}" --help`。
- **系统要求（v1.1.0 起）**：`sim` / `opt` / `pvp` 由随包附带的原生内核计算，需要 64 位 Windows 和支持 AVX2 的 CPU，没有后备引擎。报 `错误: 模拟内核不可用：…` 时换参数没有用：在沙盒里先放行单条 `cli.js` 命令再试一次，仍不行就把原因如实告诉玩家。`plan` / `lbas` 和游戏内筛选不需要内核。

## 本地读写文件

| 文件 / 目录 | 默认路径 | 环境变量覆盖 |
|---|---|---|
| 港区快照（POI 插件自动导出，只读） | `{{SNAPSHOT_PATH}}` | `KC_SNAPSHOT_PATH` / `POI_DATA_DIR` |
| POI 一键筛选方案（写入后游戏内立即生效） | `{{PLAN_PATH}}` | `KC_PLAN_PATH` / `POI_DATA_DIR` |
| POI 战斗日志（可选，用于经验敌编成权重） | `<POI 数据目录>/battle-detail` | `POI_BATTLE_DIR` |
| 日志扫描缓存 | 系统本地缓存目录 `brainoff` | `KC_CACHE_DIR` |
| 显卡核对集与显卡缓存（自动生成） | `%LOCALAPPDATA%\kcsim` | — |

- 每次运行后检查顶部提示：
  - `📊 经验编成数据: source=live | N场`：正在结合玩家自己的本地 POI 战斗记录。
  - `source=seed` + `使用内置种子表`：未找到或无权访问 `battle-detail`（沙盒环境下常见），自动回退到内置权重表；若需结合玩家实时日志，可将单条 `cli.js` 命令放行或配置目录读取权限。
  - 若提示港区快照已过期，请提醒玩家在 POI 中返回母港自动刷新快照。
  - `[kcsim] 已用港区舰队生成显卡核对集`：安装或内核更新后第一次运行时出现一次，不用处理；提示生成失败也不影响结果。

## 常用命令速查

| 场景 | 命令 |
|---|---|
| 模拟现有第 N 舰队打 X 图 | `node "{{CLI_PATH}}" sim X [N=1] [trials=3000]` |
| 全局深度寻优最佳配队 + 配装（推荐；按 CPU 核数同时做 1～3 遍独立搜索，各自收敛并精确终选，取最好的。有独立显卡时约 20 秒～2 分钟，只用 CPU 时约 30 秒～5 分钟，较慢的电脑更久） | `node "{{CLI_PATH}}" opt X --global` |
| 快速预设模板寻优（1～2 秒） | `node "{{CLI_PATH}}" opt X` |
| 寻优并自动推送第 1 名到 POI 游戏内一键筛选 | `node "{{CLI_PATH}}" opt X --global --push-plan`（多图任务用 `--append-plan` 追加不覆盖） |
| 固定现有阵容，只优化配装 / 站位 / 阵型 | `node "{{CLI_PATH}}" opt X --global --fix-fleet N` 或 `--ships "名1,名2,..."`（加 `--lock-order` 锁定顺位） |
| 追求每 Boss S 胜综合资源成本最低 | `node "{{CLI_PATH}}" opt X --global --obj costPerS [--min-s 80]` |
| 追求 Boss A 胜（兼顾 S 胜非劣） | `node "{{CLI_PATH}}" opt X --global --obj bossA [--s-guard]` |
| 5-6 第一段运输条：清空 TP 的期望出击次数最少 | `node "{{CLI_PATH}}" opt 5-6-1 --global --obj tp [--tp-left N]` |
| 5-6 第一段运输条：清空 TP 的期望综合成本最低 | `node "{{CLI_PATH}}" opt 5-6-1 --global --obj costPerTpClear [--max-sorties K]` |
| 指定节点达成评价或非战斗点到达（如 7-4 O） | `node "{{CLI_PATH}}" opt X --global --obj nodeS --target-nodes H,I,J:A`（到达可写 `O` 或 `J:到达`） |
| 周常击沉任务（补给 / 潜艇 / 空母） | `node "{{CLI_PATH}}" opt X --global --obj kills --target-stype SS`（`AP`/`CV`/舰种 ID，`--kill-scope route\|boss`） |
| 秋刀鱼渔点刷取 | `node "{{CLI_PATH}}" opt X --global --preset sanma [--fish-gear 4@spread] [--per-cost]` |
| 演习胜率模拟（对抗最近一场记录或手填对手） | `node "{{CLI_PATH}}" pvp [N=1] 5000 --enemy-log latest`（或 `--enemy "名@Lv[装备,...],..."`） |
| 基地航空队（6-4 / 6-5 / 7-4） | `sim X N --lbas port` / `opt X --global --lbas auto` / `lbas [6-4]` |
| 支援舰队（第 5 海域） | `sim 5-5 1 3000 --support-node fleet:3 --support-boss fleet:4`（`ships:舰名,...` 手动编成，`--support-cond none\|flag\|all\|snapshot`）；寻优 `opt 5-4 --global --support auto` |
| 查看 / 切换 / 清空当前 POI 方案集 | `node "{{CLI_PATH}}" plan show` / `plan use N` / `plan remove N` / `plan clear` |

支持全部 43 个二期常规海域 ID：`1-1`–`1-6`、`2-1`–`2-5`、`3-1`–`3-5`、`4-1`–`4-5`、`5-1`–`5-5`、`5-6-1`、`5-6-2`、`5-6-3`、`6-1`–`6-5`、`7-1`、`7-2-1`、`7-2-2`、`7-3-1`、`7-3-2`、`7-4`、`7-5-1`、`7-5-2`、`7-5-3`。

## 常用参数

- **海域阶段与血条**：`--phase pre|final|post|all`；多击沉血条图可用 `--gauge-left N`（1 = 斩杀，≥2 = 磨血；6-5 同时匹配对应剩余击沉数的敌编成与基地空袭）。5-6 拆为三段：`5-6-1` 运输条（TP 280，`--tp-left N` 指定剩余 TP，`--obj tp` 寻优；机关出击用 `--phase post --target-nodes R`）、`5-6-2`（Boss N，击沉 2 次）、`5-6-3`（Boss Z，击沉 3 次）。
- **状态与阵型**：`--hq N`、`--cond 49|85`（`opt` 中 `--sparkle` = 85、`--use-snapshot-cond` = 按当前士气）、`--night-nodes H,I`（sim / opt 通用；航空战点也可以，如 1-6 的 D：不进夜战几乎拿不到 S；空袭点没有夜战）。**仅 `sim`**：`--current-hp`、`--form 1..6`、`--boss-form 1..6`、`--node-form C=4,D=3`、`--no-night`、`--no-retreat`、`--sub-supplies N`（`opt` 不接受这些选项，阵形与夜战由寻优器决定）。
- **能动分歧选路**：`--route-choice A=D,C=F`（可选路的图：4-5、5-3、5-5、5-6-2、5-6-3、6-3、7-4、7-5-2、7-5-3）。没有指定时，全局寻优在 4-5、5-5、6-3 自动搜索最优分歧，其余图走默认路线，想走别的路要自己指定。
- **舰娘与任务约束**：`--include 名`、`--exclude 名`、`--flag CL,DD`、`--require-flag-ship 名`、`--min-lv 10`、`--min-ships` / `--max-ships`、`--require-stype "DD>=4,CV/CVL<=1"`、`--require-group "阳炎|不知火>=2"`、`--healthy`、`--include-exp`、`--include-dock`。舰名按改造链身份匹配，歧义时会提示填写全名。`--include`、`--require-flag-ship`、`--require-group`（仅 `>=` / `=N>0` 条件）点名的舰豁免 `--min-lv`（如大鲸 Lv1 当旗舰不必再加 `--min-lv 1`，结果会注明「…因 --require-flag-ship 点名已放行」）。
- **装备规则与增设**：`--ban-equip DC,#226,装备名`、`--require-equip "LIGHT>=2,ASONAR>=2"`（满足约束后，五格舰仍空着的格子照常补装）、`--keep-ex-slot`（默认已开的补强增设与主格联合分配，未开增设不会被使用）。能装甲标的巡洋舰（最上改二特、夕張改二特、矢矧改二乙、阿武隈改二等，按能否装备判定）在仓库有甲标时默认带甲标（双主炮 + 甲标，保夜战二连；排在后面的雷巡优先拿最强的甲标），不带甲标的旧配法作为单独一套配置一起比较。
- **寻优自动处理的特殊配装**：港区有特攻旗舰（Nelson、長門改二、大和改二、金剛改二丙等）时，寻优除 Boss 点与全程外，还会试在道中最容易大破撤退的点发动特攻，并会把空闲的特攻单元（如金刚丙 + 比叡丙）换进编成、给特攻配相应电探 / 主炮 / 增设；伊勢改二 / 日向改二等非航母舰会用空余的飞机格补舰战凑制空线；有 89 式战车 / 特二式内火艇 / WG42 等时，对陆装备按引擎伤害值组合选取；水雷战队熟练见张员优先给驱逐。终选打磨还会试跨舰装备互换与同舰种顺位，只在 3 万场确认更好时采用。有开幕夜战点 / PT 小鬼 / Boss 制空丧失的图上，重巡 / 轻巡也会试装主格见张员；唯一一件特攻电探被队友占用时会换回给特攻舰。夜战机优先给能夜战的空母（Saratoga Mk.II、赤城改二戊、加賀改二戊、龍鳳改二戊等，或带夜间作战航空要员的空母），并与昼战配法比较；路线看航速的图会试用涡轮 / 锅炉把全队升到高速、高速+ 或最速。
- **成本与桶规则**：`--fuel-w/--ammo-w/--steel-w/--baux-w`（默认 1/1/1/3）、`--auto-resource-weights`、`--bucket-cost 300`、`--bucket-minutes 60` / `--bucket-curve 0.05,0.3,0.8`（默认按修理时间：≥ 60 分计 1 桶，不到 60 分折合几分之一桶：10 分 0.05 桶、30 分 0.3 桶、50 分 0.8 桶，其间直线插值；三个数是阈值 1/6、1/2、5/6 处的折合桶数；`--bucket-curve linear` 或给了 `--repair-min-cost` 时按分钟直线计价；`--bucket-rule legacy` 切回中/大破计桶）、`--pareto`（同时寻找省资备选）、`--compare-sparkle`（同种子对比刷闪收益）。
- **基地航空队（6-4 / 6-5 / 7-4）**：默认关闭；支持 `--lbas port`、`--lbas auto`（仅 `opt`）、`--lbas "<机体,...> @ 节点"`、`--lbas-targets`、`--lbas-raid auto|on|off`、`--lbas-defense`、`--lbas-release`、`--lbas-virtual`。
- **支援舰队（第 5 海域 5-1～5-6，默认关闭）**：`--support-node`（道中 / 前卫支援）、`--support-boss`（决战支援），值为 `fleet:N`（N = 2～4，第 1 舰队不能派远征；按港区现状，远征 / 入渠中只提示）或 `ships:<rosterId 或舰名,...>`；`--support-file spec.json`（手动配装）；`--support-cond none|flag|all|snapshot`（缺省道中全闪 = 91% 到场、决战旗舰闪 = 100%；`--support-node-cond` / `--support-boss-cond` 分别覆盖）。需至少 2 艘驱逐；同一艘舰不能同时在两支舰队里（同名舰只在同一支舰队内禁止，本队一艘、支援另一艘同名舰是允许的）。开幕夜战点只有炮击 / 雷击支援，航空战点只有航空支援，空袭点不来；每次出击固定扣满油 50% 与满弹 80%（不论是否到场），结果单列支援伤害 / 击沉 / 消耗并计入综合成本。
- **支援寻优（`opt`，模板与全局）**：`--support auto|node|boss|both|off`；`auto` = 道中与决战都自动编成，最后对 #1 用同种子比较 无 / 仅道中 / 仅决战 / 双支援 / 双支援（决战先挑船）（成本目标另比轻量 2 战舰 + 2 驱逐），按本次目标给出推荐（只比较支援组合，本队不重新寻优）。分路：`--support-node` / `--support-boss auto|fleet:N|ships:...|off`（固定的支援舰队连同其装备移出本队池）；`--support-type auto|shelling|aerial|asw`；刷闪 `--support-cond` 等同 sim。自动编成只用本队用剩的舰船与装备（不撞船不撞装备；同款装备先给支援低 ★ 的那件），远征 / 入渠 / `--exclude` / `--healthy` 与本队同口径（`--include-exp` / `--include-dock` 同步放开）；道中支援先挑船。炮击支援每艘舰试 0～格数个电探，按引擎的命中 / 伤害式子对本图敌舰、并按本队在各支援点的阵形估值，取最好的一种；航空支援先用正规空母（至多配一艘轻母，只剩轻母时按引擎判为对潜支援，对水面舰同样攻击）；对潜支援用有搭载格的轻母等 2～4 艘。HTTP `/api/optimize` 的 `support` 字段同形（`"auto"` 或 `{ node, boss, type, cond, compare }`）。网页寻优页有同样的支援面板。 炮击支援从全部可用装备中按期望伤害配装（主炮、副炮、高角炮、电探、舰爆 / 舰攻、整備員都参与；同面板优先低改修，不抢本队的装备）。
- **推送支援到 POI**：方案带支援时，`--push-plan` / `--append-plan`（sim 与 opt）把本队与支援作为同一组方案写入 plan.json；`--push-node-fleet` / `--push-boss-fleet 2..4|auto` 指定支援的舰队位（默认：`fleet:N` 的支援回到第 N 舰队，其余选本队以外、已放着这些舰或不在远征的空闲舰队）；本队、道中、决战须在不同舰队，撞号报错。追加时同一组整组替换、激活本队方案；插件出击检查只看本队，支援是否就位显示在本队方案的选图标记与出击横幅上。
- **可复现与速度**：`--seed 42`（`sim` / `opt` / `pvp`；不给时 `opt` 用固定默认值，`sim` 和 `pvp` 每次随机。全局寻优标题里显示的 seed 是胜出那一遍搜索的，与传入的不同属正常）；以下仅 `opt`：`--budget 0.2..60`（默认 6.5）、`--trials N`（复验场次；`sim` 的场次是第 3 个位置参数，如 `sim 2-5 1 3000`）、`--max-wall 秒`（不给时全局寻优做到收敛、只设安全上限；给了就按这个真实秒数截止；0 = 不限时）。
- **计算引擎（命令行用环境变量设置）**：默认自动选择，独立显卡通过核对就用显卡，否则用 CPU 多线程（核显默认不用）；换引擎或改线程数只影响速度，不改变结果。显卡正忙、驱动异常或是 GTX 10 系等老显卡时，可设 `KCSIM_BACKEND=cpu`；CPU 线程数用 `KCSIM_THREADS=N`（默认逻辑核数的 1/4，最多 8）。全局寻优同时搜索的遍数按逻辑核数定（≥16 为 3 遍，≥8 为 2 遍，其余 1 遍），每遍一个进程、约 1.2 GB 内存；内存紧张时设 `KC_MULTI_START=1`，结果可能略差。`--workers N` 只管路线普查，限制不了模拟占用的 CPU。`qual-reset` 重新生成显卡核对集，平时用不到。

## 推送方案到 POI 一键筛选与出击阵型提示（`plan.json`）

给出最终推荐的出击配队与配装时，务必推送到 POI（纯前端 UI 过滤与提示，不发任何游戏请求，兼容原版与 `kancolle-chs`）：
- **最简便方式**：在 `opt` 或 `sim` 命令加上 `--push-plan`（替换全部）或 `--append-plan`（追加到多套方案集），可选 `--push-rank 1..N`（仅 opt）、`--push-fleet 1..4`、`--plan-title 标题`。命令会自动写入结构化的 `formations`（默认阵形 + 模拟中各点实际使用的阵形）/ `routeChoices` / `nightNodes`（Boss 夜战按模拟设定；纯潜 Boss 图如 1-5 为不进夜战）。追加时同一海域的同一支舰队（按舰娘）会更新原方案，不同舰队追加为新方案；给了 `--plan-title` 时按「标题 + 海域」识别同一方案。
- **多套方案集（适合一个任务需打多张图、配多套不同阵容）**：写入 `version: 2` 的 `plans` 数组，玩家可在 POI 面板点击方案标题下拉一键切换：

```json
{
  "version": 2,
  "activeIndex": 0,
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "plans": [
    {
      "id": "q-2-1",
      "title": "[任务] 2-1 推荐配队",
      "map": "2-1",
      "fleetIndex": 1,
      "formations": { "default": 1, "nodes": { "C": 4, "D": 3, "H": 1 } },
      "routeChoices": {},
      "nightNodes": { "H": true },
      "bossNight": true,
      "note": "C梯形 → D轮型 → H单纵(必进夜)",
      "ships": [
        {
          "rosterId": 123,
          "name": "神通改二",
          "slots": [{ "masterId": 50, "name": "20.3cm(3号)連装砲", "minLv": 6 }],
          "exSlot": null
        }
      ]
    }
  ]
}
```

- **字段约束**（`/api/plan` 会校验，不合法返回 400）：`map` 为海域 id 或基础海域（如 `5-6`），多图用逗号分隔；`fleetIndex` 为 1~4；装备格为 `{ "masterId": 正整数, "name": … }` 或 `null`（空格；可选下限字段 `minLv` / `minAlv`，兼容旧 `lv` / `alv`，推送与校验均按 `≥` 下限匹配，不会因出击涨熟练或升星误报）；`formations.nodes` 的值为阵形编号 1~6。追加时双方都有 `id` 则按 `id` 判断是否同一方案，否则按「标题 + 海域」。
- **单套通用阵容打多张图**：可在单套方案内提供 `mapRules`（按海域分别配置 `formations` / `routeChoices` / `nightNodes` / `bossNight`），例如 `"mapRules": { "2-1": { "formations": { "default": 1, "nodes": { "C": 4, "D": 3 } }, "nightNodes": { "H": true } }, "2-2": { "formations": { "default": 1 }, "nightNodes": { "K": true } } }`。
- **游戏内效果**：
  - **编成 → 舰船选择**：跨舰种分页直接筛出当前激活方案的 1–6 号舰并按顺位排列。
  - **改装 → 装备选择**：按当前舰娘与槽位（含补强增设）筛出目标装备，仓库空闲置顶、其他舰装备合并在下方（优先非本队、远征舰排最后）。
  - **出击阵型 / 能动分歧浮窗**：仅当**出击海域与舰队阵容、顺位、全格及增设装备与方案完全一致**时，在游戏左下角（自动避让血量小窗）显示当前节点应选阵型、能动分歧目标点与夜战建议；地图或配置有任何不一致时自动隐藏。

## 解读结果与向玩家汇报的注意事项

- **关键指标**：`Boss到达率 / Boss S胜率 [95%CI] / A胜+ / 斩杀率` 均以**全部出击**为分母（`进Boss后S` 为条件概率）；同时关注 `劝退率`、`沟率`、`场均资源 / 每S综合`、`场均桶耗`、`主要路线` 与 `劝退点分布`。
- **统计显著性**：蒙特卡洛结果带有 95% 置信区间；配对比较看 `z` 值（`|z| ≥ 2` 才具统计意义），接近的方案可加大 `--trials` 或换 `--seed` 复验。
- **务必转述警告**：如实向玩家转述 `⚠️ 海域提示`（未建模机制或争议阈值）、`⚠️ 截断提示`（全局寻优超时截断时可加 `--max-wall 0` 重跑）以及 `FLEET_LIMIT`（如 1-6 / 6-3 / 6-4 的出击舰种限制）。
- **模型边界**：只支持 1～6 艘的单舰队（7 艘的遊撃部隊、联合舰队不支持）；支援舰队只在第 5 海域；不支持活动图临时倍卡、卡特琳娜救援、烟幕（発煙装置，玩家逐点手动开启，各站数值仅为上界或未验证）与跨场连续掉士气/熟练度；模拟结果为概率估计，不保证单次实战结果。
