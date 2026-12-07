---
"vocs": patch
---

Fixed Twoslash hover docs dropping `{@link}` tags. `{@link Foo}` and `{@linkcode Foo}` now render as `Foo` in code, `{@linkplain Foo}` and `{@link Foo | text}` render their text, and URL targets render as links.
