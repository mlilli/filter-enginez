---
'@filter-enginez/core': patch
---

Building the text index's one-, two- and three-character postings leaves almost nothing for the garbage collector, and
takes 30–50% less time in Node. The build made a string for every character of every item and a `Set` for each item;
WebKit frees such garbage late, and in a page that already holds a lot it can stay. In WebKit, with 50,000 items of
about 34 characters, `acceleration.textIndex: 'on'` and 500 MB of other data in memory, the first searches of each
length took the page from about 580 MB to 1,226 MB, and it was still at 1,202 MB three seconds later; they now peak at
599 MB. Fuzzy search reads the three-character postings too, so it gains too. No answer changes.

<!-- markdownlint-disable-file MD041 -->
