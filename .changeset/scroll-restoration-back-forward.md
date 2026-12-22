---
"vocs": patch
---

Fixed scroll restoration on back and forward navigation, which returned to the top of the page because the new page's scroll reset was saved under the previous path. The first load no longer scrolls to the top either, so a reader who scrolled before the page hydrated keeps their place.
