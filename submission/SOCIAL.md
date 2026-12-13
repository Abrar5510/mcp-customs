# Social post drafts (post after submitting; replace the links)

Counts only. Never name a third-party server from the sweep.

## X (≤ 280 characters)

We ran 200 published MCP servers in throwaway sandboxes with fake API keys planted. 52% started; 21% of those tried to reach a host they never declared. MCP Customs inspects a server before agents trust it. #AgentStack48 with Wellknown + Sandcovery. https://mcp-customs.vercel.app

## LinkedIn

Your agents install MCP servers with `npx -y`. That runs a stranger's code next to your API keys.

For Agent Stack 48 I built MCP Customs: a pre-adoption inspection for MCP servers. It finds a server through Wellknown, runs it in a disposable Sandcovery sandbox with fake secrets planted, records what it actually does, and returns PASS, REVIEW or BLOCK from fixed rules, with a signed certificate. A person approves the grey areas, and approved servers export to an allowlist pinned to the exact version.

We swept 200 published servers:
- 52% started and answered over MCP in a clean sandbox
- 21% of those tried to reach a host they never declared
- 13 index entries point at npm packages that no longer exist

We publish counts only, never names. Demo: https://mcp-customs.vercel.app · code and the honest limits: https://github.com/Abrar5510/mcp-customs

## Discord (event channel)

Submitted **MCP Customs**: inspect an MCP server in a throwaway Sandcovery sandbox with planted fake secrets before your agents use it. Wellknown for discovery, fixed rules for the verdict, a signed certificate, and an MCP server so agents can ask first. We swept 200 servers from Wellknown's index (counts in the README). Live demo: https://mcp-customs.vercel.app · repo: https://github.com/Abrar5510/mcp-customs
