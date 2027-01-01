/**
 * `composeBitmap` — answers a `CompositeRule` tree from its children's bitmaps: `and` as the intersection, `or` as
 * the union, `not` as the complement, recursing.
 *
 * @remarks
 * Per `docs/architecture.md` §6.1. `BitmapIndex` hands it the routes a rule's bitmap can come from:
 *
 *   - **registered** — a rule the store holds keeps its bitmap in the index's per-rule cache;
 *   - **indexed** — `RuleIndexes.bitmapFor`: the R-tree, the text postings, the field indexes;
 *   - **scan** — the rule's own `action`, run on the slots asked about, prepared over their items only.
 *
 * Every answer is confined to a **domain** of slots. The top of a tree gets the live slots (an emptied slot passes
 * nothing, as the evaluator never sees it), and each child gets only the slots its earlier siblings left undecided:
 * in an `and` the slots every earlier child kept, in an `or` the slots no earlier child kept. Within one operator the
 * children are taken in order of cost: cached bitmaps first (smallest first), then those an index answers, then
 * nested composites, then children only a scan serves. A scanned child therefore runs its `action` only on slots the
 * evaluator's own short-circuit would reach too, so a composite never costs more scans than `evaluateExpression`.
 *
 * The answer is exactly the evaluator's on every live slot, including its empty-operand rules: an `and`, `or` or
 * `not` with no children passes everything, and `not` reads only its first child.
 *
 * @packageDocumentation
 */

import type { FilterRule } from '../rules/FilterRule.js';
import type { RoaringBitmap32 } from './roaringBitmap.js';

import { CompositeRule } from '../rules/CompositeRule.js';

/** Where a rule's bitmap can come from. */
export interface BitmapRoutes {
	/**
	 * An index's answer for a rule, or `null` when no index serves it. The routes that confirm item by item keep to
	 * `within`; the exact ones may answer beyond it.
	 *
	 * @param rule - A rule that is not a composite
	 * @param within - The slots the answer is needed for
	 * @returns A fresh bitmap the caller owns, or `null`
	 */
	readonly indexed: (rule: FilterRule, within: RoaringBitmap32) => RoaringBitmap32 | null;
	/**
	 * The cached bitmap of a rule the store holds, or `undefined` for any other rule.
	 *
	 * @param rule - The rule, matched by identity
	 * @returns The cache's own bitmap (never disposed here), or `undefined`
	 */
	readonly registered: (rule: FilterRule) => RoaringBitmap32 | undefined;
	/**
	 * The slots of `domain` whose items pass a rule, by its `action`.
	 *
	 * @param rule - A rule that is not a composite
	 * @param domain - The slots to check, all live
	 * @returns A fresh bitmap the caller owns
	 */
	readonly scan: (rule: FilterRule, domain: RoaringBitmap32) => RoaringBitmap32;
}

// #region docs:compose-bitmap
/**
 * The slots of `domain` passing a composite, from its children's bitmaps.
 *
 * @param rule - The composite
 * @param domain - The slots to answer for, all live; not changed
 * @param routes - Where its children's bitmaps come from
 * @returns A fresh bitmap, a subset of `domain`, that the caller owns
 */
export function composeBitmap(rule: CompositeRule, domain: RoaringBitmap32, routes: BitmapRoutes): RoaringBitmap32 {
	const { op, rules: children } = rule.config;

	switch (op) {
		case 'and':
			return intersectChildren(children, domain, routes);
		case 'not': {
			const [child] = children;
			const complement = domain.clone();

			if (child !== undefined) {
				const passing = bitmapWithin(child, domain, routes);

				complement.andNotInPlace(passing);
				passing.dispose();
			}

			return complement;
		}
		case 'or':
			return children.length === 0 ? domain.clone() : uniteChildren(children, domain, routes);
	}
}

/**
 * The slots of `domain` passing any rule, composite or not, by the cheapest route that serves it.
 *
 * @param rule - The rule
 * @param domain - The slots to answer for, all live; not changed
 * @param routes - The routes
 * @returns A fresh bitmap, a subset of `domain`, that the caller owns
 */
export function bitmapWithin(rule: FilterRule, domain: RoaringBitmap32, routes: BitmapRoutes): RoaringBitmap32 {
	const cached = routes.registered(rule);

	if (cached !== undefined) {
		return narrowed(cached, domain);
	}
	if (rule instanceof CompositeRule) {
		return composeBitmap(rule, domain, routes);
	}
	const indexed = routes.indexed(rule, domain);

	if (indexed === null) {
		return routes.scan(rule, domain);
	}
	indexed.andInPlace(domain);

	return indexed;
}
// #endregion docs:compose-bitmap

