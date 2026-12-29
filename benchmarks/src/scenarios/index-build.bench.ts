/**
 * `range-index-build`, `words-index-build` and `substring-index-build` — time what an index costs before it
 * pays: the filters of a corpus just loaded, its data replaced before each iteration.
 *
 * @remarks
 * The other index scenarios time a changed filter over indexes already built. These time the other end: a
 * field's first two ranges (with `fieldIndex:auto` the first scans and the second builds the values in
 * order), and the first search of long text (which builds the word or character-gram postings when the
 * index engages).
 *
 * @packageDocumentation
 */
import type { Wine } from '@filter-enginez/mock-data/wine';

import { type AccelerationOptions, createFilterEngine, type FilterRule, range, TextSearchRule } from '@filter-enginez/core';

import type { AxisId } from '../axes.js';
import type { CorpusTier } from '../corpus.js';
import type { Scenario, ScenarioCell } from '../scenario.js';

import { consume } from '../sink.js';
import { tastingNotesText } from './wineText.js';

/** Enough samples for a stable mean of cells that take up to seconds each. */
const MAX_ITERATIONS = 8;

/**
 * A scenario timing rules read one after another over data just replaced.
 *
 * @param about - The scenario's id, title, description and axis
 * @param about.id - Its id
 * @param about.axis - The axis swept
 * @param about.description - What it measures
 * @param about.title - Its title
 * @param rules - The rules, each replacing the one before
 * @returns The scenario
 */
function coldScenario(
	{ axis, description, id, title }: { id: string; axis: AxisId; description: string; title: string },
	rules: readonly FilterRule[],
): Scenario {
	return {
		applicableAxes: [axis],
		description,
		id,
		maxIterations: MAX_ITERATIONS,
		setup(tier: CorpusTier, acceleration: AccelerationOptions): ScenarioCell {
			const engine = createFilterEngine<Wine>({ acceleration, sourceData: tier.data });
			// The same wines in an array of their own, so that each iteration loads another one.
			const copy = [...tier.data];
			let isCopy = false;

			return {
				run(): void {
					isCopy = !isCopy;
					engine.setSourceData(isCopy ? copy : tier.data);
					for (const rule of rules) {
						engine.addRule('rule', rule);
						consume(engine.computeResults().length);
					}
				},
				async teardown(): Promise<void> {
					await engine.destroy();
				},
			};
		},
		title,
	};
}

/** The tasting notes, read by one shared function. */
const notes = (item: unknown): string => tastingNotesText(item as Wine);

export const rangeIndexBuildScenario = coldScenario(
	{
		axis: 'fieldIndex',
		description: 'A field\'s first two ranges after a data load — a scan then the index build vs two scans.',
		id: 'range-index-build',
		title: 'First two ranges after a data load',
	},
	[range('priceUsd', { max: 40, min: 25 }), range('priceUsd', { max: 45, min: 25 })],
);

export const wordsIndexBuildScenario = coldScenario(
	{
		axis: 'textIndex',
		description: 'The first whole-word search after a data load — the word-posting build vs a scan.',
		id: 'words-index-build',
		title: 'First whole-word search after a data load',
	},
	[new TextSearchRule(notes, { mode: 'allWords', query: 'cherry' })],
);

export const substringIndexBuildScenario = coldScenario(
	{
		axis: 'textIndex',
		description: 'The first substring search after a data load — the trigram-posting build vs a scan.',
		id: 'substring-index-build',
		title: 'First substring search after a data load',
	},
	[new TextSearchRule(notes, { mode: 'tokenized', query: 'cherr' })],
);

export const shortIndexBuildScenario = coldScenario(
	{
		axis: 'textIndex',
		description: 'The first two-character search after a data load — the build of the postings vs a scan.',
		id: 'short-index-build',
		title: 'First two-character search after a data load',
	},
	[new TextSearchRule(notes, { mode: 'substring', query: 'ch' })],
);
