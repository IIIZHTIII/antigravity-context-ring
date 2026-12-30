# Context Ring

> [!IMPORTANT]
> **This repository has moved into the unified monorepo [`IIIZHTIII/antigravity-orbit`](https://github.com/IIIZHTIII/antigravity-orbit)** (hosting `memory-atlas`, `context-ring`, `usage-pulse`, `codex-bridge`, plus local ONNX & Codex shared-memory companions, with selective single-plugin install). This standalone repo is archived read-only to preserve existing links.

> [简体中文 README](README.md) · Zero-dependency native plugin for **Google Antigravity** (prebuilt bundles + full TypeScript / React source)

A minimalist DeepSeek-Harness-inspired context-window gauge side panel paired with a **0-token threshold reminder hook** for Google Antigravity. Track real conversation token usage, hard model limits, breakdown, and growth curve before context degradation hits.

## Features

- **Live Context Gauge**: Tracks active Antigravity session token usage against model hard context limits in real time.
- **Breakdown & Trend Curve**: Visualizes token composition, per-turn growth rate, and estimated remaining turns.
- **Zero-Token Reminder Hook**: Runs locally on `PostInvocation` to notify you when thresholds are crossed without injecting anything into the LLM prompt.
- **Customizable Thresholds & Themes**: Configure warning/critical percentages and light/dark appearance with quick `/compact` actions.

## Requirements

- **Google Antigravity** Desktop (2.0+)
- **Node.js ≥ 22.5** (Node 24 LTS recommended)

## Quick Install (Prebuilt, No Compilation Required)

### Option 1: One-Line Installer (Recommended)

**Windows (PowerShell)**
```powershell
irm https://raw.githubusercontent.com/IIIZHTIII/context-ring/main/scripts/install.ps1 | iex
```

**macOS / Linux**
```bash
curl -fsSL https://raw.githubusercontent.com/IIIZHTIII/context-ring/main/scripts/install.sh | bash
```

### Option 2: Download Release ZIP

1. Download `context-ring-plugin.zip` from [Latest Release](https://github.com/IIIZHTIII/context-ring/releases/latest) and extract it.
2. On Windows, double-click **`一键安装_Windows.bat`** (or run `./install.ps1`). On macOS / Linux, run `bash ./install.sh`.
3. Alternatively, copy the extracted `context-ring/` folder into `~/.gemini/config/plugins/context-ring`.

### Option 3: Direct Git Clone (Prebuilt bundles are included at repo root)

```bash
git clone https://github.com/IIIZHTIII/context-ring.git ~/.gemini/config/plugins/context-ring
```

Open or restart Antigravity, ensure the plugin is enabled under **Plugins / Customizations**, and launch it from the **side pane `+` button**, the **sidebar**, or by typing `/context-ring`.

## Build from Source

```bash
git clone https://github.com/IIIZHTIII/context-ring.git
cd context-ring
npm install
npm run typecheck
npm run build      # Rebuilds and syncs ui/app.html and server/index.mjs / hooks/context_hook.mjs
npm run verify     # Runs self-contained MCP smoke tests in a temporary directory
npm run deploy     # Deploys clean runtime files to ~/.gemini/config/plugins/context-ring
```

## Privacy & Local Storage

- All data stays locally under `~/.gemini/antigravity/plugin_data/`. Nothing is sent to external servers.
- The hook only reads local Antigravity transcript token metadata and never mutates conversation logs.

## Companion Antigravity Plugins

- **[Memory Atlas](https://github.com/IIIZHTIII/memory-atlas)**: Local SQLite long-term memory with 3D Neural Brain & 2D Knowledge Graph
- **[Usage Pulse](https://github.com/IIIZHTIII/usage-pulse)**: GitHub-style monthly token usage heatmap & model breakdown

## Changelog

### v1.3.0 (2026-12-30)
- **Verbatim User-Constraint Pinning in Multi-Compact**: `shared/multi_compact.ts` scans all user turns before pruning to pin red-line constraints, prohibitions, and temporary exceptions (exempt from turn pruning and 240-char truncation) into a dedicated top-level verbatim section of the compact bundle.
- **200K Cognitive-Focus Soft Reminder for Large Windows**: Added configurable `warnTokens` (default `200,000`, `0` to disable) for large-window (`≥320K`) models — emits a gentle 0-token focus reminder at 200K with `+60K` cooldown without suppressing the `70%` warning threshold.

### v1.2.0 (2026-12-30)
- **Massive Polling Speedup & Zero-SQLite Fast Hook**: Added `busy_timeout`, single-pass SQL scan, and DB/WAL caching in `project_catalog.ts`, `mtime/size` snapshot caching in `analyzer.ts`, lightweight `activeOnly` polling, and debounced slider updates; split out zero-SQLite `shared/analyzer_fast.ts` for ultra-fast `PostInvocation` hook execution.
- **Accurate Model Limits & Token Breakdown**: Calibrated latest Gemini / Claude model context limits with prefix overrides and auto-calibration; upgraded token breakdown to incremental `PLANNER_RESPONSE` deltas + media payload awareness while preserving historical checkpoint curves.
- **Upload Traffic Hints & Safety Fixes**: Added per-step upload payload estimation and historical screenshot bloat warnings, one-click "Select project ≥40%" in multi-compact, atomic `hook_state.json` writes, accurate sub-agent filtering (`turns === 0 && plannerCalls > 0`), and fixed pinned-session targeting on single-session handover.
- **Smarter Multi-Compact Budgets**: Allocates per-turn character budgets with head+tail truncation markers and FTS5 Memory Atlas reconciliation in `shared/multi_compact.ts`.

### v1.1.0 (2026-12-29)
- **Multi-Session Merge**: Added `app_prepare_multi_compact`, `shared/multi_compact.ts`, `shared/project_catalog.ts`, and a CLI bundle script to merge multiple sessions chronologically with optional Memory Atlas reconciliation.
- **Sub-session & Side-Chat Isolation**: Automatically filters `run_workflow` worker sub-sessions and isolates quote-forked side chats into their own pool with project grouping.
- **UI & Skill Updates**: Enhanced multi-merge UI in `App.tsx` / `styles.css` and updated `SKILL.md`.

## License

[MIT](LICENSE) © 2026 IIIZHTIII
