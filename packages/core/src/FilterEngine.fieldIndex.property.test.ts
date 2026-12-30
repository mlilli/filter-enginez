/**
 * @remarks
 * The promise the field indexes and the substring gram route make, checked as a property: whatever the
 * data and whatever value, range or text rule is asked, an engine reading bitmaps from the indexes answers
 * exactly what an engine evaluating every item by its predicate answers. The data is drawn to be awkward —
 * numbers and `NaN`, `-0`, strings that coerce, `null`, missing fields, booleans, bigints, `Date`s valid and
 * not, calendar days and near-days, arrays with holes and repeats, one shared object and one shared array —
 * and it changes in place between reads, in small changes (caught up entry by entry) and large ones
 * (rebuilt), so the indexes are checked as they catch up, not only as first built; and the rules are cleared
 * now and then, so an index kept from before is checked too. The rules include configs
 * changed after construction, which the routes must decline. The sequences come from a seeded generator, so
 * a failure names its seed and step and replays exactly.
 */

// cspell:ignore erri Ünder
import { beforeAll, describe, expect, it } from 'vitest';

import type { FieldExtractor } from './types.js';

import { FilterEngine } from './FilterEngine.js';
import { initializeBitmapAcceleration } from './internals/roaringInit.js';
import { BooleanRule } from './rules/BooleanRule.js';
import { type DateRangeConfig, type DateRangePreset, DateRangeRule } from './rules/DateRangeRule.js';
import { type FilterRule } from './rules/FilterRule.js';
import { InSetofSetsRule } from './rules/InSetofSetsRule.js';
import { InSetRule } from './rules/InSetRule.js';
import { type NumericComparisonOp, NumericComparisonRule } from './rules/NumericComparisonRule.js';
import { RangeRule } from './rules/RangeRule.js';
import { type TextSearchMode, TextSearchRule } from './rules/TextSearchRule.js';
import { ValueRule } from './rules/ValueRule.js';

interface Row {
	readonly id: number;
	readonly [field: string]: unknown;
}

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

