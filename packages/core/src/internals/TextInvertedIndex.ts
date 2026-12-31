/**
 * `TextInvertedIndex` — Roaring-backed word and character-gram postings that accelerate `TextSearchRule`
 * and `FuzzySearchRule`.
 *
 * @remarks
 * Per `docs/architecture.md` §8a (Consumer 2). Lives INSIDE `BitmapIndex` (the `SpatialIndex`
 * precedent, through `RuleIndexes`), keyed per field, so the bitmap it produces composes with the
 * other rules' bitmaps in one native intersection. Its posting maps are built **lazily and separately**:
 *
 *   - `words` — `word → RoaringBitmap32` of the slots whose item's field contains that whole
 *     word. Powers `allWords` **authoritatively**: `queryAllWords` ANDs the query words' postings
 *     and the result IS the passing set (no confirm). Built only when a `'allWords'` rule asks.
 *   - `grams` — `gram → RoaringBitmap32` of the slots whose field holds that run of characters, one map
 *     for each length from one to three. The trigrams and bigrams power the fuzzy **candidate**
 *     pre-filter: `queryFuzzyBound` keeps the slots sharing enough of the pattern's distinct grams and
 *     holding one of its pieces — a provable superset of the Fuse matches (see `fuzzyGramBound`), which
 *     the caller confirms with the exact Fuse pass. And all three serve the substring family: `queryEveryGram` keeps
 *     the slots holding every gram of a query, which is the answer itself for a query of one gram and a
 *     superset the caller confirms for a longer one. Each length is built only when a query asks for it,
 *     so searches of three characters and more never pay for the shorter two.
 *
 * **Needs `roaring-wasm`.** Postings are the library's `RoaringBitmap32`s, built through the
 * `roaringInit` adapter, so the index serves queries only once `initializeBitmapAcceleration()` has
 * resolved — which needs the optional peer dependency installed. `BitmapIndex` consults it only
 * on the bitmap path, which waits for exactly that; a direct query before then throws
 * `MODE_ACCELERATION_NOT_READY`.
 *
 * **Normalization.** Field text is folded by the index's {@link TextFold} (`lib/textFold`) before it
 * is tokenized, and the query words a plan carries are folded the same way. The default fold
 * lowercases, matching Fuse's case-insensitive default, and is the only one fuzzy candidates use; a
 * `TextSearchRule` with `diacritics` or `locale` gets an index of its own fold from `BitmapIndex`, so
 * its postings and its predicate always agree. A multi-key fuzzy rule reads one default-fold index per key
 * path, whose text is what Fuse searches under that key. Case-sensitive `allWords` is bypassed upstream
 * (see `textPlan`), so no index ever has to serve it.
 *
 * **Lazy build, kept current.** Each posting map builds on first use. Postings hold slots
 * (`SourceSlots`), not positions; after an in-place source change, a map catches up on its next use by taking
 * each changed slot out of the old item's tokens and into the new item's, and rebuilds only when the slots
 * were laid out afresh (`setSourceData`) or the change log no longer reaches back to it. Items whose extracted text is `undefined` (missing / non-string field)
 * are skipped entirely; they can never match a text query. Postings are `runOptimize`d after build
 * so dense runs compress.
 *
 * @packageDocumentation
 */

import type { InternalStore } from '../store/InternalStore.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { DEFAULT_TEXT_FOLD, foldText, type TextFold } from '../lib/textFold.js';
import { distinctGrams, extractWords, TRIGRAM_LENGTH } from '../lib/textTokens.js';
import { chooseFuzzyPieces, type FuzzyGramBound } from './fuzzyGramBound.js';
import { gramPostings } from './gramPostings.js';
import { addTo, freePostings, takeFrom } from './postings.js';
import { createRoaringBitmap } from './roaringInit.js';

/**
 * Per-field, per-fold inverted text index. Constructed + cached by `BitmapIndex`; not used directly
 * by consumers (though exported for advanced use + the benchmark suite).
 *
 * @typeParam T - The source-data item type
 */
export class TextInvertedIndex<T> {
	/** The gram postings built so far, by gram length. */
	private readonly _grams = new Map<number, Postings>();
	private _texts: FoldedTexts | undefined;
	private _words: Postings | undefined;

	/**
	 * @param _store - The engine's store — source of the data + the version counter
	 * @param _getText - Extracts the item's text field as a string (or `undefined` when the field
	 *   is missing / non-string). Supplied by `BitmapIndex` from the rule's field extractor so the
	 *   index and the rule's predicate resolve fields identically.
	 * @param _fold - How field text is normalized before tokenizing; lowercase by default
	 */
	constructor(
		private readonly _store: InternalStore<T>,
		private readonly _getText: (item: T) => string | undefined,
		private readonly _fold: TextFold = DEFAULT_TEXT_FOLD,
	) {}

