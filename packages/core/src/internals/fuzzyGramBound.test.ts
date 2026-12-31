/**
 * Unit tests for `computeFuzzyGramBound`, `chooseFuzzyPieces` and `maxFuseErrors` — the pure bound math
 * (the adversarial soundness check against real Fuse lives in `fuzzyGramBound.pinned.test.ts`).
 *
 * @remarks
 * Covers each bypass regime (too-short, too-long, no-reduction), the gram length the count reads (trigrams
 * where `D3 − 3e` is positive, else bigrams), the pieces condition and when it applies, the piece choice,
 * and `maxFuseErrors` — both that it agrees with `floor(t·m)` on realistic thresholds AND that it returns
 * the correctly-larger (safer) count at a pathological `k/m` threshold where `floor` underflows.
 */

// cspell:ignore merlo
import { describe, expect, it } from 'vitest';

import { chooseFuzzyPieces, computeFuzzyGramBound, maxFuseErrors } from './fuzzyGramBound.js';

describe('maxFuseErrors', () => {
	it('agrees with floor(t*m) on realistic thresholds', () => {
		expect(maxFuseErrors(8, 0.1)).toBe(0); // 1/8 = 0.125 > 0.1
		expect(maxFuseErrors(8, 0.4)).toBe(3); // 3/8 = 0.375 <= 0.4 < 4/8
		expect(maxFuseErrors(10, 0.2)).toBe(2); // 2/10 = 0.2 <= 0.2 < 3/10
	});

	it('returns the safe (larger) count at a pathological k/m threshold where floor underflows', () => {
		// t = 15/22: (15/22)*22 rounds below 15 in float64, so floor(t*m) = 14 — one too FEW, which
		// would be unsound. maxFuseErrors evaluates Fuse's exact fl(k/m) <= fl(t) gate and returns 15.
		const threshold = 15 / 22;

		expect(Math.floor(threshold * 22)).toBe(14); // the unsafe proxy
		expect(maxFuseErrors(22, threshold)).toBe(15); // the sound acceptance count
	});
});

describe('computeFuzzyGramBound', () => {
	it('counts trigrams alone when no error is allowed', () => {
		// 'cabernet' (m=8): trigrams cab,abe,ber,ern,rne,net -> D3=6; t=0.1 -> e=0 -> 6 - 3*0 = 6.
		const bound = computeFuzzyGramBound('cabernet', 0.1);

		expect(bound).toMatchObject({
			bypassReason: 'none',
			countGramLength: 3,
			maxAcceptedErrors: 0,
			minSharedGrams: 6,
			pieceCount: 0,
			shouldBypass: false,
		});
		expect(bound.patternGrams).toEqual(['cab', 'abe', 'ber', 'ern', 'rne', 'net']);
	});

	it('counts trigrams and takes three-character pieces where the trigram bound is positive', () => {
		// 'blackberry' (m=10): D3=8; t=0.2 -> e=2 -> 8 - 6 = 2; three pieces of three fit in ten characters.
		expect(computeFuzzyGramBound('blackberry', 0.2)).toMatchObject({
			countGramLength: 3,
			maxAcceptedErrors: 2,
			minSharedGrams: 2,
			pieceCount: 3,
			pieceLengths: [3],
			shouldBypass: false,
		});
	});

	it('counts bigrams, with pieces of two or three characters, where only the bigram bound is positive', () => {
		// 'cabernet' at t=0.35: e=2; D3 - 6 = 0, D2 (ca,ab,be,er,rn,ne,et) - 4 = 3.
		const bound = computeFuzzyGramBound('cabernet', 0.35);

		expect(bound).toMatchObject({
			countGramLength: 2,
			minSharedGrams: 3,
			pieceCount: 3,
			pieceLengths: [2, 3],
			shouldBypass: false,
		});
		expect(bound.patternGrams).toHaveLength(7);
	});

	it('still narrows at Fuse\'s default threshold when the bigram bound is positive', () => {
		// t=0.4, m=8 -> e=3: D2 - 6 = 1, and four pieces of two fit exactly.
		expect(computeFuzzyGramBound('cabernet', 0.4)).toMatchObject({ countGramLength: 2, minSharedGrams: 1, pieceCount: 4 });
	});

	it('takes pieces alone when a repetitive pattern counts too few distinct grams', () => {
		// 'aaaaaa' at t=0.35: e=2; one distinct bigram and trigram, but three pieces of two fit in six.
		expect(computeFuzzyGramBound('aaaaaa', 0.35)).toMatchObject({ countGramLength: 0, pieceCount: 3, shouldBypass: false });
	});

	it('bypasses (no reduction) when neither condition proves anything', () => {
		// 'merlo' at t=0.4: e=2; D2 - 4 = 0, and three pieces of two need six characters.
		expect(computeFuzzyGramBound('merlo', 0.4)).toMatchObject({
			bypassReason: 'no-reduction',
			maxAcceptedErrors: 2,
			shouldBypass: true,
		});
	});

	it('reads a two-character pattern by its bigram', () => {
		expect(computeFuzzyGramBound('ab', 0.1)).toMatchObject({ countGramLength: 2, minSharedGrams: 1, patternGrams: ['ab'] });
	});

	it('bypasses patterns shorter than a bigram', () => {
		expect(computeFuzzyGramBound('a', 0.1)).toMatchObject({ bypassReason: 'pattern-too-short', shouldBypass: true });
	});

	it('bypasses patterns longer than Fuse\'s 32-char Bitap window', () => {
		expect(computeFuzzyGramBound('a'.repeat(40), 0.1)).toMatchObject({ bypassReason: 'pattern-too-long', shouldBypass: true });
	});
});

describe('chooseFuzzyPieces', () => {
	const sizes = (cheap: readonly string[]) => (piece: string): number => (cheap.includes(piece) ? 1 : 10);

	it('takes the disjoint pieces whose postings are smallest', () => {
		expect([...chooseFuzzyPieces('cabernet', 3, [2, 3], sizes(['ca', 'rn', 'et'])) ?? []].sort()).toEqual(['ca', 'et', 'rn']);
	});

	it('never takes overlapping pieces, however cheap', () => {
		// 'cab' and 'abe' overlap, so at most one of them is taken.
		const pieces = chooseFuzzyPieces('cabernet', 2, [3], sizes(['cab', 'abe'])) ?? [];

		expect(pieces).toHaveLength(2);
		expect(pieces.filter((piece) => piece === 'cab' || piece === 'abe')).toHaveLength(1);
	});

	it('prefers a piece no item holds', () => {
		expect(chooseFuzzyPieces('cabernet', 1, [2, 3], (piece) => (piece === 'ern' ? 0 : 5))).toEqual(['ern']);
	});

	it('returns null when the pieces do not fit in the pattern', () => {
		expect(chooseFuzzyPieces('abc', 2, [2, 3], () => 1)).toBeNull();
	});
});
