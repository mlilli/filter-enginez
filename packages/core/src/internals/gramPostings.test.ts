/**
 * Tests for {@link gramPostings} — the same postings as adding each slot under `distinctGrams` of its text,
 * for texts in few characters and in many, without a string per character.
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';

import { distinctGrams } from '../lib/textTokens.js';
import { gramPostings } from './gramPostings.js';
import { initializeBitmapAcceleration } from './roaringInit.js';

type Texts = readonly (string | undefined)[];

/** The postings as plain slots, by gram, in the order the map holds them. */
function built(texts: Texts, length: number): [string, number[]][] {
	return [...gramPostings(texts.length, (slot) => texts[slot], length)].map(([gram, slots]) => [gram, slots.toArray()]);
}

/** The same, from each text's distinct grams. */
function expected(texts: Texts, length: number): [string, number[]][] {
	const postings = new Map<string, number[]>();

	texts.forEach((text, slot) => {
		for (const gram of text === undefined ? [] : distinctGrams(text, length)) {
			postings.set(gram, [...postings.get(gram) ?? [], slot]);
		}
	});

	return [...postings];
}

/** A repeatable stream of numbers from 0 up to 1. */
function randomFrom(seed: number): () => number {
	let state = seed;

	return () => {
		state = (state * 48_271) % 2_147_483_647;

		return state / 2_147_483_647;
	};
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

describe('gramPostings', () => {
	it('posts a gram an item repeats once, and skips slots without text or with too little', () => {
		expect(built(['banana', undefined, 'an', '', 'nab'], 2)).toEqual([
			['ba', [0]],
			['an', [0, 2]],
			['na', [0, 4]],
			['ab', [4]],
		]);
	});

	it('tells apart grams whose characters lie on either side of the narrow codes', () => {
		// U+03FF is the last narrow code and U+0400 the first wide one; U+0000 is the lowest of all.
		const texts = ['\u0000\u0000\u0001', '\u0000\u0001\u0000', '\u03FF\u0400\u03FF', '\u0400\u03FF\u0400', '\uFFFF\uFFFF\uFFFF', '\u0001\u0000\u0000'];

		for (const length of [1, 2, 3]) {
			expect(built(texts, length)).toEqual(expected(texts, length));
		}
	});

	it.each([
		['a few letters', 6],
		['narrow characters', 0x400],
		['narrow and wide characters', 0x900],
		['every character', 0x10000],
	])('matches the distinct grams of random texts in %s', (_name, characters) => {
		const random = randomFrom(characters);
		const texts = Array.from({ length: 200 }, () => String.fromCharCode(
			...Array.from({ length: Math.floor(random() * 30) }, () => Math.floor(random() * characters)),
		));

		for (const length of [1, 2, 3]) {
			expect(built(texts, length)).toEqual(expected(texts, length));
		}
	});

	it('makes one string per distinct gram, not one per character', () => {
		const texts = Array.from({ length: 50 }, () => 'the quick brown fox');
		const slice = vi.spyOn(String.prototype, 'slice');

		try {
			const postings = gramPostings(texts.length, (slot) => texts[slot], 3);

			expect(slice).toHaveBeenCalledTimes(postings.size);
		} finally {
			slice.mockRestore();
		}
	});
});
