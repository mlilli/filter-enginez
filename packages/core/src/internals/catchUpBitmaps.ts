/**
 * `catchUpBitmaps` — brings a `BitmapIndex`'s per-rule bitmaps up to date with an in-place source change.
 *
 * @remarks
 * Each changed slot is checked against each cached rule again, through the rule's own `action` — the
 * predicate every accelerated route (R-tree, text postings, a scan) is held identical to — and its bit set or
 * cleared to match; an emptied slot's bit is cleared. A rule that prepares for a collection (`FuzzySearchRule`)
 * is prepared over the changed items first, exactly as a scan prepares over all of them. Rechecking a slot
 * twice gives the same bit, so catching up never depends on how the changes were batched.
 *
 * @packageDocumentation
 */

import type { SlotChange } from '../store/SourceSlots.js';
import type { RuleId } from '../types.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { type FilterRule, prepareRuleForCollection } from '../rules/FilterRule.js';

/**
 * Recheck every changed slot against every cached rule bitmap.
 *
 * @param bitmaps - The cached bitmaps, by rule id; a bitmap whose rule is gone is dropped
 * @param rules - The registered rules
 * @param changes - The slots that changed, oldest change first
 */
export function catchUpBitmaps<T>(
	bitmaps: Map<RuleId, RoaringBitmap32>,
	rules: ReadonlyMap<RuleId, FilterRule>,
	changes: readonly SlotChange<T>[],
): void {
	if (changes.length === 0) {
		return;
	}
	const changedItems = changes.flatMap(({ next }) => (next === undefined ? [] : [next]));

	for (const [ruleId, bitmap] of bitmaps) {
		const rule = rules.get(ruleId);

		/* v8 ignore start -- defensive: a rule's bitmap is dropped whenever the rule is removed or changed */
		if (rule === undefined) {
			bitmap.dispose();
			bitmaps.delete(ruleId);
			continue;
		}
		/* v8 ignore stop */
		prepareRuleForCollection(rule, changedItems);
		for (const { next, slot } of changes) {
			if (next !== undefined && rule.action(next, rule)) {
				bitmap.add(slot);
			} else {
				bitmap.remove(slot);
			}
		}
	}
}
