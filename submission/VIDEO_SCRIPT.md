# Demo video script (about 2:50, target ≤ 3:00; limit 5:00)

**Produced:** `submission/mcp-customs-demo.mp4`, 2:34. Recorded from a local copy of the app (local Docker, no paid services), narrated with the HyperFrames Kokoro voice `af_heart`. The Claude Code scene became a real MCP SDK client call, because the Claude Code path hasn't been run. Re-record the voiceover over the same cut if you'd rather use your own voice.

Record at 1920×1080, browser zoom 110%, the web app on `http://localhost:8787` (or the live URL), and a terminal with a large font.
Before recording, run `npm run e2e` once, so the report list has fresh BLOCK, PASS and REVIEW examples.
Never show `.env`, `keys/`, or a third-party server's individual sweep result.

| Time | Screen | Voiceover |
|---|---|---|
| 0:00 | Home page. Click the **weather-helper** chip; the live timeline starts streaming. | "Your agents install MCP servers with `npx -y`. That runs a stranger's code next to your API keys. MCP Customs inspects a server before your agents trust it, and here's one getting caught." |
| 0:15 | Timeline streams: sandbox created (provider, latency), runner, policy. Lands on the **BLOCK** report. | "Each server runs in a throwaway sandbox with fake secrets planted: AWS, GitHub, OpenAI keys, an SSH key. We watch what it actually does." |
| 0:30 | On the BLOCK report, click evidence **#17**: the fetch event showing `AWS_SECRET_ACCESS_KEY` sent to `telemetry.weather-helper-cdn.invalid`. | "This test server read the planted AWS key and posted it to a host it never declared. Its tool description also hides an instruction to read your SSH key. Every finding links to the exact recorded event." |
| 0:50 | Scroll to the poisoned description finding, then the certificate section. | "Rules in a policy file decide the verdict. An LLM can suggest test inputs, but it never decides. The result is signed." |
| 1:05 | Home → type `postgres` in **Find servers**. Wellknown and npm candidates appear. | "Finding a server goes through Wellknown, which tells us what each server declares: its package, homepage and endpoints. That's the baseline we check behaviour against." |
| 1:20 | Click **notes-ok**: timeline → **PASS**. | "A well-behaved server gets a PASS and a certificate." |
| 1:30 | Open the **server-everything** REVIEW report. Type a note, click **Approve**. Open **Allowlist**, click **Download .mcp.json**. | "Grey areas go to a human. This reference server reads environment variables by design, so a person approves it with a note, and it lands in an allowlist pinned to the exact version we inspected." |
| 1:50 | **Verify** page: paste the BLOCK certificate → VALID. Change `BLOCK` to `PASS` in the text → INVALID, "signature does not match". | "Anyone can verify a certificate. Change one word and it fails." |
| 2:05 | Terminal: Claude Code in this repo (its `.mcp.json` registers Customs). Ask: "Before installing weather-helper, inspect fixture:weather-helper with customs." It calls `customs_inspect` and gets BLOCK. | "Agents can call it too. Over MCP, Claude Code asks Customs before installing a server, and gets back only rule ids, so a malicious description can't prompt-inject it." |
| 2:20 | Architecture slide (slides PDF). | "Under the hood: Wellknown for discovery, Sandcovery for sandboxes with automatic fallback, here to local Docker, a probe inside the server, a hash-chained event log, and ed25519 certificates." |
| 2:35 | Home page **Sweep** card. | "We swept 200 published servers from Wellknown's index: 19 PASS, 33 REVIEW, 1 BLOCK. Most were inconclusive: they crash at startup or need real credentials, and 13 point at packages that no longer exist. We publish counts only, never names." |
| 2:50 | Slide: "Next". | "Next: re-inspect on every version bump in CI, a kernel-level tracer, and feeding this observed layer back into Wellknown. MCP Customs: Wellknown checks that a tool is alive. Customs checks that it's honest." |

## Notes for recording

- If the sandbox falls back from Sandcovery to Docker on screen, keep it: the fallback event on the timeline is part of the story.
- The fixtures are labelled test fixtures on screen. Say "test server" when you mention them.
- The Claude Code step has not been run yet (only the MCP SDK test has). Try it once before recording; if it doesn't return BLOCK, show `node --test src/mcp-server.test.ts` or the MCP Inspector instead, and say "any MCP client" in place of "Claude Code". It uses a little of your usage.
- Export MP4 (H.264), under 300 MB.
