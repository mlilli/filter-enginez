/**
 * `notifySubscribers` — how `FilterEngine` tells its subscribers about a change.
 *
 * @packageDocumentation
 */

import type { ChangeEvent, ChangeListener } from '../types.js';

/**
 * Notify every subscriber of an event, in subscription order. Errors in one subscriber don't stop the rest.
 *
 * @remarks
 * `console` is accessed off `globalThis` rather than via a `lib: ['dom']` entry — the
 * isomorphic boundary forbids the DOM lib, but `console` is universal across Node / Workers
 * / Deno / edge targets even though it isn't in `lib.es2022.d.ts`.
 *
 * @param subscribers - The listeners
 * @param event - The change
 */
export function notifySubscribers(subscribers: Iterable<ChangeListener>, event: ChangeEvent): void {
	const safeConsole = (globalThis as { console?: { error?: (...args: unknown[]) => void } }).console;

	for (const listener of subscribers) {
		try {
			listener(event);
		} catch (err) {
			// Subscriber errors are logged and contained so one failing listener can't stop the
			// rest from hearing about the change.
			safeConsole?.error?.(
				'[FilterEngine] subscriber threw — swallowing to protect other listeners:',
				err,
			);
		}
	}
}
