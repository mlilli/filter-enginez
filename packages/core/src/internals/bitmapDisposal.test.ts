/**
 * @remarks
 * The temporary bitmaps the engine makes and no one else holds are freed at once (`RoaringBitmap32.dispose`),
 * not left for the garbage collector: a collector that runs on JavaScript memory alone can let the WebAssembly
 * memory run out first, as a loop of fast reads showed. No answer shows a bitmap left undisposed, so each
 * temporary is caught as it is made and checked after the read.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { RoaringBitmap32 } from './roaringBitmap.js';

import { FilterEngine } from '../FilterEngine.js';
import { InSetofSetsRule } from '../rules/InSetofSetsRule.js';
import { InSetRule } from '../rules/InSetRule.js';
import { NumericComparisonRule } from '../rules/NumericComparisonRule.js';
import { TextSearchRule } from '../rules/TextSearchRule.js';
import { ValueRule } from '../rules/ValueRule.js';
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
		const candidates = caught(TextInvertedIndex.prototype, 'queryEveryTrigram');
		const engine = engineOf();

		engine.addRule('text', new TextSearchRule('text', { mode: 'substring', query: 'oak' }));
		engine.getResultIndices();

		expect(candidates).toHaveLength(1);
		expect(candidates[0]?.isDisposed).toBe(true);
	});

	it.each([
		['words', 0, new TextSearchRule('text', { mode: 'allWords', query: 'oak' })],
		// Kept: the rule's own bitmap, which a caller may hold (`BitmapIndex.getBitmap`).
		['trigrams', 1, new TextSearchRule('text', { mode: 'substring', query: 'oak' })],
		['values', 0, new InSetRule('tags', ['a'])],
	])('frees the postings of %s when new source data replaces them', (_, kept, rule) => {
		const engine = engineOf();
		const posted = caught(Object.getPrototypeOf(createRoaringBitmap()) as RoaringBitmap32, 'add');

		engine.addRule('rule', rule);
		const before = engine.getResultCount();
		const first = new Set(posted.splice(0));

		expect([...first].some((bitmap) => bitmap.isDisposed)).toBe(false);

		engine.setSourceData([...ROWS]);

		expect(engine.getResultCount()).toBe(before);
		expect(first.size).toBeGreaterThan(kept);
		expect([...first].filter((bitmap) => !bitmap.isDisposed)).toHaveLength(kept);
		expect(posted.some((bitmap) => bitmap.isDisposed)).toBe(false);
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

		expect(intersected).toBe(1);
		expect(copies.length).toBe(2);
		expect(copies.every((bitmap) => bitmap.isDisposed)).toBe(true);
		expect(hypothetical).toHaveLength(1);
		expect(hypothetical[0]?.isDisposed).toBe(true);
	});
});
