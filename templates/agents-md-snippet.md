<!-- hotswap:start -->
## HotSwap Continuity Protocol
- If `.hotswap/HANDOFF.md` exists and `.hotswap/STATE.md` is `active` or `paused`, read `.hotswap/HANDOFF.md` before starting work and resume directly from **Exact Cursor -> Next Atomic Action**.
- When switching agents, pausing, or completing milestones, update `.hotswap/STATE.md` (Goal, Exact Cursor, Plan Progress, Decisions, Dead Ends) and run `hotswap snapshot` if available.
<!-- hotswap:end -->
