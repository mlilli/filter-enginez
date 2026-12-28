/**
 * `fieldBitmapOf` — a value or range rule's bitmap read from the field indexes, or `null` when the rule is
 * one they cannot answer exactly, so the caller scans.
 *
 * @remarks
 * Per `docs/architecture.md` §8b. Only the engine's own rule classes are served, and only by their exact
 * class: a subclass may override `action` or `getFieldValue`, and the promise here is the predicate's
 * answer bit for bit. Each route reads the rule's config as its `action` does:
 *
 *   - **`InSetRule`** — a value alone passes when it is in the set; an array passes when it holds one value
 *     of the set (`'any'`) or every value (`'all'`). So the bitmap is the set's `alone` postings, joined
 *     with the union of its `inArray` postings (`'any'`) or their intersection (`'all'`).
 *   - **`InSetofSetsRule`** — the same over the values of every subset; `'all'` needs one value of each
 *     subset in the array: an intersection, over the subsets, of each subset's union.
 *   - **`ValueRule`, `BooleanRule`** — `===` a primitive: its `alone` posting. `NaN` (which `===` never
 *     matches but a `Map` key would) and an object (`===` by identity, never an array's elements) scan.
 *   - **`RangeRule`, `NumericComparisonRule`** — numbers in order, plus each loose value (a string, `NaN`)
 *     checked by the rule's `action`, the way JavaScript's comparisons coerce it. `'!='` takes the numbers
 *     either side of the value.
 *   - **`DateRangeRule`** — day mode: calendar days in order, between the config's resolved days. Date
 *     mode: each value read as `coerceToDate` reads it in the config's time zone, in order by time, between
 *     the bounds resolved at this moment (a preset ends now).
 *
 * A no-op config (an empty set, an `undefined` value) and a config of a shape the route cannot compare
 * (bounds that are not numbers, days or dates, as a config changed after construction can hold) return
 * `null`: the scan answers those, as it always has.
 *
 * @packageDocumentation
 */

import type { FilterRule } from '../rules/FilterRule.js';
import type { FieldValueIndex } from './FieldValueIndex.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { isCalendarDay } from '../lib/calendarDay.js';
import { BooleanRule } from '../rules/BooleanRule.js';
import {
	coerceToDate,
	dateBoundsOf,
	type DateRangeConfig,
	DateRangeRule,
	dayBoundsOf,
} from '../rules/DateRangeRule.js';
import { InSetofSetsRule } from '../rules/InSetofSetsRule.js';
import { InSetRule } from '../rules/InSetRule.js';
import { NumericComparisonRule } from '../rules/NumericComparisonRule.js';
import { RangeRule } from '../rules/RangeRule.js';
import { ValueRule } from '../rules/ValueRule.js';
import { type FieldRangeIndex, LOOSE, type RangeEnd, type RangeKeying } from './FieldRangeIndex.js';
import { createRoaringBitmap } from './roaringInit.js';

/** The field indexes a route reads, each shared by every rule on its field. */
export interface FieldIndexes<T> {
	/**
	 * The ordered values of a rule's field, read one way.
	 *
	 * @param rule - The rule; its `field` keys the index
	 * @param keyingName - Names the way of reading, so each way has an index of its own
	 * @param keying - Reads an item's key
	 */
	ranges(rule: FilterRule, keyingName: string, keying: RangeKeying<T>): FieldRangeIndex<T>;
	/**
	 * The value postings of a rule's field.
	 *
	 * @param rule - The rule; its `field` keys the index
	 */
	values(rule: FilterRule): FieldValueIndex<T>;
}

/**
 * The value a rule tests, read through its own `getFieldValue`.
 *
 * @param rule - The rule
 * @param item - The item
 * @returns The value
 */
export function readField(rule: FilterRule, item: unknown): unknown {
	// The protected template method, called the way the rule's own `action` calls it.
	return rule['getFieldValue'](item);
}

/**
 * A rule's bitmap from the field indexes, or `null` for a scan.
 *
 * @param indexes - The field indexes
 * @param rule - The rule
 * @param items - The slots' items, for the loose values a range rule checks itself
 * @returns The passing slots, or `null`
 */
export function fieldBitmapOf<T>(
	indexes: FieldIndexes<T>,
	rule: FilterRule,
	items: readonly (T | undefined)[],
): RoaringBitmap32 | null {
	switch (rule.constructor) {
		case BooleanRule:
		case ValueRule:
			return equalTo(indexes, rule, (rule).config);
		case DateRangeRule:
			return dateRange(indexes, rule as DateRangeRule<DateRangeConfig>);
		case InSetofSetsRule:
			return inSetOfSets(indexes, rule as InSetofSetsRule);
		case InSetRule:
			return inSet(indexes, rule as InSetRule);
		case NumericComparisonRule:
			return withLoose(numericComparison(indexes, rule as NumericComparisonRule), indexes, rule, items);
		case RangeRule:
			return withLoose(range(indexes, rule as RangeRule), indexes, rule, items);
		default:
			return null;
	}
}

