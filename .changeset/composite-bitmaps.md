---
'@filter-enginez/core': patch
---

With bitmaps engaged, a `CompositeRule` is answered from its children's bitmaps: `and` as the intersection, `or` as the
union, `not` as the complement against the live items. Each child reaches the index that serves it, so a
`FuzzySearchRule` nested in `or(...)` / `and(...)` gets its candidates from the text index and is confirmed by Fuse only
among the rows its siblings kept, and a value or range rule inside a composite reads its field index. A child no index
serves is checked only on the rows its siblings left undecided. This holds for a composite registered with `addRule`, an
expression set with `setExpression`, filter groups with `composition: 'or'`, and `simulate()` with `withExpression`; a
narrowed working set is answered by the evaluator. The answers are the evaluator's: a random sweep over and / or / not
trees holds them to it.

<!-- markdownlint-disable-file MD041 -->
