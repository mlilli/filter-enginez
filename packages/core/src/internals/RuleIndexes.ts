/**
 * `RuleIndexes` — the indexes a rule's bitmap is read from instead of a scan of every item: the R-tree for
 * `GeoProximityRule`, the inverted text index for `TextSearchRule` and `FuzzySearchRule`, and the field
 * indexes for value and range rules.
 *
 * @remarks
 * Per `docs/architecture.md` §6 and §8. Owned by `BitmapIndex`, which asks {@link RuleIndexes.bitmapFor}
 * before it scans, for a registered rule and for every leaf of a composite (`composeBitmap`), whose
 * siblings may already have settled most slots: the routes that confirm item by item then confirm only
 * the slots still undecided. Every index is keyed by the rule's `field` extractor (NOT the rule), so all rules that
 * read one field share it and a rule's changed config never rebuilds it; each catches up with in-place
 * source changes on its own (`SourceSlots`), and {@link RuleIndexes.clear} drops them all.
 *
 * Each route answers exactly what the rule's `action` would, or declines with `null`:
 *
 *   - **geo** — the R-tree's exact radius query, for a positive radius (an item exactly on the center at
 *     radius 0 is the scan's).
 *   - **text** — `compileTextPlan`: word postings for `'allWords'`; gram postings narrowed to a superset,
 *     confirmed item by item, for fuzzy search (one index per key path for a multi-key rule); and, with
 *     `textIndex: 'on'`, gram postings for the other modes, confirmed only when the grams do not settle the
 *     match.
 *   - **field** — `fieldBitmapOf`: value postings and values in order, in `'auto'` from the second time a
 *     field is asked about ({@link RuleIndexes._fieldEngages}).
 *
 * @packageDocumentation
 */

import type { FilterRule } from '../rules/FilterRule.js';
import type { InternalStore } from '../store/InternalStore.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { DEFAULT_TEXT_FOLD } from '../lib/textFold.js';
import { FuzzySearchRule } from '../rules/FuzzySearchRule.js';
import { GeoProximityRule } from '../rules/GeoProximityRule.js';
import { matchesFoldedText, TextSearchRule } from '../rules/TextSearchRule.js';
import {
	FIELD_INDEX_AUTO_THRESHOLD,
	type FieldIndexMode,
	type SpatialIndexMode,
	TEXT_INDEX_AUTO_THRESHOLD,
	type TextIndexMode,
} from './accelerationModes.js';
import { ExtractorMap } from './ExtractorMap.js';
import { fieldBitmapOf, type FieldIndexes, readField } from './fieldPlan.js';
import { FieldRangeIndex, type RangeKeying, REBUILD_AFTER } from './FieldRangeIndex.js';
import { FieldValueIndex } from './FieldValueIndex.js';
import { PostingHolders } from './postings.js';
import { createRoaringBitmap } from './roaringInit.js';
import { SpatialIndex } from './SpatialIndex.js';
import { TextIndexCache } from './TextIndexCache.js';
import { compileTextPlan, confirmFuzzyCandidates, type TextCandidatePlan } from './textPlan.js';

/** How each kind of index engages. */
export interface RuleIndexModes {
	readonly field: FieldIndexMode;
	readonly spatial: SpatialIndexMode;
	readonly text: TextIndexMode;
}

/**
 * The indexes of one `BitmapIndex`.
 *
 * @typeParam T - The source-data item type
 */
export class RuleIndexes<T> implements FieldIndexes<T> {
	/** The R-trees, by coordinate source: center and radius changes never rebuild one. */
	private readonly _spatialIndexes = new ExtractorMap<SpatialIndex<T>>();

	/** The inverted text indexes, one per text field and fold. */
	private readonly _textIndexes = new TextIndexCache<T>();

	/** The value postings, by field. */
	private readonly _valueIndexes = new ExtractorMap<FieldValueIndex<T>>();

	/** The value postings again, to free when dropped (the text cache frees its own). */
	private readonly _postingHolders = new PostingHolders();

	/** The ordered values, by field and then by the way they are read. */
	private readonly _rangeIndexes = new ExtractorMap<Map<string, FieldRangeIndex<T>>>();

	/** Where the slots stood when a value or range rule last asked about each field ({@link RuleIndexes._fieldEngages}). */
	private readonly _askedAt = new ExtractorMap<number>();

