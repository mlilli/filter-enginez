/**
 * Construction-time option types for `FilterEngine` — split out of `FilterEngine.ts` so the
 * facade class stays within the file-size cap and the option surface has one clear home.
 *
 * @packageDocumentation
 */

import type { FilterEngineConfig } from './config/FilterEngineConfig.js';
import type { DevtoolsConfig } from './devtools/Devtools.js';
import type { ItemKey } from './store/SourceSlots.js';

/**
 * Construction-time options for `FilterEngine`.
 */
export interface FilterEngineOptions<T> {
	/** Initial source data. Defaults to empty array. */
	readonly sourceData?: readonly T[];
	/** Optional devtools configuration. Pass `{ enabled: false }` to disable entirely. */
	readonly devtools?: DevtoolsConfig;
	/**
	 * Optional initial JSON config. Applied via `loadConfig` after construction. Mutually
	 * compatible with `sourceData` (sourceData lands first, then rules are loaded).
	 */
	readonly config?: FilterEngineConfig;
	/**
	 * Acceleration-stack configuration — a nested object grouping the engine's optimization
	 * toggles. Omit any key to take its default. See {@link AccelerationOptions}.
	 *
	 * @remarks
	 * The worker-offload axis is intentionally NOT here: the engine never spawns workers; worker
	 * offload is engaged from outside via `@filter-enginez/worker-bridge`'s `wrapInWorker`.
	 */
	readonly acceleration?: AccelerationOptions;
	/**
	 * What identifies an item across `engine.applySourceChanges` calls — a key no other item shares, such as
	 * `(item) => item.id`. Needed only to change the source data in place; `setSourceData` never reads it.
	 */
	readonly itemKey?: (item: T) => ItemKey;
}

/**
 * Acceleration-stack toggles (per `docs/architecture.md` §6 + §19.2). Each optimization can be
 * switched independently, which powers both consumer tuning and the benchmark matrix. There is one
 * key per layer that has a toggle; a layer without one is absent from the type.
 */
export interface AccelerationOptions {
	/**
	 * Roaring-Bitmap filter intersection. `'auto'` (default) engages at source data ≥ 500 items;
	 * `'on'` always engages; `'off'` uses the per-item predicate evaluator (no bitmap path).
	 *
	 * @remarks
	 * `'auto'` and `'on'` engage only once `initializeBitmapAcceleration()` has resolved, and that
	 * needs the optional peer dependency `roaring-wasm` installed (`npm install roaring-wasm`).
	 * Neither setting loads the library: until the call resolves, or if it rejects because the
	 * package is missing, the engine uses the predicate evaluator with identical results.
	 */
	readonly bitmap?: 'auto' | 'off' | 'on';
	/**
	 * Mutual-exclusion graph — the "would adding this filter empty the result set?"
	 * short-circuit. `'lazy'` (default) builds on first query; `'eager'` keeps the graph warm
	 * (precomputed after config-load + re-warmed after each invalidation) so the build cost
	 * lands off the interaction hot path; `'off'` disables the layer entirely.
	 *
	 * @remarks
	 * The exclusion graph is bitmap-derived — with `bitmap: 'off'` no bitmaps are built, so the
	 * graph stays correctly inert regardless of this setting.
	 */
	readonly exclusionGraph?: 'eager' | 'lazy' | 'off';
	/**
	 * Field indexes for value and range rules. `'auto'` (default) engages them once the source data
	 * is large enough to repay building one (the text index's floor) and a field is asked about a second
	 * time, so a filter set once costs a scan; `'on'` forces them regardless of size, from the first; `'off'` evaluates those rules by the per-item predicate. When engaged, `InSetRule`,
	 * `InSetofSetsRule`, `ValueRule` and `BooleanRule` read their bitmap from the field's value
	 * postings, and `RangeRule`, `NumericComparisonRule` and `DateRangeRule` from the field's values
	 * kept in order, so a changed selection or range costs about what it returns rather than a pass
	 * over every item. The indexes keep up with `applySourceChanges`. Only affects the bitmap-build
	 * path, so it's inert when `bitmap: 'off'`.
	 */
	readonly fieldIndex?: 'auto' | 'off' | 'on';
	/**
	 * LRU memoization of `engine.simulate()` results. `true` (default) caches by
	 * modification + active-rule + version fingerprint; `false` recomputes every call (the
	 * memoization layer's off-switch for the benchmark matrix).
	 */
	readonly simulationCache?: boolean;
	/**
	 * R-tree spatial index for `GeoProximityRule` bitmap builds. `'auto'` (default) uses the
	 * R-tree (bbox prune + exact haversine refinement) for positive-radius geo rules; `'off'`
	 * builds geo bitmaps by the per-item haversine scan. Only affects the bitmap-build path, so
	 * it's inert when `bitmap: 'off'`.
	 */
	readonly spatialIndex?: 'auto' | 'off';
	/**
	 * Inverted text index (word and character-gram postings) for `TextSearchRule` and
	 * `FuzzySearchRule`. `'auto'` (default) engages the index for an applicable text rule
	 * only once the source data is large enough to repay the posting-build cost (a measured floor);
	 * `'on'` forces it regardless of size (for known repeated-query workloads on smaller data);
	 * `'off'` evaluates those rules by the per-item predicate. When engaged it serves `'allWords'`
	 * authoritatively (an exact AND of word postings) and prunes fuzzy candidates, single-field or
	 * multi-key, by sound trigram or bigram conditions before the exact Fuse confirm. The other modes (`'tokenized'`, `'substring'` and
	 * the rest) use it only with `'on'`: a query of one to three characters is answered from its own
	 * posting, and a longer one narrows to the items holding every trigram of it, each confirmed by the
	 * rule. The first search of each length (one, two, or three and more) builds the postings it reads,
	 * which over long text costs many scans, and so does the first after each `setSourceData`.
	 */
	readonly textIndex?: 'auto' | 'off' | 'on';
}
