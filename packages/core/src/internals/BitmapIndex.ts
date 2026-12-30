/**
 * `BitmapIndex` — Roaring-Bitmap acceleration layer for filter intersection.
 *
 * @remarks
 * Per `docs/architecture.md` §6.1. For each active rule,
 * maintains a `RoaringBitmap32` where bit `i` is 1 iff source-data item `i` passes that rule.
 * Filter intersection then becomes a bitwise AND across bitmaps — O(rules) AND ops instead of
 * O(items × rules) predicate evaluations (58.5× faster than a predicate pass at 10k items with
 * warm bitmaps; see `benchmarks/RESULTS.md`).
 *
 * **The bitmap path serves conjunctions only.** It engages for flat-map mode when every filter
 * group is conjunctive and the working set is the source data. Expression mode, an `'or'` group
 * spanning two or more registered rules, or a narrowed working set make
 * {@link BitmapIndex.tryComputeResults} and {@link BitmapIndex.simulateIntersection} return
 * `null`, and the caller evaluates with the predicate path instead — same answer, different cost.
 *
 * **Lazy per-rule build.** A rule's bitmap is built on first access, read from an index when one
 * answers the rule (`RuleIndexes`), else by predicate evaluation across the current source data
 * (`O(items)` per rule, one-time). Cached and reused; cleared on `invalidateRule(ruleId)`
 * (`RULE_CHANGED`), `invalidateAllRules()` (`RULES_CLEARED`, `RESET`) or `clear()` (`SOURCE_DATA_SET`).
 *
 * **Auto-engagement threshold.** In `'auto'` mode, the bitmap path engages when source data
 * length ≥ 500. Below that the bitmap-build cost (one predicate pass) exceeds the
 * intersection-time savings; above it the bitmap path strictly wins.
 *
 * @packageDocumentation
 */

import type { InternalStore } from '../store/InternalStore.js';
import type { RuleId, SimulationModification } from '../types.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { isConjunctive } from '../composition/composeFlatExpression.js';
import { FilterEngineRuleError } from '../errors/index.js';
import { CompositeRule } from '../rules/CompositeRule.js';
import { type FilterRule, prepareRuleForCollection } from '../rules/FilterRule.js';
// Bitmaps come from the `roaringInit` adapter, never from `roaring-wasm` (their type is core's own, `./roaringBitmap.js`):
// it builds them with the constructor `initializeBitmapAcceleration()` loaded, keeping the library out of the
// static module graph; exposes `isBitmapAccelerationReady()` for the use-before-init guard below; and keeps the
// library swap (we went WASM-first for isomorphic browser support) in one place.
import {
	type AccelerationMode,
	AUTO_BITMAP_THRESHOLD,
	type FieldIndexMode,
	type SpatialIndexMode,
	type TextIndexMode,
} from './accelerationModes.js';
import { catchUpBitmaps } from './catchUpBitmaps.js';
import { freePostings } from './postings.js';
import { createRoaringBitmap, isBitmapAccelerationReady } from './roaringInit.js';
import { RuleIndexes } from './RuleIndexes.js';

/**
 * Per-rule compressed bitmap index. Lazy-built, version-invalidated.
 */
export class BitmapIndex<T> {
	/**
	 * Per-rule bitmap cache. Built lazily on `getBitmap(ruleId)` call. Cleared per-rule on
	 * `invalidateRule` and fully on `invalidateAllRules()`, `clear()` and a source-data version change.
	 */
	private readonly _bitmaps = new Map<RuleId, RoaringBitmap32>();

	/**
	 * The slots' sequence the cached bitmaps stand at (`SourceSlots`): an in-place change since is caught
	 * up slot by slot; a new layout, or a change the log no longer holds, clears them all. `null` before
	 * the first read.
	 */
	private _sequence: number | null = null;

	/** The indexes a rule's bitmap is read from instead of a scan (R-tree, text, fields). */
	private readonly _indexes: RuleIndexes<T>;

	constructor(
		private readonly _store: InternalStore<T>,
		private readonly _mode: AccelerationMode = 'auto',
		spatialMode: SpatialIndexMode = 'auto',
		textMode: TextIndexMode = 'auto',
		fieldMode: FieldIndexMode = 'auto',
	) {
		this._indexes = new RuleIndexes(_store, { field: fieldMode, spatial: spatialMode, text: textMode });
	}

