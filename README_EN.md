# BrainOff

[简体中文](README.md) | [日本語](README_JP.md) | **English**

An offline KanColle (Kantai Collection) Phase 2 sortie simulator, 4-stage global fleet/equipment optimizer, live port snapshot exporter, and in-game one-click ship/equipment filter plugin for **poi**. Operable via browser Web UI, CLI, or AI Assistant Skill — running 100% locally.

## User Agreement & Disclaimer

<details>
<summary>Please read this agreement carefully before downloading, installing, or using this plugin (BrainOff). <b>By using this plugin, you acknowledge that you have read, understood, and agreed to all of the following terms.</b></summary>

### 1. Open Source License & End-User Rights
- This plugin is open-sourced under the **AGPL-3.0** license (see [LICENSE](LICENSE)). You are free to use, modify, and redistribute the source code in compliance with the license.
- End Users face **no restrictions** when using or redistributing unmodified copies of this plugin. This right is not affected by any breach of this agreement.

### 2. Anti-Fraud Notice
- You **may not** sell the **plugin software itself** on online marketplaces without providing the source repository URL and after-sales support.
- This plugin is completely free and open-source. If you paid for it, please note that it is freely available via npm and the official open-source repository.

### 3. Data Copyright & Runtime Behavior
- This plugin contains no game art or audio assets. Bundled KanColle master data, base ship/equipment stats, and community-compiled statistics remain the copyright of their respective owners, are not covered by AGPL-3.0, and are included solely for local offline simulation.
- The in-game one-click filter only filters client-side ship and equipment list views. It never auto-clicks, modifies, or fabricates any game API requests; selecting ships and equipping gear is always triggered manually by clicking the native game buttons.

### 4. Risk & Disclaimer
- This project is intended strictly for learning, technical research, and offline simulation reference. All simulation metrics are Monte Carlo probabilistic estimates and do not guarantee single-run outcomes.
- Using third-party browser plugins or assistive tools may carry a risk of violating the game's Terms of Service. **This project assumes no legal or financial liability** for any direct or indirect damages arising from its use (including but not limited to account suspension or data loss). You use this software entirely at your own risk.

</details>

## Features

### Implemented
- **Automatic Port Snapshot Export**: Automatically exports live fleets, equipment, resources, quests, and LBAS to local `brainoff/snapshot.json` whenever game state updates.
- **Full Phase 2 Offline Sortie Simulation (All 37 Maps / 43 Map IDs)**: Covers every regular and Extra Operation (EO) map from `1-1` through `7-5` (including `5-6`; multi-gauge maps split into 43 map IDs, supporting remaining kills and `5-6` TP gauges). Estimates Boss reach rate, S/A rank rates, flagship kill rate, retreat breakdown, and composite resource/bucket costs via Monte Carlo simulation.
- **4-Stage Global Fleet & Equipment Optimizer**: Automatically selects ships, allocates equipment and Reinforcement Expansions (Ex-Slots), optimizes carrier plane slots, and tunes per-node formations for objectives including Boss S-rank, Boss A-rank+ (with optional S-rank non-inferiority guard), lowest composite cost per S-rank, target node wins/reach, weekly ship-class kills, TP clearing, and Saury fishing.
- **Daytime S rate** measures the share of all sorties that earn S or SS at the boss without entering night combat there. When optimizing for Boss S, the search compares alternative loadouts for carriers, submarine aircraft carriers and high-luck destroyers. Daytime S helps break close ties in final S and boss reach rates.
- **Opening torpedoes and artillery spotting**　The global search compares pairs of guns and torpedoes on light and torpedo cruisers carrying a midget submarine. For battleships with two main guns and multiple scouts, it also tests replacing a spare daytime scout with an AP shell. The original loadout stays in the comparison.
- **LBAS & Practice (PvP) Simulation**: Supports `6-4` / `6-5` / `7-4` Land-Based Air Squadrons (Port / Manual / Auto-compose) and single-match Practice (PvP) win-rate simulation.
- **Support Expeditions (World 5)**: Supports Node (Vanguard) and Boss (Decisive) support expeditions from port fleets or custom rosters. Auto-classifies shelling / aerial / ASW / torpedo support, models sparkling arrival rates, factors damage/kills into combat and fuel/ammo/bauxite into composite cost. Optimizer mode (`opt --support auto`) auto-composes support fleets from remaining ships/gear, scores every candidate with support, and compares None / Node-only / Boss-only / Both for #1. When pushed to poi, main and support fleets are bundled together (with configurable support fleet slots and live readiness indicators in the plugin panel).
- **In-Game One-Click Fleet/Equip Filter & Multi-Plan Switcher**: Import multiple plans at once (e.g., multi-map quest batches) and switch plans from the plugin header dropdown. In Fleet Composition, lists target ships #1–#6 directly across pages; in Refit/Equipment, filters the exact gear per slot (free warehouse items pinned on top, gear on other ships merged below with non-main-fleet prioritized and expedition ships last).
- **In-Game Formation / Active Branching HUD Overlay**: Automatically displays recommended formation, active branching choice, and night battle guidance in the bottom-left corner when the sortie map, fleet roster, ship order, and all equipment (including Ex-Slots) exactly match the active plan; hides automatically on any mismatch.
- **Standalone**: Natively compatible with KanColle and `poi-plugin-kancolle-chs` with zero dependency on other poi plugins.
- **Local Web UI & AI Skill**: Launch the local Web UI with one click from the poi panel (bound strictly to `127.0.0.1`, featuring Light/Dark themes, Chinese/Japanese/English UI localization, and persistent results across page refreshes), and one-click install/update `SKILL.md` for Claude Code, Antigravity / Gemini, and Codex CLI.

