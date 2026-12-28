/**
 * `FieldRangeIndex` — one field's values kept in order, each with its slot, so a range rule's bitmap is a
 * binary search plus the items inside the range instead of a scan of every item.
 *
 * @remarks
 * Per `docs/architecture.md` §8b. Lives inside `BitmapIndex` (through `RuleIndexes`), keyed by the rule's
 * `field` and by how its values are read (`RangeKeying`): numbers, `YYYY-MM-DD` days, or the times a
 * `DateRangeRule` reads in its time zone. Every item falls into one of three groups:
 *
 *   - **ordered** — its key, kept in order beside its slot (numbers, or strings, never both in one index);
 *   - **loose** — a value the order cannot place (a string or `NaN` read as a number): kept apart, so the
 *     caller checks each with the rule's own `action`, which is how a scan treats every item;
 *   - **never** — a value the rule can never pass (`null`, `undefined`, a value that is not a day or date):
 *     left out.
 *
 * **Lazy build, kept current.** The order builds on first use (one sort). After an in-place source change
 * it catches up on its next use, each changed slot's old entry taken out and its new one put in by binary
 * search; a change of more than {@link REBUILD_AFTER} slots sorts again instead, and so does a new layout
 * of the slots or a change the log no longer reaches back to.
 *
 * @packageDocumentation
 */

import type { InternalStore } from '../store/InternalStore.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { createRoaringBitmap } from './roaringInit.js';

/** A key the order holds: every key of one index is a number, or every key is a string. */
export type RangeKey = number | string;

/** The answer for a value the order cannot place: the caller checks it with the rule itself. */
export const LOOSE: unique symbol = Symbol('loose');

/**
 * How an index reads an item's key: the key, {@link LOOSE}, or `undefined` for a value no range passes.
 */
export type RangeKeying<T> = (item: T) => RangeKey | undefined | typeof LOOSE;

/** One end of a range. */
export interface RangeEnd {
	readonly inclusive: boolean;
	readonly value: RangeKey;
}

/**
 * The most changed slots caught up one by one; more are cheaper sorted afresh (each one by one costs a
 * move of the entries after it).
 */
export const REBUILD_AFTER = 64;

/** The ordered entries and the loose slots, and where they stand against the store's slots. */
interface Ordered {
	readonly keys: RangeKey[];
	readonly loose: Set<number>;
	/** The slots' sequence they were built or caught up at. */
	readonly sequence: number;
	readonly slots: number[];
}

/**
 * The ordered values of one field, read one way.
 *
 * @typeParam T - The source-data item type
 */
export class FieldRangeIndex<T> {
	private _ordered: Ordered | undefined;

	/**
	 * @param _store - The engine's store: the slots and their change log
	 * @param _keyOf - Reads an item's key
	 */
	constructor(
		private readonly _store: InternalStore<T>,
		private readonly _keyOf: RangeKeying<T>,
	) {}

	/**
	 * The slots whose key lies between two ends.
	 *
	 * @param low - The lower end, or `undefined` for none
	 * @param high - The upper end, or `undefined` for none
	 * @returns A fresh bitmap (owned by the caller)
	 */
	between(low: RangeEnd | undefined, high: RangeEnd | undefined): RoaringBitmap32 {
		const { keys, slots } = this._current();
		const from = low === undefined ? 0 : placeOf(keys, low.value, !low.inclusive);
		const to = high === undefined ? keys.length : placeOf(keys, high.value, high.inclusive);

		// In slot order: a bitmap takes ascending values far faster than values in key order.
		return createRoaringBitmap(Uint32Array.from(slots.slice(from, Math.max(from, to))).sort());
	}

	/**
	 * The slots whose value the order cannot place, for the caller to check with the rule.
	 *
	 * @returns The slots
	 */
	loose(): ReadonlySet<number> {
		return this._current().loose;
	}

