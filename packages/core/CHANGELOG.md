# @filter-enginez/core

## 0.5.4

### Patch Changes

- 3f4da98: With bitmaps engaged, a `CompositeRule` is answered from its children's bitmaps: `and` as the intersection,
  `or` as the union, `not` as the complement against the live items. Each child reaches the index that serves it, so a
  `FuzzySearchRule` nested in `or(...)` / `and(...)` gets its candidates from the text index and is confirmed by Fuse
  only among the rows its siblings kept, and a value or range rule inside a composite reads its field index. A child no
  index serves is checked only on the rows its siblings left undecided. This holds for a composite registered with
  `addRule`, an expression set with `setExpression`, filter groups with `composition: 'or'`, and `simulate()` with
  `withExpression`; a narrowed working set is answered by the evaluator. The answers are the evaluator's: a random sweep
  over and / or / not trees holds them to it.

  <!-- markdownlint-disable-file MD041 -->

## 0.5.3

### Patch Changes

- 6e5d0c1: With `acceleration.textIndex` engaged, a `FuzzySearchRule` with several `keys`, or at a threshold above about
  0.2, is narrowed by the text index before Fuse confirms it. A candidate shares enough of the query's trigrams, or
  bigrams where no trigram count proves anything, and holds one of `e + 1` disjoint pieces of the query. A multi-key
  rule reads one index per key, over the text Fuse searches under that key, and keeps the items any key admits. No Fuse
  match is dropped: a fuzz test holds both conditions, at both gram lengths and across keys, to the installed Fuse.

  A blank fuzzy query, which Fuse matches against every item, and a case-sensitive query holding `Σ` or `İ`, whose
  lowercase is not character by character, are answered by the Fuse scan.

  <!-- markdownlint-disable-file MD041 -->

## 0.5.2

### Patch Changes

- d119ecd: Building the text index's one-, two- and three-character postings leaves almost nothing for the garbage
  collector, and takes 30–50% less time in Node. The build made a string for every character of every item and a `Set`
  for each item; WebKit frees such garbage late, and in a page that already holds a lot it can stay. In WebKit, with
  50,000 items of about 34 characters, `acceleration.textIndex: 'on'` and 500 MB of other data in memory, the first
  searches of each length took the page from about 580 MB to 1,226 MB, and it was still at 1,202 MB three seconds later;
  they now peak at 599 MB. Fuzzy search reads the three-character postings too, so it gains too. No answer changes.

  <!-- markdownlint-disable-file MD041 -->

## 0.5.1

### Patch Changes

- 5cb1116: `clearRules()`, `reset()` and `loadConfig()` keep the indexes built from the source data (text postings,
  field indexes, the R-tree) and free only the rules' bitmaps, as `removeRule()` does. They used to drop the indexes
  too, so the next search after each one paid for a build again: about 43 ms for one character, 85 ms for two and 105 ms
  for three over 50,000 items with `acceleration.textIndex: 'on'`, against under 0.1 ms now. No answer changes.

  The indexes hold their memory until `setSourceData` replaces the data or `destroy()` ends the engine; clearing the
  rules no longer gives it back.

  For code that reaches below the engine: `BitmapIndex.invalidateAllRules()` frees every rule's bitmap and keeps the
  indexes. `BitmapIndex.clear()` still drops both.

  <!-- markdownlint-disable-file MD041 -->

## 0.5.0

### Minor Changes

- edc8e23: With `acceleration.textIndex: 'on'`, a substring search of one or two characters is answered from the index
  instead of a scan, so a type-ahead is fast from its first letter. The text index now keeps the items holding each run
  of one and two characters beside its trigrams. A `'substring'` query of up to three characters, or a `'tokenized'` one
  whose every token is that short, is read straight from those lists, with no text matched. `'exact'`, `'startsWith'`
  and `'endsWith'` queries that short are narrowed by them too. The first search of each length builds its lists, which
  over long text costs many scans; `applySourceChanges` keeps them current, and `setSourceData` starts them over. Under
  `'auto'` these modes scan as before.

  `getResultCount()` and the store's `resultCount` count matches from the bitmaps without listing them, and listing them
  takes less time than it did.

  A rule's bitmap is freed as soon as the rule or the source data is replaced, instead of when the garbage collector
  gets to it. A long loop that changed a rule without ever yielding could run out of WebAssembly memory. If you keep a
  bitmap from `BitmapIndex.getBitmap()`, `clone()` it: once replaced, it reads as empty.

  For code that reaches below the engine: `InternalStore.setResultsAccelerator` takes an object with `tryComputeResults`
  and `tryCountResults` (a `BitmapIndex` is one) in place of a function, and `TextInvertedIndex.queryEveryTrigram` is
  now `queryEveryGram`, which takes grams of one to three characters.

  <!-- markdownlint-disable-file MD041 -->

