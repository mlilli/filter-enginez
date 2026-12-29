/**
 * `SourceSlots` — the fixed place each source item holds in the engine's indexes, and the short log of the
 * places that changed, so an index can catch up with a change instead of rebuilding.
 *
 * @remarks
 * Per `docs/architecture.md` §3.6. The indexes (per-rule bitmaps, text postings, R-trees) are keyed by
 * **slot**, not by position in `sourceData`. `setSourceData` gives item `i` slot `i`. After that,
 * `applySourceChanges` writes an updated item into its own slot, gives a new item the next free slot, and
 * empties a removed item's slot without moving any other item. Slots therefore keep the source data's order:
 * slot order IS position order, so a set of passing slots turns into ascending positions without sorting, one
 * array read per slot (none while no slot is empty).
 *
 * Each change is logged as the slots it touched, with the item each held before and after, under a
 * `sequence` that every change and every fresh layout moves on. An index records the sequence it was built or
 * caught up at; reading the log from there tells it exactly which slots to revisit. A fresh layout
 * (`setSourceData`, or compacting) clears the log, so an index from before it, like one the log no longer
 * reaches back to, rebuilds — the same answer, at the old cost.
 * When more than half the slots stand empty, the next change compacts them.
 *
 * @packageDocumentation
 */

import { FilterEngineConfigError } from '../errors/index.js';

/** What identifies an item across changes, as `itemKey` returns it. */
export type ItemKey = number | string;

/**
 * A change to the source data, for `engine.applySourceChanges`.
 *
 * @typeParam T - The source-data item type
 */
export interface SourceChanges<T> {
	/** Keys of the items to drop. A key no item has is ignored. */
	readonly remove?: readonly ItemKey[];
	/** Items to put in: one whose key an item has replaces it where it stands; any other goes on the end. */
	readonly upsert?: readonly T[];
}

/**
 * One slot a change touched.
 *
 * @typeParam T - The source-data item type
 */
export interface SlotChange<T> {
	/** What the slot holds now; `undefined` once its item was removed. */
	readonly next: T | undefined;
	/** What the slot held before; `undefined` for a new item. */
	readonly previous: T | undefined;
	/** The slot. */
	readonly slot: number;
}

/** One applied change, as logged. */
interface LoggedChange<T> {
	readonly changes: readonly SlotChange<T>[];
	readonly sequence: number;
}

/**
 * A change checked against the current source data and resolved to slots, not yet applied.
 *
 * @typeParam T - The source-data item type
 */
export interface SlotPlan<T> {
	readonly appended: readonly T[];
	readonly removed: readonly number[];
	readonly replaced: readonly (readonly [slot: number, item: T])[];
}

/**
 * Below this many slots, empty slots are never compacted: the bookkeeping would cost more than the holes.
 */
const MIN_SLOTS_TO_COMPACT = 64;

/**
 * The slot layout of one engine's source data. Owned by `InternalStore`, written only by the `Dispatcher`.
 *
 * @typeParam T - The source-data item type
 */
export class SourceSlots<T> {
	/** How many slots stand empty. */
	private _holes = 0;

	/** The item each slot holds, `undefined` where one was removed. Copied before its first write. */
	private _items: (T | undefined)[] | readonly T[];

	/** The key of every item, by key, built on the first change and kept from then on. */
	private _keys: Map<ItemKey, number> | null = null;

	/** The changes since the last layout, oldest first, holding at most as many slots as there are. */
	private _log: LoggedChange<T>[] = [];

	/** How many slots the log holds, across its changes. */
	private _loggedSlots = 0;

	/** Whether `_items` is this object's own array, safe to write. */
	private _owned = false;

	/** Each slot's position in the source data (-1 for an empty slot), or `null` while none is empty. */
	private _positions: Int32Array | null = null;

	/** Bumps on every applied change. */
	private _sequence = 0;

	/**
	 * @param items - The initial source data; slot `i` holds item `i`
	 */
	constructor(items: readonly T[]) {
		this._items = items;
	}

	/** The item each slot holds, `undefined` for an empty slot. Read-only to everything but this class. */
	get items(): readonly (T | undefined)[] {
		return this._items;
	}

