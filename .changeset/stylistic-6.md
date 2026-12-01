---
'@filter-enginez/eslint': patch
---

The shared configs run on `@stylistic/eslint-plugin` 6. Their rules and options are unchanged; none of them uses a rule
or option that version removed. Version 6 checks some code it skipped before, so a project on these configs may see new
reports, most of them auto-fixable with `eslint --fix`: `indent` checks the indentation of an object property's value
when it starts on its own line, `space-before-blocks` checks the space before a class body's `{`, `keyword-spacing`
checks `for await` like `for`, and `no-extra-parens` checks more TypeScript type positions. Version 6 needs Node.js
^20.19.0, ^22.13.0 or 24 and later, which ESLint 10 already requires.

<!-- markdownlint-disable-file MD041 -->
