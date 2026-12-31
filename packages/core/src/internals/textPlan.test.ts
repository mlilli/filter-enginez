/**
 * Unit tests for `compileTextPlan` — the dispatch from rule shape to `authoritative` / `candidate` /
 * `bypass`. The end-to-end correctness (that each plan produces the exact rule result through the
 * bitmap index) is covered in `BitmapIndex.text.test.ts`; this file pins the branch decisions.
 */

// cspell:ignore ISPARTA ısparta İstanbul ıspa ΚΑΛΟΣ ΑΣΑ İSTANBUL merlo
import { describe, expect, it } from 'vitest';

import { FuzzySearchRule } from '../rules/FuzzySearchRule.js';
import { TextSearchRule } from '../rules/TextSearchRule.js';
import { ValueRule } from '../rules/ValueRule.js';
import { computeFuzzyGramBound } from './fuzzyGramBound.js';
import { compileTextPlan } from './textPlan.js';

describe('compileTextPlan — TextSearchRule', () => {
	it('plans allWords (case-insensitive) authoritatively with lowercased query words', () => {
		const plan = compileTextPlan(new TextSearchRule('desc', { mode: 'allWords', query: 'Oak Leather' }));

		expect(plan.strategy).toBe('authoritative');
		if (plan.strategy === 'authoritative') {
			expect(plan.queryWords).toEqual(['oak', 'leather']);
		}
	});

	it('carries the rule\'s fold, and query words folded by it', () => {
		const plan = compileTextPlan(new TextSearchRule('desc', { diacritics: 'ignore', locale: 'tr', mode: 'allWords', query: 'Café ISPARTA' }));

		expect(plan).toEqual({
			fold: { caseSensitive: false, diacritics: 'ignore', locale: 'tr' },
			queryWords: ['cafe', 'ısparta'],
			strategy: 'authoritative',
		});
	});

	it('bypasses case-sensitive allWords (the lowercase index cannot serve it)', () => {
		const plan = compileTextPlan(
			new TextSearchRule('desc', { caseSensitive: true, mode: 'allWords', query: 'Oak' }),
		);

		expect(plan.strategy).toBe('bypass');
	});

	it('bypasses an empty allWords query', () => {
		expect(compileTextPlan(new TextSearchRule('desc', { mode: 'allWords', query: '' })).strategy).toBe('bypass');
	});

	it('bypasses an allWords query with no word characters', () => {
		expect(compileTextPlan(new TextSearchRule('desc', { mode: 'allWords', query: '!!! ,.' })).strategy).toBe(
			'bypass',
		);
	});

	it('plans a confirm for every other mode: the distinct grams of the folded query, with its fold', () => {
		for (const mode of ['endsWith', 'exact', 'startsWith', 'substring'] as const) {
			expect(compileTextPlan(new TextSearchRule('desc', { mode, query: 'Oak oak' }))).toEqual({
				fold: { caseSensitive: false, diacritics: 'match', locale: undefined },
				grams: ['oak', 'ak ', 'k o', ' oa'],
				isExact: false,
				mode,
				needle: 'oak oak',
				strategy: 'confirm',
			});
		}
		expect(compileTextPlan(new TextSearchRule('desc', { diacritics: 'ignore', mode: 'substring', query: 'Café' }))).toEqual({
			fold: { caseSensitive: false, diacritics: 'ignore', locale: undefined },
			grams: ['caf', 'afe'],
			isExact: false,
			mode: 'substring',
			needle: 'cafe',
			strategy: 'confirm',
		});
	});

	it('plans a tokenized confirm from each token, a token of fewer than three characters adding none beside a longer one', () => {
		expect(compileTextPlan(new TextSearchRule('desc', { caseSensitive: true, mode: 'tokenized', query: ' Oak  of  plum ' })))
			.toEqual({
				fold: { caseSensitive: true, diacritics: 'match', locale: undefined },
				grams: ['Oak', 'plu', 'lum'],
				isExact: false,
				mode: 'tokenized',
				needle: ' Oak  of  plum ',
				strategy: 'confirm',
			});
	});

	it.each([
		['substring', 'O', ['o'], true],
		['substring', 'Oa', ['oa'], true],
		['substring', 'Oak', ['oak'], true],
		['substring', 'k ', ['k '], true],
		['tokenized', 'of an  K', ['of', 'an', 'k'], true],
		['tokenized', 'oak plu', ['oak', 'plu'], true],
		['tokenized', 'oak of', ['oak'], false],
		['tokenized', 'oaken', ['oak', 'ake', 'ken'], false],
		['exact', 'oa', ['oa'], false],
		['startsWith', 'o', ['o'], false],
		['endsWith', 'oak', ['oak'], false],
	] as const)('plans %s %j from the grams %j, exact: %s', (mode, query, grams, isExact) => {
		// Exact only when each piece of the query is a gram, in a mode that matches anywhere in the text.
		expect(compileTextPlan(new TextSearchRule('desc', { mode, query }))).toMatchObject({ grams, isExact, strategy: 'confirm' });
	});

	it('bypasses a query with nothing to look for: empty, or tokens of spaces alone', () => {
		expect(compileTextPlan(new TextSearchRule('desc', { mode: 'exact', query: '' })).strategy).toBe('bypass');
		expect(compileTextPlan(new TextSearchRule('desc', { mode: 'tokenized', query: '  ' })).strategy).toBe('bypass');
	});
});

