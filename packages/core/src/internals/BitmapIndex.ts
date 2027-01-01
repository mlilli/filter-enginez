/**
 * `BitmapIndex` — Roaring-Bitmap acceleration layer for filter intersection.
 *
 * @remarks
 * Per `docs/architecture.md` §6.1. For each active rule,
 * maintains a `RoaringBitmap32` where bit `i` is 1 iff source-data item `i` passes that rule.
 * Filter intersection then becomes a bitwise AND across bitmaps — O(rules) AND ops instead of
 * O(items × rules) predicate evaluations (99.3× faster than a predicate pass at 10k items with
 * warm bitmaps; see `benchmarks/RESULTS.md`).
 *
 * **The bitmap path answers any filter expression over the source data.** The effective expression —
 * the registered rules ANDed, with filter groups folded in, or an explicit `setExpression` tree — is
 * answered from bitmaps by `composeBitmap`: `and` as the intersection, `or` as the union, `not` as the
 * complement against the live slots, with each registered rule's bitmap read from the cache and every
 * other node answered by an index or a scan confined to the slots its siblings left undecided. A working
 * set narrower than the source data (bitmaps index the source data) makes
 * {@link BitmapIndex.tryComputeResults} and {@link BitmapIndex.simulateIntersection} return `null`, and
 * the caller evaluates with the predicate path instead — same answer, different cost.
 *
 * **Lazy per-rule build.** A rule's bitmap is built on first access, read from an index when one
 * answers the rule (`RuleIndexes`), composed from its children's bitmaps for a `CompositeRule`, else by
 * predicate evaluation across the current source data (`O(items)` per rule, one-time). Cached and
 * reused; cleared on `invalidateRule(ruleId)` (`RULE_CHANGED`), `invalidateAllRules()` (`RULES_CLEARED`,
 * `RESET`) or `clear()` (`SOURCE_DATA_SET`). A composite's children get no entries of their own: the
 * indexes they read persist, and the composite's answer is what is cached.
 *
 * **Auto-engagement threshold.** In `'auto'` mode, the bitmap path engages when source data
 * length ≥ 500. Below that the bitmap-build cost (one predicate pass) exceeds the
 * intersection-time savings; above it the bitmap path strictly wins.
 *
 * @packageDocumentation
 */

