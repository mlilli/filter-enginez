---
'@filter-enginez/core': patch
---

`rule instanceof DateRangeRule` narrows `rule.config` to `DateRangeConfig`, either mode's config, instead of `any`.
TypeScript gives a generic class's type parameters `any` through `instanceof`, so `config` read after the check was
`any`: nothing about it was type-checked, and `no-unsafe-*` lint rules flagged every use. `DateRangeRule` now declares a
static `[Symbol.hasInstance]` with a type predicate, so the narrowing is exact: a subclass narrows to the subclass, and
`config.mode` tells the two modes apart. The check at run time is unchanged: an instance of the class or a subclass, by
prototype chain. A cast such as `(rule as DateRangeRule<DateRangeConfig>).config` is no longer needed.

<!-- markdownlint-disable-file MD041 -->
