/**
 * @remarks
 * The promise `applySourceChanges` makes, checked as a property: after ANY sequence of in-place changes and
 * rule changes, every answer is exactly what an engine given the resulting array by `setSourceData` gives —
 * the source data itself (same items, same order), the results and their positions, the count, a fresh
 * `computeResults`, a facet bundle and simulations — with bitmaps (and the text index and R-tree) on, and
 * with them off. The sequences come from a seeded generator, so a failure names its seed and step and
 * replays exactly.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import type { FilterRule } from './rules/FilterRule.js';

import { FilterEngine } from './FilterEngine.js';
import { initializeBitmapAcceleration } from './internals/roaringInit.js';
import { fuzzy, geo, inSet, predicate, range, text } from './rules/factories.js';

interface Wine {
	readonly id: number;
	readonly color: string;
	readonly loc: { readonly lat: number; readonly lng: number };
	readonly notes: string;
	readonly price: number;
	readonly tags: readonly string[];
}

const COLORS = ['red', 'white', 'rose', 'orange'] as const;
const TAGS = ['dry', 'sweet', 'aged', 'organic', 'sparkling'] as const;
const WORDS = ['oak', 'oakwood', 'cherry', 'vanilla', 'smoke', 'plum', 'leather', 'cedar', 'cherries'] as const;
const CENTER = { lat: 45, lng: 5 };

/**
 * A seeded generator (mulberry32): the same seed gives the same sequence on every machine.
 *
 * @param seed - The seed
 * @returns A function giving the next number in [0, 1)
 */
