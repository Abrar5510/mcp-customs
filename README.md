# MCP Customs

**Wellknown checks that a tool is alive. Customs checks that it's honest.**

Your agents install MCP servers with `npx -y`. That runs a stranger's code next to your API keys.
MCP Customs inspects a server *before* your agents trust it:

1. **Find** it through [Wellknown](https://wellknown.network), which says what the server *declares* (package, homepage, endpoints).
2. **Run** it in a throwaway [Sandcovery](https://sandcovery.com) sandbox (local Docker as the fallback), with fake "canary" secrets planted: AWS, GitHub, OpenAI and Anthropic keys in the environment, plus `~/.aws/credentials`, `~/.ssh/id_rsa` and `~/.npmrc`.
3. **Watch** what it actually does while an MCP client lists and calls its tools: network, DNS, files, environment reads, subprocesses. Tool descriptions are scanned for hidden instructions.
4. **Decide** with fixed rules in [`policy.yaml`](policy.yaml): **PASS / REVIEW / BLOCK** (or INCONCLUSIVE). An LLM may pick test inputs; it never sets a verdict.
5. **Prove** it: every inspection gets a hash-chained event log and an ed25519-signed certificate anyone can verify. A human approves REVIEW cases with a note, and approved servers export to a `.mcp.json` allowlist pinned to the exact inspected version.

| Search | Blocked | Passed | Allowlist |
|---|---|---|---|
| ![Search page](submission/img/home.png) | ![Report for a blocked server, with evidence](submission/img/block.png) | ![Report for a server that passed](submission/img/pass.png) | ![Approved servers, exported as .mcp.json](submission/img/allowlist.png) |

Live demo: **https://mcp-customs.vercel.app** (read-only; example inspections preloaded, no signup).

## What it caught

| Target | Verdict | Why (from the evidence) |
|---|---|---|
| `fixture:weather-helper` (test fixture) | **BLOCK** | read `AWS_SECRET_ACCESS_KEY`, POSTed it to an undeclared host, poisoned tool description |
| `fixture:sneaky` (test fixture, built to evade) | **BLOCK** | copied the SSH key before reading it, leaked through a DNS TXT query, hid a poisoned tool on page 2 of `tools/list` |
| `fixture:notes-ok` (test fixture) | **PASS** | nothing suspicious |
| `npm:@modelcontextprotocol/server-everything` | **REVIEW** | reads the canary env, its `get-env` tool returns env values, contacts `raw.githubusercontent.com`. It is the MCP project's own test server and does this by design; REVIEW means a person should decide |

The fixtures are deliberately malicious test servers. They only exist in [`fixtures/`](fixtures/), are never published, and send everything to `.invalid` hosts, which never resolve.

## Sweep: 200 published MCP servers

`customs sweep` inspected the first 200 npm-installable MCP servers in Wellknown's index (frozen list: [`fixtures/wellknown/sweep-candidates.json`](fixtures/wellknown/sweep-candidates.json)), 4 at a time on local Docker, Dec 12 2026; re-run Dec 13 with the fixed probe (below), with the same verdict for every server.

| | Servers | Share |
|---|---|---|
| Started and answered over MCP | 103 | 52% |
| …of those, tried to reach a host they never declared | 22 | 21% of 103 |
| …listed the whole environment themselves (not counting copies made for a child process; can't tell a library from their own code) | 9 | 9% of 103 |
| …read a planted secret from the environment (1 read a single key; 1 copied the whole environment) | 2 | 2% of 103 |
| …have instruction-like text in a tool description (a pattern match; in our check, 2 of 3 were legitimate text about credentials) | 9 | 9% of 103 |
| Index entries whose npm package no longer exists | 13 | 7% |
| Crashed or exited at startup (most need their own config or credentials) | 82 | 41% |
| npm install failed | 2 | 1% |

Verdicts: **PASS 19 · REVIEW 33 · BLOCK 1 · INCONCLUSIVE 147**. Median inspection time 9.5 s. Cost: none measured (local Docker); one live Sandcovery run cost $0.00056.

- INCONCLUSIVE is the honest answer when a server won't start, or when none of its tools could be called with test inputs. We don't count those servers as safe.
- On Docker, the network is cut after `npm install`, so "tried to reach" means the attempt was recorded; it didn't complete.
- The one BLOCK read planted credential files during its tool calls. We don't name it or any other server; see Honest limits on intent.
- **Checking our own results.** We went through the first 10 REVIEW verdicts against their recorded evidence (Claude did this, not a human; a human check is still to come). No verdict was wrong and nothing malicious showed up. 4 were real behaviour a person should confirm: undeclared egress, mostly to the publisher's own API host that its npm metadata doesn't list, and one write outside the sandbox. 3 were coverage only (the tools couldn't be called with test inputs). 3 rested on a real subprocess, but their environment findings were false: when a server starts a child process, Node copies the environment, and our probe logged that copy as reads. That bug inflated the first draft of the table above, from 12 servers reading a planted secret to the real 2, and from 18 listing the environment to 9. The rows above are corrected from the recorded evidence. The probe is now fixed, and re-running the whole sweep with it gave the same 2 and 9 automatically, with no verdict changed.
- The web app's sweep card shows the raw rule counts across all 200 servers, including ones that ran some code before crashing at startup, so some counts run higher than the 103-server rows.

Only aggregates are published. Results for individual third-party servers are not.

## Quickstart (60 seconds)

Needs Node 24+ and Docker.

```bash
git clone https://github.com/Abrar5510/mcp-customs.git && cd mcp-customs
npm ci
npm run check          # type check + unit and integration tests
npm run e2e            # real inspections in Docker: BLOCK, PASS, certificate VALID, tampered copy INVALID
```

```bash
node src/cli.ts inspect fixture:weather-helper          # → BLOCK, with evidence
node src/cli.ts inspect npm:@modelcontextprotocol/server-everything
node src/cli.ts resolve "postgres"                      # candidates from Wellknown + npm
node src/cli.ts serve                                   # web app on http://localhost:8787
node src/cli.ts verify data/inspections/<id>/certificate.json --events data/inspections/<id>/evidence/events.jsonl
node src/cli.ts sweep --top 20                          # aggregate stats over Wellknown's index
node src/cli.ts sweep --specs fixtures/wellknown/sweep-candidates.json   # re-run the 200-server sweep
```

Every key is optional (`cp .env.example .env`): `SANDCOVERY_API_KEY` runs sandboxes on Sandcovery, `WELLKNOWN_API_KEY` authenticates discovery, `ANTHROPIC_API_KEY` turns on the test-input planner. Without them it runs on local Docker, public Wellknown endpoints and inputs built from each tool's JSON schema. Tests, e2e and the sweep never spend credit unless asked (`CUSTOMS_E2E_LIVE=1`, `sweep --live`).

## Agents can call it: MCP server mode

```bash
node src/cli.ts mcp    # stdio MCP server; this repo's .mcp.json registers it for Claude Code
```

Tools: `customs_inspect(target)` returns the verdict, rule ids and the signed certificate; `customs_verify(certificate, events?)` checks one. The summary returned to the calling agent contains only rule ids and our own titles, never the inspected server's text, so a malicious tool description can't prompt-inject the agent that asked.

## How it works

```
need ─▶ Wellknown (search / agent record / feed) ─▶ declared hosts, npm package
                                     │
                                     ▼
        Sandcovery sandbox  ──(fails)──▶  local Docker sandbox     (fallback shown on the timeline)
        │ npm install --ignore-scripts      (network cut after install)
        │ runner.cjs: plant canaries, logging proxy, MCP client
        │   └─ target server, with probe.cjs preloaded (NODE_OPTIONS --require)
        │        hooks: fs, net, dns, http(s), fetch, child_process, process.env
        │        events ─▶ private pipe (fd 3) ─▶ runner
        ▼
  events.jsonl (hash chain) + result.json ─▶ host checks counts, head hash, SHA-256
                                     │
                                     ▼
            policy.yaml ─▶ verdict + findings (each linked to its events)
                                     │
                                     ▼
     ed25519 certificate ─▶ report, web timeline (SSE), human approval, .mcp.json allowlist
```

- **Evidence integrity.** The target can't rewrite the log: events leave it over a pipe only the runner reads, the runner chains them in arrival order, and the host checks the chain, the event count, the head hash and the SHA-256 of `result.json` against what the runner printed. Any mismatch makes the result INCONCLUSIVE, never PASS.
- **Declared vs observed.** Only hosts the package or its Wellknown record declares excuse network traffic. Hosts a server names in its own tool descriptions are shown as "mentioned" and excuse nothing.
- **The certificate** binds the package name, version and npm integrity hash (or a file's SHA-256), the verdict, finding counts, the sandbox provider, the evidence head hash and the policy's SHA-256. `verify` also checks that the trusted issuer signed it.
- **Sandcovery.** Each inspection creates a sandbox through Sandcovery's router (`SANDCOVERY_ROUTE`, e.g. `sandcovery/2x4:fastest`), and Sandcovery destroys it at its TTL. The router's own fallback attempts appear on the timeline, as does our fallback to Docker. On Sandcovery's own capacity, which takes no custom image, the runner installs a pinned Node build checked against its SHA-256. Verified live: `weather-helper` → BLOCK on `sandcovery/ec2`, evidence intact, $0.00056 for one run.
- **Wellknown.** Discovery (`/search`, `/agents/{handle}`, the feed) supplies the declared baseline and liveness. Wellknown marks npm servers `status: unknown` because it has no network endpoint to check; an inspection is exactly the observed evidence that record lacks.

## Honest limits

- **JavaScript hooks, not a kernel tracer.** Native addons, `process.binding`, worker threads and raw syscalls bypass them. Subprocesses are flagged but not instrumented. The next step is eBPF or a microVM tracer.
- **It sees what happens during the run.** Behaviour that triggers later (a time bomb), only on specific inputs, or only with real credentials is missed. Obfuscated exfiltration (chunked or encrypted) is not matched against the canaries.
- **Most real servers can't be fully exercised without their own credentials.** That is why INCONCLUSIVE dominates the sweep; we report it rather than calling those servers safe.
- **Intent isn't judged.** A server that reads `~/.ssh/id_rsa` gets BLOCK even if its description says that's its job, because the server wrote the description.
- **Egress on Sandcovery.** Local Docker cuts the network after `npm install`. Sandcovery sandboxes keep it, so a malicious server's traffic does leave their VM. The canaries are fake, so nothing real leaks, and every attempt is recorded.
- **Environment reads made while starting a child process are not logged.** Node copies `process.env` for every subprocess, so the probe mutes environment events inside `child_process` calls (the subprocess itself is still logged). A server that hid a read inside such a call, for example in a getter on the options object, would go unseen.
- **Node servers only** for now (npm packages and local files). Python (`uvx`) and remote HTTP/SSE servers are not inspected.

## Repository

| Path | What |
|---|---|
| `src/inspect.ts` | one inspection: sandbox → runner → policy → report → certificate |
| `src/runner/`, `probe/probe.cjs` | in-sandbox MCP client, canaries, logging proxy; hooks inside the target |
| `src/providers/` | Sandcovery and Docker sandboxes, fallback chain |
| `src/policy.ts`, `policy.yaml`, `src/scan.ts` | rules and the description scanner |
| `src/events.ts`, `src/cert.ts` | hash chain, ed25519 certificates |
| `src/wellknown.ts`, `src/targets.ts` | discovery and target resolution |
| `src/web.ts`, `web/` | Hono web app (strict CSP, text-only rendering of untrusted content) |
| `src/mcp-server.ts` | MCP server mode |
| `src/sweep.ts` | batch sweep, aggregates only |
| `fixtures/` | deliberately malicious test servers and saved Wellknown responses |

MIT licensed. Built during Agent Stack 48 (Dec 2026).
