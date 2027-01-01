/**
 * @remarks
 * Parity sweep for `composeBitmap`: random `CompositeRule` trees (and / or / not, nested, empty operands, a single
 * child, a `not` given two children) over leaves that every route serves — field indexes (`ValueRule`, `RangeRule`,
 * `InSetRule`, `ExistsRule`), the text postings (`TextSearchRule`, single- and multi-key `FuzzySearchRule`), the
 * R-tree (`GeoProximityRule`) and only a scan (`PredicateRule`) — must pass exactly the items the predicate path
 * passes. Each tree is asked as a registered rule, as a member of an `'or'` group, as the expression, and as a
 * simulation, in three index settings, over source data with emptied slots, and again after an in-place change the
 * cached bitmaps catch up with. Drives a real WASM Roaring backend, so `beforeAll` awaits init.
 */

// cspell:ignore hermn millr marants gitar
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { AccelerationOptions } from '../FilterEngineOptions.js';
import type { FilterRule } from '../rules/FilterRule.js';

import { and, not, or } from '../composition/factories.js';
import { FilterEngine } from '../FilterEngine.js';
import { CompositeRule } from '../rules/CompositeRule.js';
import { ExistsRule } from '../rules/ExistsRule.js';
import { FuzzySearchRule } from '../rules/FuzzySearchRule.js';
import { GeoProximityRule } from '../rules/GeoProximityRule.js';
import { InSetRule } from '../rules/InSetRule.js';
import { PredicateRule } from '../rules/PredicateRule.js';
import { RangeRule } from '../rules/RangeRule.js';
import { TextSearchRule } from '../rules/TextSearchRule.js';
import { ValueRule } from '../rules/ValueRule.js';
import { initializeBitmapAcceleration } from './roaringInit.js';
import { TextInvertedIndex } from './TextInvertedIndex.js';

