/**
 * @remarks
 * How {@link BitmapIndex} answers a `CompositeRule`: from its children's bitmaps, so a nested `FuzzySearchRule`
 * gets its candidates from the text index and is confirmed by Fuse over those candidates only, never over every
 * row; a child no index serves runs its `action` only on the slots its siblings left undecided; a registered
 * composite is the only cache entry it makes; and the effective expression is composed once for a count and a
 * results read. Drives a real WASM Roaring backend, so `beforeAll` awaits init.
 */

// cspell:ignore hermn millr
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { AccelerationOptions } from '../FilterEngineOptions.js';

import { and, not, or } from '../composition/factories.js';
import { FilterEngine } from '../FilterEngine.js';
import { FuzzySearchRule } from '../rules/FuzzySearchRule.js';
import { PredicateRule } from '../rules/PredicateRule.js';
import { ValueRule } from '../rules/ValueRule.js';
import { initializeBitmapAcceleration } from './roaringInit.js';
import { TextInvertedIndex } from './TextInvertedIndex.js';

interface Listing {
	readonly id: number;
	readonly category: string;
	readonly passes: boolean;
	readonly savedSearchId: string | null;
	readonly title: string;
}

const BRANDS = ['Herman Miller', 'Steelcase', 'Trek', 'Specialized', 'Marantz', 'Fender', 'Weber'];
const KINDS = ['Aeron chair', 'Leap chair', 'road bike', 'receiver', 'guitar', 'grill'];
const CATEGORIES = ['Furniture', 'Bikes', 'Audio', 'Music', 'Outdoor'];

/** 1,200 listings; every tenth belongs to saved search `s1`, the rest to none. */
const LISTINGS: readonly Listing[] = Array.from({ length: 1200 }, (_, id) => ({
	category: CATEGORIES[id % CATEGORIES.length] as string,
	id,
	passes: id % 3 !== 0,
	savedSearchId: id % 10 === 0 ? 's1' : null,
	title: `${BRANDS[id % BRANDS.length] as string} ${KINDS[(id * 5) % KINDS.length] as string}`,
}));

/**
 * A listings board's query: two keys, t = 0.35.
 *
 * @param query - The query
 * @returns The rule
 */
function boardQuery(query: string): FuzzySearchRule {
	return new FuzzySearchRule(undefined, { ignoreLocation: true, keys: ['title', 'category'], minMatchCharLength: 2, query, threshold: 0.35 });
}

/**
 * An activated saved search: its own listings that pass, or the board's listings matching any of its queries.
 *
 * @returns The composite
 */
function savedSearch(): ReturnType<typeof or> {
	const passes = (): PredicateRule<Listing> => new PredicateRule<Listing>(undefined, (row) => row.passes);

	return or(
		and(new ValueRule('savedSearchId', 's1'), passes()),
		and(new ValueRule('savedSearchId', null), or(boardQuery('hermn millr'), boardQuery('road bike')), passes()),
	);
}

/**
 * An engine over the listings.
 *
 * @param acceleration - Its acceleration
 * @returns The engine
 */
