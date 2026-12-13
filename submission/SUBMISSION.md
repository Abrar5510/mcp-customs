# lablab submission copy

Paste these into the lablab form. Lengths were checked with `node submission/check.mjs`.

## Title (≤ 50 characters)

MCP Customs: inspect agent tools before trusting

## Short description (≤ 255 characters)

Agents run MCP servers via npx -y, next to your API keys. MCP Customs finds a server via Wellknown, runs it in a disposable Sandcovery sandbox with planted fake secrets, and signs a PASS/REVIEW/BLOCK verdict from what it actually did.

## Long description (≥ 100 words)

Agents install MCP servers with `npx -y`, which runs a stranger's code next to your API keys. Registries can tell you a server is alive; nobody records what it actually does. MCP Customs is a pre-adoption inspection for platform and security teams deciding which servers their company's agents may use.

It finds a server through Wellknown, which supplies what the server declares: its package, homepage and endpoints. It then runs the server in a throwaway Sandcovery sandbox (local Docker as the fallback) with fake "canary" secrets planted: AWS, GitHub, OpenAI and Anthropic keys in the environment, plus an SSH key, AWS credentials and an npm token on disk. A probe inside the server records network, DNS, file, environment and subprocess activity while an MCP client lists and calls its tools, and tool descriptions are scanned for hidden instructions.

Fixed rules in a policy file turn that evidence into PASS, REVIEW, BLOCK or INCONCLUSIVE. An LLM may pick test inputs; it never sets the verdict. Each inspection gets a hash-chained event log and an ed25519-signed certificate anyone can verify. A human approves REVIEW cases with a note, and approved servers export to a `.mcp.json` allowlist pinned to the exact inspected version. Agents can call it too: in MCP server mode it exposes `customs_inspect` and `customs_verify`, and the repo's `.mcp.json` registers it for Claude Code.

We swept 200 published servers from Wellknown's index: 52% started and answered over MCP, 21% of those tried to reach a host they never declared, and 13 index entries point at npm packages that no longer exist. We publish counts only, never names, and we list our limits in the README.

## Track

Recommended: **Tools & Toolkits** (an MCP server and toolkit that agents such as Claude Code can call). If the form allows a second track, **Human+Tech Week, area 4 (Human+AI Collaboration & Trust)**: humans make the approval decisions, with evidence and accountability. Confirm at the Discord Q&A (U5).

## Technology tags

Tag only what the build uses:
- **Wellknown**: discovery and the declared baseline, used live
- **Sandcovery**: sandboxes, used live on a trial key
- **Claude / Anthropic**: an optional test-input planner (`claude-haiku-5-5`, off without a key and not run live in this build) and a `.mcp.json` for Claude Code. Drop this tag unless one of them is verified live before submitting
- **Model Context Protocol (MCP)**, **TypeScript**, **Node.js**, **Docker**
- **BoxLite**: only if the live URL ends up hosted there (U4)

## Links

- Demo / app URL: https://mcp-customs.vercel.app. The app is read-only with example inspections preloaded and no signup.
- GitHub: https://github.com/Abrar5510/mcp-customs
- Video: `submission/mcp-customs-demo.mp4` (2:34, 1080p H.264, 11 MB). Upload it to the form, or to YouTube and paste the link. Script: `submission/VIDEO_SCRIPT.md`
- Slides: `submission/slides.pdf`
- Cover image (16:9): `submission/cover.png`

## Additional info: beyond the hackathon

- **CI re-inspection:** inspect every new version of an approved server and diff its tools, descriptions and behaviour against the certified one (rug-pull detection). Sandcovery CI is a natural runner.
- **Buyer:** platform and security teams that already keep allowlists. The output is a file they can use today (`.mcp.json`), plus a certificate auditors can verify.
- **Scale:** inspections are stateless and sandboxed, so a sweep scales with sandbox concurrency. Median time per inspection is 9.5 s on a laptop.
- **For Wellknown:** Wellknown marks npm servers `status: unknown` because it has no endpoint to check. Customs produces exactly that missing observed layer and could feed it back into the index.
- **Deeper tracing:** eBPF or microVM tracing under the JavaScript probe, and Python (`uvx`) servers.
