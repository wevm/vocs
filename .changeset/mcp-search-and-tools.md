---
"vocs": minor
---

Improved MCP documentation tools:

- Upgraded `search_docs` keyword fallback from an exact-substring scan to Unicode-aware MiniSearch (honoring `search.index` / `search.query` `tokenize` and `processTerm` hooks) with prose paragraph snippets (fenced code blocks stripped), an optional `limit` parameter (`1..20`), and canonical `url` values when `baseUrl` is configured.
- Updated `list_pages` to return `{ path, title, description?, url? }` objects instead of bare path strings.
- Updated `read_page` to accept `.md`/`.mdx` paths, `basePath`-prefixed paths, and full same-origin URLs.
- Added read-only tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) to `list_pages`, `read_page`, and `search_docs`, and included `config.title` in `McpServer` server info.
