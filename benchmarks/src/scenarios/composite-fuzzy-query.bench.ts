/**
 * `composite-fuzzy-*` — time a saved search: fuzzy queries nested in a composite beside value and predicate rules,
 * the shape a listings board hands the engine when a user activates a saved search. The `textIndex` axis drives it:
 *
 *   - **`textIndex:auto`** — the composite is answered from its children's bitmaps, so each nested fuzzy rule gets
 *     its candidates from the text index, and Fuse confirms only those among the rows its siblings kept.
 *   - **`textIndex:off`** — each fuzzy rule is searched by Fuse over every row its siblings left undecided.
 *
 * Two cells per tier: the composite registered with `addRule` (flat-map mode, beside nothing else) and the same tree
 * set as the expression.
 *
 * @remarks
 * The tree is
 * `or(and(color = rosé, points ≥ 92), and(not(color = rosé), or(fuzzy 'cabernay', fuzzy 'pino noir'), price < 80))`:
 * a narrow branch of the saved search's own picks, and a broad branch holding the queries. Both fuzzy rules search two
 * keys (name, varietal) at t = 0.35, matched anywhere, as `fuzzy-search-multikey` does. Every run builds a new tree,
 * as the board does for each activation, so no rule's prepared answers are reused; the text postings belong to the
 * bitmap index and stay cached, so this times the candidate queries, the confirms and the composition, not an index
 * build.
 *
 * @packageDocumentation
 */
import type { Wine } from '@filter-enginez/mock-data/wine';

import {
	type AccelerationOptions,
	and,
	type CompositeRule,
	createFilterEngine,
	type FilterEngine,
	FuzzySearchRule,
	not,
	or,
	PredicateRule,
	ValueRule,
} from '@filter-enginez/core';

import type { CorpusTier } from '../corpus.js';
import type { Scenario, ScenarioCell } from '../scenario.js';

import { consume } from '../sink.js';

/**
 * One board query: two keys, t = 0.35, matched anywhere.
 *
 * @param query - The query
 * @returns The rule
 */
function boardQuery(query: string): FuzzySearchRule {
	return new FuzzySearchRule(undefined, {
		ignoreLocation: true,
		keys: ['name', 'varietal'],
		minMatchCharLength: 2,
		query,
		threshold: 0.35,
	});
}

/**
 * A fresh saved-search tree.
 *
 * @returns The composite
 */
function savedSearch(): CompositeRule {
	const rose = (): ValueRule => new ValueRule('color', 'rosé');

	return or(
		and(rose(), new PredicateRule<Wine>(undefined, (wine) => wine.points >= 92)),
		and(
			not(rose()),
			or(boardQuery('cabernay'), boardQuery('pino noir')),
			new PredicateRule<Wine>(undefined, (wine) => wine.priceUsd < 80),
		),
	);
}

/**
 * Build a composite scenario that asks the tree one way.
 *
 * @param id - The scenario id
 * @param title - Its title
 * @param description - Its description
 * @param ask - Hands the engine a fresh tree
 * @returns The scenario
 */
function makeCompositeScenario(
	id: string,
	title: string,
	description: string,
	ask: (engine: FilterEngine<Wine>, tree: CompositeRule) => void,
): Scenario {
	return {
		applicableAxes: ['textIndex'],
		description,
		id,
		setup(tier: CorpusTier, acceleration: AccelerationOptions): ScenarioCell {
			const engine = createFilterEngine<Wine>({ acceleration, devtools: { enabled: false }, sourceData: tier.data });

			const run = (): void => {
				ask(engine, savedSearch());
				consume(engine.computeResults().length);
			};

			return {
				run,
				async teardown(): Promise<void> {
					await engine.destroy();
				},
			};
		},
		title,
	};
}

/** The saved search registered with `addRule`, as a board's flat rules hold it. */
export const compositeFuzzyRuleScenario: Scenario = makeCompositeScenario(
	'composite-fuzzy-rule',
	'Saved search (composite rule, two fuzzy children)',
	'Fuzzy queries nested in or/and/not beside value and predicate rules, registered with addRule — text-index candidates per child vs Fuse.',
	(engine, tree) => {
		engine.addRule('saved', tree);
	},
);

/** The same saved search set as the expression. */
export const compositeFuzzyExpressionScenario: Scenario = makeCompositeScenario(
	'composite-fuzzy-expression',
	'Saved search (expression, two fuzzy children)',
	'The same tree set with setExpression — answered from bitmaps like the registered composite.',
	(engine, tree) => {
		engine.setExpression(tree);
	},
);
