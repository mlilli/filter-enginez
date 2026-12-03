/**
 * @remarks
 * `engine.applySourceChanges` as a consumer meets it: the change event, the working set, devtools, a change
 * refused with nothing touched — and the cost it promises: the bitmaps and text postings already built
 * recheck only the items that changed, where `setSourceData` rebuilds them from every item. (Its answers are
 * held to `setSourceData`'s by `FilterEngine.sourceChanges.property.test.ts`.)
 */

import { beforeAll, describe, expect, it } from 'vitest';

import type { ChangeEvent } from './types.js';

import { serializeAction } from './devtools/snapshotCodec.js';
import { FilterEngineConfigError } from './errors/index.js';
import { FilterEngine } from './FilterEngine.js';
import { initializeBitmapAcceleration } from './internals/roaringInit.js';
import { TextInvertedIndex } from './internals/TextInvertedIndex.js';
import { inSet, predicate, text, value } from './rules/factories.js';
import { Dispatcher } from './store/Dispatcher.js';
import { InternalStore } from './store/InternalStore.js';

interface Note {
	readonly id: string;
	readonly kind: string;
	readonly text: string;
}

const notes = (count: number): Note[] =>
	Array.from({ length: count }, (_, i) => ({ id: `n${i}`, kind: i % 2 === 0 ? 'even' : 'odd', text: `note ${i} oak` }));

/**
 * An engine over notes keyed by id, bitmaps and the text index on.
 *
 * @param sourceData - The notes
 * @returns The engine
 */
function engineOf(sourceData: readonly Note[]): FilterEngine<Note> {
	return new FilterEngine<Note>({
		acceleration: { bitmap: 'on', textIndex: 'on' },
		itemKey: (note) => note.id,
		sourceData,
	});
}

beforeAll(async () => {
	await initializeBitmapAcceleration();
});

describe('applySourceChanges — what a consumer observes', () => {
	it('emits one sourceData event, from the array before to the array after', () => {
		const engine = engineOf(notes(3));
		const before = engine.getSourceData();
		const events: ChangeEvent[] = [];

		engine.subscribe((event) => events.push(event));
		engine.applySourceChanges({ remove: ['n1'] });

		expect(events).toEqual([{ next: engine.getSourceData(), previous: before, type: 'sourceData' }]);
		expect(engine.getSourceData()).not.toBe(before);
	});

	it('resets a substituted working set to the new source data, as setSourceData does', () => {
		const engine = engineOf(notes(3));

		engine.setWorkingSet(notes(1));
		engine.applySourceChanges({ upsert: [{ id: 'n9', kind: 'odd', text: 'new' }] });

		expect(engine.getResults()).toBe(engine.getSourceData());
		expect(engine.getResults()).toHaveLength(4);
	});

	it('changes nothing and says nothing when the change is refused', () => {
		const engine = new FilterEngine<Note>({ sourceData: notes(2) });
		const before = engine.getSourceData();
		const events: ChangeEvent[] = [];

		engine.subscribe((event) => events.push(event));

		expect(() => engine.applySourceChanges({ remove: ['n0'] })).toThrow(FilterEngineConfigError);
		expect(engine.getSourceData()).toBe(before);
		expect(events).toEqual([]);
		expect(engine.devtools.actionLog.size).toBe(0);
	});

	it('leaves the indexes as they were when the change is refused: an eager exclusion graph stays warm', () => {
		const engine = new FilterEngine<Note>({
			acceleration: { bitmap: 'on', exclusionGraph: 'eager' },
			itemKey: (note) => note.id,
			sourceData: notes(4),
		});

		engine.addRule('even', value('kind', 'even'));
		expect(engine.exclusionGraph.isReady).toBe(true);

		expect(() => engine.applySourceChanges({ remove: ['n0'], upsert: [{ id: 'n0', kind: 'odd', text: '' }] }))
			.toThrow(FilterEngineConfigError);
		expect(engine.exclusionGraph.isReady).toBe(true);
	});

	it('is recorded in the action log, replays onto the data, and is never persisted (the items are the app\'s)', () => {
		const engine = engineOf(notes(2));

		engine.applySourceChanges({ upsert: [{ id: 'n0', kind: 'odd', text: 'changed' }] });
		const entry = engine.devtools.actionLog.get(0);

		expect(entry?.action.type).toBe('SOURCE_CHANGES_APPLIED');
		expect(serializeAction(entry?.action as never)).toBeNull();
		engine.addRule('odd', value('kind', 'odd'));
		engine.devtools.replay(0);

		expect(engine.getResults().map((note) => note.id)).toEqual(['n0', 'n1']);
	});

	it('re-warms an eager exclusion graph after the change', () => {
		const engine = new FilterEngine<Note>({
			acceleration: { bitmap: 'on', exclusionGraph: 'eager' },
			itemKey: (note) => note.id,
			sourceData: notes(4),
		});

		engine.addRule('even', value('kind', 'even'));
		engine.applySourceChanges({ remove: ['n0'] });

		expect(engine.exclusionGraph.isReady).toBe(true);
	});
});

