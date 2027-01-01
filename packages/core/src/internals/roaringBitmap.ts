/**
 * The Roaring-bitmap surface the engine uses, declared in core rather than imported from
 * `roaring-wasm`.
 *
 * @remarks
 * `roaring-wasm` is an optional peer dependency, so an app can install core without it. Core's
 * published declarations must then type-check without it too: one `import type` from the library in
 * an exported signature (`BitmapIndex.getBitmap()`, `TextInvertedIndex.queryAllWords()`) puts that
 * import in the emitted `.d.ts`, and an app compiled with `skipLibCheck: false` fails with "Cannot
 * find module 'roaring-wasm'" the moment it imports core. So the types live here, as the subset of
 * the library's `RoaringBitmap32` class the engine calls, and `roaringInit.ts` checks that the
 * loaded library satisfies them. `tests/tooling/lazyDependencies.test.ts` fails if any module in
 * core's source names `roaring-wasm` other than through `import()`.
 *
 * An app that installs `roaring-wasm` and wants the library's full type for a bitmap the engine
 * returns can assert it: the object IS the library's `RoaringBitmap32`.
 *
 * @packageDocumentation
 */

/**
 * A compressed set of 32-bit unsigned integers — the members of `roaring-wasm`'s `RoaringBitmap32`
 * the engine calls. The bitmaps the engine hands out are instances of that class.
 */
export interface RoaringBitmap32 {
	/** How many integers the set holds. */
	readonly size: number;
	/**
	 * Add one integer.
	 *
	 * @param value - The integer
	 * @returns This bitmap
	 */
	add(value: number): this;
	/**
	 * Add every integer from `start` up to, but not including, `end`.
	 *
	 * @param start - The first integer added
	 * @param end - One past the last integer added
	 * @returns This bitmap
	 */
	addRange(start: number, end: number): this;
	/**
	 * How many integers both sets hold, without building the intersection.
	 *
	 * @param other - The other set
	 * @returns The size of the intersection
	 */
	andCardinality(other: RoaringBitmap32): number;
	/**
	 * Keep only the integers the other set also holds.
	 *
	 * @param other - The other set
	 */
	andInPlace(other: RoaringBitmap32): void;
	/**
	 * Drop every integer the other set holds.
	 *
	 * @param other - The other set
	 */
	andNotInPlace(other: RoaringBitmap32): void;
	/**
	 * A copy of this set.
	 *
	 * @returns The copy, owned by the caller
	 */
	clone(): RoaringBitmap32;
	/**
	 * Free the set's WebAssembly memory now, instead of when the garbage collector finalizes it; the set
	 * cannot be used again. The engine disposes the temporary sets it makes and no one else holds, since
	 * a collector that runs on JavaScript memory alone can let WebAssembly memory run out first.
	 *
	 * @returns Whether it was freed now (`false` when it already was)
	 */
	dispose(): boolean;
	/**
	 * Whether the set holds an integer.
	 *
	 * @param value - The integer
	 * @returns `true` when it does
	 */
	has(value: number): boolean;
	/**
	 * Add every integer the other set holds.
	 *
	 * @param other - The other set
	 * @returns This bitmap
	 */
	orInPlace(other: RoaringBitmap32): this;
	/**
	 * Take an integer out of the set; nothing happens when it is not there.
	 *
	 * @param value - The integer
	 * @returns Whether the set held it
	 */
	remove(value: number): boolean;
	/**
	 * Compress runs of consecutive integers, which shrinks dense sets.
	 *
	 * @returns `true` when the representation changed
	 */
	runOptimize(): boolean;
	/**
	 * The integers, ascending.
	 *
	 * @returns A new array
	 */
	toArray(): number[];
	/**
	 * The integers, ascending, copied out of WebAssembly memory in one go.
	 *
	 * @returns A new typed array, which owns its buffer
	 */
	toUint32Array(): Uint32Array;
}

/** The constructor of `roaring-wasm`'s `RoaringBitmap32`, as the engine calls it. */
export type RoaringBitmap32Constructor = new (initial?: Uint32Array | readonly number[]) => RoaringBitmap32;

/**
 * The members of the `roaring-wasm` module namespace the engine uses.
 *
 * @internal
 */
export interface RoaringLibrary {
	/** The bitmap class. */
	readonly RoaringBitmap32: RoaringBitmap32Constructor;
	/**
	 * Instantiate the library's WebAssembly module. Resolves at once when it already is.
	 *
	 * @returns A promise that resolves once bitmaps can be constructed
	 */
	readonly roaringLibraryInitialize: () => Promise<void>;
}
