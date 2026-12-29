/**
 * Tests for the shared text tokenizers (`extractWords`, `distinctGrams`, `distinctTrigrams`).
 *
 * @remarks
 * Covers word splitting (whitespace + punctuation, hyphens, Unicode retention, the no-word `?? []`
 * fallback, case preservation) and the gram helpers (the sliding window with no padding, the
 * short-string boundary that yields no grams, grams spanning the space between words, and each gram
 * once).
 */

import { describe, expect, it } from 'vitest';

import { coerceStringField, distinctGrams, distinctTrigrams, extractWords } from './textTokens.js';

describe('extractWords', () => {
	it('splits on whitespace and punctuation into maximal alphanumeric runs', () => {
		expect(extractWords('aged oak, with a leather finish')).toEqual([
			'aged',
			'oak',
			'with',
			'a',
			'leather',
			'finish',
		]);
	});

	it('splits hyphenated compounds on the hyphen', () => {
		expect(extractWords('oak-aged')).toEqual(['oak', 'aged']);
	});

	it('keeps Unicode letters and numbers intact', () => {
		expect(extractWords('Vulkà 2013 Château')).toEqual(['Vulkà', '2013', 'Château']);
	});

	it('returns an empty array when the string has no word characters', () => {
		expect(extractWords('   ,.!  ')).toEqual([]);
	});

	it('preserves case — the caller is responsible for normalization', () => {
		expect(extractWords('Oak OAK oak')).toEqual(['Oak', 'OAK', 'oak']);
	});
});

describe('distinctGrams', () => {
	it('slides a window of the length over the text, with no padding', () => {
		expect([...distinctGrams('oaken', 3)]).toEqual(['oak', 'ake', 'ken']);
		expect([...distinctGrams('oaken', 2)]).toEqual(['oa', 'ak', 'ke', 'en']);
		expect([...distinctGrams('oaken', 1)]).toEqual(['o', 'a', 'k', 'e', 'n']);
	});

	it('spans the space between words', () => {
		expect([...distinctGrams('ok le', 3)]).toEqual(['ok ', 'k l', ' le']);
	});

	it('gives a repeated gram once, where it first appears', () => {
		expect([...distinctGrams('banana', 2)]).toEqual(['ba', 'an', 'na']);
	});

	it('gives none for a text shorter than the length', () => {
		expect(distinctGrams('ok', 3).size).toBe(0);
		expect(distinctGrams('', 1).size).toBe(0);
	});

	it('counts characters as String.includes compares them: a pair of surrogates is two', () => {
		expect([...distinctGrams('😀', 2)]).toEqual(['😀']);
		expect(distinctGrams('😀', 1).size).toBe(2);
	});
});

describe('distinctTrigrams', () => {
	it('returns the unique trigrams as a set', () => {
		expect(distinctTrigrams('aaaa')).toEqual(new Set(['aaa']));
		expect(distinctTrigrams('oaken')).toEqual(new Set(['oak', 'ake', 'ken']));
	});

	it('is empty for strings shorter than 3 characters', () => {
		expect(distinctTrigrams('ok').size).toBe(0);
	});
});

describe('coerceStringField', () => {
	it('returns the value unchanged when it is a string', () => {
		expect(coerceStringField('oak')).toBe('oak');
		expect(coerceStringField('')).toBe('');
	});

	it('returns undefined for non-string values', () => {
		expect(coerceStringField(42)).toBeUndefined();
		expect(coerceStringField(null)).toBeUndefined();
		expect(coerceStringField(undefined)).toBeUndefined();
		expect(coerceStringField({ text: 'x' })).toBeUndefined();
	});
});