describe('applySourceChanges — the cost: only what changed is rechecked', () => {
	it('rechecks a cached rule for the changed items only, where setSourceData rechecks every item', () => {
		const engine = engineOf(notes(2000));
		let checks = 0;

		engine.addRule('counted', predicate<Note>(undefined, (note) => {
			checks += 1;

			return note.kind === 'even';
		}));
		expect(engine.getResultCount()).toBe(1000);
		checks = 0;

		engine.applySourceChanges({ remove: ['n2'], upsert: [{ id: 'n1', kind: 'even', text: 'x' }] });

		expect(engine.getResultCount()).toBe(1000);
		expect(checks).toBe(1);

		engine.setSourceData(engine.getSourceData());
		engine.getResultCount();

		expect(checks).toBe(1 + 1999);
	});

	it('keeps the text postings, taking a changed item out of its old words and into its new ones', () => {
		const engine = engineOf(notes(600));

		engine.addRule('words', text('text', { mode: 'allWords', query: 'oak' }));
		expect(engine.getResultCount()).toBe(600);

		engine.applySourceChanges({ upsert: [{ id: 'n5', kind: 'odd', text: 'cedar only' }] });
		engine.addRule('words', text('text', { mode: 'allWords', query: 'cedar' }));

		expect(engine.getResults().map((note) => note.id)).toEqual(['n5']);
		engine.addRule('words', text('text', { mode: 'allWords', query: 'oak' }));

		expect(engine.getResultCount()).toBe(599);
	});
});

describe('TextInvertedIndex — catching up with in-place changes', () => {
	/**
	 * A store keyed by id, an index over it, and a way to change it.
	 *
	 * @param count - How many notes
	 * @returns Them
	 */
	function fixture(count: number): {
		apply: (changes: { remove?: string[]; upsert?: Note[] }) => void;
		index: TextInvertedIndex<Note>;
	} {
		const store = new InternalStore<Note>(notes(count), (note) => note.id);
		const dispatcher = new Dispatcher(store);

		return {
			apply: (changes) => {
				dispatcher.apply({ payload: { changes }, type: 'SOURCE_CHANGES_APPLIED' });
			},
			index: new TextInvertedIndex<Note>(store, (note) => note.text),
		};
	}

	it('is ready once caught up, not before', () => {
		const { apply, index } = fixture(3);

		index.queryAllWords(['oak']);
		apply({ remove: ['n0'] });

		expect(index.isReady).toBe(false);
		expect(index.queryAllWords(['oak']).toArray()).toEqual([1, 2]);
		expect(index.isReady).toBe(true);
	});

	it('drops a word whose last item left, and adds the words a new item brings', () => {
		const { apply, index } = fixture(2);

		index.queryAllWords(['oak']);
		index.queryFuzzyCandidates(['oak'], 1);
		apply({ remove: ['n1'], upsert: [{ id: 'n7', kind: 'odd', text: 'plum' }] });

		expect(index.queryAllWords(['1']).toArray()).toEqual([]);
		expect(index.queryAllWords(['plum']).toArray()).toEqual([2]);
		expect(index.queryFuzzyCandidates(['plu', 'lum'], 2)).toEqual([2]);
	});

	it('rebuilds when the log no longer reaches back to where it stood', () => {
		const { apply, index } = fixture(2);

		index.queryAllWords(['oak']);
		for (let i = 0; i < 3; i++) {
			apply({ upsert: [{ id: 'n0', kind: 'even', text: `word${i}` }] });
		}

		expect(index.queryAllWords(['word2']).toArray()).toEqual([0]);
		expect(index.queryAllWords(['oak']).toArray()).toEqual([1]);
	});
});

describe('applySourceChanges — rules over arrays and sets', () => {
	it('rechecks an array-field rule for a changed item', () => {
		const engine = new FilterEngine<{ id: number; tags: string[] }>({
			acceleration: { bitmap: 'on' },
			itemKey: (item) => item.id,
			sourceData: [{ id: 1, tags: ['a'] }, { id: 2, tags: ['b'] }],
		});

		engine.addRule('tags', inSet('tags', ['a']));
		engine.applySourceChanges({ upsert: [{ id: 2, tags: ['a', 'b'] }] });

		expect(engine.getResults().map((item) => item.id)).toEqual([1, 2]);
	});
});