## 0.4.0

### Minor Changes

- b2fc3b8: Changing a value or range filter now costs about what it returns instead of a pass over every item. A new
  acceleration axis, `acceleration.fieldIndex` (`'auto'` by default, `'on'`, `'off'`), keeps each field's values with
  their items: `InSetRule`, `InSetofSetsRule`, `ValueRule` and `BooleanRule` read their bitmap from the field's value
  postings, and `RangeRule`, `NumericComparisonRule` and `DateRangeRule` (day and Date mode) from its values kept in
  order. `'auto'` scans for a field's first rule and builds the index for its second, so a filter set once costs what it
  did. Rules share a field's index when they share its extractor, a path or the same function; a function written inline
  in each rule is scanned as before.

  With `acceleration.textIndex: 'on'`, `TextSearchRule` in `'tokenized'`, `'substring'`, `'exact'`, `'startsWith'` and
  `'endsWith'` mode narrows to the items holding every trigram of the query and matches only those, against text the
  index keeps folded. The first search builds the index, which over long text costs many scans, so under `'auto'` these
  modes scan as before.

  Every answer is exactly the predicate's: a rule an index cannot answer exactly (a subclass, a config changed to a
  shape the index cannot compare) is evaluated item by item. The indexes keep up with `applySourceChanges`, and serve
  the bitmap path, so they are in effect only while bitmaps are engaged. `FieldIndexMode` and
  `FIELD_INDEX_AUTO_THRESHOLD` are exported.

  The temporary bitmaps the engine makes while answering, and the postings of an index that new source data replaces,
  are now freed at once rather than at garbage collection: replacing a large source array again and again with a text
  index in use could run out of WebAssembly memory. An index built for an extractor no rule uses any more can be
  collected.

  <!-- markdownlint-disable-file MD041 -->

## 0.3.1

### Patch Changes

- 43d3e04: A `FilterEngine<Book>` can again be passed where a `FilterEngine<unknown>` is accepted. In 0.3.0 the engine's
  store declared `itemKey` as a function property, which TypeScript compares strictly under `strictFunctionTypes`, so an
  engine of one item type was no longer assignable to an engine of `unknown`, nor were the reactive adapters' engines
  that hold one. Only the type declaration changes.

  <!-- markdownlint-disable-file MD041 -->

## 0.3.0

### Minor Changes

- 436d5e1: `engine.applySourceChanges({ upsert, remove })` changes the source data in place. Give the engine an
  `itemKey` (for example `(item) => item.id`): an upserted item whose key is already there replaces that item where it
  stands, a new one goes on the end, and a removed key's item is dropped. Every answer afterwards is exactly what
  `setSourceData` with the resulting array gives, order and working set included, but the bitmaps and text postings
  already built recheck only the items that changed instead of being rebuilt from every item, so a query after a small
  change costs what changed rather than what is stored. A change that cannot apply (no `itemKey`, two items with one
  key, a key both upserted and removed, an `undefined` item) throws a `FilterEngineConfigError` with a `SOURCE_*` code
  before anything changes. `ItemKey` and `SourceChanges` are exported.

  `FilterEngineAsync` gains an optional `applySourceChanges`, which `wrapInWorker` always provides, so only the changed
  items cross to a worker; the worker-backed `engine.core` of both reactive adapters forwards it, and the Redux
  middleware routes `forwardToEngine('applySourceChanges', { changes })`.

  <!-- markdownlint-disable-file MD041 -->

## 0.2.4

### Patch Changes

- beda7fe: `rule instanceof DateRangeRule` narrows `rule.config` to `DateRangeConfig`, either mode's config, instead of
  `any`. TypeScript gives a generic class's type parameters `any` through `instanceof`, so `config` read after the check
  was `any`: nothing about it was type-checked, and `no-unsafe-*` lint rules flagged every use. `DateRangeRule` now
  declares a static `[Symbol.hasInstance]` with a type predicate, so the narrowing is exact: a subclass narrows to the
  subclass, and `config.mode` tells the two modes apart. The check at run time is unchanged: an instance of the class or
  a subclass, by prototype chain. A cast such as `(rule as DateRangeRule<DateRangeConfig>).config` is no longer needed.

  <!-- markdownlint-disable-file MD041 -->

