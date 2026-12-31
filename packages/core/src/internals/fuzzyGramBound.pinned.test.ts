/**
 * PINNED fuzz test — the adversarial soundness guard for {@link computeFuzzyGramBound} and the text a
 * multi-key rule's index posts ({@link fuseKeyText}), against the INSTALLED fuse.js (pinned in
 * `packages/core/package.json`).
 *
 * @remarks
 * The fuzzy pre-filter rests on facts about Fuse v7's internals: the Bitap score is additive
 * (`errors/m + location/distance`, penalty ≥ 0, so a match is a substring within `e` edits of the
 * pattern), patterns longer than 32 chars are chunk-OR'd, an object matches when any one key matches,
 * and keys are read by Fuse's own `getFn`. This test encodes the invariants those facts imply and fuzzes
 * them across thresholds (0.05 to 0.6, Fuse's 0.35 and 0.4 among them), distances, `ignoreLocation`,
 * `minMatchCharLength`, case and edit budgets:
 *
 *   - every match shares at least `D_q − q·e` distinct q-grams with the text, for q = 2 AND q = 3,
 *     whichever the bound picks;
 *   - every match holds verbatim at least one of ANY `e + 1` disjoint pieces of the pattern, not only
 *     the pieces the index would choose;
 *   - the bound as computed, with pieces chosen as the index chooses them, keeps every match;
 *   - a multi-key match meets the bound under at least one key's {@link fuseKeyText}, and that text is
 *     what Fuse's index records for the key.
 *
 * A Fuse upgrade that changes the score model, the chunking or the key reading flips a match into a
 * would-be-pruned item and turns this red BEFORE the bound silently rots. If this fails after a `fuse.js`
 * bump: re-derive the bound against the new Fuse, do not just widen the tolerance. The bound is a
 * correctness contract.
 *
 * Deterministic (seeded PRNG) so it never flakes.
 */

// cspell:ignore abcdeilnorst İSTANBUL ŞEHRİ ΚΑΛΟΣ ΚΑΛΟΣΚΑΙ
import Fuse, { type IFuseOptions } from 'fuse.js';
import { describe, expect, it } from 'vitest';

import { distinctGrams } from '../lib/textTokens.js';
import { fuseKeyText } from '../rules/fuseKeyText.js';
import { FuzzySearchRule } from '../rules/FuzzySearchRule.js';
import { chooseFuzzyPieces, computeFuzzyGramBound, type FuzzyGramBound, maxFuseErrors } from './fuzzyGramBound.js';
import { compileTextPlan } from './textPlan.js';

/** Deterministic PRNG (mulberry32) — a fixed seed keeps the fuzz reproducible run to run. */
function createRandom(seed: number): () => number {
	let state = seed >>> 0;

	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);

		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A small alphabet, so random texts share grams often enough to put the bound under pressure. */
const ALPHABET = 'abcdeilnorst ';

const THRESHOLDS = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.5, 0.6];

const LOCATION_MODES: readonly IFuseOptions<unknown>[] = [
	{ ignoreLocation: true },
	{ ignoreLocation: true, minMatchCharLength: 2 },
	{ distance: 100, ignoreLocation: false },
	{ distance: 1000, findAllMatches: true, ignoreLocation: false },
];

