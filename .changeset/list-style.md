---
'@filter-enginez/eslint': patch
---

The shared configs replace four rules `@stylistic/eslint-plugin` 6 deprecated — `array-bracket-newline`,
`array-bracket-spacing`, `array-element-newline` and `object-curly-spacing` — with `list-style`, so a lint run no longer
prints deprecation warnings for them. It checks every list in brackets or braces: arrays, objects, destructuring,
imports and exports, type literals, tuples, and interface and enum bodies. It stays off for parentheses and angle
brackets, so call arguments, parameters and type parameters keep the rules that checked them before. A list sits on one
line, with a space inside braces and none inside brackets, or puts each item on its own line after a line break. Two
things change, both auto-fixable with `eslint --fix`: an object or array that ends in another one takes the space before
its closing bracket (`{ a: [1] }`, not `{ a: [1]}`), and a list that spans lines with several items on one of them puts
each on its own line.

<!-- markdownlint-disable-file MD041 -->
