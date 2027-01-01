/**
 * @remarks
 * The temporary bitmaps the engine makes and no one else holds are freed at once (`RoaringBitmap32.dispose`),
 * not left for the garbage collector: a collector that runs on JavaScript memory alone can let the WebAssembly
 * memory run out first, as a loop of fast reads showed. No answer shows a bitmap left undisposed, so each
 * temporary is caught as it is made and checked after the read.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { RoaringBitmap32 } from './roaringBitmap.js';

import { and, not, or } from '../composition/factories.js';
import { FilterEngine } from '../FilterEngine.js';
import { InSetofSetsRule } from '../rules/InSetofSetsRule.js';
import { InSetRule } from '../rules/InSetRule.js';
import { NumericComparisonRule } from '../rules/NumericComparisonRule.js';
import { TextSearchRule } from '../rules/TextSearchRule.js';
import { ValueRule } from '../rules/ValueRule.js';
import { BitmapIndex } from './BitmapIndex.js';
import { FieldRangeIndex } from './FieldRangeIndex.js';
import { FieldValueIndex } from './FieldValueIndex.js';
import { createRoaringBitmap, initializeBitmapAcceleration } from './roaringInit.js';
import { TextInvertedIndex } from './TextInvertedIndex.js';

interface Row {
	readonly id: number;
	readonly n: number;
	readonly tags: readonly string[];
	readonly text: string;
}

const ROWS: readonly Row[] = Array.from({ length: 600 }, (_, id) => ({
	id,
	n: id % 50,
	tags: [['a'], ['a', 'b'], ['c'], []][id % 4] as string[],
	text: ['oak smoke', 'cherry', 'plum oak'][id % 3] as string,
}));

/** A bitmap as the library makes it: it says whether it was disposed. */
type Disposable = { readonly isDisposed: boolean; } & RoaringBitmap32;

/**
 * Catches every bitmap a method returns.
 *
 * @param prototype - The class's prototype
 * @param method - The method
 * @returns The bitmaps caught, in order
 */
function caught<P extends object>(prototype: P, method: keyof P & string): Disposable[] {
	const made: Disposable[] = [];
	const original = prototype[method] as (...args: unknown[]) => Disposable;

	vi.spyOn(prototype, method as never).mockImplementation(function (this: unknown, ...args: unknown[]) {
		const bitmap = original.apply(this, args);

		made.push(bitmap);

		return bitmap;
	} as never);

	return made;
}

/**
 * An engine over the rows, every index on.
 *
 * @returns The engine
 */
