/**
 * `fuzzyGramBound` — the provably-safe q-gram conditions that let the inverted text index pre-filter
 * `FuzzySearchRule` candidates WITHOUT ever dropping a real Fuse.js match.
 *
 * @remarks
 * Fuse (v7.x, Bitap) matches a text for a pattern of length `m` within its `threshold` `t` only when
 * some substring of the text is within `e = maxFuseErrors(m, t)` edits (insert, delete, substitute) of
 * the pattern. Two necessary conditions follow, and the index keeps only the items that meet both:
 *
 *   - **Count.** Each edit destroys at most `q` of the pattern's q-gram windows, so a match shares at
 *     least `D_q − q·e` of the pattern's `D_q` distinct q-grams with the text, for any gram length `q`.
 *     Trigrams are read when their bound is positive; bigrams when only theirs is (at `t` around 0.35
 *     the trigram bound is never positive, the bigram one is from four characters on). Trigram postings
 *     are rarer, so where both prune the trigram count is the stronger and cheaper one to read.
 *   - **Pieces (pigeonhole).** Split off `e + 1` disjoint substrings of the pattern. One edit touches
 *     at most one of them, so every match holds at least one verbatim. The index picks the pieces whose
 *     postings are smallest ({@link chooseFuzzyPieces}) and keeps the union of those postings. Pieces are
 *     of the gram lengths the count reads: three characters beside the trigram count, two or three beside
 *     the bigram count, so the pieces never build postings of a length the count does not need.
 *
 * Postings can only over-count what an item holds, so both conditions stay sound on them.
 *
 * **`e` is exact.** {@link maxFuseErrors} evaluates Fuse's own IEEE-754 acceptance gate rather than the
 * real-arithmetic proxy `floor(t·m)`, so no floating-point safety margin is needed.
 *
 * **Bypass regimes** (nothing is proved → the index passes every item to the rule):
 *   - `m < 2` — no bigram to read.
 *   - `m > 32` — Fuse chunk-ORs patterns past `MAX_BITS` (32) and matches on ANY 32-char chunk, so a
 *     whole-pattern edit budget is invalid.
 *   - neither condition applies — the count bound is not positive for either gram length, and the
 *     `e + 1` pieces do not fit in the pattern (Fuse's default `threshold` 0.4 often lands here).
 *
 * **Pinned to Fuse v7's scoring internals** (the additive `errors/m + location/distance` score and the
 * `>32`-char chunk-OR). `fuzzyGramBound.pinned.test.ts` fuzzes both conditions, at both gram lengths,
 * against the installed Fuse and fails loudly if a Fuse upgrade ever changes those facts.
 *
 * @packageDocumentation
 */

import { distinctGrams } from '../lib/textTokens.js';

/** Fuse.js Bitap `MAX_BITS` — patterns longer than this are chunk-OR'd, invalidating the bound. */
const FUSE_MAX_PATTERN_LENGTH = 32;

/** The gram lengths the conditions may read, longest first: the order the count tries them in. */
const GRAM_LENGTHS = [3, 2] as const;

/** Why the pre-filter cannot be applied to a given fuzzy pattern (or `'none'` if it can). */
export type FuzzyGramBypassReason = 'no-reduction' | 'none' | 'pattern-too-long' | 'pattern-too-short';

/**
 * The conditions computed for one normalized fuzzy pattern. When `shouldBypass` is `false`, at least one
 * condition applies: the count (`countGramLength > 0`), the pieces (`pieceCount > 0`), or both.
 */
export interface FuzzyGramBound {
	/** Why the pre-filter is skipped, or `'none'` when it applies. */
	readonly bypassReason: FuzzyGramBypassReason;
	/** The gram length the count condition reads, or `0` when the count proves nothing. */
	readonly countGramLength: number;
	/** `e` — the exact maximum error count a Fuse match can have (see {@link maxFuseErrors}). */
	readonly maxAcceptedErrors: number;
	/** `D_q − q·e` for the counted grams: the sound minimum an item must share (meaningful when counted). */
	readonly minSharedGrams: number;
	/** The normalized pattern the pieces are taken from. */
	readonly pattern: string;
	/** The pattern's DISTINCT grams of `countGramLength` characters (empty when nothing is counted). */
	readonly patternGrams: readonly string[];
	/** How many disjoint pieces to take (`e + 1`), or `0` when the pieces condition does not apply. */
	readonly pieceCount: number;
	/** The lengths a piece may have, ascending. */
	readonly pieceLengths: readonly number[];
	/** `true` when no condition applies and the index must pass every item to the exact rule. */
	readonly shouldBypass: boolean;
}

/**
 * The largest integer error count Fuse.js can accept for a pattern of length `patternLength` at
 * `matchThreshold`, computed in the same IEEE-754 arithmetic Fuse uses.
 *
 * @remarks
 * Fuse registers a match only when some alignment scores `errors / patternLength + proximity / distance
 * <= threshold`; the proximity term is non-negative, so acceptance REQUIRES
 * `fl(errors / patternLength) <= fl(threshold)`. Evaluating that exact gate — instead of the
 * real-arithmetic proxy `floor(t·m)` — is provably safe by construction: it matches `floor(t·m)` on
 * every realistic (short-decimal) threshold, and at the pathological `k/m` thresholds where `floor`
 * underflows by one it returns the correctly-larger (safer) count. No FP-boundary margin is required.
 *
 * @param patternLength - Normalized pattern length `m`
 * @param matchThreshold - Fuse `threshold` in `[0, 1]`
 * @returns The maximum error count a Fuse match can have, in `0..patternLength`
 */