/**
 * `ValueRule` and `BooleanRule`: the items whose value is `===` a primitive.
 *
 * @param indexes - The field indexes
 * @param rule - The rule
 * @param value - Its config
 * @returns The bitmap, or `null`
 */
function equalTo<T>(indexes: FieldIndexes<T>, rule: FilterRule, value: unknown): RoaringBitmap32 | null {
	const isObject = (typeof value === 'object' && value !== null) || typeof value === 'function';

	if (value === undefined || isObject || Number.isNaN(value)) {
		return null;
	}

	return indexes.values(rule).alone([value]);
}

/**
 * `InSetRule`.
 *
 * @param indexes - The field indexes
 * @param rule - The rule
 * @returns The bitmap, or `null`
 */
function inSet<T>(indexes: FieldIndexes<T>, rule: InSetRule): RoaringBitmap32 | null {
	const { arrayMatch, set } = rule.config;

	if (!Array.isArray(set) || set.length === 0) {
		return null;
	}
	const index = indexes.values(rule);

	return joined(
		index.alone(set),
		arrayMatch === 'all' ? intersectionOf(set.map((value) => index.inAnyArray([value]))) : index.inAnyArray(set),
	);
}

/**
 * `InSetofSetsRule`.
 *
 * @param indexes - The field indexes
 * @param rule - The rule
 * @returns The bitmap, or `null`
 */
function inSetOfSets<T>(indexes: FieldIndexes<T>, rule: InSetofSetsRule): RoaringBitmap32 | null {
	const { arrayMatch, set } = rule.config;

	// A subset that is not an array would be searched by its own `includes` (a string's is a substring test).
	if (!Array.isArray(set) || set.length === 0 || !set.every((subset) => Array.isArray(subset))) {
		return null;
	}
	const index = indexes.values(rule);
	const every = set.flat();

	return joined(
		index.alone(every),
		arrayMatch === 'all' ? intersectionOf(set.map((subset) => index.inAnyArray(subset))) : index.inAnyArray(every),
	);
}

/**
 * Two fresh bitmaps joined into the first, the second disposed.
 *
 * @param first - The first, which takes the union
 * @param second - The second, disposed once joined
 * @returns The union
 */
function joined(first: RoaringBitmap32, second: RoaringBitmap32): RoaringBitmap32 {
	first.orInPlace(second);
	second.dispose();

	return first;
}

/**
 * The intersection of bitmaps, taken into the first, each other one disposed.
 *
 * @param bitmaps - At least one bitmap, each fresh
 * @returns The intersection
 */
function intersectionOf(bitmaps: readonly RoaringBitmap32[]): RoaringBitmap32 {
	const [first, ...rest] = bitmaps as [RoaringBitmap32, ...RoaringBitmap32[]];

	for (const bitmap of rest) {
		first.andInPlace(bitmap);
		bitmap.dispose();
	}

	return first;
}

/** Numbers in order; a non-number value is loose, `null` and `undefined` never pass. */
const numberKey: RangeKeying<unknown> = (value) => {
	if (value === undefined || value === null) {
		return undefined;
	}

	return typeof value === 'number' && !Number.isNaN(value) ? value : LOOSE;
};

/**
 * The ordered numbers of a rule's field.
 *
 * @param indexes - The field indexes
 * @param rule - The rule
 * @returns The index
 */
function numbersOf<T>(indexes: FieldIndexes<T>, rule: FilterRule): FieldRangeIndex<T> {
	return indexes.ranges(rule, 'number', (item) => numberKey(readField(rule, item)));
}

/**
 * `RangeRule`: the numbers from `min` to `max`, both kept.
 *
 * @param indexes - The field indexes
 * @param rule - The rule
 * @returns The numbers' bitmap, or `null`
 */
function range<T>(indexes: FieldIndexes<T>, rule: RangeRule): RoaringBitmap32 | null {
	const { max, min } = rule.config;

	if (typeof min !== 'number' || typeof max !== 'number') {
		return null;
	}
	const numbers = numbersOf(indexes, rule);

	// A `NaN` end compares false with every number.
	return Number.isNaN(min) || Number.isNaN(max)
		? createRoaringBitmap()
		: numbers.between({ inclusive: true, value: min }, { inclusive: true, value: max });
}