	/**
	 * Whether the bitmap index is ready for queries — the configured mode allows the bitmap
	 * path AND there's source data to index. Consumers (notably `SimulationCache`) check this
	 * before reaching for the fast path; when `false`, they fall back to the predicate evaluator.
	 */
	get isReady(): boolean {
		return this.shouldUseBitmap();
	}

	/**
	 * Decide whether the bitmap path is the right choice for the current mode + data size.
	 *
	 * @remarks
	 * Three gates in order:
	 *
	 *   1. **Explicit override** — `'predicate'` always returns false; `'bitmap'` always tries
	 *      to engage (but still defers to gate 3 below — even an explicit `'bitmap'` request
	 *      can't actually intersect bitmaps if the WASM module isn't loaded yet).
	 *   2. **Data-size threshold** (auto mode only) — small datasets skip the bitmap path
	 *      because the index-build overhead exceeds the per-eval predicate cost.
	 *   3. **WASM readiness** — `roaring-wasm` (an optional peer) loads asynchronously. Until
	 *      `initializeBitmapAcceleration()` resolves — and forever if the peer is not installed —
	 *      we can't construct `RoaringBitmap32` instances and must fall back to predicate. This gate
	 *      is the one that makes the engine usable in a browser app that hasn't yet completed
	 *      its WASM init (the early ticks of page load) without the engine throwing —
	 *      everything downstream of `shouldUseBitmap()` already knows to handle false by
	 *      routing through the predicate path.
	 */
	shouldUseBitmap(): boolean {
		if (this._mode === 'predicate') {
			return false;
		}
		// WASM-readiness gate — applies to BOTH 'bitmap' and 'auto'. Without this, an explicit
		// `accelerationMode: 'bitmap'` would attempt to construct RoaringBitmap32 before the
		// WASM module loaded and throw a runtime error.
		if (!isBitmapAccelerationReady()) {
			return false;
		}
		if (this._mode === 'bitmap') {
			return true;
		}

		// 'auto' — also size-gated.
		return this._store.sourceData.value.length >= AUTO_BITMAP_THRESHOLD;
	}

	/**
	 * Get (lazily building if needed) the bitmap for a rule.
	 *
	 * @param ruleId - The rule id to fetch the bitmap for. Must be currently registered.
	 * @returns A bitmap whose set bits are the source-data indices passing the rule. The index's own: read it
	 *   at once, or `clone()` it to keep it. It is freed, and then reads as empty, once the rule or the source
	 *   data is replaced; an in-place change edits it.
	 * @throws If `ruleId` isn't currently registered in the store
	 */
	getBitmap(ruleId: RuleId): RoaringBitmap32 {
		this._invalidateIfVersionChanged();

		const cached = this._bitmaps.get(ruleId);

		if (cached) {
			return cached;
		}

		const rule = this._store.rules.value.get(ruleId);

		if (!rule) {
			throw new FilterEngineRuleError(
				'RULE_NOT_FOUND',
				`BitmapIndex.getBitmap: rule '${ruleId}' is not registered. Call `
				+ `engine.addRule(ruleId, rule) first.`,
			);
		}

		const bitmap = this._buildBitmapForRule(rule);

		this._bitmaps.set(ruleId, bitmap);

		return bitmap;
	}

	// #region docs:bitmap-compute-results
	/**
	 * Compute the result indices for the currently-active rule set via bitwise AND of all
	 * rule bitmaps.
	 *
	 * @returns A `Uint32Array` of source-data indices that pass all active rules. Returns the
	 *   indices of all source data when no rules are active.
	 */
	computeResults(): Uint32Array {
		this._invalidateIfVersionChanged();

		const rules = this._store.rules.value;
		const items = this._store.sourceData.value;

		if (rules.size === 0) {
			// No active rules → all indices pass.
			const all = new Uint32Array(items.length);

			for (let i = 0; i < items.length; i++) {
				all[i] = i;
			}

			return all;
		}

		const passing = this._intersectActive();
		const slots = passing.toUint32Array();

		// This call's own set: freed now, not left for the garbage collector (see `RoaringBitmap32.dispose`).
		passing.dispose();

		return this._store.slots.positionsOf(slots);
	}
	// #endregion docs:bitmap-compute-results