	/**
	 * Whether any posting map is built and current — diagnostic only; the query methods build
	 * lazily, so callers never need to gate on this.
	 */
	get isReady(): boolean {
		const now = this._store.slots.sequence;

		return isCurrent(this._words, now) || [...this._grams.values()].some((postings) => isCurrent(postings, now));
	}

	/**
	 * The exact set of slots whose item's field contains EVERY query word (as a whole word)
	 * — the AND of the per-word postings.
	 *
	 * @param queryWords - The (already-lowercased, distinct-enough) query words. An empty list, or
	 *   any word absent from the index, yields an empty bitmap.
	 * @returns A fresh `RoaringBitmap32` of the passing indices (owned by the caller)
	 */
	queryAllWords(queryWords: readonly string[]): RoaringBitmap32 {
		const words = this._ensureWords();

		return holdingEvery(queryWords, (word) => words.get(word));
	}

	/**
	 * The candidate slots for a fuzzy pattern under its sound conditions (`fuzzyGramBound`): the slots that
	 * share at least `minSharedGrams` of the pattern's distinct grams, when the bound counts, and that hold
	 * at least one of its `pieceCount` pieces, when it takes pieces. A provable SUPERSET of the Fuse matches;
	 * the caller MUST confirm them with the exact Fuse search before treating any as a match.
	 *
	 * @param bound - The pattern's conditions; one that bypasses keeps no slot
	 * @returns A fresh `RoaringBitmap32` of the candidate slots (owned by the caller)
	 */
	queryFuzzyBound(bound: FuzzyGramBound): RoaringBitmap32 {
		if (bound.shouldBypass) {
			return createRoaringBitmap();
		}
		const holders = bound.pieceCount > 0 ? this._holdingAPiece(bound) : undefined;

		if (bound.countGramLength === 0) {
			// The pieces apply whenever the count does not, or the bound would have bypassed.
			return holders as RoaringBitmap32;
		}
		const candidates = createRoaringBitmap();

		for (const slot of this.queryFuzzyCandidates(bound.patternGrams, bound.minSharedGrams, bound.countGramLength)) {
			if (holders === undefined || holders.has(slot)) {
				candidates.add(slot);
			}
		}
		holders?.dispose();

		return candidates;
	}

	/**
	 * The candidate slots for a fuzzy pattern by the count condition alone — those sharing at least
	 * `minSharedGrams` of the pattern's distinct grams of `gramLength` characters. A provable SUPERSET of
	 * the Fuse matches when `minSharedGrams` comes from `fuzzyGramBound`; the caller MUST confirm them with
	 * the exact Fuse search before treating any as a match.
	 *
	 * @remarks
	 * The count accumulator is a `Uint16Array(N)` (posting ids increment into it; a final scan
	 * collects ids at or above the bound). A one-off micro-benchmark against a `Map<idx, count>`
	 * (2026-07-08, over the 129,907-review real wine corpus; not part of `benchmarks/`) found the
	 * typed array winning whenever the pattern's trigram postings are more than ~2% dense over the
	 * corpus — which real query trigrams are (dense, the `Map` ran up to ~9× slower) — and the only
	 * regime the `Map` won (rare-trigram queries over a huge corpus) under 100 µs either way, so the
	 * typed array stays. Counts are bounded by the pattern's distinct-gram count (≤ 31, patterns
	 * being ≤ 32 chars), well within `Uint16`.
	 *
	 * @param patternGrams - The pattern's DISTINCT lowercased grams, all of `gramLength` characters
	 *   (duplicates would over-count and break the bound)
	 * @param minSharedGrams - The sound minimum shared-gram count from `fuzzyGramBound`
	 * @param gramLength - How many characters each gram holds; trigrams by default
	 * @returns The candidate indices in ascending order
	 */
	queryFuzzyCandidates(patternGrams: readonly string[], minSharedGrams: number, gramLength = TRIGRAM_LENGTH): readonly number[] {
		const postings = this._ensureGrams(gramLength);
		const counts = new Uint16Array(this._store.slots.items.length);

		for (const gram of patternGrams) {
			const posting = postings.get(gram);

			if (posting === undefined) {
				continue;
			}
			for (const idx of posting.toArray()) {
				/* v8 ignore next -- defensive: noUncheckedIndexedAccess fallback; idx is an in-bounds posting index */
				counts[idx] = (counts[idx] ?? 0) + 1;
			}
		}
		const candidates: number[] = [];

		for (let i = 0; i < counts.length; i++) {
			/* v8 ignore next -- defensive: noUncheckedIndexedAccess fallback; i < counts.length */
			const sharedCount = counts[i] ?? 0;

			if (sharedCount >= minSharedGrams) {
				candidates.push(i);
			}
		}

		return candidates;
	}

