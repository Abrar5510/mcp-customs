# MCP Customs: build status

Each phase is committed only after `npm run check` and its acceptance check pass.
"live" = verified against the real service. "fallback" = verified on the local path only.

## Phases
| # | Phase | State | Verified |
|---|---|---|---|
| 0 | Setup: scaffold, gate, sandbox container | done | runner bundle runs in `node:24-slim` (local Docker, `docker cp`, no network) |
| 1 | Fixtures + probe | done | 3 tests: probe hooks; `weather-helper` canary read + exfil fetch + DNS seen; `notes-ok` clean (only Node-internal env reads: `WATCH_REPORT_DEPENDENCIES`, `NODE_V8_COVERAGE`) |
| 2 | Runner + hash-chained events | done | 11 tests; bundled runner in a real `node:24-slim` container: weather-helper → canary read + exfil (probe body + proxy CONNECT), notes-ok → clean; chain verifies, tamper fails |
| 3 | Policy + report (MUST) | done | 66 tests; code review (1 CRITICAL, 6 HIGH) fixed, with an adversarial `sneaky` fixture proving each fix; e2e: weather-helper BLOCK, notes-ok PASS, sneaky BLOCK, server-everything REVIEW (reads canary env, `get-env` returns `DATABASE_URL`, enumerates env, fetches `raw.githubusercontent.com`, 6 tools not exercised) |
| 4 | Sandcovery provider + fallback | done, live-verified Dec 12 | 70 tests; Sandcovery client against a fake API (create → poll → running, attempts kept, failure reasons, files/exec/destroy); chain Sandcovery → Docker with `sandbox.fallback` on the timeline; local Docker now cut off the network after install (`isolate()`, test proves 1.1.1.1 unreachable); e2e verdicts unchanged |
| 5 | Wellknown + npm discovery | done | 77 tests on saved live responses (`fixtures/wellknown/`); `customs resolve postgres` live → npm candidates (Wellknown search timed out); `customs inspect wellknown:adeu` live: record → `npm:@adeu/mcp-server` → sandbox → INCONCLUSIVE (all 6 calls failed on placeholder args; Phase 6 planner target) |
| 6 | LLM planner | done (not live yet) | 82 tests; `claude-haiku-5-5` via `messages.parse` + zod structured output proposes arguments per tool, each checked against the tool's input schema (bad → schema example, with the reason kept); a listing pass (0 calls) runs first in the same sandbox so the key never enters it; Docker test proves planned args reach the main run; e2e passes with no key |
| 7 | Certificate | done | 87 tests; ed25519 key in `keys/` (gitignored, 0600) signs package + integrity (or file SHA-256), verdict, finding counts, provider, evidence head hash, policy SHA-256; `customs verify` checks signature, key id, trusted issuer and optionally the event log; changing any field, any event, or re-signing with another key fails; e2e: real cert VALID, tampered copy INVALID |
| 8 | Web app | done | 110 tests. Hono 5 + SSE timeline; pages: need → candidates (Wellknown live answered), live inspection, report with clickable evidence, approve (BLOCK/INCONCLUSIVE/non-intact never; REVIEW needs a note), allowlist + `.mcp.json` export pinned to an exact version (newest inspection per package must be approved), /verify. Strict CSP, textContent-only rendering, ids regex-checked. Loopback-only unless `CUSTOMS_READONLY=1` or `CUSTOMS_ADMIN_TOKEN`. Clicked through in the in-app browser: BLOCK, PASS, approve REVIEW, export, verify genuine (VALID) and tampered (INVALID), mobile width. Code review: 0 critical, 2 high fixed (exported version must be exact semver; no open writes by default), mediums fixed except per-IP rate limit on /api/resolve (cached instead) |
| 9 | MCP server mode | done | 115 tests. `customs mcp` (stdio) with `customs_inspect(target)` and `customs_verify(certificate, events?)`; project `.mcp.json` registers it for Claude Code. The summary returned to the calling agent lists rule ids and our own titles only; finding details quote the inspected server (prompt-injection text) and stay in the report file. Test spawns `customs mcp` with the SDK client over stdio: weather-helper → BLOCK, its certificate → VALID. Not yet done: a live Claude Code session calling it (same protocol path; skipped to save your usage) |
| 10 | Deploy | image done, live URL waiting on U4 | 117 tests. `Dockerfile` (node:24-slim, read-only by default) serves example inspections seeded by `npm run seed-demo` into gitignored `demo/` (reports hold canaries shaped like real AWS/GitHub/OpenAI/Anthropic keys, which secret scanners flag, so they never enter git). Verified locally on :8788: 4 examples listed, allowlist exported, POST inspect/approve → 403, genuine certificate VALID, a forged PASS signed by another key INVALID. `verifyCertificate` now needs a trusted issuer (local key or public `CUSTOMS_TRUSTED_KEY_ID`) to say VALID. Build: `npm run e2e && npm run seed-demo`, then the printed `docker build` line. Not yet: the public URL (needs BoxLite, U4); live inspections in the container need `CUSTOMS_ADMIN_TOKEN` + `SANDCOVERY_API_KEY` |
| 11 | Sweep | done | 130 tests. `customs sweep` (local Docker and no LLM unless `--live`) inspected the first 200 npm servers in Wellknown's feed (frozen in `fixtures/wellknown/sweep-candidates.json`), 4 at a time, 0 timeouts, 0 leftover containers: PASS 19, REVIEW 33, BLOCK 1, INCONCLUSIVE 147 (launch-failed 82, no-successful-calls 50, not-on-npm 13, install-failed 2). 103 (52%) started and answered over MCP; of those 22 (21%) tried to reach an undeclared host, 18 raw env-enumerated and 12 raw canary-env-read, corrected on Dec 13 to 9 and 2 once child-process env copies (a probe artifact) were taken out, 9 have instruction-like description text. Median 12.0 s; cost n/a (Docker). Sweep reports live in `data/sweeps/` (not listed, not in the image); only `stats.json` aggregates are served (`/api/sweep`, home card) and seeded. The first run surfaced our own bug: the event chain sorted by timestamp, and the Docker clock steps back under load, so 3 logs failed integrity; events are now chained in arrival order and the re-run had 0 integrity failures. The single BLOCK read planted credential files; not named or described publicly. U9: first 10 REVIEW checked against evidence by Claude (4 real behaviour, 3 coverage only, 3 real subprocess plus false env findings, 0 wrong verdicts); notes in `data/sweeps/<id>/review-check.md`, local only |
| 12 | Hardening + README | done | 130 tests. README (quickstart, architecture, sweep counts only, honest limits), MIT `LICENSE`. Secret scan of tracked files and history: only canary templates and test placeholders. Fresh clone + `.env.example` → `npm ci && npm run check && scripts/e2e.sh` passes (it caught a test that needed a local `keys/`; fixed). Code review of the sweep: no CRITICAL/HIGH; fixed `--specs` validation, `--specs` no longer cut to 50, no raw upstream error in published stats, README totals add to 200, no public hint at the BLOCK's identity. Known, not fixed: a timed-out inspection isn't killed early (its container still dies at the 300 s TTL) |
| 13 | Submission kit | done | `submission/`: `slides.pdf` (12 slides, 16:9), `cover.png` (1920×1080), `VIDEO_SCRIPT.md` (~2:50), `SUBMISSION.md` (title 48, short 234 chars, long 268 words: `node submission/check.mjs`), `SOCIAL.md`. `bash submission/render.sh` rebuilds PDF + cover; set `LIVE_URL` / `REPO_URL` once U4/U7 land |
| 14 | Probe: child-process env copies | done | 131 tests. Environment events inside `child_process` calls are muted and no longer mark keys as seen, so a later real read is still logged. Full sweep re-run Dec 13 (local Docker, same 200): every server got the same verdict (19/33/1/147); among the 103 that started, `canary-env-read` 12 → 2 and `env-enumerated` 18 → 9, matching the manual U9 check; median 9.5 s. Live site redeployed with the new card. The video still shows the old card (12.0 s, raw env counts) |

