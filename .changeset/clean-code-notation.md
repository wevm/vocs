---
"vocs": patch
---

Rewrote Shiki notation in Markdown output (page `.md` files, `llms-full.txt`). Diff notation (`// [!code ++]`, `// [!code --]`) now becomes a `diff` code block with `+` and `-` lines, so a reader that copies the code no longer gets both the removed and the added lines. Presentation-only notation (`hl`, `focus`, `word`, `collapse`, …) and twoslash directives (`// ---cut---`, `// @noErrors`, `// ^?`) are removed; `// @filename` and the code above a cut stay.