/** Random strings and edits from one seeded generator. */
function createFuzzer(seed: number) {
	const random = createRandom(seed);
	const randInt = (n: number): number => Math.floor(random() * n);
	const pick = <V>(values: readonly V[]): V => values[randInt(values.length)] as V;
	const randString = (length: number): string => {
		let result = '';

		for (let i = 0; i < length; i++) {
			const character = ALPHABET.charAt(randInt(ALPHABET.length));

			result += random() < 0.1 ? character.toUpperCase() : character;
		}

		return result;
	};
	const mutate = (source: string, edits: number): string => {
		const chars = source.split('');

		for (let i = 0; i < edits; i++) {
			const op = randInt(3);
			const pos = randInt(chars.length + 1);

			if (op === 0 && chars.length > 0) {
				chars.splice(Math.min(pos, chars.length - 1), 1);
			} else if (op === 1) {
				chars.splice(pos, 0, ALPHABET.charAt(randInt(ALPHABET.length)));
			} else if (chars.length > 0) {
				chars[Math.min(pos, chars.length - 1)] = ALPHABET.charAt(randInt(ALPHABET.length));
			}
		}

		return chars.join('');
	};
	/** A haystack holding the pattern within about its edit budget, padded on both sides. */
	const nearMiss = (pattern: string, threshold: number): string =>
		randString(randInt(10)) + mutate(pattern, randInt(Math.floor(threshold * pattern.length) + 2)) + randString(randInt(10));

	return { nearMiss, pick, randInt, random, randString };
}

/** How many of the pattern's distinct grams of `length` characters the text holds. */
function sharedGramCount(pattern: string, text: string, length: number): number {
	const textGrams = distinctGrams(text, length);
	let shared = 0;

	for (const gram of distinctGrams(pattern, length)) {
		if (textGrams.has(gram)) {
			shared++;
		}
	}

	return shared;
}

/**
 * Whether a lowercased text meets a bound as the index applies it: enough shared grams when it counts,
 * and one of the pieces chosen by `postingSize` when it takes pieces.
 */
function meetsBound(bound: FuzzyGramBound, text: string, postingSize: (piece: string) => number): boolean {
	if (bound.countGramLength > 0 && sharedGramCount(bound.pattern, text, bound.countGramLength) < bound.minSharedGrams) {
		return false;
	}
	if (bound.pieceCount === 0) {
		return true;
	}
	const pieces = chooseFuzzyPieces(bound.pattern, bound.pieceCount, bound.pieceLengths, postingSize) ?? [];

	return pieces.some((piece) => text.includes(piece));
}

/** `count` random disjoint pieces of `pattern`, one to three characters each, or `null` when they do not fit. */
function randomPieces(pattern: string, count: number, randInt: (n: number) => number): string[] | null {
	const lengths = Array.from({ length: count }, () => 1 + randInt(3));
	let slack = pattern.length - lengths.reduce((sum, length) => sum + length, 0);

	if (slack < 0) {
		return null;
	}
	const pieces: string[] = [];
	let position = 0;

	for (const length of lengths) {
		const gap = randInt(slack + 1);

		position += gap;
		slack -= gap;
		pieces.push(pattern.slice(position, position + length));
		position += length;
	}

	return pieces;
}

