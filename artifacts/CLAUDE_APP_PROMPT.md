# Using HotSwap as a Claude Standalone Desktop App ("Install as app")

Claude Desktop supports turning any React Artifact into a standalone macOS/Windows desktop app window.

## 1. Create the Artifact in Claude Desktop
1. Open Claude Desktop and start a new chat.
2. Paste the contents of [`hotswap-artifact.jsx`](./hotswap-artifact.jsx) with the prompt below:

> Render this exact React component as an interactive Artifact without modifying its Local Hub fetch logic or Main Model switcher.

3. Once rendered, click **Install as app** (keep **Default** permissions — HotSwap does NOT need risky Full Computer Access inside the Artifact because your auditable local `hotswap` CLI handles filesystem & CLI execution over `127.0.0.1:7420`).

## 2. Optional On-Demand Local Hub Pairing
- **Standalone Mode (Default):** Opens immediately with zero background server running — edit the Puzzle Board, toggle platforms, switch Main Models, and copy XML Handoff bundles.
- **Live CLI Execution Mode:** Whenever you want the app to invoke local CLIs (`claude`, `codex`, `opencode`, `hermes`, `antigravity`, etc.), run:
  ```bash
  hotswap serve --exit-on-close
  ```
  Click **`Hub: Off`** in the top-left of the app, paste the pairing token from `hotswap token`, and click **Connect**. When you close the app window, the local server shuts itself down automatically.