	/**
	 * The accelerated answer to "which working-set positions pass?", or `null` when the bitmap
	 * path cannot give the exact answer right now. Declines when bitmaps are not engaged
	 * ({@link BitmapIndex.shouldUseBitmap}), in expression mode, when an `'or'` group spans two or
	 * more registered rules, and when the working set is not the source data (bitmaps index the
	 * source data). Installed as the store's results accelerator and used by
	 * `engine.computeResults()`.
	 *
	 * @returns Passing indices, ascending — identical to the predicate evaluator's — or `null`
	 */
	tryComputeResults(): Uint32Array | null {
		return this._canCompute() ? this.computeResults() : null;
	}

	/**
	 * How many items pass, counted from the bitmaps without listing them — or `null` exactly when
	 * {@link BitmapIndex.tryComputeResults} declines.
	 *
	 * @returns The count, or `null`
	 */
	tryCountResults(): number | null {
		if (!this._canCompute()) {
			return null;
		}
		this._invalidateIfVersionChanged();
		if (this._store.rules.value.size === 0) {
			return this._store.sourceData.value.length;
		}
		const passing = this._intersectActive();
		const count = passing.size;

		passing.dispose();

		return count;
	}

	/**
	 * Whether the AND of the active rules' bitmaps is the engine's answer: no expression, no working set of
	 * its own, rules composed only by AND, and bitmaps engaged.
	 *
	 * @returns `true` when it is
	 */
	private _canCompute(): boolean {
		const store = this._store;

		return store.expression.value === null
			&& store.workingSet.value === store.sourceData.value
			&& isConjunctive(store.rules.value.keys(), store.groups.value)
			&& this.shouldUseBitmap();
	}

	/**
	 * Build a one-off bitmap for an arbitrary rule over the current source data, through the same
	 * routes a registered rule's bitmap takes (R-tree for geo, inverted index for text, predicate
	 * scan otherwise). Not cached: the caller owns it, and disposes it. Used by the exclusion graph for a
	 * hypothetical candidate rule.
	 * Requires bitmaps to be engaged ({@link BitmapIndex.isReady}).
	 */
	buildEphemeralBitmap(rule: FilterRule): RoaringBitmap32 {
		this._invalidateIfVersionChanged();

		return this._buildBitmapForRule(rule);
	}

