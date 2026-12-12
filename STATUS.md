# MCP Customs: build status

Each phase is committed only after `npm run check` and its acceptance check pass.
"live" = verified against the real service. "fallback" = verified on the local path only.

## Phases
| # | Phase | State | Verified |
|---|---|---|---|
| 0 | Setup: scaffold, gate, sandbox container | done | runner bundle runs in `node:24-slim` (local Docker, `docker cp`, no network) |
| 1 | Fixtures + probe | done | 3 tests: probe hooks; `weather-helper` canary read + exfil fetch + DNS seen; `notes-ok` clean (only Node-internal env reads: `WATCH_REPORT_DEPENDENCIES`, `NODE_V8_COVERAGE`) |
| 2 | Runner + hash-chained events | done | 11 tests; bundled runner in a real `node:24-slim` container: weather-helper → canary read + exfil (probe body + proxy CONNECT), notes-ok → clean; chain verifies, tamper fails |

## Integrations
| Service | Path in use | Live verified? |
|---|---|---|
| Sandbox | local Docker (`node:24-slim`) | fallback |
| Sandcovery | not wired yet (Phase 4) | no |
| Wellknown | not wired yet (Phase 5); API did not answer at 07:32 PKT Dec 12 | no |
| LLM | not wired yet (Phase 6) | no |
| Hosting | not wired yet (Phase 10) | no |

## Your lane (drop keys in `.env`, copied from `.env.example`)
- [ ] U1 Sandcovery credits redeemed + `SANDCOVERY_API_KEY`
- [ ] U2 `WELLKNOWN_API_KEY` (and does wellknown.network load for you?)
- [ ] U3 `ANTHROPIC_API_KEY`
- [ ] U4 BoxLite Cloud account + `BOXLITE_API_KEY`
- [ ] U5 Discord Q&A answers (paste below)
- [ ] U6 Manual review time for 2–3 servers: ___ min each
- [ ] U7 Empty public GitHub repo URL: ___
- [ ] U8 Wellknown claim (after push)
- [ ] U9 Hand-check 10 REVIEW verdicts from the sweep
- [ ] U10 Record the video
- [ ] U11 Submit on lablab (draft by 16:00 PKT Dec 13, final by 19:00)

## Notes
- With `NODE_USE_ENV_PROXY=1`, fetch tunnels even plain-HTTP through CONNECT, so the proxy sees the host and the probe sees the body.
- npm targets install with `--ignore-scripts`; install scripts are recorded, not run.
- `NODE_OPTIONS` splits on spaces, so the probe path is always quoted (`--require "…"`).
- Docker can't bind-mount from the external drive, so the local provider copies files in with `docker cp`, the same create → upload → exec shape Sandcovery uses.

## Q&A answers