	/** Where the slots stand now: moved on by every change and every fresh layout, never back. */
	get sequence(): number {
		return this._sequence;
	}

	/**
	 * Lay the slots out afresh over new source data: slot `i` holds item `i`. Every index rebuilds.
	 *
	 * @param items - The new source data
	 */
	reset(items: readonly T[]): void {
		this._items = items;
		this._owned = false;
		this._sequence += 1;
		this._holes = 0;
		this._keys = null;
		this._log = [];
		this._loggedSlots = 0;
		this._positions = null;
	}

	/**
	 * Check a change against the current items and resolve it to slots, without applying it. Throws, changing
	 * nothing, when the change cannot be applied as asked.
	 *
	 * @param changes - The change
	 * @param itemKey - How an item is identified, or `undefined` when the engine was given none
	 * @returns The change, in slots
	 * @throws `FilterEngineConfigError` — `SOURCE_ITEM_KEY_MISSING` without `itemKey`,
	 *   `SOURCE_ITEM_UNDEFINED` for an `undefined` item, which has no key, `SOURCE_KEY_DUPLICATE` when two
	 *   items share a key, `SOURCE_CHANGES_CONFLICT` when one key is both upserted and removed
	 */
	plan(changes: SourceChanges<T>, itemKey: ((item: T) => ItemKey) | undefined): SlotPlan<T> {
		if (itemKey === undefined) {
			throw new FilterEngineConfigError('SOURCE_ITEM_KEY_MISSING', 'FilterEngine.applySourceChanges needs '
				+ 'to know which items are the same: pass `itemKey` (for example `(item) => item.id`) when creating '
				+ 'the engine, or replace the data with setSourceData.');
		}
		const keys = this._keysOf(itemKey);
		const upserted = new Set<ItemKey>();
		const appended: T[] = [];
		const replaced: (readonly [number, T])[] = [];

		for (const item of changes.upsert ?? []) {
			if (item === undefined) {
				throw undefinedItem('the upserted items');
			}
			const key = itemKey(item);

			if (upserted.has(key)) {
				throw duplicateKey(key, 'the upserted items');
			}
			upserted.add(key);
			const slot = keys.get(key);

			if (slot === undefined) {
				appended.push(item);
			} else {
				replaced.push([slot, item]);
			}
		}
		const removed: number[] = [];

		for (const key of new Set(changes.remove ?? [])) {
			if (upserted.has(key)) {
				throw new FilterEngineConfigError('SOURCE_CHANGES_CONFLICT', `FilterEngine.applySourceChanges was `
					+ `asked to both upsert and remove the item keyed ${JSON.stringify(key)}; ask for one or the other.`);
			}
			const slot = keys.get(key);

			if (slot !== undefined) {
				removed.push(slot);
			}
		}

		return { appended, removed, replaced };
	}

	/**
	 * Apply a planned change (from {@link SourceSlots.plan} against these very slots) and log it.
	 *
	 * @param plan - The change, in slots
	 * @param itemKey - How an item is identified
	 * @returns The new source data: the items in slot order, the empty slots left out
	 */
	apply(plan: SlotPlan<T>, itemKey: (item: T) => ItemKey): readonly T[] {
		const items = this._ownItems();
		const keys = this._keysOf(itemKey);
		const changes: SlotChange<T>[] = [];

		for (const [slot, item] of plan.replaced) {
			changes.push({ next: item, previous: items[slot], slot });
			items[slot] = item;
		}
		for (const slot of plan.removed) {
			const previous = items[slot];

			changes.push({ next: undefined, previous, slot });
			items[slot] = undefined;
			keys.delete(itemKey(previous as T));
		}
		this._holes += plan.removed.length;
		for (const item of plan.appended) {
			const slot = items.length;

			changes.push({ next: item, previous: undefined, slot });
			items.push(item);
			keys.set(itemKey(item), slot);
		}
		this._sequence += 1;
		const sourceData = this._holes === 0 ? [...items] as T[] : items.filter((item) => item !== undefined);

		if (this._holes > 0 && this._holes * 2 > items.length && items.length >= MIN_SLOTS_TO_COMPACT) {
			this.reset(sourceData);
		} else {
			this._record(changes);
			this._positions = this._holes === 0 ? null : positionsOf(items);
		}

		return sourceData;
	}

