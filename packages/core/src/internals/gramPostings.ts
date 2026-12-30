/**
 * `gramPostings` — the postings of every run of one, two or three characters in a whole data set.
 *
 * @remarks
 * A build visits every character of every item. A string for each gram and a `Set` for each item would leave
 * hundreds of megabytes to the garbage collector at 50,000 items, and WebKit's keeps them for as long as the
 * rest of a page is large. So a gram is looked up by a number made from its characters, an item is counted
 * once by remembering the last slot each gram was posted for, and the only strings made are the map's own
 * keys, one per distinct gram.
 *
 * @packageDocumentation
 */

import type { RoaringBitmap32 } from './roaringBitmap.js';

import { createRoaringBitmap } from './roaringInit.js';

/** Character codes below this (Latin and Greek, all of ASCII) pack three to a small integer. */
const NARROW = 0x400;

/** How many codes a UTF-16 code unit can have: any three pack exactly into a double. */
const WIDE = 0x10000;

/** One gram's posting while it is built. */
interface GramPosting {
	/** The last slot added, so that a gram an item repeats is posted once. */
	lastSlot: number;
	readonly slots: RoaringBitmap32;
}

/**
 * Post every slot under each distinct gram of its text.
 *
 * @param slotCount - How many slots there are
 * @param textOf - A slot's text, folded as the index folds; `undefined` when it has none
 * @param length - How many characters (UTF-16 code units) each gram holds, from one to three
 * @returns Each gram's posting: what adding every slot under `distinctGrams` of its text would give
 */
export function gramPostings(
	slotCount: number,
	textOf: (slot: number) => string | undefined,
	length: number,
): Map<string, RoaringBitmap32> {
	const byNumber = new Map<number, GramPosting>();
	const postings = new Map<string, RoaringBitmap32>();

	for (let slot = 0; slot < slotCount; slot++) {
		const text = textOf(slot);

		if (text === undefined) {
			continue;
		}
		for (let start = 0; start + length <= text.length; start++) {
			const number = numberOf(text, start, length);
			const posting = byNumber.get(number);

			if (posting === undefined) {
				const slots = createRoaringBitmap();

				slots.add(slot);
				byNumber.set(number, { lastSlot: slot, slots });
				postings.set(text.slice(start, start + length), slots);
			} else if (posting.lastSlot !== slot) {
				posting.lastSlot = slot;
				posting.slots.add(slot);
			}
		}
	}
	for (const slots of postings.values()) {
		slots.runOptimize();
	}

	return postings;
}

/**
 * A gram as a number no other gram of its length shares: zero or more when every character is narrow, a small
 * integer the engines store inline; negative otherwise.
 *
 * @param text - The text
 * @param start - Where the gram starts
 * @param length - How many characters it holds, from one to three
 * @returns The number
 */
function numberOf(text: string, start: number, length: number): number {
	let highest = 0;
	let narrow = 0;
	let wide = 0;

	for (let index = start; index < start + length; index++) {
		const code = text.charCodeAt(index);

		highest = Math.max(highest, code);
		narrow = narrow * NARROW + code;
		wide = wide * WIDE + code;
	}

	return highest < NARROW ? narrow : -wide;
}
