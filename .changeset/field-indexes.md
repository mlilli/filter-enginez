---
'@filter-enginez/core': minor
---

Changing a value or range filter now costs about what it returns instead of a pass over every item. A new acceleration
axis, `acceleration.fieldIndex` (`'auto'` by default, `'on'`, `'off'`), keeps each field's values with their items:
`InSetRule`, `InSetofSetsRule`, `ValueRule` and `BooleanRule` read their bitmap from the field's value postings, and
`RangeRule`, `NumericComparisonRule` and `DateRangeRule` (day and Date mode) from its values kept in order. `'auto'`
scans for a field's first rule and builds the index for its second, so a filter set once costs what it did. Rules share
a field's index when they share its extractor, a path or the same function; a function written inline in each rule is
scanned as before.

With `acceleration.textIndex: 'on'`, `TextSearchRule` in `'tokenized'`, `'substring'`, `'exact'`, `'startsWith'` and
`'endsWith'` mode narrows to the items holding every trigram of the query and matches only those, against text the index
keeps folded. The first search builds the index, which over long text costs many scans, so under `'auto'` these modes
scan as before.

Every answer is exactly the predicate's: a rule an index cannot answer exactly (a subclass, a config changed to a shape
the index cannot compare) is evaluated item by item. The indexes keep up with `applySourceChanges`, and serve the bitmap
path, so they are in effect only while bitmaps are engaged. `FieldIndexMode` and `FIELD_INDEX_AUTO_THRESHOLD` are
exported.

The temporary bitmaps the engine makes while answering, and the postings of an index that new source data replaces, are
now freed at once rather than at garbage collection: replacing a large source array again and again with a text index in
use could run out of WebAssembly memory. An index built for an extractor no rule uses any more can be collected.

<!-- markdownlint-disable-file MD041 -->
