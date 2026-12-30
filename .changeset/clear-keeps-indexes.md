---
'@filter-enginez/core': patch
---

`clearRules()`, `reset()` and `loadConfig()` keep the indexes built from the source data (text postings, field indexes,
the R-tree) and free only the rules' bitmaps, as `removeRule()` does. They used to drop the indexes too, so the next
search after each one paid for a build again: about 43 ms for one character, 85 ms for two and 105 ms for three over
50,000 items with `acceleration.textIndex: 'on'`, against under 0.1 ms now. No answer changes.

The indexes hold their memory until `setSourceData` replaces the data or `destroy()` ends the engine; clearing the rules
no longer gives it back.

For code that reaches below the engine: `BitmapIndex.invalidateAllRules()` frees every rule's bitmap and keeps the
indexes. `BitmapIndex.clear()` still drops both.

<!-- markdownlint-disable-file MD041 -->