describe('compileTextPlan — FuzzySearchRule', () => {
	it('plans a single-field candidate at a strict threshold, carrying the bound of the lowercased query', () => {
		const plan = compileTextPlan(new FuzzySearchRule('desc', { query: 'Blackberry', threshold: 0.2 }));

		expect(plan).toEqual({ bound: computeFuzzyGramBound('blackberry', 0.2), keyPaths: undefined, strategy: 'candidate' });
	});

	it('plans a bigram candidate at t = 0.35, where no trigram bound is positive', () => {
		const plan = compileTextPlan(new FuzzySearchRule('desc', { query: 'cabernet', threshold: 0.35 }));

		expect(plan.strategy === 'candidate' && plan.bound.countGramLength).toBe(2);
	});

	it('bypasses fuzzy where no condition proves anything', () => {
		expect(compileTextPlan(new FuzzySearchRule('desc', { query: 'merlo' })).strategy).toBe('bypass');
	});

	it('bypasses an empty or blank fuzzy query (the rule matches everything)', () => {
		expect(compileTextPlan(new FuzzySearchRule('desc', { query: '', threshold: 0.2 })).strategy).toBe('bypass');
		expect(compileTextPlan(new FuzzySearchRule('desc', { query: ' \n ', threshold: 0.2 })).strategy).toBe('bypass');
	});

	it('plans multi-key fuzzy over each distinct key path, in order', () => {
		const plan = compileTextPlan(
			new FuzzySearchRule('desc', { keys: ['title', 'meta.name', 'title'], query: 'blackberry', threshold: 0.35 }),
		);

		expect(plan.strategy === 'candidate' && plan.keyPaths).toEqual(['title', 'meta.name']);
	});

	it('bypasses multi-key fuzzy with a key that is not a string path', () => {
		const keys = [{ name: 'title', weight: 1 }] as unknown as readonly string[];

		expect(compileTextPlan(new FuzzySearchRule(undefined, { keys, query: 'blackberry', threshold: 0.2 })).strategy).toBe('bypass');
	});

	it.each(['ΚΑΛΟΣ', 'ΑΣΑ', 'İSTANBUL'])('bypasses a case-sensitive query whose lowercase is not character by character: %j', (query) => {
		const rule = new FuzzySearchRule('desc', { isCaseSensitive: true, query, threshold: 0.1 });

		expect(compileTextPlan(rule).strategy).toBe('bypass');
		expect(compileTextPlan(new FuzzySearchRule('desc', { query, threshold: 0.1 })).strategy).toBe('candidate');
	});

	it.each([
		['ignoreDiacritics', { ignoreDiacritics: true }],
		['useExtendedSearch', { useExtendedSearch: true }],
		['useTokenSearch', { useTokenSearch: true }],
	] as const)('bypasses fuzzy with %s, which changes what the query means', (_name, options) => {
		expect(compileTextPlan(new FuzzySearchRule('desc', { ...options, query: 'blackberry', threshold: 0.2 })).strategy).toBe('bypass');
	});

	it('keeps the candidate plan for the options that leave the bound sound', () => {
		const options = { findAllMatches: true, ignoreDiacritics: false, ignoreLocation: true, isCaseSensitive: true, minMatchCharLength: 2 };

		expect(compileTextPlan(new FuzzySearchRule('desc', { ...options, query: 'blackberry', threshold: 0.2 })).strategy).toBe('candidate');
	});

	it('bypasses a pattern shorter than a bigram', () => {
		expect(compileTextPlan(new FuzzySearchRule('desc', { query: 'a', threshold: 0.1 })).strategy).toBe('bypass');
	});
});

describe('compileTextPlan — other rules', () => {
	it('bypasses non-text rules', () => {
		expect(compileTextPlan(new ValueRule('color', 'red')).strategy).toBe('bypass');
	});
});
