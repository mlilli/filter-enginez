/**
 * @remarks
 * `SourceSlots`, the slot layout the indexes are keyed by: how a change is checked and resolved to slots,
 * the source data it produces, the log an index catches up from (and when that log can no longer serve, so
 * the index rebuilds), slots turned into positions, and compacting once most slots stand empty.
 */

import { describe, expect, it } from 'vitest';

import { FilterEngineConfigError } from '../errors/index.js';
import { type ItemKey, SourceSlots } from './SourceSlots.js';

interface Item {
	readonly id: number;
	readonly v: string;
}

const key = (item: Item): ItemKey => item.id;
const items = (count: number, from = 0): Item[] => Array.from({ length: count }, (_, i) => ({ id: from + i, v: 'a' }));

/**
 * Apply a change the way the dispatcher does.
 *
 * @param slots - The slots
 * @param changes - The change
 * @param changes.remove - Keys to drop
 * @param changes.upsert - Items to put in
 * @returns The new source data
 */
function change(slots: SourceSlots<Item>, changes: { remove?: ItemKey[]; upsert?: Item[] }): readonly Item[] {
	return slots.apply(slots.plan(changes, key), key);
}

/**
 * The config error a call throws.
 *
 * @param call - The call
 * @returns Its error
 */
function errorOf(call: () => unknown): FilterEngineConfigError {
	try {
		call();
	} catch (error) {
		return error as FilterEngineConfigError;
	}
	throw new Error('expected the call to throw');
}

describe('SourceSlots — a change, checked and resolved to slots', () => {
	it('replaces an item where it stands, appends a new one, drops a removed one, keeping the order', () => {
		const slots = new SourceSlots(items(4));
		const updated = { id: 1, v: 'b' };
		const added = { id: 9, v: 'c' };

		const next = change(slots, { remove: [2], upsert: [updated, added] });

		expect(next.map((item) => item.id)).toEqual([0, 1, 3, 9]);
		expect(next[1]).toBe(updated);
		expect(slots.items).toEqual([{ id: 0, v: 'a' }, updated, undefined, { id: 3, v: 'a' }, added]);
	});

	it('ignores a removed key no item has, and the same key removed twice', () => {
		const slots = new SourceSlots(items(3));

		expect(change(slots, { remove: [7, 0, 0] }).map((item) => item.id)).toEqual([1, 2]);
	});

	it('takes no change as nothing to do, and leaves the array it was handed untouched', () => {
		const initial = items(3);
		const slots = new SourceSlots(initial);

		expect(change(slots, {})).toEqual(initial);
		change(slots, { upsert: [{ id: 0, v: 'z' }] });

		expect(initial[0]).toEqual({ id: 0, v: 'a' });
	});

	it('refuses without itemKey, naming the fix', () => {
		const error = errorOf(() => new SourceSlots(items(1)).plan({}, undefined));

		expect(error).toBeInstanceOf(FilterEngineConfigError);
		expect(error.code).toBe('SOURCE_ITEM_KEY_MISSING');
		expect(error.message).toContain('itemKey');
	});

	it('refuses two upserted items sharing a key', () => {
		expect(errorOf(() => new SourceSlots(items(1)).plan({ upsert: [{ id: 5, v: 'a' }, { id: 5, v: 'b' }] }, key))
			.code).toBe('SOURCE_KEY_DUPLICATE');
	});

	it('refuses source data whose items share a key', () => {
		const error = errorOf(() => new SourceSlots([{ id: 1, v: 'a' }, { id: 1, v: 'b' }]).plan({}, key));

		expect(error.code).toBe('SOURCE_KEY_DUPLICATE');
		expect(error.message).toContain('the source data');
	});

	it('refuses a key both upserted and removed', () => {
		expect(errorOf(() => new SourceSlots(items(2)).plan({ remove: [1], upsert: [{ id: 1, v: 'b' }] }, key)).code)
			.toBe('SOURCE_CHANGES_CONFLICT');
	});

	it('refuses an undefined item, upserted or already in the source data', () => {
		const upserted = errorOf(() => new SourceSlots(items(1)).plan({ upsert: [undefined as unknown as Item] }, key));
		const held = errorOf(() => new SourceSlots([undefined as unknown as Item]).plan({}, key));

		expect([upserted.code, held.code]).toEqual(['SOURCE_ITEM_UNDEFINED', 'SOURCE_ITEM_UNDEFINED']);
		expect(held.message).toContain('the source data');
	});
});