function generator(seed: number): () => number {
	let state = seed >>> 0;

	return () => {
		state = (state + 0x6D2B79F5) >>> 0;
		let t = state;

		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/** Picks from a seeded generator. */
class Picker {
	constructor(readonly next: () => number) {}

	chance(probability: number): boolean {
		return this.next() < probability;
	}

	int(below: number): number {
		return Math.floor(this.next() * below);
	}

	one<V>(values: readonly V[]): V {
		return values[this.int(values.length)] as V;
	}

	some<V>(values: readonly V[], most: number): V[] {
		return values.filter(() => this.chance(most / Math.max(values.length, 1)));
	}
}

/**
 * A wine with every field drawn afresh.
 *
 * @param pick - The generator
 * @param id - Its key
 * @returns The wine
 */
function wineOf(pick: Picker, id: number): Wine {
	return {
		color: pick.one(COLORS),
		id,
		loc: { lat: CENTER.lat + (pick.next() - 0.5) * 4, lng: CENTER.lng + (pick.next() - 0.5) * 4 },
		notes: Array.from({ length: 1 + pick.int(4) }, () => pick.one(WORDS)).join(' '),
		price: pick.int(200),
		tags: pick.some(TAGS, 2),
	};
}

/** The ids each kind of rule is registered under, so a second draw changes the first. */
const RULE_IDS = ['color', 'tags', 'price', 'words', 'tokens', 'fuzzy', 'near', 'even'] as const;

/**
 * A rule drawn for an id.
 *
 * @param pick - The generator
 * @param ruleId - Which kind
 * @returns The rule
 */
function ruleOf(pick: Picker, ruleId: (typeof RULE_IDS)[number]): FilterRule {
	switch (ruleId) {
		case 'color':
			return inSet('color', pick.some(COLORS, 2));
		case 'even':
			return predicate<Wine>(undefined, (wine) => wine.price % 2 === 0);
		case 'fuzzy':
			return fuzzy('notes', { query: pick.one(['cherry', 'vanila', 'ceder']), threshold: 0.2 });
		case 'near':
			return geo('loc', { center: CENTER, radiusKm: 20 + pick.int(200) });
		case 'price': {
			const min = pick.int(150);

			return range('price', { max: min + pick.int(120), min });
		}
		case 'tags':
			return inSet('tags', { arrayMatch: pick.one(['any', 'all'] as const), set: pick.some(TAGS, 2) });
		case 'tokens':
			return text('notes', { mode: 'tokenized', query: pick.one(['oak', 'cher', 'smo', 'la']) });
		case 'words':
			return text('notes', { mode: 'allWords', query: pick.one(WORDS) });
	}
}

/**
 * An engine given the array by `setSourceData`, with the same rules.
 *
 * @param bitmap - The bitmap setting
 * @param items - The source data
 * @param rules - The rules, in order
 * @returns The engine
 */
function freshEngine(bitmap: 'off' | 'on', items: readonly Wine[], rules: ReadonlyMap<string, FilterRule>): FilterEngine<Wine> {
	const engine = new FilterEngine<Wine>({
		acceleration: { bitmap, spatialIndex: 'auto', textIndex: bitmap === 'on' ? 'on' : 'off' },
		devtools: { enabled: false },
	});

	engine.setSourceData(items);
	for (const [ruleId, rule] of rules) {
		engine.addRule(ruleId, rule);
	}

	return engine;
}

/**
 * Every answer the two engines give, which must be equal.
 *
 * @param engine - The engine
 * @returns Its answers
 */
function answersOf(engine: FilterEngine<Wine>): unknown {
	const ruleIds = [...engine.getRules().keys()];

	return {
		bundle: engine.applyFiltersAndQuery({
			chipGroups: [{ candidates: [...COLORS], field: 'color', kind: 'inSet', ruleId: 'color' }],
			fields: [{ fieldKey: 'price', ruleId: 'price' }],
		}),
		computed: [...engine.computeResults()],
		count: engine.getResultCount(),
		indices: [...engine.getResultIndices()],
		results: engine.getResults(),
		simulations: ruleIds.map((ruleId) => engine.simulate({ withoutRule: ruleId }).resultCount),
		source: engine.getSourceData(),
	};
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

describe('applySourceChanges answers exactly as setSourceData with the resulting array', () => {
	for (const bitmap of ['on', 'off'] as const) {
		for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
			it(`over 160 random steps, bitmaps ${bitmap}, seed ${seed}`, () => {
				const pick = new Picker(generator(seed));
				let nextId = 0;
				let expected: Wine[] = Array.from({ length: 80 + pick.int(80) }, () => wineOf(pick, nextId++));
				const rules = new Map<string, FilterRule>();
				const engine = new FilterEngine<Wine>({
					acceleration: { bitmap, spatialIndex: 'auto', textIndex: bitmap === 'on' ? 'on' : 'off' },
					itemKey: (wine) => wine.id,
					sourceData: expected,
				});

				for (let step = 0; step < 160; step++) {
					const what = pick.int(10);

					if (what < 6) {
						// An in-place change: some updated, some new, some removed, in any mix.
						const updated = pick.some(expected, what < 2 ? 1 : 6).map((wine) => ({ ...wineOf(pick, wine.id) }));
						const added = Array.from({ length: pick.int(what === 5 ? 30 : 4) }, () => wineOf(pick, nextId++));
						const removing = new Set(pick.some(expected, what === 4 ? 40 : 4).map((wine) => wine.id));

						for (const wine of updated) {
							removing.delete(wine.id);
						}
						const replaced = new Map(updated.map((wine) => [wine.id, wine]));

						expected = [
							...expected.filter((wine) => !removing.has(wine.id)).map((wine) => replaced.get(wine.id) ?? wine),
							...added,
						];
						engine.applySourceChanges({ remove: [...removing], upsert: [...updated, ...added] });
					} else if (what < 9) {
						const ruleId = pick.one(RULE_IDS);
						const rule = ruleOf(pick, ruleId);

						rules.set(ruleId, rule);
						engine.addRule(ruleId, rule);
					} else {
						const registered = [...rules.keys()];

						if (registered.length > 0) {
							const ruleId = pick.one(registered);

							rules.delete(ruleId);
							engine.removeRule(ruleId);
						}
					}
					const witness = freshEngine(bitmap, expected, rules);

					expect(answersOf(engine), `seed ${seed}, step ${step}`).toEqual(answersOf(witness));
					expect(engine.getSourceData().every((wine, i) => wine === expected[i]), `seed ${seed}, step ${step}`)
						.toBe(true);
				}
			});
		}
	}
});
