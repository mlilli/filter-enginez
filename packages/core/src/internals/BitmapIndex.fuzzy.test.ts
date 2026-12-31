/**
 * @remarks
 * Fuzzy-candidate integration tests for {@link BitmapIndex}: a `FuzzySearchRule` answered through the
 * text indexes (`textIndex: 'on'`) must pass exactly the items the Fuse scan passes (`'off'`), for
 * single-field and multi-key rules, at thresholds where the trigram count, the bigram count or only the
 * pieces apply. A random sweep holds the two paths to one answer over objects with nested, array-valued,
 * numeric and missing keys, string items, and holes, and checks that most of its rules really were
 * served by the index. Drives a real WASM Roaring backend, so `beforeAll` awaits init.
 */

// cspell:ignore Allez abcdeilnorst cabernay hermn millr ΚΑΛΟΣ ΚΑΛΟΣΚΑΙ
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { FilterRule } from '../rules/FilterRule.js';
import type { RuleId } from '../types.js';

import { FuzzySearchRule, type FuzzySearchRuleConfig } from '../rules/FuzzySearchRule.js';
import { InternalStore } from '../store/InternalStore.js';
import { BitmapIndex } from './BitmapIndex.js';
import { initializeBitmapAcceleration } from './roaringInit.js';
import { TextInvertedIndex } from './TextInvertedIndex.js';
import { compileTextPlan } from './textPlan.js';

/** Passing source-data indices for one rule, with the text index forced on or off. */
function indicesFor(textMode: 'off' | 'on', rule: FilterRule, corpus: readonly unknown[]): number[] {
	const store = new InternalStore<unknown>(corpus);

	store.rules.value = new Map<RuleId, FilterRule>([['r', rule]]);

	return new BitmapIndex<unknown>(store, 'bitmap', 'auto', textMode).getBitmap('r').toArray().sort((a, b) => a - b);
}

/** Deterministic PRNG (mulberry32). */
function createRandom(seed: number): () => number {
	let state = seed >>> 0;

	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);

		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const LISTINGS = [
	{ category: 'Office Chairs', title: 'Herman Miller Aeron chair, size B' },
	{ category: 'Bikes', title: 'Trek road bike 56cm' },
	{ category: 'Office Chairs', title: 'Steelcase Leap V2' },
	{ category: 'Audio', title: 'Vintage Marantz receiver' },
	{ category: 'Bikes', title: 'Specialized Allez road bike' },
	{ category: 'Furniture', title: 'Mid-century credenza' },
];

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

describe('BitmapIndex — multi-key fuzzy candidates', () => {
	const boardRule = (query: string): FuzzySearchRule =>
		new FuzzySearchRule(undefined, { ignoreLocation: true, keys: ['title', 'category'], minMatchCharLength: 2, query, threshold: 0.35 });

	it.each(['herman miller', 'road bike', 'aeron', 'trek', 'steelcase chair', 'hermn millr', 'vintage receiver', 'bikes'])(
		'serves the board shape (two keys, t = 0.35) with the Fuse answer for %j',
		(query) => {
			expect(compileTextPlan(boardRule(query)).strategy).toBe('candidate');
			expect(indicesFor('on', boardRule(query), LISTINGS)).toEqual(indicesFor('off', boardRule(query), LISTINGS));
		},
	);

	it('keeps an item that matches under one key only, and drops the rest', () => {
		expect(indicesFor('on', boardRule('bikes'), LISTINGS)).toEqual([1, 4]);
		expect(indicesFor('on', boardRule('marantz'), LISTINGS)).toEqual([3]);
	});

	it('reads one index per key path, the same two for a later query', () => {
		const query = vi.spyOn(TextInvertedIndex.prototype, 'queryFuzzyBound');
		const store = new InternalStore<unknown>(LISTINGS);
		const index = new BitmapIndex<unknown>(store, 'bitmap', 'auto', 'on');

		store.rules.value = new Map<RuleId, FilterRule>([['r', boardRule('road bike')]]);
		index.getBitmap('r');
		const firstIndexes = new Set(query.mock.contexts);

		store.rules.value = new Map<RuleId, FilterRule>([['s', boardRule('aeron')]]);
		index.getBitmap('s');

		expect(query).toHaveBeenCalledTimes(4);
		expect(firstIndexes.size).toBe(2);
		expect(new Set(query.mock.contexts)).toEqual(firstIndexes);
		query.mockRestore();
	});

	it('bypasses a key that is not a string path, as a serialized config may carry', () => {
		const keys = ['title', { name: 'category', weight: 2 }] as unknown as readonly string[];
		const rule = new FuzzySearchRule(undefined, { keys, query: 'road bike', threshold: 0.2 });

		expect(compileTextPlan(rule).strategy).toBe('bypass');
		expect(indicesFor('on', rule, LISTINGS)).toEqual(indicesFor('off', rule, LISTINGS));
	});

	it('answers a case-sensitive query with a context-dependent lowercase by the scan', () => {
		const rule = new FuzzySearchRule('text', { ignoreLocation: true, isCaseSensitive: true, query: 'ΚΑΛΟΣ ΚΑΙ', threshold: 0.2 });

		expect(indicesFor('on', rule, [{ text: 'ΚΑΛΟΣΚΑΙ' }, { text: 'other' }])).toEqual([0]);
	});

	it('answers a blank query by the scan, which passes every item Fuse indexes', () => {
		const rule = new FuzzySearchRule('title', { query: '   ', threshold: 0.1 });

		expect(indicesFor('on', rule, LISTINGS)).toEqual([0, 1, 2, 3, 4, 5]);
	});
});