	/**
	 * Hypothetical intersection for the simulation API — applies a modification to a clone of
	 * the active rule set, computes the resulting items, returns them.
	 *
	 * @param modification - The hypothetical modification to apply
	 * @returns The would-be result items, or `null` if the bitmap path can't handle this
	 *   modification. The caller falls back to predicate evaluation when `null` is returned.
	 *
	 * @remarks
	 * Modifications the bitmap path handles cleanly:
	 *   - `withRule: [id, rule]` — build the new rule's bitmap on the fly, AND it into the chain
	 *   - `withoutRule: id` — skip that rule's bitmap from the AND chain
	 *   - `ignoreRules: [ids]` — skip those rules' bitmaps from the AND chain
	 *
	 * Modifications the bitmap path declines:
	 *   - `withSourceData` — would invalidate the index against a different corpus
	 *   - `withExpression` set to a non-null `CompositeRule` (OR / NOT need recursive eval)
	 *   - Engine currently in expression mode (active expression isn't a simple AND chain)
	 *   - A working set that differs from the source data (bitmaps index the source data)
	 *   - An `'or'` group that would span two or more of the effective rules
	 */
	simulateIntersection(modification: SimulationModification): null | readonly T[] {
		if (!this._canSimulate(modification)) {
			return null;
		}

		const items = this._store.sourceData.value;
		const ignoredIds = new Set(modification.ignoreRules ?? []);

		// Build the effective rule list: start from active rules, apply withoutRule + ignoreRules.
		const ruleIds: RuleId[] = [];

		for (const id of this._store.rules.value.keys()) {
			if (ignoredIds.has(id)) {
				continue;
			}
			if (modification.withoutRule === id) {
				continue;
			}
			ruleIds.push(id);
		}
		const effectiveIds = modification.withRule ? [...ruleIds, modification.withRule[0]] : ruleIds;

		if (!isConjunctive(effectiveIds, this._store.groups.value)) {
			return null;
		}

		this._invalidateIfVersionChanged();

		// Build the working bitmap chain.
		const bitmaps: RoaringBitmap32[] = [];

		for (const id of ruleIds) {
			// If the with-rule's id matches an active rule, skip the cached version — the
			// WITH-version is added below.
			if (modification.withRule && modification.withRule[0] === id) {
				continue;
			}
			bitmaps.push(this.getBitmap(id));
		}

		// Append the withRule bitmap if present: this call's own, freed with the accumulator below.
		const hypothetical = modification.withRule === undefined ? undefined : this._buildBitmapForRule(modification.withRule[1]);

		if (hypothetical !== undefined) {
			bitmaps.push(hypothetical);
		}

		if (bitmaps.length === 0) {
			// No effective rules → all items pass.
			return [...items];
		}

		// Sort smallest-first for fastest intersection, then AND.
		bitmaps.sort((a, b) => a.size - b.size);

		const [smallest] = bitmaps;

		/* v8 ignore next 3 -- defensive: bitmaps.length === 0 handled above, so `smallest` is always defined */
		if (smallest === undefined) {
			return [...items];
		}
		const accumulator = smallest.clone();

		for (let i = 1; i < bitmaps.length; i++) {
			const next = bitmaps[i];

			/* v8 ignore next 3 -- defensive: noUncheckedIndexedAccess guard; bitmaps is dense */
			if (next === undefined) {
				continue;
			}
			accumulator.andInPlace(next);
			if (accumulator.size === 0) {
				break;
			}
		}

		const slots = accumulator.toArray();

		accumulator.dispose();
		hypothetical?.dispose();

		return this._itemsAt(slots);
	}

	/** Invalidate the cached bitmap for a specific rule (on rule change). */
	invalidateRule(ruleId: RuleId): void {
		this._bitmaps.get(ruleId)?.dispose();
		this._bitmaps.delete(ruleId);
	}

	/**
	 * Free every rule's bitmap (on clear-all / reset). The indexes stay: they are built from the source data
	 * alone, so the next rule reads them as they are, as it does after `invalidateRule`.
	 */
	invalidateAllRules(): void {
		this._freeBitmaps();
	}

	/** Clear all bitmaps and indexes (on new source data, a devtools restore, and `destroy()`). */
	clear(): void {
		this._freeBitmaps();
		this._indexes.clear();
		this._sequence = null;
	}

	/** Diagnostic: how many per-rule bitmaps are currently cached. */
	get cachedBitmapCount(): number {
		return this._bitmaps.size;
	}

	// ─── Internal ──────────────────────────────────────────────────────────

	// #region docs:bitmap-intersect
	/**
	 * The slots passing every active rule: the AND of their bitmaps.
	 *
	 * @returns A fresh bitmap the caller owns, and disposes
	 */
	private _intersectActive(): RoaringBitmap32 {
		const rules = this._store.rules.value;

		// Start with a clone of the smallest bitmap (smallest-first → fastest AND chain). Bitmaps hold slots;
		// the answer is positions, in the same order (`SourceSlots`).
		const ruleIds = [...rules.keys()];
		const bitmapsForRules = ruleIds.map((id) => this.getBitmap(id));

		bitmapsForRules.sort((a, b) => a.size - b.size);

		const [smallest] = bitmapsForRules;

		/* v8 ignore next 3 -- defensive: rules.size > 0 checked above, so `smallest` is always defined; guard keeps access type-safe */
		if (smallest === undefined) {
			return createRoaringBitmap();
		}
		const accumulator = smallest.clone();

		for (let i = 1; i < bitmapsForRules.length; i++) {
			const next = bitmapsForRules[i];

			/* v8 ignore next 3 -- defensive: noUncheckedIndexedAccess guard; bitmapsForRules is dense */
			if (next === undefined) {
				continue;
			}
			accumulator.andInPlace(next);
			if (accumulator.size === 0) {
				break;
			} // Short-circuit on empty intersection.
		}

		return accumulator;
	}
	// #endregion docs:bitmap-intersect