## 0.2.3

### Patch Changes

- 47d2884: `DateRangeRule` has a day mode, and its Date mode can name its calendar. With `mode: 'day'`, values, bounds
  and `today` are `YYYY-MM-DD` strings compared as strings, with no `Date` and no time zone, and presets count from the
  `today` the caller passes ("last 7 days" is the seven days ending on it). In Date mode, `timeZone: 'utc'` or `'local'`
  sets the calendar that `'this-month'` and `'this-year'` start in and that a date string without an offset is read in;
  without it the rule behaves as before. Both survive `exportConfig` / `loadConfig`. The constructor now checks the
  config and throws `FilterEngineRuleError` with the new code `RULE_INVALID_CONFIG` for an unknown `mode`, `preset` or
  `timeZone`, a day-mode bound or `today` that is not a real calendar day, or a day-mode preset without `today`.
  `DateRangeRule` takes its config type as a parameter (Date mode by default), so `DateRangeRule.deserialize` now
  returns a rule whose bounds may be either kind.

  <!-- markdownlint-disable-file MD041 -->

- 68b1a08: `TextSearchRule` takes two new options. `diacritics: 'ignore'` strips accents from both sides before
  comparing, so `'Cafe'` finds `'Café'` and `'Zoe'` finds `'Zoë'`; the default, `'match'`, compares them as written.
  `locale` folds case by that language's rules (`toLocaleLowerCase`), so under `'tr'` the dotless `'ı'` matches `'I'`
  and `'i'` matches `'İ'`. Both apply in every mode, and an `'allWords'` rule with either is still served by the
  inverted word index, from postings folded the same way, so the index and the predicate scan return the same items. The
  constructor throws `FilterEngineRuleError` with code `RULE_INVALID_CONFIG` for any other `diacritics` value or a
  `locale` that is not a BCP 47 tag, and a new `TextSearchRule.deserialize` makes the same checks when a config is
  loaded. Without either option the rule matches exactly as before.

  <!-- markdownlint-disable-file MD041 -->

- 4afe0b5: `rulesFor<T>()` returns the rule builders typed against the item type `T`. Each `field` is a `FieldPath<T>`
  (a key, or a dotted path through nested objects, five levels deep), a list of them, a function of the item, or
  `undefined` for the item itself; `value` and `inSet` also type their values against the field, so
  `rulesFor<Transaction>().value('acountId', id)` and a number for a string field both fail to compile. The plain
  builders still take any string, for paths built at run time and for array indices. At run time `rulesFor` returns the
  plain builders themselves. `FieldPath`, `PathValue`, `TypedField` and `TypedRuleBuilders` are exported. `RuleClass` is
  now `new (...args: never[]) => FilterRule` instead of taking `any[]`: every rule class still fits, and a value of that
  type is no longer callable without saying what it is passed.

  This release ships with `@filter-enginez/react-signals` 0.0.7, `@filter-enginez/react-rxjs` 0.0.7 and
  `@filter-enginez/url-state-router` 0.0.9. An app that pins exact versions to get day-mode dates, accent-insensitive
  search, the typed builders and React 18 / react-router 7 support pins `@filter-enginez/core` 0.2.3 with those.

  <!-- markdownlint-disable-file MD041 -->
  <!-- cspell:ignore acount -->

## 0.2.2

### Patch Changes

- 90d8a72: A rule that leaves the engine no longer keeps what it prepared. Devtools, on by default, keeps the rules of
  the last 100 states for undo, and a replaced `FuzzySearchRule` kept the Fuse index it had built over the whole
  collection: a search box that added a new fuzzy rule on each keystroke over 150,000 items grew by about 27 MB a
  keystroke. The engine now calls the new `FilterRule.releasePrepared()` hook on each rule that is replaced, removed,
  cleared, dropped from the expression, taken out by an undo or redo, or still active at `destroy()`, and
  `FuzzySearchRule` drops its indexes and answers there. The matches are the same: a rule that comes back is prepared
  again by the next pass.

  <!-- markdownlint-disable-file MD041 -->

## 0.2.1

### Patch Changes