	/**
	 * Every slot changed since the sequence an index stands at, oldest change first, or `null` when the index
	 * must rebuild: the log no longer reaches back to it, or the slots were laid out afresh since (which clears
	 * the log).
	 *
	 * @param since - The sequence the index stands at
	 * @returns The slots to revisit, or `null`
	 */
	changesSince(since: number): null | readonly SlotChange<T>[] {
		if (since === this._sequence) {
			return [];
		}
		const first = this._log.findIndex((entry) => entry.sequence > since);
		const oldest = this._log[first];

		if (oldest === undefined || oldest.sequence !== since + 1) {
			return null;
		}

		return this._log.slice(first).flatMap((entry) => entry.changes);
	}

	/**
	 * Turn passing slots, ascending, into positions in the source data, ascending.
	 *
	 * @param slots - Slots that hold items, in an array the caller hands over
	 * @returns Their positions: the same array when no slot stands empty, since then each slot is its position
	 */
	positionsOf(slots: Uint32Array): Uint32Array {
		const positions = this._positions;

		if (positions === null) {
			return slots;
		}
		const out = new Uint32Array(slots.length);

		for (let i = 0; i < slots.length; i++) {
			out[i] = positions[slots[i] as number] as number;
		}

		return out;
	}

	/** The key index, built from the items on first use. */
	private _keysOf(itemKey: (item: T) => ItemKey): Map<ItemKey, number> {
		if (this._keys !== null) {
			return this._keys;
		}
		const keys = new Map<ItemKey, number>();
		const items = this._items;

		for (let slot = 0; slot < items.length; slot++) {
			const item = items[slot];

			if (item === undefined) {
				// Before any change no slot is empty, so this is an `undefined` item, which has no key.
				throw undefinedItem('the source data');
			}
			const key = itemKey(item);

			if (keys.has(key)) {
				throw duplicateKey(key, 'the source data');
			}
			keys.set(key, slot);
		}
		this._keys = keys;

		return keys;
	}

	/** The items array, copied first if it is still the one the engine was handed. */
	private _ownItems(): (T | undefined)[] {
		if (!this._owned) {
			this._items = [...this._items];
			this._owned = true;
		}

		return this._items as (T | undefined)[];
	}

	/** Log a change, dropping the oldest while the log holds more slots than there are. */
	private _record(changes: readonly SlotChange<T>[]): void {
		this._log.push({ changes, sequence: this._sequence });
		this._loggedSlots += changes.length;
		while (this._loggedSlots > this._items.length && this._log.length > 0) {
			const dropped = this._log.shift() as LoggedChange<T>;

			this._loggedSlots -= dropped.changes.length;
		}
	}
}

/**
 * Each slot's position among the slots that hold an item; -1 for an empty slot.
 *
 * @param items - The slots
 * @returns The positions
 */
function positionsOf(items: readonly unknown[]): Int32Array {
	const positions = new Int32Array(items.length);
	let position = 0;

	for (let slot = 0; slot < items.length; slot++) {
		positions[slot] = items[slot] === undefined ? -1 : position++;
	}

	return positions;
}

/**
 * The error for two items sharing a key.
 *
 * @param key - The key
 * @param where - Where the two were found
 * @returns The error
 */
function duplicateKey(key: ItemKey, where: string): FilterEngineConfigError {
	return new FilterEngineConfigError('SOURCE_KEY_DUPLICATE', `FilterEngine.applySourceChanges found two items `
		+ `keyed ${JSON.stringify(key)} in ${where}; \`itemKey\` must give every item a key of its own.`);
}

/**
 * The error for an `undefined` item, which has no key.
 *
 * @param where - Where it was found
 * @returns The error
 */
function undefinedItem(where: string): FilterEngineConfigError {
	return new FilterEngineConfigError('SOURCE_ITEM_UNDEFINED', `FilterEngine.applySourceChanges found an `
		+ `\`undefined\` item in ${where}, which \`itemKey\` cannot key: remove it with setSourceData instead.`);
}