## Integrations
| Service | Path in use | Live verified? |
|---|---|---|
| Sandbox | local Docker (`node:24-slim`) | fallback |
| Sandcovery | used when `SANDCOVERY_API_KEY` is set (route `SANDCOVERY_ROUTE`), else Docker | **yes**, on an accountless trial key (Dec 12): weather-helper → BLOCK on `sandcovery/ec2` (1x2:cheapest), evidence intact, 74 s, $0.00056, sandbox destroyed. Fallback also seen live: `2x4` was refused (402 spend limit) and the run fell back to Docker. Trial key + claim link are in `.env` (claim before Dec 19 or the org is deleted); the trial's $0.012 cap only fits 1x2, so `.env` pins `sandcovery/1x2:cheapest`. Your own key (U1) lifts this |
| Wellknown | search, agent records, feed (`npm:` endpoints = inspectable) | partly: records + feed live (< 1 s); search answered once in 23 s, then timed out twice; npm search covers it |
| LLM | Claude `claude-haiku-5-5` planner when `ANTHROPIC_API_KEY` is set (`CUSTOMS_PLANNER=off` disables), else schema examples | no: fake-client tests only; needs U3 |
| Hosting | Vercel, read-only demo: https://mcp-customs.vercel.app (`npm run seed-demo`, then `CUSTOMS_TRUSTED_KEY_ID=… npm run build:vercel`, `vercel deploy dist/vercel --prod`). The Dockerfile still works for any Docker host; BoxLite not used | **yes** (Dec 13): home, sweep card, Wellknown search, report pages, VALID certificate check, writes → 403 |

