---
'@filter-enginez/core': minor
---

With `acceleration.textIndex: 'on'`, a substring search of one or two characters is answered from the index instead of a
scan, so a type-ahead is fast from its first letter. The text index now keeps the items holding each run of one and two
characters beside its trigrams. A `'substring'` query of up to three characters, or a `'tokenized'` one whose every
token is that short, is read straight from those lists, with no text matched. `'exact'`, `'startsWith'` and `'endsWith'`
queries that short are narrowed by them too. The first search of each length builds its lists, which over long text
costs many scans; `applySourceChanges` keeps them current, and `setSourceData` starts them over. Under `'auto'` these
modes scan as before.

`getResultCount()` and the store's `resultCount` count matches from the bitmaps without listing them, and listing them
takes less time than it did.

A rule's bitmap is freed as soon as the rule or the source data is replaced, instead of when the garbage collector gets
to it. A long loop that changed a rule without ever yielding could run out of WebAssembly memory. If you keep a bitmap
from `BitmapIndex.getBitmap()`, `clone()` it: once replaced, it reads as empty.

For code that reaches below the engine: `InternalStore.setResultsAccelerator` takes an object with `tryComputeResults`
and `tryCountResults` (a `BitmapIndex` is one) in place of a function, and `TextInvertedIndex.queryEveryTrigram` is now
`queryEveryGram`, which takes grams of one to three characters.

<!-- markdownlint-disable-file MD041 -->