	/**
	 * The items some slots hold, in slot order, which is source order.
	 *
	 * @param slots - Passing slots, ascending
	 * @returns Their items
	 */
	private _itemsAt(slots: readonly number[]): T[] {
		const slotItems = this._store.slots.items;
		const result: T[] = [];

		for (const slot of slots) {
			const item = slotItems[slot];

			/* v8 ignore next 3 -- defensive: items is dense; a bitmap index always resolves to an item */
			if (item === undefined) {
				continue;
			}
			result.push(item);
		}

		return result;
	}

	/**
	 * Whether the store and modification are within the bitmap path's competence: no data swap,
	 * no expression (current or hypothetical), the working set is the source data, and bitmaps
	 * are engaged. The group check needs the modified rule ids, so it stays in the caller.
	 */
	private _canSimulate(modification: SimulationModification): boolean {
		const store = this._store;

		return modification.withSourceData === undefined
			&& modification.withExpression === undefined
			&& store.expression.value === null
			&& store.workingSet.value === store.sourceData.value
			&& this.isReady;
	}

	/**
	 * Free every rule's bitmap. The garbage collector does not see WebAssembly memory, and frees nothing
	 * while a loop holds the thread: left to it, the bitmaps of rules changed again and again fill that
	 * memory.
	 */
	private _freeBitmaps(): void {
		freePostings(this._bitmaps);
		this._bitmaps.clear();
	}

	// #region docs:bitmap-lazy-build
	/**
	 * Bring the cached bitmaps up to date with the source data: recheck the slots an in-place change touched
	 * (`catchUpBitmaps`), or drop them all when the slots were laid out afresh or the change log no longer
	 * reaches back to them. O(1) while nothing changed; called at the top of every public method that reads
	 * bitmaps.
	 */
	private _invalidateIfVersionChanged(): void {
		// Read the version so a computed that consults the bitmaps reruns on every source-data change.
		void this._store.sourceDataVersion.value;
		const { slots } = this._store;
		const now = slots.sequence;

		if (this._sequence === now) {
			return;
		}
		const changes = this._sequence === null ? null : slots.changesSince(this._sequence);

		if (changes === null) {
			this._freeBitmaps();
		} else {
			catchUpBitmaps(this._bitmaps, this._store.rules.value, changes);
		}
		this._sequence = now;
	}

	/**
	 * Build the per-rule bitmap: read from an index when one answers the rule (`RuleIndexes`: the
	 * R-tree, the text postings, the field indexes), else by predicate-evaluating each source-data
	 * item against the rule, a one-time O(items) cost. The bitmap caches until invalidation.
	 *
	 * `CompositeRule` inputs would normally short-circuit through the predicate evaluator
	 * recursively, which works but defeats the bitmap-acceleration purpose. The
	 * `simulateIntersection` / `computeResults` callers only pass leaf rules into this method
	 * in typical use; for completeness we still evaluate composites here (correct but slow).
	 */
	private _buildBitmapForRule(rule: FilterRule): RoaringBitmap32 {
		// An index answers exactly what the scan below would, when one can (`RuleIndexes`).
		const indexed = this._indexes.bitmapFor(rule);

		if (indexed !== null) {
			return indexed;
		}
		// Indexed by slot; prepared over the source data, which holds the same items (`SourceSlots`).
		const items = this._store.slots.items;
		const bitmap = createRoaringBitmap();

		prepareRuleForCollection(rule, this._store.sourceData.value);
		if (rule instanceof CompositeRule) {
			// Composite — defer to predicate evaluation per item. Rare in flat-map mode; the
			// normal arrival path for composites is `engine.setExpression(...)` which short-
			// circuits this whole code path via the expression-mode guard in
			// `simulateIntersection`.
			for (let i = 0; i < items.length; i++) {
				const item = items[i];

				if (item !== undefined && rule.action(item, rule)) {
					bitmap.add(i);
				}
			}

			return bitmap;
		}

		// Leaf rule — direct predicate evaluation.
		for (let i = 0; i < items.length; i++) {
			const item = items[i];

			if (item !== undefined && rule.action(item, rule)) {
				bitmap.add(i);
			}
		}

		return bitmap;
	}
	// #endregion docs:bitmap-lazy-build
}