interface Row {
	readonly id: number;
	readonly category: string;
	readonly loc: { readonly lat: number; readonly lng: number };
	readonly note?: string;
	readonly price: number;
	readonly tags: readonly string[];
	readonly title: string;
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

const BRANDS = ['herman miller', 'steelcase', 'trek', 'marantz', 'fender', 'weber', 'dyson'];
const KINDS = ['aeron chair', 'road bike', 'receiver', 'guitar', 'grill', 'vacuum', 'desk'];
const CATEGORIES = ['Furniture', 'Bikes', 'Audio', 'Music', 'Outdoor'];
const TAGS = ['a', 'b', 'c', 'd'];

/**
 * A random row.
 *
 * @param random - The PRNG
 * @param id - Its key
 * @returns The row
 */
function rowOf(random: () => number, id: number): Row {
	const pick = <V>(values: readonly V[]): V => values[Math.floor(random() * values.length)] as V;
	const row: Row = {
		category: pick(CATEGORIES),
		id,
		loc: { lat: 40 + random() * 4, lng: -74 + random() * 4 },
		price: Math.floor(random() * 100),
		tags: TAGS.filter(() => random() < 0.4),
		title: `${pick(BRANDS)} ${pick(KINDS)}${random() < 0.3 ? ' vintage' : ''}`,
	};

	return random() < 0.5 ? { ...row, note: pick(['mint', 'worn']) } : row;
}

/**
 * A random leaf, one of every route's kind.
 *
 * @param random - The PRNG
 * @returns The rule
 */
function leafOf(random: () => number): FilterRule {
	const pick = <V>(values: readonly V[]): V => values[Math.floor(random() * values.length)] as V;
	const makers: (() => FilterRule)[] = [
		() => new ValueRule('category', pick(CATEGORIES)),
		() => {
			const min = Math.floor(random() * 80);

			return new RangeRule('price', { max: min + Math.floor(random() * 60), min });
		},
		() => new InSetRule('tags', [pick(TAGS), pick(TAGS)]),
		() => new ExistsRule('note'),
		() => new TextSearchRule('title', { mode: pick(['allWords', 'substring', 'startsWith'] as const), query: pick(['bike', 'trek', 'chair', 'vintage', 'rec']) }),
		() => new FuzzySearchRule('title', { ignoreLocation: true, minMatchCharLength: 2, query: pick(['hermn millr', 'road bik', 'marants', 'gitar']), threshold: 0.35 }),
		() => new FuzzySearchRule(undefined, {
			ignoreLocation: true,
			keys: ['title', 'category'],
			minMatchCharLength: 2,
			query: pick(['bikes', 'aeron', 'audio receiver', 'grill']),
			threshold: 0.35,
		}),
		() => new GeoProximityRule('loc', { center: { lat: 42, lng: -72 }, radiusKm: 50 + random() * 150 }),
		() => {
			const cap = Math.floor(random() * 100);

			return new PredicateRule<Row>(undefined, (row) => (row.price * 7) % 100 < cap);
		},
	];

	return pick(makers)();
}

/**
 * A random tree of at most `depth` levels of composites.
 *
 * @param random - The PRNG
 * @param depth - Levels left
 * @returns The tree
 */
function treeOf(random: () => number, depth: number): FilterRule {
	if (depth === 0 || random() < 0.3) {
		return leafOf(random);
	}
	const op = (['and', 'or', 'not'] as const)[Math.floor(random() * 3)] ?? 'and';
	// Zero to three children; `not` usually gets one, and sometimes two (it reads the first).
	const count = op === 'not' ? (random() < 0.8 ? 1 : random() < 0.5 ? 0 : 2) : Math.floor(random() * 4);

	return new CompositeRule(op, Array.from({ length: count }, () => treeOf(random, depth - 1)));
}

const SETTINGS: readonly (readonly [string, AccelerationOptions])[] = [
	['every index on', { bitmap: 'on', fieldIndex: 'on', spatialIndex: 'auto', textIndex: 'on' }],
	['no index, scans only', { bitmap: 'on', fieldIndex: 'off', spatialIndex: 'off', textIndex: 'off' }],
	['defaults', { bitmap: 'on' }],
];

/**
 * An engine over rows with some removed, so slots stand empty.
 *
 * @param acceleration - Its acceleration
 * @param rows - The rows
 * @returns The engine
 */
function engineOver(acceleration: AccelerationOptions, rows: readonly Row[]): FilterEngine<Row> {
	const engine = new FilterEngine<Row>({ acceleration, devtools: { enabled: false }, itemKey: (row) => row.id, sourceData: rows });

	engine.applySourceChanges({ remove: rows.filter((row) => row.id % 9 === 4).map((row) => row.id) });

	return engine;
}

/** Every way an engine is asked about a tree: passing ids, or a count. */
interface Answers {
	readonly count: number;
	readonly expression: string;
	readonly orGroup: string;
	readonly registered: string;
	readonly simulated: number;
	readonly simulatedExpression: number;
	readonly withSibling: string;
}

/**
 * Ask an engine about a tree every way.
 *
 * @param engine - The engine
 * @param tree - The tree
 * @param sibling - A rule to combine it with
 * @returns The answers
 */
function answers(engine: FilterEngine<Row>, tree: FilterRule, sibling: FilterRule): Answers {
	const ids = (): string => engine.getResults().map((row) => row.id).join(',');

	engine.clearRules();
	engine.setExpression(null);
	engine.addRule('tree', tree);
	const registered = ids();
	const count = engine.getResultCount();

	engine.addRule('sibling', sibling);
	const withSibling = ids();

	engine.addGroup({ composition: 'or', filterIds: ['tree', 'sibling'], id: 'either' });
	const orGroup = ids();

	engine.removeGroup('either');
	const simulated = engine.simulate({ withRule: ['tree', tree instanceof CompositeRule ? not(tree) : tree] }).resultCount;

	engine.clearRules();
	engine.setExpression(and(or(tree, sibling), not(sibling)));
	const expression = ids();
	const simulatedExpression = engine.simulate({ withExpression: or(not(tree), sibling) }).resultCount;

	engine.setExpression(null);

	return { count, expression, orGroup, registered, simulated, simulatedExpression, withSibling };
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

describe('composeBitmap — parity with the predicate path', () => {
	const random = createRandom(98);
	const rows = Array.from({ length: 720 }, (_, id) => rowOf(random, id));
	const trees = Array.from({ length: 60 }, () => treeOf(random, 4));
	const siblings = trees.map(() => leafOf(random));

	it.each(SETTINGS)('answers every tree as the predicate path does (%s)', (_, acceleration) => {
		const reference = engineOver({ bitmap: 'off' }, rows);
		const subject = engineOver(acceleration, rows);
		let constraining = 0;

		trees.forEach((tree, i) => {
			const sibling = siblings[i] as FilterRule;
			const expected = answers(reference, tree, sibling);

			expect(answers(subject, tree, sibling), `tree ${i}`).toEqual(expected);
			const passing = expected.count;

			if (passing > 0 && passing < reference.getSourceData().length) {
				constraining++;
			}
		});

		// Vacuity: many trees keep some rows and drop others (the rest pass all or nothing).
		expect(constraining).toBeGreaterThan(trees.length / 3);
	});

	it('catches a cached composite up with in-place changes, as the predicate path sees them', () => {
		const reference = engineOver({ bitmap: 'off' }, rows);
		const subject = engineOver(SETTINGS[0]?.[1] ?? {}, rows);
		const changes = {
			remove: [3, 30, 300],
			upsert: [rowOf(createRandom(1), 7), rowOf(createRandom(2), 70), rowOf(createRandom(3), 9000), { ...(rows[13] as Row), note: undefined }],
		};

		trees.slice(0, 20).forEach((tree, i) => {
			for (const engine of [reference, subject]) {
				engine.clearRules();
				engine.addRule('tree', tree);
				engine.getResultCount();
			}
			const cached = subject.bitmapIndex.getBitmap('tree');

			for (const engine of [reference, subject]) {
				engine.applySourceChanges(changes);
			}

			expect(subject.getResults().map((row) => row.id), `tree ${i}`).toEqual(reference.getResults().map((row) => row.id));
			// Caught up in place, not rebuilt.
			expect(subject.bitmapIndex.getBitmap('tree')).toBe(cached);
		});
	});

	it('reaches the text index for most fuzzy leaves nested in the trees', () => {
		const query = vi.spyOn(TextInvertedIndex.prototype, 'queryFuzzyBound');
		const subject = engineOver(SETTINGS[0]?.[1] ?? {}, rows);

		for (const tree of trees) {
			subject.clearRules();
			subject.addRule('tree', tree);
			subject.getResultCount();
		}

		expect(query.mock.calls.length).toBeGreaterThan(10);
		query.mockRestore();
	});
});
