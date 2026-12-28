/**
 * `FieldValueIndex` — one field's values, each with the slots that hold it, so a value rule's bitmap is a
 * union or an intersection of postings instead of a scan of every item.
 *
 * @remarks
 * Per `docs/architecture.md` §8b. Lives inside `BitmapIndex` (through `RuleIndexes`), keyed by the rule's
 * `field`, so every value rule on one field shares it and a changed selection never rebuilds it. Two
 * posting maps, because the rules treat an array field apart from a single value:
 *
 *   - `alone` — `value → slots` whose field value, not an array, is that value;
 *   - `inArray` — `value → slots` whose field is an array holding that value (an array's holes are passed
 *     over, as `Array.prototype.some` passes over them).
 *
 * Values are `Map` keys, so they meet by SameValueZero, the comparison `Array.prototype.includes` and the
 * array rules use. A value read by `===` (`ValueRule`, `BooleanRule`) differs only for `NaN`, which those
 * routes never ask for (`fieldPlan`).
 *
 * **Lazy build, kept current.** Both maps build on first use. Postings hold slots (`SourceSlots`); after an
 * in-place source change they catch up on their next use by taking each changed slot out of the old item's
 * values and into the new item's, and rebuild only when the slots were laid out afresh or the change log no
 * longer reaches back to them.
 *
 * @packageDocumentation
 */

import type { InternalStore } from '../store/InternalStore.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { addTo, freePostings, takeFrom } from './postings.js';
import { createRoaringBitmap } from './roaringInit.js';

/** Both posting maps and where they stand against the store's slots. */
interface ValuePostings {
	readonly alone: Map<unknown, RoaringBitmap32>;
	readonly inArray: Map<unknown, RoaringBitmap32>;
	/** The slots' sequence they were built or caught up at. */
	readonly sequence: number;
}

/**
 * The value postings of one field.
 *
 * @typeParam T - The source-data item type
 */
export class FieldValueIndex<T> {
	private _postings: ValuePostings | undefined;

	/**
	 * @param _store - The engine's store: the slots and their change log
	 * @param _read - Reads an item's field value, as the rules' `getFieldValue` does
	 */
	constructor(
		private readonly _store: InternalStore<T>,
		private readonly _read: (item: T) => unknown,
	) {}

	/**
	 * The slots whose field value, not an array, is one of `values`.
	 *
	 * @param values - The values
	 * @returns A fresh bitmap (owned by the caller)
	 */
	alone(values: Iterable<unknown>): RoaringBitmap32 {
		return unionOf(this._current().alone, values);
	}

	/**
	 * The slots whose field is an array holding at least one of `values`.
	 *
	 * @param values - The values
	 * @returns A fresh bitmap (owned by the caller)
	 */
	inAnyArray(values: Iterable<unknown>): RoaringBitmap32 {
		return unionOf(this._current().inArray, values);
	}

	/** Free the postings. The next ask builds them afresh. */
	clear(): void {
		freePostings(this._postings?.alone);
		freePostings(this._postings?.inArray);
		this._postings = undefined;
	}

	/**
	 * The posting maps brought up to date: as they are when nothing changed, caught up slot by slot after an
	 * in-place change, built afresh when there are none yet or they can no longer catch up.
	 *
	 * @returns The current maps
	 */
	private _current(): ValuePostings {
		// Read the version so a computed that consults the postings reruns on every source-data change.
		void this._store.sourceDataVersion.value;
		const { slots } = this._store;
		const now = slots.sequence;
		const postings = this._postings;

		if (postings?.sequence === now) {
			return postings;
		}
		const changes = postings === undefined ? null : slots.changesSince(postings.sequence);

		if (postings === undefined || changes === null) {
			this.clear();
			const built: ValuePostings = { alone: new Map(), inArray: new Map(), sequence: now };

			slots.items.forEach((item, slot) => {
				this._post(built, item, slot, addTo);
			});
			this._postings = built;

			return built;
		}
		for (const { next, previous, slot } of changes) {
			this._post(postings, previous, slot, takeFrom);
			this._post(postings, next, slot, addTo);
		}
		this._postings = { alone: postings.alone, inArray: postings.inArray, sequence: now };

		return this._postings;
	}

	/**
	 * Post (or take back) one item's values for a slot; nothing for an empty slot.
	 *
	 * @param postings - The maps
	 * @param item - The item, or `undefined`
	 * @param slot - Its slot
	 * @param change - `addTo` or `takeFrom`
	 */
	private _post(postings: ValuePostings, item: T | undefined, slot: number, change: PostingChange): void {
		if (item === undefined) {
			return;
		}
		const value = this._read(item);

		if (!Array.isArray(value)) {
			change(postings.alone, value, slot);

			return;
		}
		// Each distinct element once, holes passed over (as `some` passes over them).
		const held = new Set<unknown>();

		for (let index = 0; index < value.length; index++) {
			if (index in value) {
				held.add(value[index]);
			}
		}
		for (const element of held) {
			change(postings.inArray, element, slot);
		}
	}
}

/** Adds a slot to a value's posting, or takes it out. */
type PostingChange = (map: Map<unknown, RoaringBitmap32>, value: unknown, slot: number) => void;

/**
 * The union of some values' postings.
 *
 * @param map - The postings
 * @param values - The values
 * @returns A fresh bitmap
 */
function unionOf(map: ReadonlyMap<unknown, RoaringBitmap32>, values: Iterable<unknown>): RoaringBitmap32 {
	const union = createRoaringBitmap();

	for (const value of values) {
		const posting = map.get(value);

		if (posting !== undefined) {
			union.orInPlace(posting);
		}
	}

	return union;
}