	/**
	 * @param _store - The engine's store
	 * @param _modes - How each kind of index engages
	 */
	constructor(
		private readonly _store: InternalStore<T>,
		private readonly _modes: RuleIndexModes,
	) {}

	/**
	 * A rule's bitmap read from an index, or `null` when no index can answer it exactly and the caller
	 * scans.
	 *
	 * @param rule - The rule
	 * @param within - The slots the answer is needed for, when not all of them (a composite's child, whose
	 *   siblings settled the rest): the routes that confirm item by item confirm only these, and the exact
	 *   routes answer in full, for the caller to narrow
	 * @returns The passing slots, or `null`
	 */
	bitmapFor(rule: FilterRule, within?: RoaringBitmap32): RoaringBitmap32 | null {
		// Gated on a positive radius: `queryRadius` returns nothing at radius 0, where the scan keeps an
		// item sitting exactly on the center.
		if (rule instanceof GeoProximityRule && this._modes.spatial !== 'off' && rule.config.radiusKm > 0) {
			return this._geoBitmap(rule);
		}
		if (rule instanceof TextSearchRule || rule instanceof FuzzySearchRule) {
			return this._engages(this._modes.text, TEXT_INDEX_AUTO_THRESHOLD) ? this._textBitmap(rule, within) : null;
		}

		return this._fieldEngages(rule)
			? fieldBitmapOf(this, rule, this._store.slots.items)
			: null;
	}

	/**
	 * The value postings of a rule's field, made on first ask.
	 *
	 * @param rule - The rule
	 * @returns The index
	 */
	values(rule: FilterRule): FieldValueIndex<T> {
		let index = this._valueIndexes.get(rule.field);

		if (index === undefined) {
			index = new FieldValueIndex<T>(this._store, (item) => readField(rule, item));
			this._valueIndexes.set(rule.field, index);
			this._postingHolders.add(index);
		}

		return index;
	}

	/**
	 * The ordered values of a rule's field, read one way, made on first ask.
	 *
	 * @param rule - The rule
	 * @param keyingName - Names the way of reading
	 * @param keying - Reads an item's key
	 * @returns The index
	 */
	ranges(rule: FilterRule, keyingName: string, keying: RangeKeying<T>): FieldRangeIndex<T> {
		let byKeying = this._rangeIndexes.get(rule.field);

		if (byKeying === undefined) {
			byKeying = new Map();
			this._rangeIndexes.set(rule.field, byKeying);
		}
		let index = byKeying.get(keyingName);

		if (index === undefined) {
			index = new FieldRangeIndex<T>(this._store, keying);
			byKeying.set(keyingName, index);
		}

		return index;
	}

	/** Drop every index, freeing the postings it holds (on source-data change / reset). */
	clear(): void {
		this._postingHolders.freeAll();
		this._spatialIndexes.clear();
		this._textIndexes.clear();
		this._valueIndexes.clear();
		this._rangeIndexes.clear();
		this._askedAt.clear();
	}

	/**
	 * Whether an index of a mode engages now: forced `'on'`, or `'auto'` at or above its floor.
	 *
	 * @param mode - The mode
	 * @param threshold - The `'auto'` floor
	 * @returns `true` when it does
	 */
	private _engages(mode: FieldIndexMode | TextIndexMode, threshold: number): boolean {
		return mode === 'on' || (mode === 'auto' && this._store.sourceData.value.length >= threshold);
	}

	/**
	 * Whether the field indexes engage for a rule now. Building one costs more than the scan it replaces, so
	 * `'auto'` builds none for a field asked about once: a filter set and left alone, data replaced whole on
	 * every update, a rule made each time with an inline extractor (a new field each time). A field asked
	 * about before, over the same slots but for a change small enough to catch up with, engages.
	 *
	 * @param rule - The rule
	 * @returns `true` when they do
	 */
	private _fieldEngages(rule: FilterRule): boolean {
		if (this._modes.field !== 'auto' || !this._engages('auto', FIELD_INDEX_AUTO_THRESHOLD)) {
			return this._modes.field === 'on';
		}
		const { slots } = this._store;
		const askedAt = this._askedAt.get(rule.field);

		this._askedAt.set(rule.field, slots.sequence);
		const changes = askedAt === undefined ? null : slots.changesSince(askedAt);

		return changes !== null && changes.length <= REBUILD_AFTER;
	}

