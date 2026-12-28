/**
 * `ExtractorMap` — what an index cache keeps for each rule `field`, without keeping the field alive.
 *
 * @remarks
 * Per `docs/architecture.md` §8b. The indexes are keyed by a rule's `field` extractor, so every rule that
 * reads one field shares them. A path (a string, or none) is a name: few exist, and each is kept. A function
 * or an array of paths is known only by its identity, and one written inline is a new one each time the rule
 * is made; held weakly, its entry goes when the rules that read through it do, so replacing a rule again and
 * again leaves nothing behind. An entry may hold a rule, and through it the very extractor it is keyed by:
 * a `WeakMap` still lets both go.
 *
 * @packageDocumentation
 */

import type { FieldExtractor } from '../types.js';

/**
 * A map by field extractor.
 *
 * @typeParam V - What is kept for each
 */
export class ExtractorMap<V> {
	private _byIdentity = new WeakMap<Exclude<FieldExtractor, string | undefined>, V>();

	private readonly _byPath = new Map<string | undefined, V>();

	/** Drop every entry. */
	clear(): void {
		this._byIdentity = new WeakMap();
		this._byPath.clear();
	}

	/**
	 * What is kept for a field.
	 *
	 * @param field - The field
	 * @returns The entry, or `undefined`
	 */
	get(field: FieldExtractor): V | undefined {
		return isPath(field) ? this._byPath.get(field) : this._byIdentity.get(field);
	}

	/**
	 * Keep something for a field, in place of what was kept.
	 *
	 * @param field - The field
	 * @param value - What to keep
	 */
	set(field: FieldExtractor, value: V): void {
		if (isPath(field)) {
			this._byPath.set(field, value);
		} else {
			this._byIdentity.set(field, value);
		}
	}
}

/**
 * Whether a field is known by its name rather than its identity.
 *
 * @param field - The field
 * @returns `true` for a path, or for none (the item itself)
 */
function isPath(field: FieldExtractor): field is string | undefined {
	return field === undefined || typeof field === 'string';
}
