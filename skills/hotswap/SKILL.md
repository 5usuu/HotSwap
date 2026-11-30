---
name: hotswap
description: Universal all-directional agent hotswap, cognitive checkpointing, and multi-agent relay protocol. Use when starting, pausing, resuming, checkpointing, handing off, or collaborating with another AI coding agent via .hotswap/.
---

# HotSwap Universal Agent Protocol

This project uses **HotSwap** (`.hotswap/`) as a shared, agent-agnostic working-memory bus so any AI agent (Claude Code, Codex CLI, Antigravity, Cursor, OpenCode, Hermes, Gemini CLI, or custom agents) can take over or collaborate without losing state.

## Modes

### 1. RESUME (When entering a repo or starting a session)
1. Check `.hotswap/HANDOFF.md` (or `.hotswap/STATE.md`).
   - If `status: completed` or no `.hotswap/STATE.md` exists, proceed normally with the user's request.
2. If an active/paused handoff exists:
   - Check the **Freshness** badge:
     - `FRESH`: Trust `STATE.md` and begin directly from **Next Atomic Action**.
     - `STALE_AFTER_EDITS` or `NO_COGNITIVE_STATE`: Files changed after the last checkpoint. Inspect `.hotswap/workspace.patch`, `.hotswap/transcript-tail.md`, and `git status` before editing so you do not overwrite in-flight work.
   - Update `updated_by` in `.hotswap/STATE.md` frontmatter to your agent ID.
   - Give a concise 2–3 line confirmation of where you are resuming and execute **Next Atomic Action** immediately without re-asking settled questions.

### 2. CHECKPOINT (During multi-step work)
Update `.hotswap/STATE.md` concisely (keep it under 120 lines) whenever you:
- Establish or change the task plan
- Complete a milestone or verify a test suite
- Make a non-obvious architectural decision (record **why** in `Decisions & Rationale`)
- Hit a dead end or failing approach (record it in `Dead Ends` so the next agent never wastes turns retrying it)

Always update `workspace_hash` or run `hotswap snapshot --agent <your-id>` after major milestones if hooks are not active.

### 3. HANDOFF (When pausing, switching agents, or hitting limits)
1. Flush your final mental model into `.hotswap/STATE.md` with an unambiguous **Next Atomic Action** (file path, symbol, or exact command).
2. Run `hotswap pack` (or `hotswap pack --format xml --copy` to move into a web chatbot).
3. Tell the user the handoff is ready.

### 4. RELAY (Multi-Agent Collaboration via `@mentions`)
When operating inside a HotSwap Room (`hotswap say` / `hotswap ui` / Claude App):
- Check the **Live Enabled Platforms & Specialties** table in `HANDOFF.md`.
- Delegate specialized subtasks (e.g., frontend UI, test suites, security audit) only to **enabled, non-cooldown** agents by mentioning `@<agent-id>` with exact file paths and acceptance criteria.
- If **Plan First** is active, present a fenced `hotswap-plan` JSON block:
  ```json
  {
    "summary": "Brief delegation plan summary",
    "steps": [
      { "id": "s1", "agent": "antigravity", "task": "Build UI component", "mode": "write", "parallelGroup": "g1" },
      { "id": "s2", "agent": "codex", "task": "Write API & unit tests", "mode": "write", "parallelGroup": "g1" }
    ]
  }
  ```
- Tag `@user` when the entire goal is verified and ready for human review.
