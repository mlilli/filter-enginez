---
'@filter-enginez/core': patch
---

A `FilterEngine<Book>` can again be passed where a `FilterEngine<unknown>` is accepted. In 0.3.0 the engine's store
declared `itemKey` as a function property, which TypeScript compares strictly under `strictFunctionTypes`, so an engine
of one item type was no longer assignable to an engine of `unknown`, nor were the reactive adapters' engines that hold
one. Only the type declaration changes.

<!-- markdownlint-disable-file MD041 -->
