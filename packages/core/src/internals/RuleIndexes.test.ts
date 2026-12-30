/**
 * @remarks
 * What the field indexes and the substring gram route cost, which no answer shows: the property test
 * (`FilterEngine.fieldIndex.property.test.ts`) holds every answer to the scan's, so it passes just as well
 * when an index is never used. Here each rule's `action` and each field read is counted: an indexed rule
 * asks its predicate only of the items the index cannot place (loose values, text candidates), a field is
 * read once per item when its index is built and once per changed item after, and the modes engage the
 * indexes exactly where they say.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { FilterRule } from '../rules/FilterRule.js';

import { FilterEngine } from '../FilterEngine.js';
import { BooleanRule } from '../rules/BooleanRule.js';
import { DateRangeRule } from '../rules/DateRangeRule.js';
import { InSetofSetsRule } from '../rules/InSetofSetsRule.js';
import { InSetRule } from '../rules/InSetRule.js';
import { NumericComparisonRule } from '../rules/NumericComparisonRule.js';
import { RangeRule } from '../rules/RangeRule.js';
import { TextSearchRule } from '../rules/TextSearchRule.js';
import { ValueRule } from '../rules/ValueRule.js';
import { AUTO_BITMAP_THRESHOLD, FIELD_INDEX_AUTO_THRESHOLD } from './accelerationModes.js';
import { REBUILD_AFTER } from './FieldRangeIndex.js';
import { FieldValueIndex } from './FieldValueIndex.js';
import { initializeBitmapAcceleration } from './roaringInit.js';
import { TextInvertedIndex } from './TextInvertedIndex.js';

interface Row {
	readonly id: number;
	readonly day: unknown;
	readonly n: unknown;
	readonly tags: readonly string[];
	readonly text: string;
}

/**
 * Rows whose fields cycle through a few values.
 *
 * @param count - How many
 * @returns The rows
 */
function rowsOf(count: number): Row[] {
	return Array.from({ length: count }, (_, id) => ({
		day: `2026-01-${String(1 + (id % 28)).padStart(2, '0')}`,
		id,
		n: id % 10 === 9 ? String(id % 100) : id % 100,
		tags: [['a'], ['a', 'b'], ['c'], []][id % 4] as string[],
		text: ['oak smoke', 'cherry', 'plum oak', 'vanilla'][id % 4] as string,
	}));
}

/**
 * An engine over rows, bitmaps on.
 *
 * @param rows - The rows
 * @param fieldIndex - The field-index mode
 * @returns The engine
 */
function engineOf(rows: readonly Row[], fieldIndex: 'auto' | 'off' | 'on' = 'on'): FilterEngine<Row> {
	return new FilterEngine<Row>({
		acceleration: { bitmap: 'on', fieldIndex, textIndex: 'on' },
		devtools: { enabled: false },
		itemKey: (row) => row.id,
		sourceData: rows,
	});
}

/**
 * Counts every item a rule's `action` is asked about.
 *
 * @param rule - The rule
 * @returns The rule, and a function reading the count
 */
function counted<R extends FilterRule>(rule: R): [R, () => number] {
	const { action } = rule;
	let asked = 0;

	rule.action = (item, self): boolean => {
		asked++;

		return action(item, self);
	};

	return [rule, () => asked];
}

/**
 * The passing ids an engine answers.
 *
 * @param engine - The engine
 * @returns The ids
 */