import type { FilterGroup } from '../composition/FilterGroup.js';
import type { InternalStore } from '../store/InternalStore.js';
import type { RuleId, SimulationModification } from '../types.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { composeFlatExpression } from '../composition/composeFlatExpression.js';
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
import { type BitmapRoutes, bitmapWithin, composeBitmap } from './composeBitmap.js';
import { freePostings } from './postings.js';
import { createRoaringBitmap, isBitmapAccelerationReady } from './roaringInit.js';
import { RuleIndexes } from './RuleIndexes.js';
import { simulatedExpression } from './simulatedExpression.js';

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

	/**
	 * The effective expression's passing slots, kept for the state they were composed for (the store's
	 * expression, rules, groups and slot sequence, each replaced, never mutated, on change), so a count and a
	 * results read compose once. Dropped with the bitmaps it was built from.
	 */
	private _answer: {
		readonly bitmap: RoaringBitmap32;
		readonly expression: FilterRule | null;
		readonly groups: readonly FilterGroup[];
		readonly rules: ReadonlyMap<RuleId, FilterRule>;
		readonly sequence: number;
	} | null = null;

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
	 * Compute the result indices afresh from the rules' bitmaps: the effective expression (the registered
	 * rules ANDed, with filter groups folded in, or the explicit expression's tree) composed by
	 * `composeBitmap`, each registered rule's bitmap read from the cache.
	 *
	 * @returns A `Uint32Array` of source-data indices that pass. Returns the indices of all source data
	 *   when no rule constrains them.
	 */
	computeResults(): Uint32Array {
		return this._positionsOf(true);
	}
	// #endregion docs:bitmap-compute-results

	/**
	 * The result indices as {@link BitmapIndex.computeResults} gives them, composed once per state unless
	 * `fresh` is asked for.
	 *
	 * @param fresh - Compose afresh even when the state is unchanged
	 * @returns Passing source-data indices, ascending
	 */
	private _positionsOf(fresh: boolean): Uint32Array {
		this._invalidateIfVersionChanged();

		const passing = this._effectiveAnswer(fresh);

		if (passing === null) {
			// Nothing constrains → all indices pass.
			const all = new Uint32Array(this._store.sourceData.value.length);

			for (let i = 0; i < all.length; i++) {
				all[i] = i;
			}

			return all;
		}

		// Bitmaps hold slots; the answer is positions, in the same order (`SourceSlots`).
		return this._store.slots.positionsOf(passing.toUint32Array());
	}

	/**
	 * The accelerated answer to "which working-set positions pass?", or `null` when the bitmap
	 * path cannot give the exact answer right now. Declines when bitmaps are not engaged
	 * ({@link BitmapIndex.shouldUseBitmap}) and when the working set is not the source data (bitmaps
	 * index the source data). Installed as the store's results accelerator and used by
	 * `engine.computeResults()`.
	 *
	 * @param options - `fresh: true` composes the answer afresh (`engine.computeResults()`, which is what
	 *   to time); otherwise an answer already composed for the same state, by a count or an earlier read,
	 *   is read again
	 * @param options.fresh - Compose afresh even when the state is unchanged
	 * @returns Passing indices, ascending — identical to the predicate evaluator's — or `null`
	 */
	tryComputeResults(options: { readonly fresh?: boolean } = {}): Uint32Array | null {
		return this._canCompute() ? this._positionsOf(options.fresh === true) : null;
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

		return this._effectiveAnswer(false)?.size ?? this._store.sourceData.value.length;
	}

	/**
	 * Whether the bitmaps can give the engine's answer: no working set of its own, and bitmaps engaged.
	 *
	 * @returns `true` when they can
	 */
	private _canCompute(): boolean {
		return this._store.workingSet.value === this._store.sourceData.value && this.shouldUseBitmap();
	}

	/**
	 * Build a one-off bitmap for an arbitrary rule over the current source data, through the same
	 * routes a registered rule's bitmap takes (R-tree for geo, inverted index for text, composed from
	 * its children for a composite, predicate scan otherwise). Not cached: the caller owns it, and
	 * disposes it. Used by the exclusion graph for a hypothetical candidate rule.
	 * Requires bitmaps to be engaged ({@link BitmapIndex.isReady}).
	 */
	buildEphemeralBitmap(rule: FilterRule): RoaringBitmap32 {
		this._invalidateIfVersionChanged();

		return this._buildBitmapForRule(rule);
	}

	/**
	 * The simulation API's answer from bitmaps: the modified expression (`simulatedExpression`) composed
	 * from the rules' bitmaps, each unchanged registered rule's read from the cache.
	 *
	 * @param modification - The hypothetical modification to apply
	 * @returns The would-be result items, or `null` if the bitmap path can't answer it. The caller
	 *   falls back to predicate evaluation when `null` is returned.
	 *
	 * @remarks
	 * Every modification over the current source data is answered: `withRule`, `withoutRule`,
	 * `ignoreRules`, `withExpression` (set or cleared), with filter groups folded in. Declined:
	 *   - `withSourceData` — would invalidate the index against a different corpus
	 *   - A working set that differs from the source data (bitmaps index the source data)
	 *   - Bitmaps not engaged
	 */
	simulateIntersection(modification: SimulationModification): null | readonly T[] {
		if (!this._canSimulate(modification)) {
			return null;
		}
		const expression = simulatedExpression(this._store, modification);

		if (expression === null) {
			// Nothing constrains → all items pass.
			return [...this._store.sourceData.value];
		}
		this._invalidateIfVersionChanged();

		const passing = this._answerFor(expression);
		const slots = passing.toArray();

		passing.dispose();

		return this._itemsAt(slots);
	}

	/** Invalidate the cached bitmap for a specific rule (on rule change). */
	invalidateRule(ruleId: RuleId): void {
		this._bitmaps.get(ruleId)?.dispose();
		this._bitmaps.delete(ruleId);
		this._dropAnswer();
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
	 * The effective expression's passing slots, composed once per state. Composed from the expression as set,
	 * or as the flat rules and groups compose (`composeFlatExpression`), not from the store's simplified
	 * `effectiveExpression`: simplifying rebuilds composites, and a registered composite is found in the cache
	 * by identity. The answer is the same; the evaluator's empty-operand rules hold in `composeBitmap` too.
	 *
	 * @param fresh - Compose afresh even when the state is unchanged
	 * @returns The index's own bitmap (read it at once), or `null` when no rule constrains the items
	 */
	private _effectiveAnswer(fresh: boolean): RoaringBitmap32 | null {
		const store = this._store;
		const expression = store.expression.value;
		const rules = store.rules.value;
		const groups = store.groups.value;
		const { sequence } = store.slots;
		const answer = this._answer;

		if (!fresh && answer !== null && answer.expression === expression && answer.rules === rules && answer.groups === groups
			&& answer.sequence === sequence) {
			return answer.bitmap;
		}
		this._dropAnswer();
		const effective = expression ?? composeFlatExpression(rules, groups);

		if (effective === null) {
			return null;
		}
		const bitmap = this._answerFor(effective);

		this._answer = { bitmap, expression, groups, rules, sequence };

		return bitmap;
	}

	/**
	 * The live slots passing an expression: each registered rule's bitmap from the cache (built on first
	 * read), every other node composed (`composeBitmap`) or read from an index or a scan.
	 *
	 * @param expression - The expression
	 * @returns A fresh bitmap the caller owns, and disposes
	 */
	private _answerFor(expression: FilterRule): RoaringBitmap32 {
		const live = this._liveSlots();
		const passing = bitmapWithin(expression, live, this._routes(true));

		live.dispose();

		return passing;
	}
	// #endregion docs:bitmap-intersect

	/**
	 * Where a node's bitmap comes from, for `composeBitmap`.
	 *
	 * @param withCache - Whether a registered rule's bitmap is read from the cache. Off while building a
	 *   registered composite's own bitmap, whose children are answered afresh
	 * @returns The routes
	 */
	private _routes(withCache: boolean): BitmapRoutes {
		const ids = new Map<FilterRule, RuleId>();

		if (withCache) {
			for (const [id, rule] of this._store.rules.value) {
				ids.set(rule, id);
			}
		}

		return {
			indexed: (rule, within) => this._indexes.bitmapFor(rule, within),
			registered: (rule) => {
				const id = ids.get(rule);

				return id === undefined ? undefined : this.getBitmap(id);
			},
			scan: (rule, domain) => this._scan(rule, domain),
		};
	}

	/**
	 * The slots that hold an item: every slot but those a removal emptied.
	 *
	 * @returns A fresh bitmap the caller owns
	 */
	private _liveSlots(): RoaringBitmap32 {
		const slotItems = this._store.slots.items;
		const live = createRoaringBitmap().addRange(0, slotItems.length);

		for (let slot = 0; slot < slotItems.length; slot++) {
			if (slotItems[slot] === undefined) {
				live.remove(slot);
			}
		}

		return live;
	}

	/**
	 * The slots of a domain whose items pass a rule, by its `action`, prepared over those items only.
	 *
	 * @param rule - The rule
	 * @param domain - Live slots
	 * @returns A fresh bitmap the caller owns
	 */
	private _scan(rule: FilterRule, domain: RoaringBitmap32): RoaringBitmap32 {
		const slotItems = this._store.slots.items;
		const slots = domain.toArray();
		const items = slots.map((slot) => slotItems[slot]);
		const passing = createRoaringBitmap();

		prepareRuleForCollection(rule, items);
		for (let i = 0; i < slots.length; i++) {
			if (rule.action(items[i], rule)) {
				passing.add(slots[i] as number);
			}
		}

		return passing;
	}

	/** Free the kept answer to the effective expression. */
	private _dropAnswer(): void {
		this._answer?.bitmap.dispose();
		this._answer = null;
	}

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
	 * Whether the store and modification are within the bitmap path's competence: no data swap, the
	 * working set is the source data, and bitmaps are engaged.
	 */
	private _canSimulate(modification: SimulationModification): boolean {
		return modification.withSourceData === undefined && this._canCompute();
	}

	/**
	 * Free every rule's bitmap. The garbage collector does not see WebAssembly memory, and frees nothing
	 * while a loop holds the thread: left to it, the bitmaps of rules changed again and again fill that
	 * memory.
	 */
	private _freeBitmaps(): void {
		freePostings(this._bitmaps);
		this._bitmaps.clear();
		this._dropAnswer();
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
	 * Build the per-rule bitmap: composed from its children's bitmaps for a `CompositeRule`
	 * (`composeBitmap`, over the live slots), else read from an index when one answers the rule
	 * (`RuleIndexes`: the R-tree, the text postings, the field indexes), else by predicate-evaluating
	 * each source-data item against the rule, a one-time O(items) cost. The bitmap caches until
	 * invalidation.
	 */
	private _buildBitmapForRule(rule: FilterRule): RoaringBitmap32 {
		if (rule instanceof CompositeRule) {
			const live = this._liveSlots();
			const passing = composeBitmap(rule, live, this._routes(false));

			live.dispose();

			return passing;
		}
		// An index answers exactly what the scan below would, when one can (`RuleIndexes`).
		const indexed = this._indexes.bitmapFor(rule);

		if (indexed !== null) {
			return indexed;
		}
		// Indexed by slot; prepared over the source data, which holds the same items (`SourceSlots`).
		const items = this._store.slots.items;
		const bitmap = createRoaringBitmap();

		prepareRuleForCollection(rule, this._store.sourceData.value);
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
