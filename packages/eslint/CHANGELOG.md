# @filter-enginez/eslint

## 0.0.6

### Patch Changes

- 97725f4: The shared configs replace four rules `@stylistic/eslint-plugin` 6 deprecated — `array-bracket-newline`,
  `array-bracket-spacing`, `array-element-newline` and `object-curly-spacing` — with `list-style`, so a lint run no
  longer prints deprecation warnings for them. It checks every list in brackets or braces: arrays, objects,
  destructuring, imports and exports, type literals, tuples, and interface and enum bodies. It stays off for parentheses
  and angle brackets, so call arguments, parameters and type parameters keep the rules that checked them before. A list
  sits on one line, with a space inside braces and none inside brackets, or puts each item on its own line after a line
  break. Two things change, both auto-fixable with `eslint --fix`: an object or array that ends in another one takes the
  space before its closing bracket (`{ a: [1] }`, not `{ a: [1]}`), and a list that spans lines with several items on
  one of them puts each on its own line.

  <!-- markdownlint-disable-file MD041 -->

## 0.0.5

### Patch Changes

- 97b4c70: The shared configs run on `@stylistic/eslint-plugin` 6. Their rules and options are unchanged; none of them
  uses a rule or option that version removed. Version 6 checks some code it skipped before, so a project on these
  configs may see new reports, most of them auto-fixable with `eslint --fix`: `indent` checks the indentation of an
  object property's value when it starts on its own line, `space-before-blocks` checks the space before a class body's
  `{`, `keyword-spacing` checks `for await` like `for`, and `no-extra-parens` checks more TypeScript type positions.
  Version 6 needs Node.js ^20.19.0, ^22.13.0 or 24 and later, which ESLint 10 already requires.

  <!-- markdownlint-disable-file MD041 -->

## 0.0.4

### Patch Changes

- 196a74d: The `NOTICE.md` each package ships names only the licenses of what the packages contain and install. It no
  longer describes the repository's local-only real wine dataset, which ships in no package and is under a license of
  its own; that note stays in the repository's `NOTICE.md`. In `@filter-enginez/mock-data`, the README and the compiled
  code's comments describe the same dataset without naming its license. The runtime-dependency list follows this
  release's dependency changes: `roaring-wasm` as an optional peer dependency of core, and no `zod`,
  `@preact/signals-react`, `@eslint/config-helpers` or `@typescript-eslint/utils`.

  <!-- markdownlint-disable-file MD041 -->

- 196a74d: Each package installs only the dependencies its code imports. `@filter-enginez/react-signals` no longer
  installs `@preact/signals-react`, `@filter-enginez/angular-rxjs` no longer installs `@filter-enginez/core` directly
  (it still reaches it through `@filter-enginez/reactive-rxjs`; import core in your app as before, from your own
  dependency on it), and `@filter-enginez/eslint` no longer installs `@eslint/config-helpers` or
  `@typescript-eslint/utils`. None of them was used, so nothing else changes.

  <!-- markdownlint-disable-file MD041 -->

## 0.0.3

### Patch Changes

- c582292: Every package declares `"sideEffects": false`, so bundlers drop the parts of a package an app does not
  import. An app that imports only `FilterEngineConfigError` from `@filter-enginez/core` bundles under 1 kB of it: the
  roaring-wasm WebAssembly, fuse.js and rbush come in only with the engine code that uses them. A bundler setting that
  marks these packages side-effect-free by hand, such as a `treeshake.moduleSideEffects` rule, has nothing left to do
  and can go.

  <!-- markdownlint-disable-file MD041 -->

## 0.0.2

### Patch Changes

- d05926c: Package descriptions lead with what each package does, and keywords cover the terms people search for:
  faceted search, filtering, facets, and the framework each package binds to. Published versions carry an npm provenance
  attestation, and each package's homepage is <https://filterenginez.com>.

  <!-- markdownlint-disable-file MD041 -->
