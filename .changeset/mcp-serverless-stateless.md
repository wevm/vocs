---
"vocs": minor
---

Fixed `/api/mcp` on serverless hosts (such as Vercel) by bundling rendered Markdown documentation into the server output via `virtual:vocs/mcp-docs` and switching `/api/mcp` to stateless Streamable HTTP (`WebStandardStreamableHTTPServerTransport`). Removed the in-memory session store, deprecated HTTP+SSE transport, and `/api/mcp/messages` route so only `POST /api/mcp` is exposed.
