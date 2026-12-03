---
'@filter-enginez/core': minor
'@filter-enginez/worker-bridge': patch
'@filter-enginez/reactive-signals': patch
'@filter-enginez/reactive-rxjs': patch
'@filter-enginez/redux-bridge': patch
---

`engine.applySourceChanges({ upsert, remove })` changes the source data in place. Give the engine an `itemKey` (for
example `(item) => item.id`): an upserted item whose key is already there replaces that item where it stands, a new one
goes on the end, and a removed key's item is dropped. Every answer afterwards is exactly what `setSourceData` with the
resulting array gives, order and working set included, but the bitmaps and text postings already built recheck only the
items that changed instead of being rebuilt from every item, so a query after a small change costs what changed rather
than what is stored. A change that cannot apply (no `itemKey`, two items with one key, a key both upserted and removed,
an `undefined` item) throws a `FilterEngineConfigError` with a `SOURCE_*` code before anything changes. `ItemKey` and
`SourceChanges` are exported.

`FilterEngineAsync` gains an optional `applySourceChanges`, which `wrapInWorker` always provides, so only the changed
items cross to a worker; the worker-backed `engine.core` of both reactive adapters forwards it, and the Redux middleware
routes `forwardToEngine('applySourceChanges', { changes })`.

<!-- markdownlint-disable-file MD041 -->
