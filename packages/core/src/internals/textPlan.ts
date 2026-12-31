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
 *   - **`TextSearchRule`, any other mode, a query that is not blank** → `confirm` (used only with
 *     `textIndex: 'on'`). An item whose folded text holds the query (or, for `'tokenized'`, each token)
 *     holds every gram of it, so the AND of the grams' postings is a superset; the caller confirms each
 *     survivor as the rule's `action` does, so the cost follows the matches rather than the size of the
 *     data. A query (or tokens) of three characters or more is read by its trigrams, a shorter one as a
 *     gram of its own. When every piece IS a gram, holding them all is the match in `'substring'` and
 *     `'tokenized'` mode, and the plan says so (`isExact`): there is nothing to confirm.
 *   - **`FuzzySearchRule` whose bound proves something** → `candidate`. The index narrows to the items
 *     that meet the pattern's sound conditions (`fuzzyGramBound`: enough shared trigrams or bigrams, and
 *     one of `e + 1` disjoint pieces), a provable superset of the Fuse matches; the caller confirms each
 *     with the exact Fuse pass. A single-field rule reads its field's index; a multi-key rule reads one
 *     index per key path, holding the text Fuse searches under that key, and keeps the union, because
 *     Fuse keeps an item when any one key matches.
 *   - **everything else** → `bypass`. Case-sensitive `'allWords'` (the lowercase index can't serve it),
 *     empty-query and blank `'tokenized'` no-ops, a blank fuzzy query (Fuse returns every document for
 *     one), fuzzy where the edit budget dissolves every condition
 *     (`fuzzyGramBound`), multi-key fuzzy with a key that is not a string path, and fuzzy with an option
 *     that changes what the query means, so the whole-pattern bound no longer describes a match:
 *     `ignoreDiacritics` (`café` matches `cafe`, which shares none of its accented grams),
 *     `useExtendedSearch` (operators, negation, OR) and `useTokenSearch` (each word matched on its own,
 *     anywhere). So is a case-sensitive fuzzy query holding a character whose lowercase depends on its
 *     neighbors or changes length (`Σ`, `İ`): Fuse compares such a query as written, and its lowercase
 *     need not share grams with the lowercased text where it matches.
 *
 * The other Fuse options keep the bound sound: `ignoreLocation`, `location` and `distance` only
 * add a non-negative location term to the score, `minMatchCharLength` only rejects matches,
 * `isCaseSensitive` matches a subset of what the lowercased comparison matches (for a query that
 * lowercases character by character), and the norm and `findAllMatches` options never change which
 * items match.
 *
 * `authoritative` query words and `confirm` grams leave here folded by the rule's own fold
 * (`lib/textFold`: lowercase, or by `locale`'s case rules, with accents stripped under
 * `diacritics: 'ignore'`), and the plan carries that fold so `BitmapIndex` answers from an index
 * built with it. A `candidate` pattern is lowercased, matching the default-fold index and Fuse's
 * case-insensitive default.
 *
 * @packageDocumentation
 */

import { foldText, type TextFold } from '../lib/textFold.js';
import { distinctTrigrams, extractWords, TRIGRAM_LENGTH } from '../lib/textTokens.js';
import { type FilterRule, prepareRuleForCollection } from '../rules/FilterRule.js';
import { FUSE_DEFAULT_THRESHOLD } from '../rules/fuseOptions.js';
import { FuzzySearchRule } from '../rules/FuzzySearchRule.js';
import { textFoldOf, type TextSearchMode, TextSearchRule } from '../rules/TextSearchRule.js';
import { computeFuzzyGramBound, type FuzzyGramBound } from './fuzzyGramBound.js';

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
 * Fuzzy pre-filter — the items meeting the pattern's sound conditions are a superset of the Fuse matches;
 * the survivors still need the exact Fuse confirm.
 */
export interface TextCandidatePlan {
	/** The pattern's conditions, which apply (`shouldBypass` is `false`). */
	readonly bound: FuzzyGramBound;
	/** The distinct key paths Fuse reads, for a multi-key rule; `undefined` for a single-field rule. */
	readonly keyPaths: undefined | readonly string[];
	readonly strategy: 'candidate';
}

/**
 * A substring-family search (`'tokenized'`, `'substring'`, `'exact'`, `'startsWith'`, `'endsWith'`): an
 * item whose folded text holds the query holds every gram of it, so the AND of these grams' postings is a
 * superset of the matches, which the caller confirms as the rule's own `action` matches — unless `isExact`.
 * The grams are folded by `fold`, and only an index built with the same fold may serve them.
 */
export interface TextConfirmPlan {
	readonly fold: TextFold;
	/** The pieces of the query every match holds, of one to three characters each. */
	readonly grams: readonly string[];
	/** Whether an item holding every gram is a match, so there is nothing to confirm. */
	readonly isExact: boolean;
	/** The rule's mode, which the confirm matches in. */
	readonly mode: Exclude<TextSearchMode, 'allWords'>;
	/** The query, folded by `fold`. */
	readonly needle: string;
	readonly strategy: 'confirm';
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
 * postings, and every other mode from gram postings.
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
 * Plan a substring-family search from the pieces of the folded query: the query itself, or each of its
 * whitespace-separated tokens for `'tokenized'`. Pieces of three characters or more give their trigrams, and
 * a shorter piece beside one is left to the confirm; when every piece is shorter, each is its own gram. A
 * blank `'tokenized'` query has no piece, and is a scan.
 *
 * @param needle - The query, folded by the rule's fold
 * @param mode - The rule's mode
 * @param fold - The rule's fold
 * @returns The confirm plan, or the bypass plan
 */
function planConfirm(needle: string, mode: Exclude<TextSearchMode, 'allWords'>, fold: TextFold): TextPlan {
	const pieces = (mode === 'tokenized' ? needle.split(/\s+/u) : [needle]).filter((piece) => piece.length > 0);
	const long = pieces.filter((piece) => piece.length >= TRIGRAM_LENGTH);
	// A long piece narrows better than a short one beside it, and spares building the shorter grams' postings.
	const grams = new Set(long.length > 0 ? long.flatMap((piece) => [...distinctTrigrams(piece)]) : pieces);
	const isExact = (mode === 'substring' || mode === 'tokenized') && pieces.every((piece) => grams.has(piece));

	return grams.size === 0 ? BYPASS_PLAN : { fold, grams: [...grams], isExact, mode, needle, strategy: 'confirm' };
}

/**
 * Plan a `FuzzySearchRule`: non-empty, read as one Bitap pattern, keys that are string paths, with a bound
 * that proves something.
 */
function planFuzzySearch(rule: FuzzySearchRule): TextPlan {
	const { config } = rule;
	const { keys, query, threshold } = config;

	// An empty query matches everything (the rule short-circuits to `true`), and so does a blank one: Fuse
	// returns every document for a query that is only whitespace. The three options that change what the
	// query means void the bound.
	if (query.trim().length === 0) {
		return BYPASS_PLAN;
	}
	if (config.ignoreDiacritics === true || config.useExtendedSearch === true || config.useTokenSearch === true) {
		return BYPASS_PLAN;
	}
	if (config.isCaseSensitive === true && !lowersCharByChar(query)) {
		return BYPASS_PLAN;
	}
	const isMultiKey = keys !== undefined && keys.length > 0;

	// `keys` arrive unchecked from a serialized config, and Fuse also takes weighted key objects.
	if (isMultiKey && !keys.every((key) => typeof key === 'string')) {
		return BYPASS_PLAN;
	}
	const bound = computeFuzzyGramBound(query.toLowerCase(), threshold ?? FUSE_DEFAULT_THRESHOLD);

	// The bound proves nothing (pattern too short / too long, or the edit budget at this threshold
	// dissolves every condition) → the index can't prune this pattern.
	if (bound.shouldBypass) {
		return BYPASS_PLAN;
	}

	return { bound, keyPaths: isMultiKey ? [...new Set(keys)] : undefined, strategy: 'candidate' };
}

/**
 * Whether lowercasing `text` lowercases each character on its own, into one of the same length — so a
 * case-sensitive match, made on the text as written, keeps its unedited stretches when both sides are
 * lowercased. `Σ` is the exception in context (`ς` at the end of a word, `σ` inside one), and `İ` grows
 * to two code units.
 *
 * @param text - The case-sensitive query
 * @returns `true` when the lowercase is character by character
 */
function lowersCharByChar(text: string): boolean {
	let lowered = '';

	for (const character of text) {
		const lower = character.toLowerCase();

		if (lower.length !== character.length) {
			return false;
		}
		lowered += lower;
	}

	return lowered === text.toLowerCase() && !text.includes('Σ');
}

/**
 * Confirm a `candidate` plan's survivors with the rule's exact Fuse pass, as one search: the rule is
 * prepared over the survivors, so `action` answers each with a lookup instead of building and
 * searching a one-item Fuse index for every survivor.
 *
 * @remarks
 * Every candidate is an item: the text indexes post nothing for an `undefined` slot.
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