describe('BitmapIndex — fuzzy candidates match the Fuse scan (random sweep)', () => {
	it('agrees with the scan for random single-field and multi-key rules over mixed items', () => {
		const random = createRandom(0xf022_9201);
		const randInt = (n: number): number => Math.floor(random() * n);
		const pick = <V>(values: readonly V[]): V => values[randInt(values.length)] as V;
		const WORDS = ['road', 'bike', 'chair', 'aeron', 'herman', 'miller', 'trek', 'vintage', 'receiver', 'oak', 'desk', 'Lamp'];
		const phrase = (): string => Array.from({ length: 1 + randInt(4) }, () => pick(WORDS)).join(' ');
		const typo = (text: string): string => {
			const chars = text.split('');

			for (let i = randInt(3); i > 0; i--) {
				chars.splice(randInt(chars.length + 1), randInt(2), pick([...'abcdeilnorst ']));
			}

			return chars.join('');
		};
		const item = (): unknown => {
			const roll = random();

			if (roll < 0.05) {
				return phrase(); // a string item: Fuse searches it as itself under every key
			}
			if (roll < 0.08) {
				return 42;
			}

			return {
				category: random() < 0.9 ? phrase() : undefined,
				meta: { name: phrase(), rank: randInt(100) },
				tags: Array.from({ length: randInt(3) }, phrase),
				title: random() < 0.95 ? phrase() : 7,
			};
		};
		const KEY_SETS = [['title'], ['title', 'category'], ['tags', 'meta.name'], ['category', 'tags', 'meta.rank'], ['title', 'title']];
		const thresholds = [0.1, 0.2, 0.3, 0.35, 0.4, 0.5];
		let served = 0;
		const disagreements: string[] = [];

		for (let trial = 0; trial < 250; trial++) {
			const corpus = Array.from({ length: 40 }, item);
			const options: FuzzySearchRuleConfig = {
				ignoreLocation: random() < 0.7,
				isCaseSensitive: random() < 0.1,
				minMatchCharLength: 1 + randInt(3),
				query: typo(phrase()),
				threshold: pick(thresholds),
			};
			const rule = random() < 0.3
				? new FuzzySearchRule('title', options)
				: new FuzzySearchRule(undefined, { ...options, keys: pick(KEY_SETS) });

			if (compileTextPlan(rule).strategy === 'candidate') {
				served++;
			}
			const viaIndex = indicesFor('on', rule, corpus);
			const viaScan = indicesFor('off', rule, corpus);

			if (viaIndex.join() !== viaScan.join()) {
				disagreements.push(JSON.stringify({ options, viaIndex, viaScan }));
			}
		}

		expect(served).toBeGreaterThan(150);
		expect(disagreements).toEqual([]);
	});
});
