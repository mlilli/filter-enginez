/**
 * Posting maps — a token or a value, and the slots of the items that hold it — as the text index and the
 * field value index keep them.
 *
 * @remarks
 * A map belongs to one index, which never hands out a posting, only sets made from them. So a posting is
 * freed the moment its index is done with it (`RoaringBitmap32.dispose`): a map holds one per distinct
 * value, and left to the garbage collector, the maps of data replaced again and again can fill WebAssembly
 * memory before a collection runs.
 *
 * @packageDocumentation
 */

import type { RoaringBitmap32 } from './roaringBitmap.js';

import { createRoaringBitmap } from './roaringInit.js';

/**
 * Add a slot to a key's posting, making the posting on first use.
 *
 * @typeParam K - The keys
 * @param map - The postings
 * @param key - The token or value
 * @param slot - The slot
 */
export function addTo<K>(map: Map<K, RoaringBitmap32>, key: K, slot: number): void {
	let posting = map.get(key);

	if (posting === undefined) {
		posting = createRoaringBitmap();
		map.set(key, posting);
	}
	posting.add(slot);
}

/**
 * Take a slot out of a key's posting, dropping the posting once empty.
 *
 * @typeParam K - The keys
 * @param map - The postings
 * @param key - The token or value
 * @param slot - The slot
 */
export function takeFrom<K>(map: Map<K, RoaringBitmap32>, key: K, slot: number): void {
	const posting = map.get(key);

	/* v8 ignore start -- defensive: an item's keys were posted when it went in; only an item changed in place, which the engine does not support, can lack one */
	if (posting === undefined) {
		return;
	}
	/* v8 ignore stop */
	posting.remove(slot);
	if (posting.size === 0) {
		map.delete(key);
		posting.dispose();
	}
}

/**
 * Free every bitmap of a map its index is about to replace or drop.
 *
 * @param map - The postings, or the rules' bitmaps, not to be used again
 */
export function freePostings(map: ReadonlyMap<unknown, RoaringBitmap32> | undefined): void {
	map?.forEach((posting) => posting.dispose());
}

/** An index that holds postings, and frees them when cleared. */
export interface PostingHolder {
	/** Free every posting; the next query builds afresh. */
	clear(): void;
}

/**
 * The indexes of a cache that hold postings, so that clearing the cache can free them all. Held weakly: the
 * cache itself decides how long an index lives (`ExtractorMap`).
 */
export class PostingHolders {
	private readonly _held = new Set<WeakRef<PostingHolder>>();

	/**
	 * Remember an index.
	 *
	 * @param holder - The index
	 */
	add(holder: PostingHolder): void {
		for (const reference of this._held) {
			/* v8 ignore next 3 -- needs a garbage collection between two adds, which no test can wait on */
			if (reference.deref() === undefined) {
				this._held.delete(reference);
			}
		}
		this._held.add(new WeakRef(holder));
	}

	/** Free the postings of every index remembered, and forget them. */
	freeAll(): void {
		for (const reference of this._held) {
			reference.deref()?.clear();
		}
		this._held.clear();
	}
}
