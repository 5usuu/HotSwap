# HotSwap

> **Desktop app (Windows):** run `bun scripts/build-exe.mjs` once. It creates `dist/HotSwap.exe`, a
> single file that needs no Bun, Node, terminal or token: double-click to open, close the window
> to stop everything. Start-up problems are written to `~/.hotswap/app.log`.

**Turn every AI coding agent into a stateless, hot-swappable puzzle piece.**

Switch mid-task between **Claude Code, Codex CLI, Antigravity, Cursor, OpenCode, Hermes Agent, Gemini CLI, Windsurf, Cline, and web chatbots** in any direction—or let a Main Model orchestrate specialists in the same Control Room—without losing context, architectural decisions, dead ends, or in-flight diffs.

## Why HotSwap?
- **All-Directional Hot-Swapping:** Works between any combination of agents (`Claude -> Codex -> OpenCode -> Hermes -> Antigravity -> Cursor -> Claude`).
- **Crash & Rate-Limit Proof:** Lifecycle hooks (`SessionStart`, `Stop`, `PreCompact`, `SessionEnd`) snapshot `git` diffs and secret-redacted `.jsonl` transcript tails automatically. If an agent crashes mid-edit, `HANDOFF.md` flags `STALE_AFTER_EDITS` and hands the incoming agent the exact delta.
- **Main Model Icon Switcher:** Switch which platform leads the next turn with one click directly above the input bar.
- **Connected Platforms Sidebar:** Live session/project usage bars, cooldown badges, editable specialty tags, and instant **On/Off toggles**.
- **Capability-Based Orchestration + Plan First:** Main Model proposes a Delegation Plan assigning subtasks to the best-matched enabled specialists (e.g., frontend to `@antigravity`, tests to `@codex`, security audit to `@hermes`), with 1-click **Approve & Dispatch** (toggleable to Auto-Delegate or Solo).
- **Parallel Isolated Git Worktrees:** Parallel delegated writers execute in temporary git worktrees and merge back cleanly (with Main Model auto-resolution on conflicts).
- **Optional On-Demand Localhost:** Zero background daemon by default. Use `hotswap ui` or `hotswap serve --exit-on-close` only while your Control Room or Claude Standalone Artifact App is open.

## Quickstart (Plug & Play)

### Option A — 1-Click Standalone Desktop App (Recommended)
Double-click **`HotSwap.vbs`** (or run `hotswap app`).
- Silently starts the local Hub in the background (no lingering terminal window).
- Opens the frameless **HotSwap Control Room** already paired and connected (zero token pasting).
- Automatically shuts down the local Hub ~2.5 seconds after you close the window.
- On Windows, run `Pin-to-Desktop.cmd` (or `hotswap shortcut`) to put a **HotSwap** icon on your Desktop.

### Option B — CLI & Lifecycle Hooks

```bash
# 1. Initialize HotSwap skills & hooks in a repo (or pass --global for all projects)
hotswap init --project

# 2. Check status, connected platforms & CLI probes
hotswap status
hotswap agents

# 3. Export a handoff bundle for any web chatbot (Claude.ai, ChatGPT, Gemini Web)
hotswap pack --format xml --copy

# 4. Launch the standalone desktop app (or browser UI) on demand
hotswap app
```

## Runtime Files (Auto-Excluded from Git)
Inside any repository, HotSwap stores task memory in `.hotswap/` and automatically registers `.hotswap/` in `.git/info/exclude`:
- `.hotswap/STATE.md` — Active Goal, Exact Cursor, Plan Progress, Decisions, Dead Ends
- `.hotswap/HANDOFF.md` — Compiled token-budgeted handoff brief + Live Enabled Roster
- `.hotswap/board.jsonl` — Unified `@mention` room history
- `.hotswap/workspace.patch` & `transcript-tail.md` — Secret-redacted crash/exit safety net
- `.hotswap/telemetry.json` & `history.jsonl` — Freshness state & chain-of-custody log

## License
MIT
