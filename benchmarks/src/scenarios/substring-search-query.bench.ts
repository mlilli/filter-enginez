/**
 * `substring-search-query` — time a `'tokenized'` text match (each token a substring), where the
 * `textIndex` axis narrows to the items holding every trigram of the query and confirms each with the
 * rule (`textIndex:on`), or scans every item (`textIndex:auto` and `textIndex:off`).
 *
 * @remarks
 * The query targets the wine tasting-notes text through the shared stable extractor, so the trigram
 * postings are built once and reused. `'cherr'` is a prefix of common descriptors, so the confirm has
 * real work to do while the trigrams still narrow the corpus.
 *
 * @packageDocumentation
 */
import type { Wine } from '@filter-enginez/mock-data/wine';

import { type AccelerationOptions, createFilterEngine, TextSearchRule } from '@filter-enginez/core';

import type { CorpusTier } from '../corpus.js';
import type { Scenario, ScenarioCell } from '../scenario.js';

import { consume } from '../sink.js';
import { tastingNotesText } from './wineText.js';

/** Part of a descriptor, matched as a substring. */
const QUERY = 'cherr';

export const substringSearchQueryScenario: Scenario = {
	applicableAxes: ['textIndex'],
	description: 'Substring (tokenized) text match — trigram narrowing plus confirm vs per-item predicate scan.',
	id: 'substring-search-query',
	setup(tier: CorpusTier, acceleration: AccelerationOptions): ScenarioCell {
		const engine = createFilterEngine<Wine>({ acceleration, sourceData: tier.data });

		engine.addRule(
			'notes',
			new TextSearchRule((item) => tastingNotesText(item as Wine), { mode: 'tokenized', query: QUERY }),
		);

		const run = (): void => {
			// Drop just the rule's bitmap so each iteration rebuilds it, as a changed search does.
			engine.bitmapIndex.invalidateRule('notes');
			consume(engine.computeResults().length);
		};

		return {
			run,
			async teardown(): Promise<void> {
				await engine.destroy();
			},
		};
	},
	title: 'Text search (tokenized)',
};
