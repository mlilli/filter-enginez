/**
 * @remarks
 * An index is built from the source data alone, so clearing the rules keeps it: the next rule over the
 * same field reads it as it is, instead of paying for a build again. A rebuild shows in no answer, only in
 * time, so each rule reads its field through a function that counts, and a kept index reads nothing.
 */

import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { FilterRule } from './rules/FilterRule.js';
import type { FieldExtractor } from './types.js';

import { FilterEngine } from './FilterEngine.js';
import { initializeBitmapAcceleration } from './internals/roaringInit.js';
import { GeoProximityRule } from './rules/GeoProximityRule.js';
import { InSetRule } from './rules/InSetRule.js';
import { RangeRule } from './rules/RangeRule.js';
import { TextSearchRule } from './rules/TextSearchRule.js';

interface Row {
	readonly id: number;
	readonly at: { readonly lat: number; readonly lng: number };
	readonly n: number;
	readonly text: string;
}

const ROWS: readonly Row[] = Array.from({ length: 600 }, (_, id) => ({
	at: { lat: id % 60, lng: id % 90 },
	id,
	n: id % 50,
	text: ['oak smoke', 'cherry', 'plum oak'][id % 3] as string,
}));

/** Every kind of index: the field it reads, and a rule answered from it. */
const KINDS: readonly (readonly [string, keyof Row, (field: FieldExtractor) => FilterRule])[] = [
	['word postings', 'text', (field) => new TextSearchRule(field, { mode: 'allWords', query: 'oak' })],
	['one-character postings', 'text', (field) => new TextSearchRule(field, { mode: 'substring', query: 'k' })],
	['two-character postings', 'text', (field) => new TextSearchRule(field, { mode: 'substring', query: 'ak' })],
	['trigram postings', 'text', (field) => new TextSearchRule(field, { mode: 'substring', query: 'plum' })],
	['value postings', 'n', (field) => new InSetRule(field, [3, 7])],
	['ordered values', 'n', (field) => new RangeRule(field, { max: 20, min: 10 })],
	['R-tree', 'at', (field) => new GeoProximityRule(field, { center: { lat: 10, lng: 10 }, radiusKm: 500 })],
];

/** Every call that clears the rules. */
const CLEARS: readonly (readonly [string, (engine: FilterEngine<Row>) => void])[] = [
	['clearRules()', (engine) => {
		engine.clearRules();
	}],
	['reset()', (engine) => {
		engine.reset();
	}],
	['loadConfig()', (engine) => {
		engine.loadConfig(new FilterEngine<Row>({ sourceData: [] }).exportConfig());
	}],
];

/**
 * An engine over the rows, every index on, and a rule that counts its reads of the field.
 *
 * @param key - The field
 * @param ruleOf - Makes the rule
 * @returns The engine, the rule's maker and the counting reader
 */
function countingEngine(key: keyof Row, ruleOf: (field: FieldExtractor) => FilterRule) {
	const read = vi.fn((item: unknown) => (item as Row)[key]);
	const engine = new FilterEngine<Row>({
		acceleration: { bitmap: 'on', fieldIndex: 'on', textIndex: 'on' },
		devtools: { enabled: false },
		itemKey: (row) => row.id,
		sourceData: ROWS,
	});

	return { engine, read, rule: () => ruleOf(read) };
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

describe.each(CLEARS)('%s keeps the indexes', (_, clear) => {
	it.each(KINDS)('reads the %s it already has', (_kind, key, ruleOf) => {
		const { engine, read, rule } = countingEngine(key, ruleOf);

		engine.addRule('rule', rule());
		const before = [...engine.getResultIndices()];

		expect(before.length).toBeGreaterThan(0);
		expect(before.length).toBeLessThan(ROWS.length);
		expect(read.mock.calls.length).toBeGreaterThanOrEqual(ROWS.length);

		clear(engine);
		expect(engine.getResultCount()).toBe(ROWS.length);
		read.mockClear();
		engine.addRule('rule', rule());

		expect([...engine.getResultIndices()]).toEqual(before);
		expect(read).not.toHaveBeenCalled();
	});
});

describe('an index kept through a clear follows the source data', () => {
	it('catches up with a change made while no rule read it', () => {
		const { engine, read, rule } = countingEngine('text', (field) => new TextSearchRule(field, { mode: 'substring', query: 'ak' }));

		engine.addRule('rule', rule());
		const before = engine.getResultCount();

		engine.clearRules();
		read.mockClear();
		engine.applySourceChanges({ remove: [0], upsert: [{ ...(ROWS[1] as Row), text: 'teak' }, { ...(ROWS[4] as Row), text: 'lake' }] });
		engine.addRule('rule', rule());

		expect(engine.getResultCount()).toBe(before - 1 + 2);
		expect(read.mock.calls.length).toBeGreaterThan(0);
		expect(read.mock.calls.length).toBeLessThan(ROWS.length / 10);
	});

	it('is built again once new source data replaces what it was built from', () => {
		const { engine, read, rule } = countingEngine('text', (field) => new TextSearchRule(field, { mode: 'substring', query: 'ak' }));

		engine.addRule('rule', rule());
		engine.getResultCount();
		engine.clearRules();
		read.mockClear();
		engine.setSourceData(ROWS.slice(0, 300));
		engine.addRule('rule', rule());

		expect(engine.getResultCount()).toBe(200);
		expect(read.mock.calls.length).toBeGreaterThanOrEqual(300);
	});
});