function engineOf(acceleration: AccelerationOptions): FilterEngine<Listing> {
	return new FilterEngine<Listing>({ acceleration, devtools: { enabled: false }, itemKey: (row) => row.id, sourceData: LISTINGS });
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('BitmapIndex — a nested fuzzy rule reaches the text index', () => {
	it('answers a saved search from text-index candidates, never a Fuse pass over every row', () => {
		const expected = engineOf({ bitmap: 'off' });

		expected.addRule('saved', savedSearch());
		const expectedIds = expected.getResults().map((row) => row.id);
		const candidates = vi.spyOn(TextInvertedIndex.prototype, 'queryFuzzyBound');
		const prepared = vi.spyOn(FuzzySearchRule.prototype, 'prepareForCollection');
		const engine = engineOf({ bitmap: 'on' });

		engine.addRule('saved', savedSearch());

		expect(engine.getResults().map((row) => row.id)).toEqual(expectedIds);
		expect(expectedIds.length).toBeGreaterThan(0);
		// One candidate query per key path, for each of the two queries.
		expect(candidates).toHaveBeenCalledTimes(4);
		expect(prepared).toHaveBeenCalledTimes(2);
		for (const [collection] of prepared.mock.calls) {
			expect(collection.length).toBeLessThan(LISTINGS.length / 2);
		}
	});

	it('does the same for the saved search given as the expression', () => {
		const reference = engineOf({ bitmap: 'off' });

		reference.setExpression(savedSearch());
		const expected = reference.getResultIndices();
		const prepared = vi.spyOn(FuzzySearchRule.prototype, 'prepareForCollection');
		const engine = engineOf({ bitmap: 'on' });

		engine.setExpression(savedSearch());

		expect(engine.getResultIndices()).toEqual(expected);
		const bitmapCalls = prepared.mock.calls;

		expect(bitmapCalls.length).toBeGreaterThan(0);
		expect(bitmapCalls.every(([collection]) => collection.length < LISTINGS.length / 2)).toBe(true);
	});

	it('confirms only the candidates inside the slots its siblings kept', () => {
		const prepared = vi.spyOn(FuzzySearchRule.prototype, 'prepareForCollection');
		const engine = engineOf({ bitmap: 'on', fieldIndex: 'on' });
		const query = boardQuery('road bike');

		engine.addRule('narrowed', and(new ValueRule('savedSearchId', 's1'), query));
		const passing = engine.getResults();

		expect(passing.length).toBeGreaterThan(0);
		expect(passing.every((row) => row.savedSearchId === 's1')).toBe(true);
		const [collection] = prepared.mock.calls.at(-1) ?? [[]];

		expect(collection.every((row) => (row as Listing).savedSearchId === 's1')).toBe(true);
	});
});

describe('BitmapIndex — children no index serves', () => {
	/**
	 * A predicate that counts the items it is asked about.
	 *
	 * @returns The rule and its call count
	 */
	function counted(): { readonly calls: () => number; readonly rule: PredicateRule<Listing> } {
		let calls = 0;

		return {
			calls: () => calls,
			rule: new PredicateRule<Listing>(undefined, (row) => {
				calls++;

				return row.passes;
			}),
		};
	}

	it('scans only the slots every earlier sibling of an "and" kept', () => {
		const { calls, rule } = counted();
		const engine = engineOf({ bitmap: 'on', fieldIndex: 'on' });

		engine.addRule('and', and(rule, new ValueRule('category', 'Audio')));

		expect(engine.getResultCount()).toBe(LISTINGS.filter((row) => row.category === 'Audio' && row.passes).length);
		expect(calls()).toBe(LISTINGS.filter((row) => row.category === 'Audio').length);
	});

	it('scans only the slots no earlier sibling of an "or" kept', () => {
		const { calls, rule } = counted();
		const engine = engineOf({ bitmap: 'on', fieldIndex: 'on' });

		engine.addRule('or', or(rule, new ValueRule('category', 'Audio')));

		expect(engine.getResultCount()).toBe(LISTINGS.filter((row) => row.category === 'Audio' || row.passes).length);
		expect(calls()).toBe(LISTINGS.filter((row) => row.category !== 'Audio').length);
	});

	it('scans nothing once an "and" is empty, and never an emptied slot', () => {
		const { calls, rule } = counted();
		const engine = engineOf({ bitmap: 'on', fieldIndex: 'on' });

		engine.addRule('empty', and(new ValueRule('category', 'Nowhere'), rule));
		expect(engine.getResultCount()).toBe(0);
		expect(calls()).toBe(0);

		engine.applySourceChanges({ remove: LISTINGS.filter((row) => row.id % 2 === 0).map((row) => row.id) });
		engine.addRule('empty', not(not(rule)));

		expect(engine.getResultCount()).toBe(LISTINGS.filter((row) => row.id % 2 === 1 && row.passes).length);
		expect(calls()).toBe(LISTINGS.length / 2);
	});
});

describe('BitmapIndex — caching a composite', () => {
	it('caches a registered composite under its id, and none of its children', () => {
		const engine = engineOf({ bitmap: 'on' });

		engine.addRule('saved', savedSearch());
		engine.getResultCount();

		expect(engine.bitmapIndex.cachedBitmapCount).toBe(1);
	});

	it('reads registered rules from the cache when an "or" group composes them', () => {
		const engine = engineOf({ bitmap: 'on' });

		engine.addRule('audio', new ValueRule('category', 'Audio'));
		engine.addRule('saved', savedSearch());
		const cached = ['audio', 'saved'].map((id) => engine.bitmapIndex.getBitmap(id));

		engine.addGroup({ composition: 'or', filterIds: ['audio', 'saved'], id: 'either' });
		const reference = engineOf({ bitmap: 'off' });

		reference.addRule('audio', new ValueRule('category', 'Audio'));
		reference.addRule('saved', savedSearch());
		reference.addGroup({ composition: 'or', filterIds: ['audio', 'saved'], id: 'either' });

		expect(engine.getResultIndices()).toEqual(reference.getResultIndices());
		expect(['audio', 'saved'].map((id) => engine.bitmapIndex.getBitmap(id))).toEqual(cached);
	});

	it('composes the expression once for a count and a results read, and again once it changes', () => {
		let calls = 0;
		const rule = new PredicateRule<Listing>(undefined, (row) => {
			calls++;

			return row.passes;
		});
		const engine = engineOf({ bitmap: 'on', fieldIndex: 'on' });

		engine.setExpression(or(rule, new ValueRule('category', 'Audio')));
		const count = engine.getResultCount();

		expect(engine.getResultIndices()).toHaveLength(count);
		expect(calls).toBe(LISTINGS.filter((row) => row.category !== 'Audio').length);

		engine.applySourceChanges({ upsert: [{ ...(LISTINGS[1] as Listing), category: 'Audio' }] });

		expect(engine.getResultCount()).toBe(count + (LISTINGS[1]?.passes === true ? 0 : 1));
	});
});
