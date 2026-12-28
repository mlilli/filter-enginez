/**
 * `compileTextPlan` — decide how (or whether) the inverted text index can serve a text rule.
 *
 * @remarks
 * Returns one of four DISTINCT plan shapes so a `candidate` or `confirm` (a superset that still
 * needs the exact confirm) can never be mistaken at the call site for an `authoritative` result
 * (already exact). The dispatch is purely a function of rule shape + config:
 *
 *   - **`TextSearchRule`, `'allWords'` mode, case-insensitive, non-empty query** → `authoritative`.
 *     The AND of the query words' postings is bit-for-bit the passing set — no confirm needed.
 *   - **`TextSearchRule`, any other mode, a query holding a trigram** → `confirm`. An item whose
 *     folded text holds the query (or, for `'tokenized'`, each token) holds every one of its
 *     trigrams, so the AND of their postings is a superset (used only with `textIndex: 'on'`); the caller confirms each survivor with
 *     the rule's `action`, so the cost follows the matches rather than the size of the data.
 *   - **`FuzzySearchRule`, single-field, with a usable trigram bound** → `candidate`. The index
 *     narrows to items sharing ≥ `minSharedTrigrams` distinct trigrams (a provable superset of the
 *     Fuse matches — see `fuzzyTrigramBound`); the caller confirms each with the exact Fuse pass.
 *   - **everything else** → `bypass`. A query of fewer than three characters (every token shorter
 *     than three, for `'tokenized'`), case-sensitive `'allWords'` (the lowercase index
 *     can't serve it), empty-query no-ops, multi-key fuzzy (searches the whole item, not one
 *     field), default-threshold (0.4) fuzzy where the edit budget dissolves the bound, and fuzzy
 *     with an option that changes what the query means, so the whole-pattern bound no longer
 *     describes a match: `ignoreDiacritics` (`café` matches `cafe`, which shares none of its
 *     accented trigrams), `useExtendedSearch` (operators, negation, OR) and `useTokenSearch`
 *     (each word matched on its own, anywhere).
 *
 * The other Fuse options keep the bound sound: `ignoreLocation`, `location` and `distance` only
 * add a non-negative location term to the score, `minMatchCharLength` only rejects matches,
 * `isCaseSensitive` matches a subset of what the lowercased comparison matches, and the norm and
 * `findAllMatches` options never change which items match.
 *
 * `authoritative` query words and `confirm` trigrams leave here folded by the rule's own fold
 * (`lib/textFold`: lowercase, or by `locale`'s case rules, with accents stripped under
 * `diacritics: 'ignore'`), and the plan carries that fold so `BitmapIndex` answers from an index
 * built with it. `candidate` pattern
 * trigrams are lowercased, matching the default-fold index and Fuse's case-insensitive default.
 *
 * @packageDocumentation
 */

import { foldText, type TextFold } from '../lib/textFold.js';
import { distinctTrigrams, extractWords } from '../lib/textTokens.js';
import { type FilterRule, prepareRuleForCollection } from '../rules/FilterRule.js';
import { FUSE_DEFAULT_THRESHOLD } from '../rules/fuseOptions.js';
import { FuzzySearchRule } from '../rules/FuzzySearchRule.js';
import { textFoldOf, type TextSearchMode, TextSearchRule } from '../rules/TextSearchRule.js';
import { computeFuzzyTrigramBound } from './fuzzyTrigramBound.js';

/** The index can't help — evaluate the rule by the per-item predicate scan. */
export interface TextBypassPlan {
	readonly strategy: 'bypass';
}

/**
 * `allWords` — the AND of these words' postings IS the exact passing set; no confirm needed. The
 * words are folded by `fold`, and only an index built with the same fold may serve them.
 */
export interface TextAuthoritativePlan {
	readonly fold: TextFold;
	readonly queryWords: readonly string[];
	readonly strategy: 'authoritative';
}

/**
 * Fuzzy trigram pre-filter — items sharing ≥ `minSharedTrigrams` of the pattern's distinct trigrams
 * are a superset of the Fuse matches; the survivors still need the exact Fuse confirm.
 */
export interface TextCandidatePlan {
	readonly minSharedTrigrams: number;
	readonly patternTrigrams: readonly string[];
	readonly strategy: 'candidate';
}

/**
 * A substring-family search (`'tokenized'`, `'substring'`, `'exact'`, `'startsWith'`, `'endsWith'`): an
 * item whose folded text holds the query holds every trigram of it, so the AND of these trigrams'
 * postings is a superset of the matches, which the caller confirms with the rule's own `action`. The
 * trigrams are folded by `fold`, and only an index built with the same fold may serve them.
 */
export interface TextConfirmPlan {
	readonly fold: TextFold;
	/** The rule's mode, which the confirm matches in. */
	readonly mode: Exclude<TextSearchMode, 'allWords'>;
	/** The query, folded by `fold`. */
	readonly needle: string;
	readonly strategy: 'confirm';
	readonly trigrams: readonly string[];
}