describe('SourceSlots — the log an index catches up from', () => {
	it('gives every slot changed since a mark, oldest first, with what each held before and after', () => {
		const slots = new SourceSlots(items(3));
		const mark = slots.sequence;
		const updated = { id: 0, v: 'b' };

		change(slots, { upsert: [updated] });
		change(slots, { remove: [2] });

		expect(slots.changesSince(mark)).toEqual([
			{ next: updated, previous: { id: 0, v: 'a' }, slot: 0 },
			{ next: undefined, previous: { id: 2, v: 'a' }, slot: 2 },
		]);
	});

	it('gives nothing to do for a mark that is current', () => {
		const slots = new SourceSlots(items(2));

		change(slots, { upsert: [{ id: 0, v: 'b' }] });

		expect(slots.changesSince(slots.sequence)).toEqual([]);
	});

	it('says rebuild for a mark from before the slots were laid out afresh, even with changes logged since', () => {
		const slots = new SourceSlots(items(2));
		const mark = slots.sequence;

		slots.reset(items(2));
		change(slots, { upsert: [{ id: 0, v: 'b' }] });

		expect(slots.sequence).toBeGreaterThan(mark + 1);
		expect(slots.changesSince(mark)).toBeNull();
	});

	it('says rebuild once the log no longer reaches back to the mark: it keeps no more slots than there are', () => {
		const slots = new SourceSlots(items(4));
		const mark = slots.sequence;

		for (let i = 0; i < 5; i++) {
			change(slots, { upsert: [{ id: 0, v: String(i) }] });
		}

		expect(slots.changesSince(mark)).toBeNull();
		expect(slots.changesSince(mark + 1)).toHaveLength(4);
	});
});

describe('SourceSlots — slots as positions, and compacting', () => {
	it('gives positions as they are while no slot is empty, and shifted past the empty ones after', () => {
		const slots = new SourceSlots(items(5));

		expect([...slots.positionsOf(Uint32Array.of(0, 3))]).toEqual([0, 3]);
		change(slots, { remove: [1] });

		expect([...slots.positionsOf(Uint32Array.of(0, 3, 4))]).toEqual([0, 2, 3]);
	});

	it('lays the slots out afresh once more than half stand empty, from 64 slots up', () => {
		const slots = new SourceSlots(items(64));

		change(slots, { remove: items(32).map((item) => item.id) });
		const halfEmpty = slots.sequence;

		expect(slots.items).toHaveLength(64);
		const next = change(slots, { remove: [32] });

		// Laid out afresh: no empty slot, and the log starts over.
		expect(slots.items).toEqual(next);
		expect(slots.changesSince(halfEmpty)).toBeNull();
		expect([...slots.positionsOf(Uint32Array.of(0, 30))]).toEqual([0, 30]);
		// The keys are found again from the new layout.
		expect(change(slots, { remove: [63] }).map((item) => item.id)).toEqual(items(30, 33).map((item) => item.id));
	});

	it('never compacts fewer than 64 slots, however many stand empty', () => {
		const slots = new SourceSlots(items(63));
		const before = slots.sequence;

		change(slots, { remove: items(60).map((item) => item.id) });

		expect(slots.items).toHaveLength(63);
		expect(slots.changesSince(before)).toHaveLength(60);
		expect([...slots.positionsOf(Uint32Array.of(61, 62))]).toEqual([1, 2]);
	});
});
