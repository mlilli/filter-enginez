/**
 * Compile-shape test for the `SignalsEngine<T>` type.
 *
 * @remarks
 * `SignalsEngine` is a type-only interface — it emits no runtime code, so there is nothing to
 * cover at runtime (0/0 coverage is expected). This test exists to assert the type stays
 * structurally satisfiable by the factory's return value, catching accidental shape drift at
 * type-check time.
 *
 * It also holds an engine of one item type assignable to an engine of `unknown`, for code that accepts
 * any engine. This package type-checks against core's built declarations, as a consumer does; core's own
 * tests cannot check it, because in source its private members take part in the comparison.
 */

import { createFilterEngine, type FilterEngine } from '@filter-enginez/core';
import { describe, expect, expectTypeOf, it } from 'vitest';

import type { SignalsEngine } from './SignalsEngine.js';

import { createSignalsEngine } from './createSignalsEngine.js';

interface Item {
	readonly price: number;
}

describe('SignalsEngine (type shape)', () => {
	it('is satisfied by the createSignalsEngine return value', () => {
		const core = createFilterEngine<Item>({ sourceData: [{ price: 1 }] });
		const engine: SignalsEngine<Item> = createSignalsEngine(core);

		expect(typeof engine.dispose).toBe('function');
		expect(typeof engine.rule).toBe('function');
		expect(engine.isDisposed).toBe(false);
		engine.dispose();
	});

	it('is assignable, as core\'s FilterEngine is, to an engine of unknown items', () => {
		expectTypeOf<FilterEngine<Item>>().toExtend<FilterEngine<unknown>>();
		expectTypeOf<SignalsEngine<Item>>().toExtend<SignalsEngine<unknown>>();
	});
});