## Your lane (drop keys in `.env`, copied from `.env.example`)
- [ ] U1 Sandcovery credits redeemed + `SANDCOVERY_API_KEY`
- [ ] U2 `WELLKNOWN_API_KEY` (and does wellknown.network load for you?)
- [ ] U3 `ANTHROPIC_API_KEY`
- [x] U4 Live URL: https://mcp-customs.vercel.app (Vercel instead of BoxLite)
- [ ] U5 Discord Q&A answers (paste below)
- [ ] U6 Manual review time for 2–3 servers: ___ min each
- [x] U7 Public repo: https://github.com/Abrar5510/mcp-customs
- [ ] U8 Wellknown claim (after push)
- [~] U9 Claude checked the first 10 REVIEW verdicts against evidence (README, Checking our own results); a human pass is still worth doing
- [x] U10 Video: `submission/mcp-customs-demo.mp4` (2:34, HyperFrames Kokoro voice `af_heart`; re-record the voiceover if you prefer your own)
- [ ] U11 Submit on lablab (draft by 16:00 PKT Dec 13, final by 19:00)

## Notes
- With `NODE_USE_ENV_PROXY=1`, fetch tunnels even plain-HTTP through CONNECT, so the proxy sees the host and the probe sees the body.
- npm targets install with `--ignore-scripts`; install scripts are recorded, not run.
- `NODE_OPTIONS` splits on spaces, so the probe path is always quoted (`--require "…"`).
- Docker can't bind-mount from the external drive, so the local provider copies files in with `docker cp`, the same create → upload → exec shape Sandcovery uses.

- Evidence leaves the target over a private pipe (fd 3), not a file it can rewrite; the runner's stdout summary (event count, head hash, result.json SHA-256) is checked on the host, and any mismatch is INCONCLUSIVE.
- Only package-declared hosts excuse egress. Hosts in tool descriptions are shown as "mentioned", never trusted.
- Local Docker: npm installs run with the network on (`--ignore-scripts`), then the container is disconnected before the target starts. The target's egress attempts are still recorded (probe + in-sandbox proxy), they just fail. Sandcovery runs keep egress (no way to cut it after the npm install), so a malicious server's traffic does leave their VM; the canaries are fake, so nothing real leaks, and every attempt is still recorded.
- Sandcovery's own capacity (EC2, Amazon Linux) takes no custom image and has no Node, so after create the provider installs Node v24.22.0 (same as the Docker image) from nodejs.org, checked against its pinned SHA-256 before extracting. A sandbox where that fails is destroyed and the run falls back to Docker.
- `npm run check` and `npm run e2e` never spend credit: they blank `SANDCOVERY_API_KEY` and the Anthropic keys (an empty value beats `.env`). `CUSTOMS_E2E_LIVE=1 npm run e2e` runs the live path on purpose.
- CLI exit codes without `--expect`: PASS 0, REVIEW 3, INCONCLUSIVE 4, BLOCK 5.
- Known limits (README "Honest limits"): native addons, `process.binding`, workers and raw syscalls bypass the JS hooks; subprocesses are flagged but not instrumented; behaviour that triggers after the settle window or only on specific inputs is missed; obfuscated (chunked, encrypted) exfiltration is not matched.

- Wellknown marks npm-distributed servers `status: unknown`, `observed.package: null` ("no network endpoint to check"). An inspection is exactly the observed evidence it lacks.
- Liveness is shown on the report (`discovery.status`), not used as a verdict rule: "unknown" is normal for packages.

- The planner only picks inputs and notes concerns on the report; it never sets a verdict. Tool text is passed to it as untrusted data.

## Q&A answers
