---
'@filter-enginez/core': patch
---

With `acceleration.textIndex` engaged, a `FuzzySearchRule` with several `keys`, or at a threshold above about 0.2, is
narrowed by the text index before Fuse confirms it. A candidate shares enough of the query's trigrams, or bigrams where
no trigram count proves anything, and holds one of `e + 1` disjoint pieces of the query. A multi-key rule reads one
index per key, over the text Fuse searches under that key, and keeps the items any key admits. No Fuse match is dropped:
a fuzz test holds both conditions, at both gram lengths and across keys, to the installed Fuse.

A blank fuzzy query, which Fuse matches against every item, and a case-sensitive query holding `Σ` or `İ`, whose
lowercase is not character by character, are answered by the Fuse scan.

<!-- markdownlint-disable-file MD041 -->
