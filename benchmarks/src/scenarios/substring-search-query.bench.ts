/**
 * `substring-search-query` and `short-search-query` — time a substring text match, where the `textIndex`
 * axis answers from the postings of the query's character grams (`textIndex:on`) or scans every item
 * (`textIndex:auto` and `textIndex:off`): a `'tokenized'` query read by its trigrams, each survivor
 * confirmed, and a two-character `'substring'` query, whose posting is the answer itself.
 *
 * @remarks
 * The query targets the wine tasting-notes text through the shared stable extractor, so the trigram
 * and two-character postings are built once and reused. `'cherr'` is a prefix of common descriptors, so the
 * confirm has real work to do while the trigrams still narrow the corpus. `'ch'`, what is typed on the way
 * to it, is in most of the notes.
 *
 * @packageDocumentation
 */
import type { Wine } from '@filter-enginez/mock-data/wine';

import { type AccelerationOptions, createFilterEngine, TextSearchRule, type TextSearchRuleConfig } from '@filter-enginez/core';

import type { CorpusTier } from '../corpus.js';
import type { Scenario, ScenarioCell } from '../scenario.js';

import { consume } from '../sink.js';
import { tastingNotesText } from './wineText.js';

/**
 * A scenario timing one changed text search over postings already built.
 *
 * @param about - The scenario's id, title and description
 * @param about.id - Its id
 * @param about.description - What it measures
 * @param about.title - Its title
 * @param config - The search
 * @returns The scenario
 */
function searchScenario(
	{ description, id, title }: { id: string; description: string; title: string },
	config: TextSearchRuleConfig,
): Scenario {
	return {
		applicableAxes: ['textIndex'],
		description,
		id,
		setup(tier: CorpusTier, acceleration: AccelerationOptions): ScenarioCell {
			const engine = createFilterEngine<Wine>({ acceleration, sourceData: tier.data });

			engine.addRule('notes', new TextSearchRule((item) => tastingNotesText(item as Wine), config));

			return {
				run(): void {
					// Drop just the rule's bitmap so each iteration rebuilds it, as a changed search does.
					engine.bitmapIndex.invalidateRule('notes');
					consume(engine.computeResults().length);
				},
				async teardown(): Promise<void> {
					await engine.destroy();
				},
			};
		},
		title,
	};
}

export const substringSearchQueryScenario = searchScenario(
	{
		description: 'Substring (tokenized) text match — trigram narrowing plus confirm vs per-item predicate scan.',
		id: 'substring-search-query',
		title: 'Text search (tokenized)',
	},
	{ mode: 'tokenized', query: 'cherr' },
);

export const shortSearchQueryScenario = searchScenario(
	{
		description: 'A two-character substring search — its posting, which is the answer, vs per-item predicate scan.',
		id: 'short-search-query',
		title: 'Text search (two characters)',
	},
	{ mode: 'substring', query: 'ch' },
);
