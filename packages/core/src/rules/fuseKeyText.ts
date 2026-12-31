/**
 * `fuseKeyText` — the text Fuse.js searches under one key of a multi-key `FuzzySearchRule`, read the way
 * Fuse reads it, so the inverted text index posts exactly what Fuse matches against.
 *
 * @remarks
 * Fuse reads a key through its default `getFn` (`Fuse.config.getFn`): the dotted path is followed into
 * nested objects and across arrays, and a number, boolean or bigint at the end of the path becomes a
 * string. A key that reaches an array is searched element by element, each element as Fuse's index
 * records it (a string as it is, anything else through Fuse's `toString`). Blank texts, which Fuse skips
 * because they match nothing, are posted too, which only keeps more items. Fuse keeps an item when one
 * element of one key matches, so the elements here are joined into one text: the index then over-counts
 * across the joins, which only keeps more items. The join is a line break, which no case mapping reads
 * across, so lowercasing the joined text lowercases each element as Fuse does.
 *
 * A string item is searched by Fuse as the string itself, under every key, so it is its own text here.
 *
 * Internal to `core`.
 *
 * @packageDocumentation
 */

import Fuse from 'fuse.js';

/** Joins an array-valued key's elements; a line break, which no case mapping reads across. */
const ELEMENT_SEPARATOR = '\n';

/**
 * The text Fuse.js searches under a key path for an item, or `undefined` when it searches none.
 *
 * @param item - The item
 * @param keyPath - One of the rule's `keys`, as Fuse reads it (dotted)
 * @returns The text, the elements of an array-valued key joined by line breaks
 */
export function fuseKeyText(item: unknown, keyPath: string): string | undefined {
	if (typeof item === 'string') {
		return item;
	}
	if (typeof item !== 'object' || item === null) {
		return undefined;
	}
	const value: unknown = Fuse.config.getFn(item, keyPath);

	if (typeof value === 'string') {
		return value;
	}
	if (!Array.isArray(value)) {
		return undefined;
	}
	if (value.length === 0) {
		return undefined;
	}

	// Across an array, `getFn` gives each element as `{ v, i }`, `v` defined: a scalar at the end of the path
	// already as text, anything else as it is, which Fuse's index then turns into text.
	return (value as readonly { readonly v: unknown }[]).map(({ v }) => fuseToString(v)).join(ELEMENT_SEPARATOR);
}

/**
 * Fuse.js's `toString` for a defined value: a string as it is, a bigint by its digits, `-0` as `'-0'`,
 * anything else as `value + ''`.
 *
 * @param value - The value
 * @returns Its text
 */
function fuseToString(value: unknown): string {
	if (typeof value === 'string') {
		return value;
	}
	if (typeof value === 'bigint') {
		return value.toString();
	}
	// Fuse's own coercion, `+ ''`, which reads an object's `valueOf` before its `toString` (`String()` does not).
	// eslint-disable-next-line prefer-template -- read the value as Fuse reads it
	const text = (value as string) + '';

	return text === '0' && 1 / (value as number) === Number.NEGATIVE_INFINITY ? '-0' : text;
}