function engineOf(): FilterEngine<Row> {
	return new FilterEngine<Row>({
		acceleration: { bitmap: 'on', fieldIndex: 'on', textIndex: 'on' },
		devtools: { enabled: false },
		sourceData: ROWS,
	});
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe('the temporary bitmaps a read makes are freed at once', () => {
	it('frees the array postings joined into a set\'s bitmap, either array match', () => {
		const joined = caught(FieldValueIndex.prototype, 'inAnyArray');
		const engine = engineOf();

		engine.addRule('any', new InSetRule('tags', ['b', 'c']));
		engine.addRule('all', new InSetRule('tags', ['a', 'b'], { arrayMatch: 'all' }));
		engine.addRule('sets', new InSetofSetsRule('tags', [['a'], ['b']], { arrayMatch: 'all' }));
		engine.getResultIndices();

		expect(joined).toHaveLength(5);
		expect(joined.every((bitmap) => bitmap.isDisposed)).toBe(true);
	});

	it('frees the upper side of a not-equal comparison once joined into the lower', () => {
		const sides = caught(FieldRangeIndex.prototype, 'between');
		const engine = engineOf();

		engine.addRule('n', new NumericComparisonRule('n', { op: '!=', value: 7 }));

		expect(engine.getResultCount()).toBe(ROWS.length - ROWS.length / 50);
		expect(sides.map((bitmap) => bitmap.isDisposed)).toEqual([false, true]);
	});

	it('frees a text query\'s candidates once read', () => {
		const candidates = caught(TextInvertedIndex.prototype, 'queryEveryGram');
		const engine = engineOf();

		engine.addRule('text', new TextSearchRule('text', { mode: 'substring', query: 'plum' }));
		engine.getResultIndices();

		expect(candidates).toHaveLength(1);
		expect(candidates[0]?.isDisposed).toBe(true);
	});

	it('frees what was joined of a text query once a word or gram of it is found nowhere', async () => {
		const copies = caught(Object.getPrototypeOf(createRoaringBitmap()) as RoaringBitmap32, 'clone');
		const engine = engineOf();

		engine.addRule('words', new TextSearchRule('text', { mode: 'allWords', query: 'oak nowhere' }));
		expect(engine.getResultCount()).toBe(0);
		engine.addRule('words', new TextSearchRule('text', { mode: 'tokenized', query: 'oak zzz' }));
		expect(engine.getResultCount()).toBe(0);

		// Posting, answer, posting, answer: all freed but the answer kept for the current rules.
		expect(copies).toHaveLength(4);
		expect(copies.map((bitmap) => bitmap.isDisposed)).toEqual([true, true, true, false]);
		await engine.destroy();
		expect(copies[3]?.isDisposed).toBe(true);
	});

	it('keeps the answer a count is taken from until the rules change, and frees it then', () => {
		const copies = caught(Object.getPrototypeOf(createRoaringBitmap()) as RoaringBitmap32, 'clone');
		const engine = engineOf();

		engine.addRule('n', new NumericComparisonRule('n', { op: '<', value: 10 }));

		expect(engine.getResultCount()).toBe(ROWS.length / 5);
		expect([...engine.getResultIndices()]).toHaveLength(ROWS.length / 5);
		expect(copies).toHaveLength(1);
		expect(copies[0]?.isDisposed).toBe(false);

		engine.addRule('n', new NumericComparisonRule('n', { op: '<', value: 20 }));

		expect(copies[0]?.isDisposed).toBe(true);
	});

	it('frees every bitmap a composite is answered through, keeping only its own', () => {
		const copies = caught(Object.getPrototypeOf(createRoaringBitmap()) as RoaringBitmap32, 'clone');
		const engine = engineOf();
		const composite = or(
			and(new NumericComparisonRule('n', { op: '<', value: 10 }), new TextSearchRule('text', { mode: 'substring', query: 'plum' })),
			not(new InSetRule('tags', ['a', 'c'])),
		);

		engine.addRule('composite', composite);
		const own = engine.bitmapIndex.getBitmap('composite') as Disposable;

		expect(own.size).toBe(ROWS.filter((row) => (row.n < 10 && row.text.includes('plum')) || row.tags.length === 0).length);
		expect(copies.length).toBeGreaterThan(2);
		expect(copies.filter((bitmap) => bitmap !== own).every((bitmap) => bitmap.isDisposed)).toBe(true);
		expect(own.isDisposed).toBe(false);
	});

	it.each([
		['words', new TextSearchRule('text', { mode: 'allWords', query: 'oak' })],
		['trigrams', new TextSearchRule('text', { mode: 'substring', query: 'plum' })],
		['short grams', new TextSearchRule('text', { mode: 'tokenized', query: 'o k' })],
		['values', new InSetRule('tags', ['a'])],
	])('frees the postings of %s when new source data replaces them', (_, rule) => {
		const engine = engineOf();
		const posted = caught(Object.getPrototypeOf(createRoaringBitmap()) as RoaringBitmap32, 'add');

		engine.addRule('rule', rule);
		const before = engine.getResultCount();
		const first = new Set(posted.splice(0));

		expect([...first].some((bitmap) => bitmap.isDisposed)).toBe(false);

		engine.setSourceData([...ROWS]);

		expect(engine.getResultCount()).toBe(before);
		expect(first.size).toBeGreaterThan(0);
		expect([...first].every((bitmap) => bitmap.isDisposed)).toBe(true);
		expect(posted.some((bitmap) => bitmap.isDisposed)).toBe(false);
	});

	it('frees the bitmap a hypothetical rule\'s exclusions are read from', () => {
		const engine = engineOf();
		const candidates = caught(BitmapIndex.prototype, 'buildEphemeralBitmap');

		engine.addRule('low', new NumericComparisonRule('n', { op: '<', value: 10 }));

		expect(engine.exclusionGraph.wouldExcludeAll('high', new NumericComparisonRule('n', { op: '>', value: 20 }))).toBe(true);
		expect(engine.exclusionGraph.wouldExcludeAll('near', new NumericComparisonRule('n', { op: '>', value: 5 }))).toBe(false);
		expect(candidates.map((bitmap) => bitmap.isDisposed)).toEqual([true, true]);
	});

	it('frees a rule\'s bitmap once the rule changes, the data is replaced or the engine is destroyed', async () => {
		const engine = engineOf();
		const held = (): Disposable => engine.bitmapIndex.getBitmap('n') as Disposable;

		engine.addRule('n', new NumericComparisonRule('n', { op: '<', value: 10 }));
		const first = held();

		engine.addRule('n', new NumericComparisonRule('n', { op: '<', value: 20 }));
		const second = held();

		expect([first.isDisposed, second.isDisposed]).toEqual([true, false]);

		engine.setSourceData([...ROWS]);
		const third = held();

		expect([second.isDisposed, third.isDisposed]).toEqual([true, false]);
		expect(third.size).toBe(ROWS.length * 2 / 5);

		await engine.destroy();

		expect(third.isDisposed).toBe(true);
	});

	it.each([
		['clearRules()', (engine: FilterEngine<Row>) => {
			engine.clearRules();
		}],
		['reset()', (engine: FilterEngine<Row>) => {
			engine.reset();
		}],
	])('frees every rule\'s bitmap on %s, and no posting', (_, clear) => {
		const engine = engineOf();
		const posted = caught(Object.getPrototypeOf(createRoaringBitmap()) as RoaringBitmap32, 'add');

		engine.addRule('tags', new InSetRule('tags', ['a']));
		engine.addRule('text', new TextSearchRule('text', { mode: 'allWords', query: 'oak' }));
		const held = ['tags', 'text'].map((ruleId) => engine.bitmapIndex.getBitmap(ruleId) as Disposable);
		const postings = new Set(posted.filter((bitmap) => !held.includes(bitmap)));

		clear(engine);

		expect(held.map((bitmap) => bitmap.isDisposed)).toEqual([true, true]);
		expect(postings.size).toBeGreaterThan(0);
		expect([...postings].some((bitmap) => bitmap.isDisposed)).toBe(false);
	});

	it('frees a posting an in-place change empties', () => {
		const engine = new FilterEngine<Row>({
			acceleration: { bitmap: 'on', fieldIndex: 'on' },
			devtools: { enabled: false },
			itemKey: (row) => row.id,
			sourceData: ROWS.map((row) => ({ ...row, n: row.id })),
		});

		engine.addRule('n', new ValueRule('n', 7));
		expect(engine.getResultCount()).toBe(1);
		const removed = vi.spyOn(Object.getPrototypeOf(createRoaringBitmap()) as RoaringBitmap32, 'remove');

		engine.applySourceChanges({ upsert: [{ ...(ROWS[7] as Row), n: -1 }] });
		engine.addRule('n', new ValueRule('n', 7));

		expect(engine.getResultCount()).toBe(0);
		expect(removed.mock.contexts.some((bitmap) => (bitmap as Disposable).isDisposed)).toBe(true);
	});

	it('frees the copy an intersection is taken in, and a simulation\'s own bitmap', () => {
		const prototype = Object.getPrototypeOf(createRoaringBitmap()) as RoaringBitmap32;
		const copies = caught(prototype, 'clone');
		const engine = engineOf();

		engine.addRule('n', new NumericComparisonRule('n', { op: '<', value: 10 }));
		engine.addRule('tags', new InSetRule('tags', ['a']));
		engine.computeResults();
		const intersected = copies.length;
		const hypothetical = caught(FieldValueIndex.prototype, 'alone');

		engine.simulate({ withRule: ['tags', new InSetRule('tags', ['c'])] });

		// The first copy is the answer kept for the current rules; the simulation's is freed.
		expect(intersected).toBe(1);
		expect(copies.map((bitmap) => bitmap.isDisposed)).toEqual([false, true]);
		expect(hypothetical).toHaveLength(1);
		expect(hypothetical[0]?.isDisposed).toBe(true);
		engine.clearRules();
		expect(copies[0]?.isDisposed).toBe(true);
	});
});