	/**
	 * A geo rule's bitmap from its R-tree candidate set. `queryRadius` already does the exact haversine
	 * refinement, so its returned indices ARE the passing set — no re-check.
	 *
	 * @param rule - The geo rule
	 * @returns The passing slots
	 */
	private _geoBitmap(rule: GeoProximityRule): RoaringBitmap32 {
		let index = this._spatialIndexes.get(rule.field);

		if (index === undefined) {
			// Pure over `field`, so any rule on the same field yields identical coordinates.
			index = new SpatialIndex<T>(this._store, (item) => rule.extractCoords(item));
			this._spatialIndexes.set(rule.field, index);
		}

		return createRoaringBitmap(index.queryRadius(rule.config.center, rule.config.radiusKm));
	}

	/**
	 * A text rule's bitmap via the inverted index when the compiled plan allows it, else `null`.
	 *
	 * - **authoritative** (`allWords`) — the AND of word postings IS the exact passing set.
	 * - **confirm** (the substring family) — the AND of the query's gram postings: the passing set itself
	 *   when the plan is exact, else each survivor kept only when its folded text, kept by the index,
	 *   matches the folded query as the rule's `action` matches it (`matchesFoldedText`). Only with
	 *   `textIndex: 'on'`: the first such search builds the postings, which over long text costs many scans.
	 * - **candidate** (fuzzy) — the gram pre-filter is a superset of the Fuse matches: of the rule's field, or
	 *   the union over its key paths, since Fuse keeps an item when any key matches. The rule is prepared
	 *   over the survivors (one Fuse search across them) and each confirmed with its `action`.
	 * - **bypass** — `null`.
	 *
	 * Given `within`, the candidate and confirm routes confirm only the survivors inside it.
	 *
	 * @param rule - The text rule
	 * @param within - The slots the answer is needed for, or `undefined` for all
	 * @returns The passing slots, or `null`
	 */
	private _textBitmap(rule: FuzzySearchRule | TextSearchRule, within: RoaringBitmap32 | undefined): RoaringBitmap32 | null {
		const plan = compileTextPlan(rule);

		if (plan.strategy === 'bypass' || (plan.strategy === 'confirm' && this._modes.text !== 'on')) {
			return null;
		}
		const items = this._store.slots.items;

		if (plan.strategy === 'candidate') {
			return createRoaringBitmap(confirmFuzzyCandidates(rule, items, this._fuzzyCandidates(rule, plan, within)));
		}
		const index = this._textIndexes.get(this._store, rule, plan.fold);

		if (plan.strategy === 'authoritative') {
			return index.queryAllWords(plan.queryWords);
		}
		const candidates = index.queryEveryGram(plan.grams);

		if (plan.isExact) {
			return candidates;
		}
		if (within !== undefined) {
			candidates.andInPlace(within);
		}
		const passing = createRoaringBitmap();
		const texts = index.foldedTexts();
		const slots = candidates.toArray();

		candidates.dispose();
		for (const slot of slots) {
			// A candidate holds a gram, so its slot holds text; matched as the rule's `action` matches it.
			if (matchesFoldedText(texts[slot] as string, plan.needle, plan.mode)) {
				passing.add(slot);
			}
		}

		return passing;
	}

	/**
	 * A fuzzy rule's candidate slots: those meeting the pattern's conditions in its field's index, or in any
	 * of its key paths' indexes.
	 *
	 * @param rule - The fuzzy rule
	 * @param plan - Its candidate plan
	 * @param within - The slots to keep candidates from, or `undefined` for all
	 * @returns The candidate slots, ascending
	 */
	private _fuzzyCandidates(
		rule: FuzzySearchRule | TextSearchRule,
		plan: TextCandidatePlan,
		within: RoaringBitmap32 | undefined,
	): number[] {
		const indexes = plan.keyPaths === undefined
			? [this._textIndexes.get(this._store, rule, DEFAULT_TEXT_FOLD)]
			: plan.keyPaths.map((keyPath) => this._textIndexes.getForKeyPath(this._store, keyPath));
		const candidates = createRoaringBitmap();

		for (const index of indexes) {
			const ofIndex = index.queryFuzzyBound(plan.bound);

			candidates.orInPlace(ofIndex);
			ofIndex.dispose();
		}
		if (within !== undefined) {
			candidates.andInPlace(within);
		}
		const slots = candidates.toArray();

		candidates.dispose();

		return slots;
	}
}
