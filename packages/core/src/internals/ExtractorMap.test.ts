/**
 * @remarks
 * What an index cache keeps for a field: found again by a path's name or a function's identity, and all
 * dropped by `clear`. That an inline extractor's entry can be collected is what the `WeakMap` is for, and
 * no test here waits on a garbage collector to show it.
 */

import { describe, expect, it } from 'vitest';

import type { FieldExtractor } from '../types.js';

import { ExtractorMap } from './ExtractorMap.js';

const byFunction = (item: unknown): unknown => item;

const FIELDS: readonly FieldExtractor[] = ['a.b', undefined, ['a', 'b'], byFunction];

describe('ExtractorMap', () => {
	it('finds what it keeps for each kind of field, and replaces it', () => {
		const map = new ExtractorMap<number>();

		FIELDS.forEach((field, index) => {
			expect(map.get(field)).toBeUndefined();
			map.set(field, -1);
			map.set(field, index);
		});

		expect(FIELDS.map((field) => map.get(field))).toEqual([0, 1, 2, 3]);
	});

	it('knows a path by its name, and a function or an array by its identity', () => {
		const map = new ExtractorMap<number>();

		map.set(['a', 'b'].join('.'), 1);
		map.set(['a', 'b'], 2);

		expect(map.get('a.b')).toBe(1);
		expect(map.get(['a', 'b'])).toBeUndefined();
	});

	it('drops every entry when cleared', () => {
		const map = new ExtractorMap<number>();

		for (const field of FIELDS) {
			map.set(field, 1);
		}
		map.clear();

		expect(FIELDS.map((field) => map.get(field))).toEqual([undefined, undefined, undefined, undefined]);
	});
});
