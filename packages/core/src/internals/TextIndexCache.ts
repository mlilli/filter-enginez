/**
 * `TextIndexCache` — the `TextInvertedIndex`es one `BitmapIndex` keeps: one per text field and fold.
 *
 * @remarks
 * Keyed by the text rule's `field` extractor (NOT the rule) and then by its fold (`textFoldKey`) —
 * the spatial cache's rationale: postings are a pure function of (source data, field, fold), so all
 * text rules on one field that fold text alike share an index, and a query change never rebuilds
 * it. Fuzzy rules and plain `'allWords'` rules share the default fold; a `TextSearchRule` with
 * `diacritics` or `locale` gets an index of its own, built on first use. A multi-key `FuzzySearchRule`
 * reads one index per key path instead ({@link TextIndexCache.getForKeyPath}), holding the text Fuse
 * searches under that key, kept apart from the field indexes because Fuse reads a path its own way. Each
 * index catches up with source-data changes on its own; `clear()` drops them all and frees their postings.
 *
 * @packageDocumentation
 */

import type { FuzzySearchRule } from '../rules/FuzzySearchRule.js';
import type { TextSearchRule } from '../rules/TextSearchRule.js';
import type { InternalStore } from '../store/InternalStore.js';

import { DEFAULT_TEXT_FOLD, type TextFold, textFoldKey } from '../lib/textFold.js';
import { fuseKeyText } from '../rules/fuseKeyText.js';
import { ExtractorMap } from './ExtractorMap.js';
import { PostingHolders } from './postings.js';
import { TextInvertedIndex } from './TextInvertedIndex.js';

/**
 * The text indexes of one `BitmapIndex`, by field and fold.
 *
 * @typeParam T - The source-data item type
 */
export class TextIndexCache<T> {
	private readonly _byField = new ExtractorMap<Map<string, TextInvertedIndex<T>>>();

	/** The multi-key fuzzy indexes, by key path. */
	private readonly _byKeyPath = new Map<string, TextInvertedIndex<T>>();

	private readonly _holders = new PostingHolders();

	/**
	 * The index for a rule's field and a fold, built (empty, its postings still lazy) on first ask.
	 *
	 * @param store - The engine's store the index reads
	 * @param rule - The text rule; its field extractor keys the index and extracts the text
	 * @param fold - How the index normalizes field text
	 * @returns The shared index
	 */
	get(store: InternalStore<T>, rule: FuzzySearchRule | TextSearchRule, fold: TextFold): TextInvertedIndex<T> {
		let byFold = this._byField.get(rule.field);

		if (byFold === undefined) {
			byFold = new Map();
			this._byField.set(rule.field, byFold);
		}
		const key = textFoldKey(fold);
		let index = byFold.get(key);

		if (index === undefined) {
			index = new TextInvertedIndex<T>(store, (item) => rule.extractText(item), fold);
			byFold.set(key, index);
			this._holders.add(index);
		}

		return index;
	}

	/**
	 * The index of the text Fuse.js searches under one key path of a multi-key fuzzy rule (`fuseKeyText`),
	 * lowercased as Fuse lowercases it, built (empty, its postings still lazy) on first ask.
	 *
	 * @param store - The engine's store the index reads
	 * @param keyPath - One of the rule's `keys`
	 * @returns The shared index
	 */
	getForKeyPath(store: InternalStore<T>, keyPath: string): TextInvertedIndex<T> {
		let index = this._byKeyPath.get(keyPath);

		if (index === undefined) {
			index = new TextInvertedIndex<T>(store, (item) => fuseKeyText(item, keyPath), DEFAULT_TEXT_FOLD);
			this._byKeyPath.set(keyPath, index);
			this._holders.add(index);
		}

		return index;
	}

	/** Drop every index and free its postings (on source-data change / reset). */
	clear(): void {
		this._holders.freeAll();
		this._byField.clear();
		this._byKeyPath.clear();
	}
}
