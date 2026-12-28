/**
 * `value-rule-query` and `range-rule-query` — time a changed value rule (a set of countries) and a
 * changed range rule (a price band), where the `fieldIndex` axis reads the rule's bitmap from the
 * field's value postings or its values in order (`fieldIndex:auto`), or scans every item
 * (`fieldIndex:off`).
 *
 * @remarks
 * Each iteration drops the rule's bitmap, as a changed selection does, so the cell times what a person
 * waits for after changing a filter; the indexes themselves are built once and reused.
 *
 * @packageDocumentation
 */
import type { Wine } from '@filter-enginez/mock-data/wine';

import { type AccelerationOptions, createFilterEngine, type FilterRule, inSet, range } from '@filter-enginez/core';

import type { CorpusTier } from '../corpus.js';
import type { Scenario, ScenarioCell } from '../scenario.js';

import { consume } from '../sink.js';

/**
 * A cell timing one rule's bitmap rebuilt.
 *
 * @param tier - The corpus tier
 * @param acceleration - The cell's settings
 * @param rule - The rule
 * @returns The cell
 */
function rebuiltRule(tier: CorpusTier, acceleration: AccelerationOptions, rule: FilterRule): ScenarioCell {
	const engine = createFilterEngine<Wine>({ acceleration, sourceData: tier.data });

	engine.addRule('rule', rule);

	return {
		run(): void {
			engine.bitmapIndex.invalidateRule('rule');
			consume(engine.computeResults().length);
		},
		async teardown(): Promise<void> {
			await engine.destroy();
		},
	};
}

export const valueRuleQueryScenario: Scenario = {
	applicableAxes: ['fieldIndex'],
	description: 'A set of values (InSetRule) — value postings vs per-item predicate scan.',
	id: 'value-rule-query',
	setup: (tier, acceleration) => rebuiltRule(tier, acceleration, inSet('origin.country', ['France', 'Italy', 'Chile'])),
	title: 'Value rule (in set)',
};

export const rangeRuleQueryScenario: Scenario = {
	applicableAxes: ['fieldIndex'],
	description: 'A numeric band (RangeRule) — values in order vs per-item predicate scan.',
	id: 'range-rule-query',
	setup: (tier, acceleration) => rebuiltRule(tier, acceleration, range('priceUsd', { max: 40, min: 25 })),
	title: 'Range rule',
};