/** One object and one array every draw shares, so a value that is an object can match by identity. */
const SHARED = { shared: true };
const SHARED_LIST = ['shared'];
const DAYS = ['2026-01-03', '2026-01-31', '2026-02-01', '2026-02-28', '2026-03-15', '2025-12-31', '2027-06-01'];
const NUMBERS = [0, -0, 1, 2, 2.5, 3, 7, -4, 10, 100, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const ODD = [Number.NaN, '5', '2', 'a', '', null, undefined, true, false, 3n, SHARED, SHARED_LIST, '2026-02-30', '2026-1-5'];
const DATES = [
	new Date('2026-01-03T00:00:00Z'),
	new Date('2026-02-01T12:30:00Z'),
	new Date('2026-03-15T23:59:59Z'),
	new Date(Number.NaN),
	'2026-02-01',
	'2026-02-01T08:00',
	'2026-01-31T23:59:59.999Z',
	1_767_225_600_000,
	'not a date',
];
const SCALARS: readonly unknown[] = [...NUMBERS, ...ODD, ...DAYS];
const WORDS = ['café', 'Cafe', 'oak', 'oakwood', 'cherry', 'Cherries', 'smoke', 'sm', 'ok', 'Ünder', 'under', 'o-k'];

/** Every field a rule can read, by how it is read: by name, by a nested path, by paths, by function. */
const FIELDS: readonly FieldExtractor[] = ['a', 'b', 'nested.c', ['missing', 'a'], (item) => (item as Row)['b']];

/**
 * An array drawn from the scalars, sometimes with holes and repeats.
 *
 * @param pick - The generator
 * @returns The array
 */
function arrayOf(pick: Picker): unknown[] {
	const array: unknown[] = pick.some(SCALARS, 3);

	if (pick.chance(0.3) && array.length > 0) {
		array.push(array[0]);
	}
	if (pick.chance(0.3)) {
		// A hole: `some` and `every` pass over it.
		array.length += 1;
		array.push(pick.one(SCALARS));
	}

	return array;
}

/**
 * A field value drawn afresh.
 *
 * @param pick - The generator
 * @returns The value
 */
function valueOf(pick: Picker): unknown {
	const kind = pick.int(10);

	if (kind < 2) {
		return arrayOf(pick);
	}
	if (kind < 3) {
		return pick.one(DATES);
	}

	return pick.one(SCALARS);
}

/**
 * A row with every field drawn afresh; a field is sometimes left out.
 *
 * @param pick - The generator
 * @param id - Its key
 * @returns The row
 */
function rowOf(pick: Picker, id: number): Row {
	const row: { id: number; } & Record<string, unknown> = { id };

	for (const field of ['a', 'b']) {
		if (!pick.chance(0.1)) {
			row[field] = valueOf(pick);
		}
	}
	row['nested'] = pick.chance(0.1) ? null : { c: valueOf(pick) };
	row['text'] = pick.chance(0.1) ? pick.one(SCALARS) : pick.some(WORDS, 3).join(pick.one([' ', '', '-']));

	return row;
}

const OPS: readonly NumericComparisonOp[] = ['!=', '<', '<=', '==', '>', '>='];
const PRESETS: readonly DateRangePreset[] = ['all-time', 'last-30-days', 'last-7-days', 'last-90-days', 'this-month', 'this-year'];
const MODES: readonly TextSearchMode[] = ['allWords', 'endsWith', 'exact', 'startsWith', 'substring', 'tokenized'];
const QUERIES = ['caf', 'cafe', 'Café', 'oak', 'oak smo', 'ok', 'o', 'É', 'o k', 'fé', ' ', 'sm oak', 'erri', 'cherry oak', 'under', 'ÜND', '  ', 'k-o', 'ry'];

/**
 * A day-mode or Date-mode date-range rule.
 *
 * @param pick - The generator
 * @param field - Its field
 * @returns The rule
 */
function dateRangeOf(pick: Picker, field: FieldExtractor): FilterRule {
	if (pick.chance(0.5)) {
		const config: DateRangeConfig = pick.chance(0.3)
			? { mode: 'day', preset: pick.one(PRESETS), today: pick.one(DAYS) }
			: {
				mode: 'day',
				...(pick.chance(0.8) ? { start: pick.one(DAYS) } : {}),
				...(pick.chance(0.8) ? { end: pick.one(DAYS) } : {}),
			};

		return new DateRangeRule(field, config);
	}
	const bound = (): Date | undefined => (pick.chance(0.8) ? pick.one(DATES.filter((date) => date instanceof Date)) : undefined);

	return new DateRangeRule(field, {
		end: bound(),
		mode: 'date',
		start: bound(),
		...(pick.chance(0.6) ? { timeZone: pick.one(['utc', 'local'] as const) } : {}),
	});
}

/**
 * A rule of any kind the routes serve, on any field; sometimes with its config changed after construction.
 *
 * @param pick - The generator
 * @returns The rule
 */
function ruleOf(pick: Picker): FilterRule {
	const field = pick.one(FIELDS);
	const arrayMatch = pick.one(['any', 'all', undefined] as const);

	switch (pick.int(9)) {
		case 0:
			return new InSetRule(field, pick.some(SCALARS, 3), arrayMatch === undefined ? {} : { arrayMatch });
		case 1:
			return new InSetofSetsRule(
				field,
				Array.from({ length: pick.int(3) }, () => pick.some(SCALARS, 3)),
				arrayMatch === undefined ? {} : { arrayMatch },
			);
		case 2:
			return new ValueRule(field, pick.one([...SCALARS, [1, 2]]));
		case 3:
			return new BooleanRule(field, pick.one([true, false, undefined]));
		case 4:
			return new RangeRule(field, { max: pick.one(NUMBERS.concat(Number.NaN)), min: pick.one(NUMBERS.concat(Number.NaN)) });
		case 5:
			return new NumericComparisonRule(field, { op: pick.one(OPS), value: pick.one(NUMBERS.concat(Number.NaN)) });
		case 6:
			return dateRangeOf(pick, field);
		case 7:
			return new TextSearchRule('text', {
				caseSensitive: pick.chance(0.2),
				diacritics: pick.one(['ignore', 'match'] as const),
				mode: pick.one(MODES),
				query: pick.one(QUERIES),
			});
		default:
			return changedAfterConstruction(pick, field);
	}
}

/**
 * A rule whose config was changed after construction to a shape the routes cannot compare, which they
 * must decline (the scan answers it, or throws exactly where it throws).
 *
 * @param pick - The generator
 * @param field - Its field
 * @returns The rule
 */
function changedAfterConstruction(pick: Picker, field: FieldExtractor): FilterRule {
	switch (pick.int(5)) {
		case 0: {
			const rule = new InSetofSetsRule(field, [['a']]);

			rule.config = { set: ['a5', ['5']] as unknown as string[][] };

			return rule;
		}
		case 1:
			return Object.assign(new RangeRule(field, { max: 1, min: 0 }), { config: { max: '7', min: 0 } });
		case 2:
			return Object.assign(new NumericComparisonRule(field, { op: '<', value: 1 }), { config: { op: '<>', value: 1 } });
		case 3:
			// A number compared with a day is `NaN` to the comparison, so this end never excludes a day.
			return Object.assign(new DateRangeRule(field, { mode: 'day' }), { config: { end: 20_260_101, mode: 'day', start: '2026-01-31' } });
		default:
			return Object.assign(new DateRangeRule(field, {}), { config: { end: '2026-02-01', start: 5 } });
	}
}

/**
 * An engine evaluating every item by its predicate, given the array by `setSourceData`.
 *
 * @param rows - The source data
 * @param rules - The rules
 * @returns The engine
 */
function predicateEngine(rows: readonly Row[], rules: ReadonlyMap<string, FilterRule>): FilterEngine<Row> {
	const engine = new FilterEngine<Row>({ acceleration: { bitmap: 'off' }, devtools: { enabled: false } });

	engine.setSourceData(rows);
	for (const [ruleId, rule] of rules) {
		engine.addRule(ruleId, rule);
	}

	return engine;
}

/**
 * What an engine answers, or the error it throws.
 *
 * @param engine - The engine
 * @returns The answer
 */
function answerOf(engine: FilterEngine<Row>): unknown {
	try {
		return [...engine.getResultIndices()];
	} catch (error) {
		return String(error);
	}
}

/**
 * How many items an engine counts, or the error it throws.
 *
 * @param engine - The engine
 * @returns The count
 */
function countOf(engine: FilterEngine<Row>): unknown {
	try {
		return engine.getResultCount();
	} catch (error) {
		return String(error);
	}
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

describe('the field indexes and the substring grams answer exactly as every item evaluated by its predicate', () => {
	for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
		it(`over 150 random steps of awkward data, seed ${seed}`, () => {
			const pick = new Picker(generator(seed));
			let nextId = 0;
			let expected: Row[] = Array.from({ length: 60 + pick.int(140) }, () => rowOf(pick, nextId++));
			const rules = new Map<string, FilterRule>();
			const engine = new FilterEngine<Row>({
				acceleration: { bitmap: 'on', fieldIndex: 'on', textIndex: 'on' },
				devtools: { enabled: false },
				itemKey: (row) => row.id,
				sourceData: expected,
			});

			for (let step = 0; step < 150; step++) {
				const what = pick.int(10);

				if (what < 4) {
					// In place: a few rows (caught up entry by entry), or many (rebuilt), in any mix.
					const isMany = what === 0;
					const updated = pick.some(expected, isMany ? 90 : 3).map((row) => rowOf(pick, row.id));
					const added = Array.from({ length: pick.int(isMany ? 40 : 3) }, () => rowOf(pick, nextId++));
					const removing = new Set(pick.some(expected, isMany ? 30 : 2).map((row) => row.id));

					for (const row of updated) {
						removing.delete(row.id);
					}
					const replaced = new Map(updated.map((row) => [row.id, row]));

					expected = [
						...expected.filter((row) => !removing.has(row.id)).map((row) => replaced.get(row.id) ?? row),
						...added,
					];
					engine.applySourceChanges({ remove: [...removing], upsert: [...updated, ...added] });
				} else if (what < 9 || rules.size === 0) {
					// Up to three rules at once, each replacing the one before under its id.
					const ruleId = `rule-${pick.int(3)}`;
					const rule = ruleOf(pick);

					rules.set(ruleId, rule);
					engine.addRule(ruleId, rule);
				} else if (pick.chance(0.4)) {
					rules.clear();
					if (pick.chance(0.5)) {
						engine.clearRules();
					} else {
						engine.reset();
					}
				} else {
					const ruleId = pick.one([...rules.keys()]);

					rules.delete(ruleId);
					engine.removeRule(ruleId);
				}

				// The count is asked for first, so it is taken on its own and not from indices already read.
				const count = countOf(engine);
				const answer = answerOf(predicateEngine(expected, rules));

				expect(answerOf(engine), `seed ${seed}, step ${step}`).toEqual(answer);
				expect(count, `seed ${seed}, step ${step}`).toEqual(Array.isArray(answer) ? answer.length : answer);
			}
		});
	}
});