function idsOf(engine: FilterEngine<Row>): number[] {
	return engine.getResults().map((row) => row.id);
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('the field indexes answer a value or range rule without asking its predicate of every item', () => {
	const rows = rowsOf(1000);

	it('reads a set, a set of sets, a value and a boolean from postings, asking no item', () => {
		const engine = engineOf(rows);
		const [inSet, inSetAsked] = counted(new InSetRule('tags', ['b', 'c'], { arrayMatch: 'any' }));
		const [allOf, allOfAsked] = counted(new InSetRule('tags', ['a', 'b'], { arrayMatch: 'all' }));
		const [ofSets, ofSetsAsked] = counted(new InSetofSetsRule('tags', [['b'], ['c', 'x']]));
		const [value, valueAsked] = counted(new ValueRule('n', 7));
		const [flag, flagAsked] = counted(new BooleanRule('n', true));

		for (const [ruleId, rule] of [['in', inSet], ['all', allOf], ['sets', ofSets], ['value', value], ['flag', flag]] as const) {
			engine.addRule(ruleId, rule);
			engine.getResultIndices();
			engine.removeRule(ruleId);
		}

		expect([inSetAsked(), allOfAsked(), ofSetsAsked(), valueAsked(), flagAsked()]).toEqual([0, 0, 0, 0, 0]);
	});

	it('reads a range and each comparison from the order, asking only of the loose values', () => {
		const engine = engineOf(rows);
		const loose = rows.filter((row) => typeof row.n === 'string').length;
		const [range, rangeAsked] = counted(new RangeRule('n', { max: 20, min: 10 }));

		engine.addRule('range', range);

		expect(idsOf(engine)).toEqual(rows.filter((row) => Number(row.n) >= 10 && Number(row.n) <= 20).map((row) => row.id));
		expect(rangeAsked()).toBe(loose);
		for (const op of ['!=', '<', '<=', '==', '>', '>='] as const) {
			const [comparison, asked] = counted(new NumericComparisonRule('n', { op, value: 50 }));

			engine.addRule('range', comparison);
			engine.getResultIndices();

			expect(asked(), op).toBe(loose);
		}
	});

	it('reads a day range from the order of the calendar days, asking no item', () => {
		const engine = engineOf(rows);
		const [days, asked] = counted(new DateRangeRule('day', { end: '2026-01-05', mode: 'day', start: '2026-01-03' }));

		engine.addRule('days', days);

		expect(engine.getResultCount()).toBe(rows.filter((row) => (row.day as string) >= '2026-01-03' && (row.day as string) <= '2026-01-05').length);
		expect(asked()).toBe(0);
	});

	it('resolves a Date-mode preset at the moment of the read', () => {
		vi.useFakeTimers({ now: new Date('2026-01-10T12:00:00Z') });
		const dated = rowsOf(1000).map((row) => ({ ...row, day: new Date(`${row.day as string}T00:00:00Z`) }));
		const engine = engineOf(dated);
		const [recent, asked] = counted(new DateRangeRule('day', { preset: 'last-7-days', timeZone: 'utc' }));

		engine.addRule('recent', recent);

		// From 2026-01-03T12:00Z to now: the 4th to the 10th.
		expect(new Set(engine.getResults().map((row) => (row.day as Date).getUTCDate()))).toEqual(new Set([4, 5, 6, 7, 8, 9, 10]));
		expect(asked()).toBe(0);
	});

	it('reads a text rule from the items holding every trigram of its query, matching their kept folded text', () => {
		const engine = engineOf(rows);
		const narrowing = vi.spyOn(TextInvertedIndex.prototype, 'queryEveryGram');
		const [search, asked] = counted(new TextSearchRule('text', { mode: 'tokenized', query: 'oak SMO' }));

		engine.addRule('search', search);

		expect(engine.getResultCount()).toBe(250);
		expect(narrowing.mock.calls).toEqual([[['oak', 'smo']]]);
		expect(asked()).toBe(0);
	});

	it.each(['o', 'OA', 'oak'])('answers a substring search for %j from the postings alone, with no text matched', (query) => {
		const engine = engineOf(rows);
		const matching = vi.spyOn(TextInvertedIndex.prototype, 'foldedTexts');
		const [search, asked] = counted(new TextSearchRule('text', { mode: 'substring', query }));

		engine.addRule('search', search);

		expect(engine.getResultCount()).toBe(rows.filter((row) => row.text.includes(query.toLowerCase())).length);
		expect(matching).not.toHaveBeenCalled();
		expect(asked()).toBe(0);
	});

	it('keeps the short grams current through an in-place change', () => {
		const engine = new FilterEngine<Row>({
			acceleration: { bitmap: 'on', textIndex: 'on' },
			devtools: { enabled: false },
			itemKey: (row) => row.id,
			sourceData: rows,
		});
		const search = (query: string): number[] => {
			engine.addRule('search', new TextSearchRule('text', { mode: 'substring', query }));

			return [...engine.getResultIndices()];
		};

		expect(search('z')).toEqual([]);
		expect(search('zq')).toEqual([]);
		engine.applySourceChanges({ remove: [0], upsert: [{ ...(rows[5] as Row), text: 'a ZQ b' }] });

		// Row 0 is gone, so row 5 now stands fourth.
		expect(search('z')).toEqual([4]);
		expect(search('zq')).toEqual([4]);
	});
});

describe('the field indexes are shared by every rule on a field, and kept current', () => {
	/**
	 * An engine whose `n` field is read through a counting function shared by its rules.
	 *
	 * @param rows - The rows
	 * @returns The engine, the field and the count
	 */
	function readingCounted(rows: readonly Row[]): [FilterEngine<Row>, (item: unknown) => unknown, () => number] {
		let reads = 0;
		const field = (item: unknown): unknown => {
			reads++;

			return (item as Row).n;
		};

		return [engineOf(rows), field, () => reads];
	}

	it('reads each item once to build an index, and not at all for the next rule on the field', () => {
		const rows = rowsOf(1000);
		const [engine, field, reads] = readingCounted(rows);

		engine.addRule('n', new ValueRule(field, 3));
		engine.getResultIndices();

		expect(reads()).toBe(rows.length);

		engine.addRule('n', new InSetRule(field, [4, 5]));
		engine.getResultIndices();

		expect(reads()).toBe(rows.length);
	});

	it('reads only the changed items after a small change, and every item after a large one', () => {
		const rows = rowsOf(1000);
		const [engine, field, reads] = readingCounted(rows);
		const change = (count: number): void => {
			engine.applySourceChanges({ upsert: rows.slice(0, count).map((row) => ({ ...row, n: 1 })) });
		};

		engine.addRule('n', new RangeRule(field, { max: 5, min: 0 }));
		engine.getResultIndices();
		const built = reads();

		change(3);
		engine.addRule('n', new RangeRule(field, { max: 6, min: 0 }));
		engine.getResultIndices();

		// Each changed item read for its old entry and its new one; the bitmap's catch-up asks the rule, not the field.
		expect(reads() - built).toBeLessThan(rows.length);

		const before = reads();

		change(REBUILD_AFTER + 1);
		engine.addRule('n', new RangeRule(field, { max: 7, min: 0 }));
		engine.getResultIndices();

		expect(reads() - before).toBeGreaterThanOrEqual(rows.length);
	});
});

describe('the field-index modes', () => {
	/**
	 * How many items a rule's predicate is asked about when the rule replaces the one before and is read.
	 *
	 * @param engine - The engine
	 * @param rule - The rule
	 * @returns The count
	 */
	function askedBy(engine: FilterEngine<Row>, rule: FilterRule): number {
		const [counting, asked] = counted(rule);

		engine.addRule('rule', counting);
		engine.getResultIndices();

		return asked();
	}

	/**
	 * How many items the first and the second of two set rules on one field ask about, in a mode.
	 *
	 * @param count - How many rows
	 * @param fieldIndex - The mode
	 * @returns Both counts
	 */
	function askedByTwo(count: number, fieldIndex: 'auto' | 'off' | 'on'): [number, number] {
		const engine = engineOf(rowsOf(count), fieldIndex);

		return [askedBy(engine, new InSetRule('tags', ['a'])), askedBy(engine, new InSetRule('tags', ['b']))];
	}

	it('engages for a field\'s second rule at the floor in auto, for its first at any size when on, never when off', () => {
		const below = FIELD_INDEX_AUTO_THRESHOLD - 1;

		expect(askedByTwo(below, 'auto')).toEqual([below, below]);
		expect(askedByTwo(FIELD_INDEX_AUTO_THRESHOLD, 'auto')).toEqual([FIELD_INDEX_AUTO_THRESHOLD, 0]);
		expect(askedByTwo(10, 'on')).toEqual([0, 0]);
		expect(askedByTwo(1000, 'off')).toEqual([1000, 1000]);
	});

	it('engages for a field\'s second rule by default', () => {
		const engine = new FilterEngine<Row>({ acceleration: { bitmap: 'on' }, devtools: { enabled: false }, sourceData: rowsOf(1000) });

		expect(askedBy(engine, new InSetRule('tags', ['a']))).toBe(1000);
		expect(askedBy(engine, new InSetRule('tags', ['b']))).toBe(0);
	});

	it('keeps each field\'s count of its own in auto', () => {
		const engine = engineOf(rowsOf(1000), 'auto');
		const loose = 100;

		expect(askedBy(engine, new InSetRule('tags', ['a']))).toBe(1000);
		expect(askedBy(engine, new RangeRule('n', { max: 5, min: 0 }))).toBe(1000);
		expect(askedBy(engine, new InSetRule('tags', ['b']))).toBe(0);
		expect(askedBy(engine, new RangeRule('n', { max: 6, min: 0 }))).toBe(loose);
	});

	it('builds nothing in auto for an extractor written inline, a new field each time', () => {
		const engine = engineOf(rowsOf(1000), 'auto');
		const built = vi.spyOn(FieldValueIndex.prototype, 'alone');

		for (let i = 0; i < 5; i++) {
			expect(askedBy(engine, new ValueRule((item: unknown) => (item as Row).n, i))).toBe(1000);
		}
		expect(built).not.toHaveBeenCalled();
	});

	it('scans first again in auto once the source data is replaced', () => {
		const engine = engineOf(rowsOf(1000), 'auto');

		askedBy(engine, new InSetRule('tags', ['a']));
		expect(askedBy(engine, new InSetRule('tags', ['b']))).toBe(0);

		engine.setSourceData(rowsOf(900));
		expect(askedBy(engine, new InSetRule('tags', ['a']))).toBe(900);
		expect(askedBy(engine, new InSetRule('tags', ['b']))).toBe(0);
	});

	it('stays engaged in auto across a change it can catch up with, and scans once after a larger one', () => {
		const rows = rowsOf(1000);
		const engine = engineOf(rows, 'auto');
		const change = (count: number): void => {
			engine.applySourceChanges({ upsert: rows.slice(0, count).map((row) => ({ ...row, tags: ['b'] })) });
		};

		askedBy(engine, new InSetRule('tags', ['a']));
		// No rule while the data changes, so that nothing but the next rule is counted.
		engine.removeRule('rule');
		change(REBUILD_AFTER);
		expect(askedBy(engine, new InSetRule('tags', ['b']))).toBe(0);

		engine.removeRule('rule');
		change(REBUILD_AFTER + 1);
		expect(askedBy(engine, new InSetRule('tags', ['a']))).toBe(1000);
		expect(askedBy(engine, new InSetRule('tags', ['b']))).toBe(0);
	});
});

describe('the substring gram route engages only when the text index is forced on', () => {
	/**
	 * How many items a text rule is asked about, by default or with the text index on.
	 *
	 * @param textIndex - The mode
	 * @param mode - The rule's mode
	 * @returns The count, over twice as many rows as `'auto'` needs
	 */
	function askedIn(textIndex: 'auto' | 'on', mode: 'allWords' | 'substring'): number {
		const engine = new FilterEngine<Row>({
			acceleration: { bitmap: 'on', textIndex },
			devtools: { enabled: false },
			sourceData: rowsOf(2 * AUTO_BITMAP_THRESHOLD),
		});
		const [rule, asked] = counted(new TextSearchRule('text', { mode, query: 'oak' }));

		engine.addRule('text', rule);

		expect(engine.getResultCount()).toBe(AUTO_BITMAP_THRESHOLD);

		return asked();
	}

	it('scans for a substring in auto, whose first search would pay for the postings', () => {
		expect(askedIn('auto', 'substring')).toBe(2 * AUTO_BITMAP_THRESHOLD);
		expect(askedIn('on', 'substring')).toBe(0);
	});

	it('serves whole words from their postings in both', () => {
		expect(askedIn('auto', 'allWords')).toBe(0);
		expect(askedIn('on', 'allWords')).toBe(0);
	});
});

describe('the field indexes leave to the scan what they cannot answer exactly', () => {
	const rows = rowsOf(1000);

	/**
	 * How many items an engine with the indexes asked a rule about; it must answer as the scan does.
	 *
	 * @param rule - The rule
	 * @returns The count
	 */
	function scanned(rule: FilterRule): number {
		const engine = engineOf(rows);
		const [counting, asked] = counted(rule);

		engine.addRule('rule', counting);
		const answer = (() => {
			try {
				return idsOf(engine);
			} catch (error) {
				return String(error);
			}
		})();
		// Read before the scan below asks the same rule.
		const askedByIndexed = asked();
		const scan = new FilterEngine<Row>({ acceleration: { bitmap: 'off' }, devtools: { enabled: false }, sourceData: rows });

		scan.addRule('rule', rule);

		expect(answer).toEqual((() => {
			try {
				return idsOf(scan);
			} catch (error) {
				return String(error);
			}
		})());

		return askedByIndexed;
	}

	it('scans for a subclass, which may test its own way', () => {
		class Wider extends InSetRule {}

		expect(scanned(new Wider('tags', ['a']))).toBe(rows.length);
	});

	it('scans for a comparison with a value that is not a number', () => {
		expect(scanned(Object.assign(new NumericComparisonRule('n', { op: '<', value: 5 }), { config: { op: '<', value: '5' } }))).toBe(rows.length);
	});

	it('scans for a day range whose preset cannot be resolved, meeting its error where the scan meets it', () => {
		// The first item holds a calendar day: the scan resolves the preset there, and throws.
		expect(scanned(Object.assign(new DateRangeRule('day', { mode: 'day' }), { config: { mode: 'day', preset: 'last-7-days' } }))).toBe(1);
	});

	it('scans for a no-op config: an empty set, an undefined value', () => {
		expect(scanned(new InSetRule('tags', []))).toBe(rows.length);
		expect(scanned(new ValueRule('n', undefined))).toBe(rows.length);
	});
});

describe('the field indexes answer edge cases exactly as the scan does', () => {
	/**
	 * The ids an engine with every index on answers for rules, and the ids the scan answers.
	 *
	 * @param rows - The rows
	 * @param rules - The rules, by id
	 * @param change - An in-place change made after a first read, if any
	 * @returns Both answers
	 */
	function bothOf(rows: readonly Row[], rules: Readonly<Record<string, FilterRule>>, change?: (engine: FilterEngine<Row>) => readonly Row[]): [number[], number[]] {
		const engine = engineOf(rows);

		for (const [ruleId, rule] of Object.entries(rules)) {
			engine.addRule(ruleId, rule);
		}
		engine.getResultIndices();
		const now = change === undefined ? rows : change(engine);
		const scan = new FilterEngine<Row>({ acceleration: { bitmap: 'off' }, devtools: { enabled: false }, sourceData: now });

		for (const [ruleId, rule] of Object.entries(rules)) {
			scan.addRule(ruleId, rule);
		}

		return [idsOf(engine), idsOf(scan)];
	}

	it('passes no item for a value of NaN, which `===` never matches', () => {
		const rows = rowsOf(600).map((row) => (row.id % 3 === 0 ? { ...row, n: Number.NaN } : row));
		const [indexed, scanned] = bothOf(rows, { n: new ValueRule('n', Number.NaN) });

		expect(indexed).toEqual(scanned);
		expect(indexed).toEqual([]);
	});

	it.each([['!=', 600], ['<', 0], ['<=', 0], ['==', 0], ['>', 0], ['>=', 0]] as const)('compares every number with NaN by %s as the scan does', (op, count) => {
		const [indexed, scanned] = bothOf(rowsOf(600), { n: new NumericComparisonRule('n', { op, value: Number.NaN }) });

		expect(indexed).toEqual(scanned);
		expect(indexed).toHaveLength(count);
	});

	it('passes the items holding the very array a value rule names, and no other', () => {
		const shared = ['a'];
		const rows = rowsOf(600).map((row) => (row.id % 5 === 0 ? { ...row, n: shared } : row));
		const [indexed, scanned] = bothOf(rows, { n: new ValueRule('n', shared) });

		expect(indexed).toEqual(scanned);
		expect(indexed).toHaveLength(120);
	});

	it('moves a changed item out of a range it left, and into one it joined', () => {
		const rows = rowsOf(600);
		const [indexed, scanned] = bothOf(rows, { n: new RangeRule('n', { max: 20, min: 10 }) }, (engine) => {
			const moved = rows.map((row) => (row.id < 30 ? { ...row, n: Number(row.n) < 50 ? 80 : 15 } : row));

			engine.applySourceChanges({ upsert: moved.slice(0, 30) });
			engine.addRule('n', new RangeRule('n', { max: 20, min: 10 }));

			return moved;
		});

		expect(indexed).toEqual(scanned);
	});
});