	/**
	 * The order brought up to date: as it is when nothing changed, caught up entry by entry after a small
	 * in-place change, sorted afresh otherwise.
	 *
	 * @returns The current order
	 */
	private _current(): Ordered {
		// Read the version so a computed that consults the order reruns on every source-data change.
		void this._store.sourceDataVersion.value;
		const { slots } = this._store;
		const now = slots.sequence;
		const ordered = this._ordered;

		if (ordered?.sequence === now) {
			return ordered;
		}
		const changes = ordered === undefined ? null : slots.changesSince(ordered.sequence);

		if (ordered === undefined || changes === null || changes.length > REBUILD_AFTER) {
			this._ordered = this._build(now);

			return this._ordered;
		}
		for (const { next, previous, slot } of changes) {
			this._take(ordered, previous, slot);
			this._put(ordered, next, slot);
		}
		this._ordered = { ...ordered, sequence: now };

		return this._ordered;
	}

	/**
	 * Every item's entry, sorted by key (and by slot among equal keys).
	 *
	 * @param sequence - The slots' sequence now
	 * @returns The order
	 */
	private _build(sequence: number): Ordered {
		// By slot, and the slots that have one: sorting slots alone is far faster than sorting pairs.
		const keyOf: RangeKey[] = [];
		const placed: number[] = [];
		const loose = new Set<number>();

		this._store.slots.items.forEach((item, slot) => {
			const key = item === undefined ? undefined : this._keyOf(item);

			if (key === LOOSE) {
				loose.add(slot);
			} else if (key !== undefined) {
				keyOf[slot] = key;
				placed.push(slot);
			}
		});
		const slots = placed.sort((left, right) => {
			const leftKey = keyOf[left] as RangeKey;
			const rightKey = keyOf[right] as RangeKey;

			return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : left - right;
		});

		return { keys: slots.map((slot) => keyOf[slot] as RangeKey), loose, sequence, slots };
	}

	/**
	 * Take a slot's entry for the item it held out of the order.
	 *
	 * @param ordered - The order
	 * @param item - The item the slot held, or `undefined` for a new slot
	 * @param slot - The slot
	 */
	private _take(ordered: Ordered, item: T | undefined, slot: number): void {
		const key = item === undefined ? undefined : this._keyOf(item);

		if (key === LOOSE) {
			ordered.loose.delete(slot);

			return;
		}
		if (key === undefined) {
			return;
		}
		for (let index = placeOf(ordered.keys, key, false); ordered.keys[index] === key; index++) {
			if (ordered.slots[index] === slot) {
				ordered.keys.splice(index, 1);
				ordered.slots.splice(index, 1);

				return;
			}
		}
	}

	/**
	 * Put a slot's entry for the item it holds into the order, after the entries of an equal key.
	 *
	 * @param ordered - The order
	 * @param item - The item the slot holds, or `undefined` once it was removed
	 * @param slot - The slot
	 */
	private _put(ordered: Ordered, item: T | undefined, slot: number): void {
		const key = item === undefined ? undefined : this._keyOf(item);

		if (key === LOOSE) {
			ordered.loose.add(slot);
		} else if (key !== undefined) {
			const at = placeOf(ordered.keys, key, true);

			ordered.keys.splice(at, 0, key);
			ordered.slots.splice(at, 0, slot);
		}
	}
}

/**
 * Where a key stands in the order, by halving: the first entry above it (`isPast`), or the first entry at
 * or above it.
 *
 * @param keys - The keys, in order
 * @param key - The key
 * @param isPast - Whether to stand past the entries equal to it
 * @returns The place, from 0 to `keys.length`
 */
function placeOf(keys: readonly RangeKey[], key: RangeKey, isPast: boolean): number {
	let low = 0;
	let high = keys.length;

	while (low < high) {
		const middle = (low + high) >>> 1;
		const held = keys[middle] as RangeKey;

		if (held < key || (isPast && held === key)) {
			low = middle + 1;
		} else {
			high = middle;
		}
	}

	return low;
}