export function maxFuseErrors(patternLength: number, matchThreshold: number): number {
	let errors = 0;

	while (errors + 1 <= patternLength && (errors + 1) / patternLength <= matchThreshold) {
		errors++;
	}

	return errors;
}

/**
 * Compute the sound pre-filter conditions for a fuzzy pattern.
 *
 * @param normalizedPattern - The query pattern, normalized identically to how the index normalizes
 *   field text (Fuse folds case internally, so callers pass a lowercased pattern)
 * @param matchThreshold - Fuse's `threshold` for this rule (0 = exact, 1 = match anything)
 * @returns The bound; consult {@link FuzzyGramBound.shouldBypass} before using it
 */
export function computeFuzzyGramBound(normalizedPattern: string, matchThreshold: number): FuzzyGramBound {
	const patternLength = normalizedPattern.length;
	const bypass = (bypassReason: FuzzyGramBypassReason, maxAcceptedErrors = 0): FuzzyGramBound => ({
		bypassReason,
		countGramLength: 0,
		maxAcceptedErrors,
		minSharedGrams: 0,
		pattern: normalizedPattern,
		patternGrams: [],
		pieceCount: 0,
		pieceLengths: [],
		shouldBypass: true,
	});

	if (patternLength < 2) {
		return bypass('pattern-too-short');
	}
	if (patternLength > FUSE_MAX_PATTERN_LENGTH) {
		return bypass('pattern-too-long');
	}
	const maxAcceptedErrors = maxFuseErrors(patternLength, matchThreshold);
	let countGramLength = 0;
	let minSharedGrams = 0;
	let patternGrams: readonly string[] = [];

	for (const length of GRAM_LENGTHS) {
		const grams = [...distinctGrams(normalizedPattern, length)];
		const minimum = grams.length - length * maxAcceptedErrors;

		if (minimum > 0) {
			countGramLength = length;
			minSharedGrams = minimum;
			patternGrams = grams;
			break;
		}
	}
	const shortestPiece = countGramLength === 3 ? 3 : 2;
	const pieceLengths = shortestPiece === 3 ? [3] : [2, 3];
	// With no error allowed the count already asks for every gram, which holds every piece.
	const pieceCount = maxAcceptedErrors > 0 && shortestPiece * (maxAcceptedErrors + 1) <= patternLength
		? maxAcceptedErrors + 1
		: 0;

	if (countGramLength === 0 && pieceCount === 0) {
		return bypass('no-reduction', maxAcceptedErrors);
	}

	return {
		bypassReason: 'none',
		countGramLength,
		maxAcceptedErrors,
		minSharedGrams,
		pattern: normalizedPattern,
		patternGrams,
		pieceCount,
		pieceLengths,
		shouldBypass: false,
	};
}

/**
 * Choose `pieceCount` disjoint substrings of `pattern`, each of one of `pieceLengths` characters, whose
 * postings are together the smallest — the pieces the pigeonhole condition keeps the union of.
 *
 * @remarks
 * A dynamic program over the pattern's positions: `best[i][k]` is the least total posting size of `k`
 * disjoint pieces inside the first `i` characters. Any choice is sound; this one keeps the union small.
 * A piece no item holds costs nothing and adds nothing to the union, which is right: every match holds
 * one of the OTHER pieces then.
 *
 * @param pattern - The normalized pattern
 * @param pieceCount - How many pieces to take, at least one
 * @param pieceLengths - The lengths a piece may have, ascending
 * @param postingSize - How many items hold a piece
 * @returns The pieces, or `null` when they do not fit in the pattern
 */
export function chooseFuzzyPieces(
	pattern: string,
	pieceCount: number,
	pieceLengths: readonly number[],
	postingSize: (piece: string) => number,
): null | readonly string[] {
	const length = pattern.length;
	const best: number[][] = [];
	// The length of the piece ending at `i` in the best choice of `k` pieces, or 0 when none ends there.
	const endsHere: number[][] = [];

	for (let i = 0; i <= length; i++) {
		best.push(Array.from({ length: pieceCount + 1 }, (_, k) => (k === 0 ? 0 : Number.POSITIVE_INFINITY)));
		endsHere.push(Array.from({ length: pieceCount + 1 }, () => 0));
	}
	for (let i = 1; i <= length; i++) {
		const row = best[i] as number[];
		const ends = endsHere[i] as number[];

		for (let k = 1; k <= pieceCount; k++) {
			row[k] = (best[i - 1] as number[])[k] as number;
			for (const pieceLength of pieceLengths) {
				if (pieceLength > i) {
					break;
				}
				const cost = ((best[i - pieceLength] as number[])[k - 1] as number) + postingSize(pattern.slice(i - pieceLength, i));

				if (cost < (row[k] as number)) {
					row[k] = cost;
					ends[k] = pieceLength;
				}
			}
		}
	}
	if ((best[length] as number[])[pieceCount] === Number.POSITIVE_INFINITY) {
		return null;
	}
	const pieces: string[] = [];

	for (let i = length, k = pieceCount; k > 0;) {
		const pieceLength = (endsHere[i] as number[])[k] as number;

		if (pieceLength === 0) {
			i--;
		} else {
			pieces.push(pattern.slice(i - pieceLength, i));
			i -= pieceLength;
			k--;
		}
	}

	return pieces;
}
