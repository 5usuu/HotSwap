# Contributing to HotSwap

HotSwap is zero-dependency ESM JavaScript (`Node >= 18` & `Bun 1.x`).

## Adding a New Agent Adapter
1. Create `src/adapters/<agent>.mjs` implementing:
   - `id`, `platformId`, `name`
   - `normalizeHookPayload(rawPayload, eventArg)` -> `{ agentId, event, sessionId, cwd, transcriptPath, error }`
   - `formatHookResponse(event, context)` -> `{ exitCode, stdout }`
   - `parseTranscript(transcriptPath, maxTurns)`
   - `install({ scope, projectRoot })` & `uninstall({ scope, projectRoot })`
2. Register the adapter in `src/adapters/index.mjs` and add default platform metadata in `src/core/constants.mjs` + headless runner invocation in `src/runners/registry.mjs`.
3. Add test coverage in `tests/run.mjs` and run `bun test`.
