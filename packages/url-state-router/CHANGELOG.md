# @filter-enginez/url-state-router

## 0.0.12

### Patch Changes

- Updated dependencies [edc8e23]
  - @filter-enginez/core@0.5.0

## 0.0.11

### Patch Changes

- Updated dependencies [b2fc3b8]
  - @filter-enginez/core@0.4.0

## 0.0.10

### Patch Changes

- Updated dependencies [436d5e1]
  - @filter-enginez/core@0.3.0

## 0.0.9

### Patch Changes

- 772d61b: The React packages accept React 18. `react-signals` and `react-rxjs` declare `react@^18.3.0 || ^19.0.0`, and
  `url-state-router` declares `react@^18.3.0 || ^19.0.0` and `react-router@^7.18.2 || ^8.3.0` (7.18.2 is the first 7.x
  release with every react-router advisory patched). The provider now renders as `<Context.Provider>`, and
  `<FilterEngineUrlSync>` reads the router's contexts with `useContext`, the forms React 18 and 19 both support; nothing
  else changes. Each package's tests also run on React 18.3 and react-router 7.18, and its source is type-checked
  against React 18's typings. An app on `react-router-dom` 7 should install `react-router` at the same version, since
  `url-state-router` imports `react-router` directly.

  <!-- markdownlint-disable-file MD041 -->

- Updated dependencies [47d2884]
- Updated dependencies [68b1a08]
- Updated dependencies [4afe0b5]
  - @filter-enginez/core@0.2.3

## 0.0.8

### Patch Changes

- 1536d00: `<FilterEngineUrlSync>` no longer writes back a state it has just loaded from the URL. With
  `historyMode: 'push'`, Back loaded the previous entry and the engine changes that load made pushed it again, so the
  next Back seemed to do nothing.

  <!-- markdownlint-disable-file MD041 -->

## 0.0.7

### Patch Changes

- b8fb2cc: `<FilterEngineUrlSync>` keeps a navigation the user just made. React Router commits a navigation inside a
  transition, so for a moment after a link click the router is on the new entry while the old route is still on screen.
  A debounced filter write that landed in that moment was built from the old location and replaced the new entry with
  it, which took the user back to the route they had just left. A write now compares the router's current entry with the
  rendered location first; when they differ, it waits for the next location to render. If that location unmounts the
  sync, the write is dropped with it; a sync that stays mounted writes the latest filter state onto the new location.

  <!-- markdownlint-disable-file MD041 -->

## 0.0.6

### Patch Changes

- 196a74d: The `NOTICE.md` each package ships names only the licenses of what the packages contain and install. It no
  longer describes the repository's local-only real wine dataset, which ships in no package and is under a license of
  its own; that note stays in the repository's `NOTICE.md`. In `@filter-enginez/mock-data`, the README and the compiled
  code's comments describe the same dataset without naming its license. The runtime-dependency list follows this
  release's dependency changes: `roaring-wasm` as an optional peer dependency of core, and no `zod`,
  `@preact/signals-react`, `@eslint/config-helpers` or `@typescript-eslint/utils`.

  <!-- markdownlint-disable-file MD041 -->

- Updated dependencies [196a74d]
- Updated dependencies [196a74d]
  - @filter-enginez/core@0.2.0

## 0.0.5

### Patch Changes

- acaba0d: `<FilterEngineUrlSync>` no longer drops a filter change in apps that navigate inside React transitions. Such
  an app can render the location of an older URL write after a newer one; the sync took that older value for an external
  link, loaded it, and lost the newer change. It now remembers each of its writes until the location renders, so a late
  write is recognized as its own and left alone. A filter change made while an earlier write's location renders also
  reaches the URL, where it could previously be cancelled until the next change. Back and Forward always load, including
  to a state the sync wrote itself, as do pasted links and in-app links to any `?f=`; a location carrying the state the
  engine already holds is not loaded again. Apps that guarded the sync's engine against its own writes can drop that
  guard.

  <!-- markdownlint-disable-file MD041 -->

- Updated dependencies [acaba0d]
  - @filter-enginez/core@0.1.1

## 0.0.4

### Patch Changes

- Updated dependencies [d4ea599]
- Updated dependencies [d4ea599]
- Updated dependencies [d4ea599]
- Updated dependencies [d4ea599]
  - @filter-enginez/core@0.1.0

## 0.0.3

### Patch Changes

- c582292: Every package declares `"sideEffects": false`, so bundlers drop the parts of a package an app does not
  import. An app that imports only `FilterEngineConfigError` from `@filter-enginez/core` bundles under 1 kB of it: the
  roaring-wasm WebAssembly, fuse.js and rbush come in only with the engine code that uses them. A bundler setting that
  marks these packages side-effect-free by hand, such as a `treeshake.moduleSideEffects` rule, has nothing left to do
  and can go.

  <!-- markdownlint-disable-file MD041 -->

- Updated dependencies [c582292]
- Updated dependencies [c582292]
  - @filter-enginez/core@0.0.3

## 0.0.2

### Patch Changes

- d05926c: Package descriptions lead with what each package does, and keywords cover the terms people search for:
  faceted search, filtering, facets, and the framework each package binds to. Published versions carry an npm provenance
  attestation, and each package's homepage is <https://filterenginez.com>.

  <!-- markdownlint-disable-file MD041 -->

- Updated dependencies [d05926c]
  - @filter-enginez/core@0.0.2
