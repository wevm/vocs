---
"vocs": patch
---

Fixed server-bundled AI search manifest loading when using Vite 8.3+ by resolving emitted server assets relative to their chunk via `import.meta.url` instead of `import.meta.ROLLUP_FILE_URL_<ref>`.