## Installation

> **System requirements (since v1.1.0)**: simulation and optimization run on a native engine bundled with the package. It needs **64-bit Windows** and a **CPU with AVX2** (4th-gen Intel Core / AMD Ryzen or later); there is no fallback engine. A discrete GPU that passes the built-in check is used automatically (CUDA on NVIDIA, OpenCL otherwise); without one the CPU runs multi-threaded. On macOS / Linux simulation and optimization do not run; the port snapshot export and the in-game filters do not depend on the engine.

### Recommended: Install via poi Built-in Plugin Manager (Auto-Updates Supported)

1. Open **poi → Settings → Plugins → Manual Install**
2. Enter package name: `poi-plugin-brainoff` and click Install
3. Once installed, open the **BrainOff (关闭大脑)** panel from the poi plugin bar

> **Note**: Installing through poi requires no separate Node.js setup, and poi will notify you automatically when new versions are released. For offline environments, download the `.tgz` package from [Releases](https://github.com/Sasye/kc-BrainOff/releases) and install it via local file in poi's plugin manager.

### Optional: Global CLI Installation

To run the `brainoff` CLI directly in a terminal (requires Node.js 18+):

```bash
npm install -g poi-plugin-brainoff
```

## Usage Modes

| Mode | Best For | Entry Point | Description |
|------|----------|-------------|-------------|
| **AI Assistant Mode (Recommended)** | Complex quests, multi-constraint builds, hands-free tuning | Install Skill from poi panel or point AI to `SKILL.md` | Translates natural language goals into exact flags, runs optimizer, and pushes directly to poi |
| **Web UI Mode** | Visual single-map optimization & custom fleet testing | Click "Start & Open Simulator" in poi panel | Opens `http://127.0.0.1:3456`; push any result card directly to poi with one click |
| **CLI Mode** | Batch runs, scripting, exact reproducibility | `brainoff <command>` | Full flag control; append `--push-plan` to send results straight to poi |

## Recommended: Using with an AI Assistant

> **Why Recommended**: KanColle quest and routing rules can get intricate (overlapping ship-class / ship-name group / gear-count constraints, multi-gauge kill phases, active branching, LBAS + routing synergy, and cost vs. win-rate/bucket trade-offs). Configuring every option manually is tedious and error-prone. Letting an AI assistant interpret your goal, assemble complete flags, explain confidence intervals and map caveats, and push the optimal plan straight to poi is significantly smoother.

1. In the poi BrainOff panel, click **Install / Manage AI Skill** to install with one click for Claude Code, Antigravity, or Codex — or simply point your AI agent to this repository / plugin directory.
2. Or install via terminal:

```bash
brainoff install-skill claude
# Targets: claude | gemini | codex | all | --dir <target-dir>
```

3. Describe what you want in plain language (e.g., "Build a fleet for 2-5 Surface Counterattack" or "Clear weekly quests together with a 4-2 quest"). The AI will invoke the local simulator, optimize your fleet, and push the plan to poi's one-click filter.

> A portable [SKILL.md](SKILL.md) is bundled at the repository root for any Skill-compatible tool. Whenever the plugin updates through poi, the panel alerts you to sync installed Skills with one click.

## Quick Start (Web UI)

1. Return to the Home Port once in poi and confirm the BrainOff panel shows a fresh exported snapshot.
2. Click **Start & Open Simulator** in the panel to open the local Web UI in your browser (auto-detects browser language, or toggle `中 | 日 | EN` at the top right).
3. Select the target map, optimization objective, and any quest constraints, then click **Run Optimizer**.
4. Click **Push to POI** on a result card (or **+ Append Plan** to queue multiple plans and switch via the plugin panel dropdown).
5. Back in the game:
   - Open **Fleet Composition → Ship Select**: the BrainOff filter is enabled by default — simply click slots #1–#6 in order.
   - Open **Refit → Equipment Select**: each slot automatically filters to the required equipment (free warehouse items first, equipped items on other ships merged below).
   - When sortying to the matching map with the exact fleet and gear, the bottom-left HUD automatically shows recommended formations, active branching, and night battle prompts.

> **Tip**: Click the **BrainOff: ON/OFF** toggle inside the game filter overlay at any time to restore the full native list, or switch between **This Slot / This Ship** filtering.

## Optional: Common CLI Commands

```bash
# Simulate Fleet 1 on 2-2 (3,000 trials)
brainoff sim 2-2 1 3000

# 4-stage global deep optimization and auto-push #1 to poi
brainoff opt 3-4 --global --obj bossS --push-plan

# Minimize composite resource cost per Boss S-rank
brainoff opt 2-2 --global --obj costPerS --min-s 80 --push-plan

# Optimize with quest ship-class / ship-name group constraints
brainoff opt 4-2 --global --obj bossA --s-guard --require-stype "CA>=3,DD>=1"
brainoff opt 2-5 --global --require-group "陽炎|不知火|黒潮>=2"

# Fix the ship roster and optimize equipment, slots, and formations only
brainoff opt 1-6 --global --fix-fleet 1
brainoff opt 1-5 --global --ships "Johnston改,松輪,佐渡,福江" --lock-order

# Target nodes (incl. non-battle reach), weekly kills, and Saury fishing
brainoff opt 7-4 --global --obj nodeS --target-nodes O
brainoff opt 1-5 --global --obj kills --target-stype SS --per-cost
brainoff opt 3-3 --global --preset sanma --per-cost

# Land-Based Air Squadrons (6-4 / 6-5 / 7-4) & Practice (PvP)
brainoff lbas 6-4
brainoff opt 6-5 --global --lbas auto --gauge-left 6

# Support Expeditions (World 5): Fleet 3 Node Support + Fleet 4 Boss Support
brainoff sim 5-5 1 3000 --support-node fleet:3 --support-boss fleet:4
# Auto-compose support during optimization with With/Without comparison
brainoff opt 5-4 --global --support auto

# 5-6 Phase 1 TP Gauge: minimize expected sorties to clear remaining TP
brainoff opt 5-6-1 --global --obj tp --tp-left 280
brainoff pvp 1 5000 --enemy-log latest

# Inspect, switch, remove, or clear POI plans, or launch Web UI standalone
brainoff plan show
brainoff plan use 2
brainoff plan remove 2
brainoff plan clear
brainoff server 3456
```

Run `brainoff --help` to see all available flags.

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `POI_DATA_DIR` | poi user data root directory | Windows: `%APPDATA%\poi`; macOS: `~/Library/Application Support/poi`; Linux: `~/.config/poi` |
| `KC_SNAPSHOT_PATH` | Port snapshot JSON path | `<POI_DATA_DIR>/brainoff/snapshot.json` |
| `KC_PLAN_PATH` | One-click filter plan JSON path | `<POI_DATA_DIR>/brainoff/plan.json` |
| `POI_BATTLE_DIR` | poi battle-detail logs directory (empirical enemy comps & PvP logs) | `<POI_DATA_DIR>/battle-detail` |
| `KC_CACHE_DIR` | Battle log parse cache directory | OS local cache directory under `brainoff` |
| `BRAINOFF_PORT` / `PORT` | Web UI listening port (`127.0.0.1` only, `1..65535`; precedence: `brainoff server <port>` > `BRAINOFF_PORT` > `PORT`) | `3456` |