/** A composite's children sorted by the route that will answer them, cheapest first. */
interface ChildPlan {
	/** Children with a cached bitmap, smallest first. */
	readonly cached: RoaringBitmap32[];
	/** Nested composites with no cached bitmap. */
	readonly composites: CompositeRule[];
	/** Other children, in their order: an index may serve them, or else a scan. */
	readonly leaves: FilterRule[];
}

/**
 * Sort children by route.
 *
 * @param children - The children
 * @param routes - The routes
 * @returns The plan
 */
function planChildren(children: readonly FilterRule[], routes: BitmapRoutes): ChildPlan {
	const plan: ChildPlan = { cached: [], composites: [], leaves: [] };

	for (const child of children) {
		const cached = routes.registered(child);

		if (cached !== undefined) {
			plan.cached.push(cached);
		} else if (child instanceof CompositeRule) {
			plan.composites.push(child);
		} else {
			plan.leaves.push(child);
		}
	}
	plan.cached.sort((a, b) => a.size - b.size);

	return plan;
}

/**
 * An `and`: each child answers within the slots every earlier child kept.
 *
 * @param children - The children
 * @param domain - The slots to answer for
 * @param routes - The routes
 * @returns The passing slots, owned by the caller
 */
function intersectChildren(children: readonly FilterRule[], domain: RoaringBitmap32, routes: BitmapRoutes): RoaringBitmap32 {
	const { cached, composites, leaves } = planChildren(children, routes);
	let kept = domain.clone();

	for (const bitmap of cached) {
		kept.andInPlace(bitmap);
		if (kept.size === 0) {
			return kept;
		}
	}
	const scanned: FilterRule[] = [];

	for (const leaf of leaves) {
		const indexed = routes.indexed(leaf, kept);

		if (indexed === null) {
			scanned.push(leaf);
			continue;
		}
		kept.andInPlace(indexed);
		indexed.dispose();
		if (kept.size === 0) {
			return kept;
		}
	}
	// Each of these answers within `kept`, so its answer replaces it.
	for (const child of [...composites, ...scanned]) {
		const next = child instanceof CompositeRule ? composeBitmap(child, kept, routes) : routes.scan(child, kept);

		kept.dispose();
		kept = next;
		if (kept.size === 0) {
			return kept;
		}
	}

	return kept;
}

/**
 * An `or` with at least one child: each child answers within the slots no earlier child kept.
 *
 * @param children - The children, at least one
 * @param domain - The slots to answer for
 * @param routes - The routes
 * @returns The passing slots, owned by the caller
 */
function uniteChildren(children: readonly FilterRule[], domain: RoaringBitmap32, routes: BitmapRoutes): RoaringBitmap32 {
	const { cached, composites, leaves } = planChildren(children, routes);
	const undecided = domain.clone();
	const settle = (passing: RoaringBitmap32): boolean => {
		undecided.andNotInPlace(passing);
		passing.dispose();

		return undecided.size === 0;
	};
	const finish = (): RoaringBitmap32 => {
		const passing = domain.clone();

		passing.andNotInPlace(undecided);
		undecided.dispose();

		return passing;
	};

	// Largest first: it settles the most slots before the rest are asked.
	for (const bitmap of cached.reverse()) {
		undecided.andNotInPlace(bitmap);
		if (undecided.size === 0) {
			return finish();
		}
	}
	const scanned: FilterRule[] = [];

	for (const leaf of leaves) {
		const indexed = routes.indexed(leaf, undecided);

		if (indexed === null) {
			scanned.push(leaf);
		} else if (settle(indexed)) {
			return finish();
		}
	}
	for (const composite of composites) {
		if (settle(composeBitmap(composite, undecided, routes))) {
			return finish();
		}
	}
	for (const leaf of scanned) {
		if (settle(routes.scan(leaf, undecided))) {
			return finish();
		}
	}

	return finish();
}

/**
 * A copy of a bitmap confined to a domain.
 *
 * @param bitmap - The bitmap, not changed
 * @param domain - The domain
 * @returns A fresh bitmap the caller owns
 */
function narrowed(bitmap: RoaringBitmap32, domain: RoaringBitmap32): RoaringBitmap32 {
	const copy = bitmap.clone();

	copy.andInPlace(domain);

	return copy;
}