	/**
	 * The slots whose field holds EVERY one of these grams — the AND of their postings. For one gram that
	 * is every slot whose folded text holds it; for the grams of a longer string it is a superset of the
	 * slots holding the string, which the caller confirms one by one.
	 *
	 * @param grams - Distinct grams of one to three characters, folded as this index folds. Any absent from
	 *   the index yields an empty bitmap.
	 * @returns A fresh `RoaringBitmap32` of the slots (owned by the caller)
	 */
	queryEveryGram(grams: readonly string[]): RoaringBitmap32 {
		return holdingEvery(grams, (gram) => this._ensureGrams(gram.length).get(gram));
	}

	/**
	 * Every slot's field text, folded as this index folds (`undefined` for an empty slot or a field that
	 * is not text): what a confirm matches a folded query against, without folding each candidate again.
	 * Built on first ask, and kept current as the postings are.
	 *
	 * @returns The folded texts, by slot
	 */
	foldedTexts(): readonly (string | undefined)[] {
		// Read the version so a computed that consults the texts reruns on every source-data change.
		void this._store.sourceDataVersion.value;
		const { slots } = this._store;
		const now = slots.sequence;
		const texts = this._texts;

		if (texts?.sequence === now) {
			return texts.texts;
		}
		const changes = texts === undefined ? null : slots.changesSince(texts.sequence);

		if (texts === undefined || changes === null) {
			this._texts = { sequence: now, texts: slots.items.map((item) => this._foldedTextOf(item)) };
		} else {
			for (const { next, slot } of changes) {
				texts.texts[slot] = this._foldedTextOf(next);
			}
			this._texts = { sequence: now, texts: texts.texts };
		}

		return this._texts.texts;
	}

	/** Drop the folded texts and the posting maps, freeing every posting. Next query rebuilds from scratch. */
	clear(): void {
		for (const postings of this._grams.values()) {
			freePostings(postings.map);
		}
		freePostings(this._words?.map);
		this._grams.clear();
		this._texts = undefined;
		this._words = undefined;
	}

	// ─── Internal ──────────────────────────────────────────────────────────

	/**
	 * The slots holding at least one of a fuzzy pattern's pieces: the union of the postings of the pieces
	 * `chooseFuzzyPieces` picks as the smallest, read from this index.
	 *
	 * @param bound - The pattern's conditions, with `pieceCount > 0`
	 * @returns A fresh bitmap the caller owns
	 */
	private _holdingAPiece(bound: FuzzyGramBound): RoaringBitmap32 {
		const postingOf = (piece: string): RoaringBitmap32 | undefined => this._ensureGrams(piece.length).get(piece);
		const pieces = chooseFuzzyPieces(bound.pattern, bound.pieceCount, bound.pieceLengths, (piece) => postingOf(piece)?.size ?? 0);
		const holders = createRoaringBitmap();

		// The bound takes pieces only when they fit in the pattern, so a choice always exists.
		for (const piece of pieces as readonly string[]) {
			const posting = postingOf(piece);

			if (posting !== undefined) {
				holders.orInPlace(posting);
			}
		}

		return holders;
	}

	/** Get (lazily building, or catching up with the source data) the whole-word posting map. */
	private _ensureWords(): Map<string, RoaringBitmap32> {
		this._words = this._current(this._words, wordsOf, () => this._buildWords());

		return this._words.map;
	}

	/**
	 * Get (lazily building, or catching up with the source data) the posting map of one gram length.
	 *
	 * @param length - How many characters each gram holds
	 * @returns The map
	 */
	private _ensureGrams(length: number): Map<string, RoaringBitmap32> {
		const { items } = this._store.slots;
		const postings = this._current(
			this._grams.get(length),
			(text) => distinctGrams(text, length),
			() => gramPostings(items.length, (slot) => this._foldedTextOf(items[slot]), length),
		);

		this._grams.set(length, postings);

		return postings.map;
	}

