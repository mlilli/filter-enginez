/**
 * Shared text tokenization helpers — the single source of truth for how `TextSearchRule` (and any
 * text-acceleration index built to pre-filter for it) splits strings into words.
 *
 * @remarks
 * Centralized deliberately: any structure that pre-screens or pre-filters text matches must tokenize
 * with the EXACT same definition the rule's exact confirm uses, or it would silently drop real
 * matches (a false negative — forbidden). Keeping the tokenizer in one module makes that agreement
 * structural rather than a convention two files hope to honor.
 *
 * A "word" is a maximal run of Unicode letters or numbers, so accented terms (`Vulkà`, `Château`)
 * stay intact while punctuation and whitespace separate tokens, and hyphenated compounds (`oak-aged`)
 * split on the hyphen. These helpers do NOT change case — the caller normalizes first (e.g. lowercase
 * for case-insensitive matching) so both the rule and the index can apply identical normalization.
 *
 * @packageDocumentation
 */

/** Matches a maximal run of Unicode letters or numbers — one "word". */
const WORD_PATTERN = /[\p{L}\p{N}]+/gu;

/**
 * Split text into words — maximal runs of Unicode letters/numbers. Punctuation and whitespace are
 * separators; case is preserved (normalize before calling if case-insensitivity is desired).
 *
 * @param text - The string to tokenize
 * @returns The words in order of appearance (empty array when the string has no word characters)
 */
export function extractWords(text: string): readonly string[] {
	return text.match(WORD_PATTERN) ?? [];
}

/** How many characters a trigram holds: the longest gram the text index posts. */
export const TRIGRAM_LENGTH = 3;

/**
 * The distinct grams of `text`: every run of `length` characters in it, by a sliding window.
 *
 * @remarks
 * No padding: a match can sit anywhere in a field, so a gram marking its start or end would be missing from
 * most matches and wrongly drop them. Spaces and punctuation count, since a query can span two words
 * (`k l` in `oak leather`). A text shorter than `length` has no gram.
 *
 * @param text - The (already normalized) string
 * @param length - How many characters (UTF-16 code units, as `String.includes` compares) each gram holds
 * @returns The grams, in order of first appearance
 */
export function distinctGrams(text: string, length: number): ReadonlySet<string> {
	const grams = new Set<string>();

	for (let index = 0; index + length <= text.length; index++) {
		grams.add(text.slice(index, index + length));
	}

	return grams;
}

/**
 * The distinct character trigrams of `text`: its grams of three characters, the form the q-gram count
 * bound and the inverted trigram index are built from.
 *
 * @param text - The (already normalized) string
 * @returns A set of its unique trigrams
 */
export function distinctTrigrams(text: string): ReadonlySet<string> {
	return distinctGrams(text, TRIGRAM_LENGTH);
}


/**
 * Coerce an extracted field value to a string for text matching / indexing — the value unchanged
 * when it is a string, else `undefined` (non-string fields never match a text query and can't be
 * indexed). Shared by `TextSearchRule` / `FuzzySearchRule` and the inverted text index so the
 * definition of "a usable text field value" lives in one place.
 *
 * @param value - The raw extracted field value
 * @returns The string, or `undefined` when `value` is not a string
 */
export function coerceStringField(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}