- c487550: With `acceleration.textIndex` engaged, a strict-threshold `FuzzySearchRule` confirms its trigram candidates
  with one Fuse search over all of them, instead of building and searching a one-item Fuse index for each. The matches
  are the same; the confirm takes about two-thirds of the time.

  <!-- markdownlint-disable-file MD041 -->

## 0.2.0

### Minor Changes

- 196a74d: `roaring-wasm` is now an optional peer dependency, so installing `@filter-enginez/core` no longer installs
  it. Bitmap acceleration needs it installed alongside core:

  ```bash
  npm install roaring-wasm
  ```

  (or `pnpm add roaring-wasm`, `yarn add roaring-wasm`). An app that calls `initializeBitmapAcceleration()` and does not
  add it gets a rejection, a `FilterEngineModeError` with the new code `MODE_ACCELERATION_PEER_MISSING`, whose message
  is that install command; every later call rejects the same way. Nothing in the engine calls the initializer for you,
  so an app that never calls it needs nothing and behaves as before, and an engine whose initializer was rejected keeps
  filtering through its predicate path with the same results. Every other load failure is still
  `ACCELERATION_INIT_FAILED`.

  An app without `roaring-wasm` builds with Vite, Rollup, esbuild and webpack (webpack reports a "Module not found"
  warning), and core's type declarations no longer name the library, so it type-checks under `skipLibCheck: false` as
  well. The bitmaps `BitmapIndex` and `TextInvertedIndex` return are typed by core's own `RoaringBitmap32` interface,
  the members the engine uses; they are still the library's instances, and code that needs its full type can assert it.

  `zod` is no longer installed with core: nothing in core used it.

  <!-- markdownlint-disable-file MD041 -->

### Patch Changes

- 196a74d: The `NOTICE.md` each package ships names only the licenses of what the packages contain and install. It no
  longer describes the repository's local-only real wine dataset, which ships in no package and is under a license of
  its own; that note stays in the repository's `NOTICE.md`. In `@filter-enginez/mock-data`, the README and the compiled
  code's comments describe the same dataset without naming its license. The runtime-dependency list follows this
  release's dependency changes: `roaring-wasm` as an optional peer dependency of core, and no `zod`,
  `@preact/signals-react`, `@eslint/config-helpers` or `@typescript-eslint/utils`.

  <!-- markdownlint-disable-file MD041 -->

## 0.1.1

### Patch Changes

- acaba0d: roaring-wasm loads only when `initializeBitmapAcceleration()` runs; an app that never enables bitmaps no
  longer bundles it (about 93 kB smaller gzipped for an app that creates an engine and filters). An app that does call
  it gets the library as a separate chunk from any bundler that splits code, fetched when the call runs, so the first
  render does not wait for it. Results are the same with and without bitmaps, as before. `BitmapIndex` and
  `TextInvertedIndex`, used directly before the initializer has resolved, throw a `FilterEngineModeError` with the new
  code `MODE_ACCELERATION_NOT_READY` instead of failing inside the library.

  <!-- markdownlint-disable-file MD041 -->

## 0.1.0

### Minor Changes

- d4ea599: `InSetRule`, `InSetofSetsRule` and `HierarchicalRule` match fields that hold an array, such as
  `paymentMethods: ['card', 'cash']`, so "accepts any of these payment methods" is a serializable built-in rule. A new
  `arrayMatch` option chooses how the array meets the selection: `'any'` (the default) passes when at least one element
  is selected, and `'all'` passes when the array holds every selected value (for `InSetofSetsRule`, a value from every
  selected subset; for `HierarchicalRule`, an id in every selected subtree).

  ```ts
  new InSetRule('paymentMethods', ['card', 'cash']); // accepts card or cash
  new InSetRule('paymentMethods', ['card', 'cash'], { arrayMatch: 'all' }); // accepts both
  inSet('paymentMethods', { arrayMatch: 'all', set: ['card', 'cash'] });
  ```

  An empty selection matches everything, and an empty array matches no non-empty selection. A field that is not an array
  matches exactly as in 0.0.3. A rule over an array field, which matched no item in 0.0.3, passes the items whose array
  meets the selection. `arrayMatch` is saved by `exportConfig`, URL state and the worker bridge, and a value other than
  `'any'` or `'all'` throws `FilterEngineRuleError` with code `RULE_INVALID_SERIALIZED_CONFIG` on load.

  `applyFiltersAndQuery` reads array fields in `inSet` and `inSetOfSets` chip groups too: an item counts once toward
  each candidate its array holds, however many of its elements point at that candidate. A group whose rule has
  `arrayMatch: 'all'` is projected the way `containsAll` groups are, with its rule kept active, so a candidate that
  cannot combine with the current selection reports `wouldBeEmpty`.

  <!-- markdownlint-disable-file MD041 -->