	/**
	 * A posting map brought up to date: as it is when nothing changed; caught up slot by slot after an
	 * in-place change; built afresh when there is none yet, or it can no longer catch up.
	 *
	 * @param postings - The map as it stands, if built
	 * @param tokenize - Maps one item's folded field text to its distinct tokens, for catching up
	 * @param build - Builds the map afresh, holding what `tokenize` gives for every item
	 * @returns The current map
	 */
	private _current(
		postings: Postings | undefined,
		tokenize: Tokenize,
		build: () => Map<string, RoaringBitmap32>,
	): Postings {
		// Read the version so a computed that consults the postings reruns on every source-data change.
		void this._store.sourceDataVersion.value;
		const { slots } = this._store;
		const now = slots.sequence;

		if (postings === undefined) {
			return { map: build(), sequence: now };
		}
		if (isCurrent(postings, now)) {
			return postings;
		}
		const changes = slots.changesSince(postings.sequence);

		if (changes === null) {
			freePostings(postings.map);

			return { map: build(), sequence: now };
		}
		for (const { next, previous, slot } of changes) {
			for (const token of this._tokensOf(previous, tokenize)) {
				takeFrom(postings.map, token, slot);
			}
			for (const token of this._tokensOf(next, tokenize)) {
				addTo(postings.map, token, slot);
			}
		}

		return { map: postings.map, sequence: now };
	}

	/**
	 * An item's field text, folded; `undefined` for no item or no text.
	 *
	 * @param item - The item, or `undefined` for an empty slot
	 * @returns The folded text
	 */
	private _foldedTextOf(item: T | undefined): string | undefined {
		const text = item === undefined ? undefined : this._getText(item);

		return text === undefined ? undefined : foldText(text, this._fold);
	}

	/**
	 * An item's distinct tokens, as its postings hold them; none for no item or no text.
	 *
	 * @param item - The item, or `undefined` for an empty slot
	 * @param tokenize - Maps folded text to distinct tokens
	 * @returns The tokens
	 */
	private _tokensOf(item: T | undefined, tokenize: Tokenize): Iterable<string> {
		const text = this._foldedTextOf(item);

		return text === undefined ? [] : tokenize(text);
	}

	/**
	 * Build the word posting map by splitting each item's folded field text into words and adding the item's
	 * slot to every word's bitmap. Slots are added in ascending order (append-sorted, cheap for Roaring);
	 * each posting is `runOptimize`d at the end. The gram maps, with a token at every character, are built
	 * by `gramPostings`.
	 *
	 * @returns The map
	 */
	private _buildWords(): Map<string, RoaringBitmap32> {
		const map = new Map<string, RoaringBitmap32>();
		const items = this._store.slots.items;

		for (let slot = 0; slot < items.length; slot++) {
			for (const word of this._tokensOf(items[slot], wordsOf)) {
				addTo(map, word, slot);
			}
		}
		for (const posting of map.values()) {
			posting.runOptimize();
		}

		return map;
	}
}

/** Every slot's folded text and where it stands against the store's slots. */
interface FoldedTexts {
	/** The slots' sequence it was built or caught up at. */
	readonly sequence: number;
	readonly texts: (string | undefined)[];
}

/** Maps one item's folded field text to its distinct tokens. */
type Tokenize = (normalizedText: string) => Iterable<string>;

/** A posting map and where it stands against the store's slots. */
interface Postings {
	readonly map: Map<string, RoaringBitmap32>;
	/** The slots' sequence it was built or caught up at. */
	readonly sequence: number;
}

/**
 * An item's distinct whole words.
 *
 * @param normalizedText - Its folded text
 * @returns The words
 */
const wordsOf: Tokenize = (normalizedText) => new Set(extractWords(normalizedText));

/**
 * Whether a posting map is built and caught up with the slots.
 *
 * @param postings - The map, if built
 * @param now - The slots' sequence now
 * @returns `true` when it is
 */
function isCurrent(postings: Postings | undefined, now: number): boolean {
	return postings !== undefined && postings.sequence === now;
}

/**
 * The AND of some tokens' postings.
 *
 * @param tokens - The tokens; none gives an empty bitmap
 * @param postingOf - Finds a token's posting, `undefined` when no item holds it
 * @returns A fresh bitmap the caller owns
 */
function holdingEvery(
	tokens: readonly string[],
	postingOf: (token: string) => RoaringBitmap32 | undefined,
): RoaringBitmap32 {
	let accumulator: RoaringBitmap32 | undefined;

	for (const token of tokens) {
		const posting = postingOf(token);

		if (posting === undefined) {
			// Nothing holds this token, so nothing holds them all.
			accumulator?.dispose();

			return createRoaringBitmap();
		}
		if (accumulator === undefined) {
			accumulator = posting.clone();
		} else {
			accumulator.andInPlace(posting);
		}
		if (accumulator.size === 0) {
			break;
		}
	}

	return accumulator ?? createRoaringBitmap();
}