describe('fuzzyGramBound (pinned to installed fuse.js)', () => {
	it('never prunes a real Fuse match, by the count at either gram length, by any pieces, or as computed', () => {
		const { nearMiss, pick, randInt, random, randString } = createFuzzer(0x5eed_1234);
		const TRIALS = 20000;
		let fuseMatches = 0;
		const applied = { bigrams: 0, bound: 0, pieces: 0, trigrams: 0 };
		const violations: string[] = [];

		for (let trial = 0; trial < TRIALS; trial++) {
			// Mostly indexable lengths (2..32), sometimes the chunking or degenerate regimes.
			let pattern = randString(2 + randInt(31));

			if (random() < 0.08) {
				pattern = randString(33 + randInt(20));
			} else if (random() < 0.04) {
				pattern = randString(1);
			}
			const threshold = pick(THRESHOLDS);
			const haystack = nearMiss(pattern, threshold);

			// Fuse returns every document for a blank query, which the plan bypasses (tested below).
			if (pattern.trim().length === 0) {
				continue;
			}
			const isMatch = new Fuse([haystack], { threshold, ...pick(LOCATION_MODES) }).search(pattern).length > 0;

			if (!isMatch) {
				continue;
			}
			fuseMatches++;
			const lowerPattern = pattern.toLowerCase();
			const lowerHaystack = haystack.toLowerCase();
			const errors = maxFuseErrors(lowerPattern.length, threshold);

			if (lowerPattern.length <= 32) {
				for (const length of [2, 3]) {
					const minimum = distinctGrams(lowerPattern, length).size - length * errors;

					if (minimum > 0) {
						applied[length === 2 ? 'bigrams' : 'trigrams']++;
						if (sharedGramCount(lowerPattern, lowerHaystack, length) < minimum) {
							violations.push(`count q=${length}: ${JSON.stringify({ haystack, pattern, threshold })}`);
						}
					}
				}
				const pieces = randomPieces(lowerPattern, errors + 1, randInt);

				if (pieces !== null) {
					applied.pieces++;
					if (!pieces.some((piece) => lowerHaystack.includes(piece))) {
						violations.push(`pieces ${pieces.join('/')}: ${JSON.stringify({ haystack, pattern, threshold })}`);
					}
				}
			}
			const bound = computeFuzzyGramBound(lowerPattern, threshold);

			if (!bound.shouldBypass) {
				applied.bound++;
				if (!meetsBound(bound, lowerHaystack, () => randInt(100))) {
					violations.push(`bound: ${JSON.stringify({ haystack, pattern, threshold })}`);
				}
			}
		}

		// Sanity: the sweep exercised every condition on many real matches (not a degenerate all-miss run).
		expect(fuseMatches).toBeGreaterThan(5000);
		expect(applied.bigrams).toBeGreaterThan(1000);
		expect(applied.trigrams).toBeGreaterThan(1000);
		expect(applied.pieces).toBeGreaterThan(1000);
		expect(applied.bound).toBeGreaterThan(1000);
		expect(violations).toEqual([]);
	});

	it('keeps every multi-key match: one of its keys meets the bound', () => {
		const { nearMiss, pick, randInt, random, randString } = createFuzzer(0x6b65_7973);
		const KEYS = ['title', 'category', 'tags', 'meta.name'];
		const TRIALS = 1500;
		let multiKeyMatches = 0;
		const violations: string[] = [];

		for (let trial = 0; trial < TRIALS; trial++) {
			const pattern = randString(3 + randInt(20));
			const threshold = pick(THRESHOLDS);
			const keys = KEYS.filter(() => random() < 0.6);
			const text = (): string => (random() < 0.3 ? nearMiss(pattern, threshold) : randString(randInt(25)));
			const items = Array.from({ length: 8 }, () => ({
				category: text(),
				meta: { name: text() },
				tags: Array.from({ length: randInt(4) }, text),
				title: text(),
			}));

			if (keys.length === 0) {
				continue;
			}
			const bound = computeFuzzyGramBound(pattern.toLowerCase(), threshold);
			const fuse = new Fuse(items, { keys, threshold, ...pick(LOCATION_MODES) });

			for (const { item } of fuse.search(pattern)) {
				if (bound.shouldBypass) {
					continue;
				}
				multiKeyMatches++;
				const isKept = keys.some((key) => {
					const keyText = fuseKeyText(item, key);

					return keyText !== undefined && meetsBound(bound, keyText.toLowerCase(), () => randInt(100));
				});

				if (!isKept) {
					violations.push(JSON.stringify({ item, keys, pattern, threshold }));
				}
			}
		}

		expect(multiKeyMatches).toBeGreaterThan(1000);
		expect(violations).toEqual([]);
	});

	it('reads a key as Fuse records it: nested paths, arrays, scalars, -0, and what it skips', () => {
		const coerced = { toString: (): string => 'string form', valueOf: (): number => 7 };
		const items: readonly Record<string, unknown>[] = [
			{ title: 'plain' },
			{ title: 12 },
			{ title: -0 },
			{ title: true },
			{ title: 12n },
			{ title: '   ' },
			{ title: null },
			{},
			{ title: { nested: 'object' } },
			{ title: ['one', 'two', '', 3, 5n, false, -0, coerced, null, ['x', 'y'], { v: 'boxed' }] },
			{ title: [] },
			{ title: [-0, 9n, { valueOf: (): number => -0 }] },
			{ title: [{ name: 'a' }, { name: 'b' }, { other: 'c' }, { name: 4 }] },
		];
		const keys = ['title', 'title.name'];
		const index = Fuse.createIndex(keys, items as Record<string, unknown>[]);

		expect(index.records).toHaveLength(items.length);
		for (const [i, item] of items.entries()) {
			const record = index.records[i] as unknown as { readonly $: Readonly<Record<number, unknown>> };

			for (const [k, key] of keys.entries()) {
				const recorded = record.$[k];
				const joined = Array.isArray(recorded)
					? (recorded as readonly { readonly v: string }[]).map(({ v }) => v).join('\n')
					: (recorded as { readonly v: string } | undefined)?.v;
				// No element recorded is no text.
				const fuseText = joined === '' ? undefined : joined;
				const ourText = fuseKeyText(item, key);
				// Fuse skips blank strings, which can match nothing; the index may post them.
				const nonBlank = ourText?.split('\n').filter((element) => element.trim().length > 0).join('\n');

				expect({ item: i, key, text: nonBlank === '' ? undefined : nonBlank }).toEqual({ item: i, key, text: fuseText });
			}
		}
		// A string item is searched as itself under every key; a number under none.
		expect(fuseKeyText('just a string', 'title')).toBe('just a string');
		expect(new Fuse(['just a string'], { keys: ['title'] }).search('just a string')).toHaveLength(1);
		expect(fuseKeyText(5, 'title')).toBeUndefined();
	});

	it('bypasses the >32-char chunking regime that would otherwise be unsound', () => {
		// Fuse chunk-ORs patterns past 32 chars: this 48-char pattern matches a haystack holding only
		// its first 32 chars, so a whole-pattern gram bound is invalid — the bound must bypass.
		const pattern = 'a'.repeat(32) + 'z'.repeat(16);
		const haystack = 'a'.repeat(32);
		const isFuseMatch = new Fuse([haystack], { threshold: 0.3 }).search(pattern).length > 0;

		expect(isFuseMatch).toBe(true); // Fuse matches on the first chunk alone
		expect(computeFuzzyGramBound(pattern, 0.3)).toMatchObject({ bypassReason: 'pattern-too-long', shouldBypass: true });
	});

	it('bypasses a blank query, for which Fuse returns every document', () => {
		const query = '   ';

		expect(new Fuse(['no spaces here at all'], { threshold: 0.1 }).search(query)).toHaveLength(1);
		expect(computeFuzzyGramBound(query, 0.1).shouldBypass).toBe(false); // the bound alone would prune
		expect(compileTextPlan(new FuzzySearchRule('text', { query, threshold: 0.1 })).strategy).toBe('bypass');
		expect(compileTextPlan(new FuzzySearchRule(undefined, { keys: ['title'], query: ' \t ', threshold: 0.1 })).strategy).toBe('bypass');
	});

	it('bypasses a case-sensitive query whose lowercase depends on context', () => {
		// Case-sensitively, Fuse matches 'ΚΑΛΟΣ ΚΑΙ' in 'ΚΑΛΟΣΚΑΙ' (one deletion). Lowercased, the query's
		// final sigma is 'ς' and the text's inner one 'σ', so the lowercase texts share too few grams.
		const query = 'ΚΑΛΟΣ ΚΑΙ';
		const text = 'ΚΑΛΟΣΚΑΙ';
		const options = { ignoreLocation: true, isCaseSensitive: true, threshold: 0.2 };
		const bound = computeFuzzyGramBound(query.toLowerCase(), 0.2);

		expect(new Fuse([text], options).search(query)).toHaveLength(1);
		expect(meetsBound(bound, text.toLowerCase(), () => 1)).toBe(false);
		expect(compileTextPlan(new FuzzySearchRule('text', { ...options, query })).strategy).toBe('bypass');
		expect(compileTextPlan(new FuzzySearchRule('text', { ...options, query: 'İSTANBUL ŞEHRİ' })).strategy).toBe('bypass');
	});
});