- d4ea599: `FuzzySearchRule` passes Fuse.js's serializable options through, beside `threshold`, `distance` and `keys`:
  `ignoreLocation`, `minMatchCharLength`, `location`, `isCaseSensitive`, `ignoreDiacritics`, `findAllMatches`,
  `ignoreFieldNorm`, `fieldNormWeight`, `useExtendedSearch`, `useTokenSearch` and `tokenMatch`. A rule configured like
  your own Fuse instance matches the items that instance returns:

  ```ts
  new FuzzySearchRule(undefined, {
    ignoreLocation: true,
    keys: ['name', 'winery'],
    minMatchCharLength: 2,
    query: 'cabernay',
  });
  ```

  The options survive `exportConfig`, URL state and the worker bridge, and each is checked when a config loads: a
  wrongly typed one throws `FilterEngineRuleError` with code `RULE_INVALID_SERIALIZED_CONFIG`. Function options
  (`getFn`, `sortFn`) are not part of the config; a function `field` extractor covers custom extraction.

  A fuzzy rule builds one Fuse index over the data and searches it once per query, instead of building a Fuse instance
  per item, and keeps the index until the data, the `field` or a Fuse option other than `query` changes. The matches are
  the same as before for every option. Custom rules can do the same through the new `FilterRule.prepareForCollection`
  hook, which the engine calls before each pass over a collection.

  <!-- markdownlint-disable-file MD041 -->

### Patch Changes

- d4ea599: A `GeoProximityRule` matches the same places with bitmap acceleration as without it, for every center and
  radius. The R-tree search covers a radius that crosses ±180° longitude, reaches a pole, or extends at high latitudes
  beyond the center's own latitude; places there were left out of the accelerated results before.

  <!-- markdownlint-disable-file MD041 -->

- d4ea599: Loading a config whose expression was built from rules never passed to `addRule` reproduces the exported
  engine exactly. Those rules (`__inline_0`, `__inline_1`, …) are written to the config marked `"inline": true` and are
  used by the expression only, so clearing the expression after `loadConfig`, a `?f=` link or Back / Forward leaves the
  same rules filtering as on the engine that exported it, instead of leaving the expression's leaves behind as active
  filters. A config written without the mark loads the same way, because the `__inline_<n>` ids are reserved for these
  rules. The same rule used twice in one expression is written once.

  <!-- markdownlint-disable-file MD041 -->

## 0.0.3

### Patch Changes

- c582292: A rule with an open bound keeps its matches through `exportConfig` → JSON → `loadConfig`, URL state from
  `@filter-enginez/url-state-router`, devtools persistence and an HTTP request body. JSON writes `Infinity` and
  `-Infinity` as `null`; a `null` bound loads as open instead of comparing as `0`, so a link to "$60 and up" written as
  `{ "min": 60, "max": null }` matches the wines it matched when it was shared, including links shared before this
  release. The same holds for `NumericComparisonRule`'s `value` (`Infinity` under `<`, `<=`, `==`, `!=`; `-Infinity`
  under `>`, `>=`), `GeoProximityRule`'s `radiusKm` and `FuzzySearchRule`'s `threshold` and `distance` (`Infinity`), and
  `DateRangeRule`'s `start` and `end` (no bound, rather than 1970-01-01).

  Those rules check each bound as they load it: a value that is neither a number nor `null` (a string, a missing key,
  `NaN`), an unknown `NumericComparisonRule` operator, a non-finite `GeoProximityRule` center coordinate, or a
  `DateRangeRule` bound that is not a date throws `FilterEngineRuleError` with code `RULE_INVALID_SERIALIZED_CONFIG`,
  naming the rule type and the key. A subclass registered in place of `RangeRule`, `NumericComparisonRule`,
  `GeoProximityRule` or `FuzzySearchRule` loads as itself: `ruleRegistry.deserialize` calls a rule's
  `static deserialize` with the registered class as `this`.

  <!-- markdownlint-disable-file MD041 -->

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