/** The compiled plan for serving (or bypassing) a text rule via the inverted index. */
export type TextPlan = TextAuthoritativePlan | TextBypassPlan | TextCandidatePlan | TextConfirmPlan;

/** Shared singleton — the bypass plan carries no data, so one frozen instance is reused. */
const BYPASS_PLAN: TextBypassPlan = { strategy: 'bypass' };

/**
 * Compile the inverted-index plan for a rule. Non-text rules (and text rules the index can't serve
 * soundly) return `bypass`.
 *
 * @param rule - The rule whose bitmap the `BitmapIndex` is about to build
 * @returns The plan the caller applies: `authoritative` (use as-is), `candidate` (confirm), or
 *   `bypass` (fall back to the per-item predicate scan)
 */
export function compileTextPlan(rule: FilterRule): TextPlan {
	if (rule instanceof TextSearchRule) {
		return planTextSearch(rule);
	}
	if (rule instanceof FuzzySearchRule) {
		return planFuzzySearch(rule);
	}

	return BYPASS_PLAN;
}

/**
 * Plan a `TextSearchRule`: case-insensitive `'allWords'` with a word-bearing query is served from word
 * postings, and every other mode from trigram postings once its query holds a trigram.
 */
function planTextSearch(rule: TextSearchRule): TextPlan {
	const { caseSensitive: isCaseSensitive, mode, query } = rule.config;

	if (query.length === 0) {
		return BYPASS_PLAN;
	}
	const fold = textFoldOf(rule.config);

	if (mode !== 'allWords') {
		return planConfirm(foldText(query, fold), mode, fold);
	}
	if (isCaseSensitive === true) {
		return BYPASS_PLAN;
	}
	const queryWords = extractWords(foldText(query, fold));

	// A query with no word characters (e.g. punctuation only) is a rule no-op — let the predicate
	// scan handle it rather than intersecting zero postings.
	if (queryWords.length === 0) {
		return BYPASS_PLAN;
	}

	return { fold, queryWords, strategy: 'authoritative' };
}

/**
 * Plan a substring-family search: the distinct trigrams of the folded query, or of each of its
 * whitespace-separated tokens for `'tokenized'` (a token shorter than three characters adds none and is
 * left to the confirm). A query with no trigram at all is a scan.
 *
 * @param needle - The query, folded by the rule's fold
 * @param mode - The rule's mode
 * @param fold - The rule's fold
 * @returns The confirm plan, or the bypass plan
 */
function planConfirm(needle: string, mode: Exclude<TextSearchMode, 'allWords'>, fold: TextFold): TextPlan {
	const pieces = mode === 'tokenized' ? needle.split(/\s+/u) : [needle];
	const trigrams = new Set(pieces.flatMap((piece) => [...distinctTrigrams(piece)]));

	return trigrams.size === 0 ? BYPASS_PLAN : { fold, mode, needle, strategy: 'confirm', trigrams: [...trigrams] };
}

/**
 * Plan a `FuzzySearchRule`: single-field, non-empty, read as one Bitap pattern, with a bound that
 * actually prunes.
 */
function planFuzzySearch(rule: FuzzySearchRule): TextPlan {
	const { config } = rule;
	const { keys, query, threshold } = config;

	// Empty query matches everything (the rule short-circuits to `true`); multi-key mode searches
	// the whole item rather than one field — neither is served by a single-field index. The three
	// options that change what the query means void the bound.
	if (query.length === 0 || (keys !== undefined && keys.length > 0)) {
		return BYPASS_PLAN;
	}
	if (config.ignoreDiacritics === true || config.useExtendedSearch === true || config.useTokenSearch === true) {
		return BYPASS_PLAN;
	}
	const normalizedPattern = query.toLowerCase();
	const bound = computeFuzzyTrigramBound(normalizedPattern, threshold ?? FUSE_DEFAULT_THRESHOLD);

	// The bound proves nothing (pattern too short / too long, or the edit budget at this threshold
	// wipes out any guaranteed shared trigram) → the index can't prune this pattern.
	if (bound.shouldBypass) {
		return BYPASS_PLAN;
	}

	return {
		minSharedTrigrams: bound.minSharedTrigrams,
		patternTrigrams: [...distinctTrigrams(normalizedPattern)],
		strategy: 'candidate',
	};
}

/**
 * Confirm a `candidate` plan's survivors with the rule's exact Fuse pass, as one search: the rule is
 * prepared over the survivors, so `action` answers each with a lookup instead of building and
 * searching a one-item Fuse index for every survivor.
 *
 * @remarks
 * Every candidate is an item: the trigram index posts nothing for an `undefined` slot.
 *
 * @param rule - The fuzzy rule the plan was compiled from
 * @param items - The source data the candidate indices point into
 * @param candidates - The candidate indices, ascending
 * @returns The candidate indices whose items match, ascending
 */
export function confirmFuzzyCandidates(
	rule: FilterRule,
	items: readonly unknown[],
	candidates: readonly number[],
): number[] {
	prepareRuleForCollection(
		rule,
		candidates.map((idx) => items[idx]),
	);

	return candidates.filter((idx) => rule.action(items[idx], rule));
}
