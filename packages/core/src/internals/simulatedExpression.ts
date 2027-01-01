/**
 * `simulatedExpression` — the filter a simulation asks about: the store's effective expression with a
 * `SimulationModification` applied.
 *
 * @remarks
 * Per `docs/architecture.md` §6.4. Shared by the two ways a simulation is answered, the bitmap path
 * (`BitmapIndex.simulateIntersection`) and the predicate fallback (`SimulationCache`), so both answer the same
 * question. `withSourceData` is not part of the expression; each caller handles it.
 *
 * @packageDocumentation
 */

import type { FilterRule } from '../rules/FilterRule.js';
import type { InternalStore } from '../store/InternalStore.js';
import type { SimulationModification } from '../types.js';

import { composeFlatExpression } from '../composition/composeFlatExpression.js';

/**
 * The expression in effect once a modification is applied.
 *
 * @param store - The engine's store
 * @param modification - The hypothetical change
 * @returns The expression, not simplified, or `null` when nothing would constrain the items. An explicit
 *   expression (the store's, or `withExpression`) wins; `withExpression: null` means "as if expression mode were
 *   cleared", and then the flat rules, changed by `withRule`, `withoutRule` and `ignoreRules`, compose with the
 *   registered filter groups exactly as the store composes them.
 */
export function simulatedExpression<T>(store: InternalStore<T>, modification: SimulationModification): FilterRule | null {
	const expression = modification.withExpression === undefined ? store.expression.value : modification.withExpression;

	if (expression !== null) {
		return expression;
	}
	const rules = new Map(store.rules.value);

	if (modification.withRule) {
		const [ruleId, rule] = modification.withRule;

		rules.set(ruleId, rule);
	}
	if (modification.withoutRule !== undefined) {
		rules.delete(modification.withoutRule);
	}
	for (const ruleId of modification.ignoreRules ?? []) {
		rules.delete(ruleId);
	}

	return composeFlatExpression(rules, store.groups.value);
}