/**
 * `NumericComparisonRule`: the numbers the comparison keeps.
 *
 * @param indexes - The field indexes
 * @param rule - The rule
 * @returns The numbers' bitmap, or `null`
 */
function numericComparison<T>(indexes: FieldIndexes<T>, rule: NumericComparisonRule): RoaringBitmap32 | null {
	const { op, value } = rule.config;

	if (typeof value !== 'number') {
		return null;
	}
	const numbers = numbersOf(indexes, rule);
	const at = (inclusive: boolean): RangeEnd => ({ inclusive, value });

	if (Number.isNaN(value)) {
		// Every number is `!==` `NaN`; no other comparison with it holds.
		return op === '!=' ? numbers.between(undefined, undefined) : createRoaringBitmap();
	}
	switch (op) {
		case '!=':
			return joined(numbers.between(undefined, at(false)), numbers.between(at(false), undefined));
		case '<':
			return numbers.between(undefined, at(false));
		case '<=':
			return numbers.between(undefined, at(true));
		case '==':
			return numbers.between(at(true), at(true));
		case '>':
			return numbers.between(at(false), undefined);
		case '>=':
			return numbers.between(at(true), undefined);
		default:
			return null;
	}
}

/**
 * A range rule's bitmap with its loose values added, each checked by the rule itself.
 *
 * @param numbers - The numbers' bitmap, or `null` for a scan
 * @param indexes - The field indexes
 * @param rule - The rule
 * @param items - The slots' items
 * @returns The bitmap, or `null`
 */
function withLoose<T>(
	numbers: RoaringBitmap32 | null,
	indexes: FieldIndexes<T>,
	rule: FilterRule,
	items: readonly (T | undefined)[],
): RoaringBitmap32 | null {
	if (numbers === null) {
		return null;
	}
	for (const slot of numbersOf(indexes, rule).loose()) {
		if (rule.action(items[slot], rule)) {
			numbers.add(slot);
		}
	}

	return numbers;
}

/**
 * `DateRangeRule`, either mode.
 *
 * @param indexes - The field indexes
 * @param rule - The rule
 * @returns The bitmap, or `null`
 */
function dateRange<T>(indexes: FieldIndexes<T>, rule: DateRangeRule<DateRangeConfig>): RoaringBitmap32 | null {
	const { config } = rule;
	const bounds = boundsOf(config);

	if (bounds === null) {
		return null;
	}
	if (config.mode === 'day') {
		const { end, start } = bounds;

		if ((start !== undefined && typeof start !== 'string') || (end !== undefined && typeof end !== 'string')) {
			return null;
		}
		const days = indexes.ranges(rule, 'day', (item) => {
			const value = readField(rule, item);

			return isCalendarDay(value) ? value : undefined;
		});

		return days.between(endOf(start), endOf(end));
	}
	const { timeZone } = config;
	const low = timeOf(bounds.start);
	const high = timeOf(bounds.end);

	if (low === null || high === null) {
		return null;
	}
	const times = indexes.ranges(rule, `date:${timeZone ?? ''}`, (item) => coerceToDate(readField(rule, item), timeZone)?.getTime());

	return times.between(endOf(low), endOf(high));
}

/**
 * A `DateRangeRule` config's bounds, resolved as its `action` resolves them; or `null` when resolving
 * throws (a preset without a valid `today`, a config changed after construction), so the scan meets the
 * same error at the same item it always would.
 *
 * @param config - The config
 * @returns The bounds, or `null`
 */
function boundsOf(config: DateRangeConfig): { readonly end?: unknown; readonly start?: unknown; } | null {
	try {
		// Read inside the try: a preset changed to one no case resolves leaves nothing to read.
		const { end, start } = config.mode === 'day' ? dayBoundsOf(config) : dateBoundsOf(config);

		return { end, start };
	} catch {
		return null;
	}
}

/**
 * An inclusive end at a key, or none.
 *
 * @param value - The key, or `undefined`
 * @returns The end
 */
function endOf(value: number | string | undefined): RangeEnd | undefined {
	return value === undefined ? undefined : { inclusive: true, value };
}

/**
 * A Date-mode bound as the rule's `action` reads it: a falsy bound is none, a `Date` compares by its time
 * (an invalid one, `NaN`, by no comparison at all, so it is none too); anything else is a shape to scan.
 *
 * @param bound - The bound
 * @returns Its time, `undefined` for none, or `null` to scan
 */
function timeOf(bound: unknown): number | null | undefined {
	if (!bound) {
		return undefined;
	}
	if (!(bound instanceof Date)) {
		return null;
	}
	const time = bound.getTime();

	return Number.isNaN(time) ? undefined : time;
}
