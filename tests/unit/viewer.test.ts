// The viewer's state: what each way of opening a file leads to, in what order, and what it never does.
import { isReactive } from 'vue';
import { describe, expect, it, vi } from 'vite-plus/test';
import type { EditCommand, ParseResult } from '../../resources/js/gpx/core';
import { journalRecord } from '../../resources/js/gpx/journal-entry';
import type { Parser } from '../../resources/js/gpx/parser';
import { BLANK_GPX } from '../../resources/js/gpx/blank';
import { MAX_FILE_BYTES, WARNING_POINT_COUNT } from '../../resources/js/gpx/problems';
import { createViewer, EXAMPLE_URL } from '../../resources/js/gpx/viewer';
import { bytesOf, coreParser, fixtureTrack } from './support';
import { recordedWalk } from '../../resources/js/gpx/recorded-walk';

const loopTrack = await fixtureTrack('loop');
const gpxFile = (name = 'loop.gpx', text = '<gpx/>') => new File([text], name);
const textOf = (data: ArrayBuffer) => new TextDecoder().decode(data);

/** A parser whose answers the test decides, one call at a time, and which records when it was told a file was coming. */
function fakeParser() {
    const calls: Array<{ text: string; answer: (result: ParseResult) => void }> = [];
    const edits: Array<{ command: EditCommand; answer: (result: ParseResult) => void }> = [];
    const events: string[] = [];
    const parser: Parser = {
        warm: () => {},
        dispose: () => {},
        prepare: () => void events.push('prepare'),
        parse: (bytes) =>
            new Promise((answer) => {
                events.push('parse');
                calls.push({ text: 'fixes' in bytes ? 'recorded' : textOf(bytes), answer });
            }),
        restore: (bytes) =>
            new Promise((answer) => {
                events.push('restore');
                calls.push({ text: textOf(bytes), answer });
            }),
        edit: (command) =>
            new Promise((answer) => {
                events.push('edit');
                edits.push({
                    command,
                    answer: (result) => answer(result.ok ? { ...result, journal: journalRecord(command) } : result),
                });
            }),
        exportGpx: () => Promise.resolve({ ok: false, code: 'no_file' }),
    };
    return { parser, calls, edits, events };
}

describe('openFile', () => {
    it('goes from loading to ready, with the track kept raw', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);

        const opening = viewer.openFile(gpxFile('loop.gpx', '<gpx>text</gpx>'));
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(viewer.state.value).toEqual({ status: 'loading', name: 'loop.gpx' });
        expect(calls[0]!.text).toBe('<gpx>text</gpx>');

        calls[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await opening;
        expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'loop.gpx', manyPoints: false });
    });

    it('tells the parser a file is coming before it has read the file, so the module is fetched meanwhile', async () => {
        const { parser, events } = fakeParser();
        const viewer = createViewer(parser);
        let finishReading: (bytes: ArrayBuffer) => void = () => {};
        const slow = gpxFile('slow.gpx');
        slow.arrayBuffer = () => new Promise((resolve) => (finishReading = resolve));

        void viewer.openFile(slow);

        // Still reading the file: the parser already knows, and has no file yet.
        expect(events).toEqual(['prepare']);
        finishReading(bytesOf('<gpx/>'));
        await vi.waitFor(() => expect(events).toEqual(['prepare', 'parse']));
    });

    it('does not tell the parser about a file that is too large', async () => {
        const { parser, events } = fakeParser();
        const viewer = createViewer(parser);
        const huge = gpxFile();
        Object.defineProperty(huge, 'size', { value: MAX_FILE_BYTES + 1 });

        await viewer.openFile(huge);

        expect(events).toEqual([]);
    });

    it('refuses a file over the limit by its size, without reading it', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);
        const huge = gpxFile();
        const read = vi.spyOn(huge, 'arrayBuffer');
        Object.defineProperty(huge, 'size', { value: MAX_FILE_BYTES + 1 });

        await viewer.openFile(huge);

        expect(viewer.state.value).toEqual({ status: 'error', problem: 'too_large' });
        expect(read).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
    });

    it('accepts a file of exactly the limit', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);
        const exact = gpxFile();
        Object.defineProperty(exact, 'size', { value: MAX_FILE_BYTES });

        void viewer.openFile(exact);

        await vi.waitFor(() => expect(calls).toHaveLength(1));
    });

    it('turns a parser answer into the problem it stands for, the core failing included', async () => {
        for (const code of ['not_gpx', 'unsupported_doctype', 'core_unavailable', 'core_crashed']) {
            const { parser, calls } = fakeParser();
            const viewer = createViewer(parser);

            const opening = viewer.openFile(gpxFile());
            await vi.waitFor(() => expect(calls).toHaveLength(1));
            calls[0]!.answer({ ok: false, code });
            await opening;

            expect(viewer.state.value).toEqual({ status: 'error', problem: code });
        }
    });

    it('warns above 100,000 points and not at 100,000', async () => {
        for (const [count, warns] of [
            [WARNING_POINT_COUNT, false],
            [WARNING_POINT_COUNT + 1, true],
        ] as const) {
            const { parser, calls } = fakeParser();
            const viewer = createViewer(parser);

            const opening = viewer.openFile(gpxFile());
            await vi.waitFor(() => expect(calls).toHaveLength(1));
            calls[0]!.answer({
                ok: true,
                track: { ...loopTrack, pointCount: count },
                suggestions: [],
                moreSuggestions: false,
            });
            await opening;

            expect(viewer.state.value).toMatchObject({ status: 'ready', manyPoints: warns });
        }
    });

    it('lets the last file win when one is opened while another is loading', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);

        const first = viewer.openFile(gpxFile('first.gpx'));
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        const second = viewer.openFile(gpxFile('second.gpx'));
        await vi.waitFor(() => expect(calls).toHaveLength(2));

        calls[1]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await second;
        calls[0]!.answer({ ok: false, code: 'empty' });
        await first;

        expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'second.gpx' });
    });

    it('does not hand a file to the parser when another was chosen while it was being read', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);
        let finishReading: (bytes: ArrayBuffer) => void = () => {};
        const slow = gpxFile('slow.gpx');
        slow.arrayBuffer = () => new Promise((resolve) => (finishReading = resolve));

        const first = viewer.openFile(slow);
        const second = viewer.openFile(gpxFile('second.gpx', '<gpx>second</gpx>'));
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        finishReading(bytesOf('<gpx>slow, and big</gpx>'));
        await first;

        // Only the second file ever reached the parser.
        expect(calls.map((call) => call.text)).toEqual(['<gpx>second</gpx>']);
        calls[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await second;
        expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'second.gpx' });
    });

    it('says the file could not be read when the parser itself fails', async () => {
        const parser: Parser = {
            warm: () => {},
            prepare: () => {},
            dispose: () => {},
            parse: () => Promise.reject(new Error('chunk gone')),
            restore: () => Promise.reject(new Error('chunk gone')),
            edit: () => Promise.reject(new Error('chunk gone')),
            exportGpx: () => Promise.reject(new Error('chunk gone')),
        };
        const viewer = createViewer(parser);

        await viewer.openFile(gpxFile());

        expect(viewer.state.value).toEqual({ status: 'error', problem: 'unreadable' });
    });

    it('says the file could not be read when reading it fails', async () => {
        const { parser } = fakeParser();
        const viewer = createViewer(parser);
        const broken = gpxFile();
        broken.arrayBuffer = () => Promise.reject(new Error('gone'));

        await viewer.openFile(broken);

        expect(viewer.state.value).toEqual({ status: 'error', problem: 'unreadable' });
    });
});

describe('openExample', () => {
    it('reads the bytes it fetches and shows them under the name it is given', async () => {
        const { parser, calls, events } = fakeParser();
        const viewer = createViewer(parser, async () => bytesOf('<gpx>example</gpx>'));

        const opening = viewer.openExample('Example trip');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(events).toEqual(['prepare', 'parse']);
        expect(calls[0]!.text).toBe('<gpx>example</gpx>');
        calls[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await opening;

        expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'Example trip' });
    });

    it('says so when the example cannot be fetched', async () => {
        const viewer = createViewer(fakeParser().parser, () => Promise.reject(new Error('offline')));

        await viewer.openExample('Example trip');

        expect(viewer.state.value).toEqual({ status: 'error', problem: 'example_failed' });
    });

    it('fetches only our own static file, with a plain GET', async () => {
        const fetched = vi.fn(async () => new Response('<gpx/>'));
        vi.stubGlobal('fetch', fetched);
        try {
            const { parser, calls } = fakeParser();
            const viewer = createViewer(parser);

            void viewer.openExample('Example trip');
            await vi.waitFor(() => expect(calls).toHaveLength(1));

            expect(EXAMPLE_URL).toBe('/examples/trollstien.gpx');
            expect(fetched.mock.calls).toEqual([[EXAMPLE_URL]]);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('treats an error answer from the server as a failure', async () => {
        vi.stubGlobal('fetch', async () => new Response('nope', { status: 404 }));
        try {
            const viewer = createViewer(fakeParser().parser);

            await viewer.openExample('Example trip');

            expect(viewer.state.value).toEqual({ status: 'error', problem: 'example_failed' });
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('openDrawing', () => {
    it('opens the blank document, with no request and no file read, shown under the name it is given', async () => {
        const fetched = vi.fn();
        vi.stubGlobal('fetch', fetched);
        try {
            const { parser, calls, events } = fakeParser();
            const viewer = createViewer(parser, () =>
                Promise.reject(new Error('the example is not fetched for a drawing')),
            );
            const told: string[] = [];
            viewer.listen((event) => void told.push(event.type === 'opened' ? `opened ${event.from}` : event.type));

            const opening = viewer.openDrawing('Drawn route');
            await vi.waitFor(() => expect(calls).toHaveLength(1));
            expect(events).toEqual(['prepare', 'parse']);
            expect(calls[0]!.text).toBe(BLANK_GPX);
            calls[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
            await opening;

            expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'Drawn route' });
            expect(told).toEqual(['loading', 'opened drawn']);
            expect(fetched).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('openServer', () => {
    it('opens all the recorded samples in a long walk without retaining a local original or allowing file edits', async () => {
        const viewer = createViewer(coreParser());
        const count = 20_001;
        const line = {
            count,
            lat: Array.from({ length: count }, (_, i) => 60 + i * 0.00001),
            lon: Array<number>(count).fill(9),
            ele: Array<null>(count).fill(null),
            t: Array.from({ length: count }, (_, i) => 10_000 * i),
            starts: [3, 7_000, count - 1],
        };
        await viewer.openServer('Åsen', recordedWalk('Åsen', line));
        expect(viewer.state.value).toMatchObject({
            status: 'ready',
            original: undefined,
            track: { title: 'Åsen', pointCount: count, starts: [0, ...line.starts] },
        });
        expect(await viewer.edit({ op: 'delete', at: 1 })).toEqual({ ok: false, code: 'no_file' });
    });

    it('opens the document it is given as a trip of that name, with no request and no file read', async () => {
        const fetched = vi.fn();
        vi.stubGlobal('fetch', fetched);
        try {
            const { parser, calls, events } = fakeParser();
            const viewer = createViewer(parser);
            const told: string[] = [];
            viewer.listen((event) => void told.push(event.type === 'opened' ? `opened ${event.from}` : event.type));

            const opening = viewer.openServer('Storetoppen', bytesOf('<gpx>from the server</gpx>'));
            await vi.waitFor(() => expect(calls).toHaveLength(1));
            // The module is asked for first, as for a file, so that it travels while the document is handed over.
            expect(events).toEqual(['prepare', 'parse']);
            expect(viewer.state.value).toEqual({ status: 'loading', name: 'Storetoppen' });
            expect(calls[0]!.text).toBe('<gpx>from the server</gpx>');
            calls[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
            await opening;

            expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'Storetoppen' });
            // What keeps a changed trip on the device is told it came from the server: it keeps nothing of it.
            expect(told).toEqual(['loading', 'opened server']);
            expect(fetched).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('says the trip is unreadable when the core refuses it', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);

        const opening = viewer.openServer('x', bytesOf('<gpx/>'));
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        calls[0]!.answer({ ok: false, code: 'not_gpx' });
        await opening;

        expect(viewer.state.value).toEqual({ status: 'error', problem: 'not_gpx' });
    });
});

describe('what the viewer never does', () => {
    it('makes no request and stores nothing when it opens a file', async () => {
        const requests = vi.fn();
        vi.stubGlobal('fetch', requests);
        vi.stubGlobal('XMLHttpRequest', requests);
        const beacon = vi.fn();
        Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
        try {
            // The parser is a stand-in here: the one request the page makes for a file is the core's
            // module, in the worker (tests/unit/parse.test.ts, and the browser test that pins it).
            const { parser, calls } = fakeParser();
            const viewer = createViewer(parser);

            const opening = viewer.openFile(gpxFile());
            await vi.waitFor(() => expect(calls).toHaveLength(1));
            calls[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
            await opening;

            expect(requests).not.toHaveBeenCalled();
            expect(beacon).not.toHaveBeenCalled();
            expect([localStorage.length, sessionStorage.length, document.cookie]).toEqual([0, 0, '']);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

describe('edit', () => {
    /** A viewer with the loop open, and the parser's edit calls waiting for the test to answer them. */
    async function open() {
        const stack = fakeParser();
        const viewer = createViewer(stack.parser);
        const opening = viewer.openFile(gpxFile());
        await vi.waitFor(() => expect(stack.calls).toHaveLength(1));
        stack.calls[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await opening;
        const edited = { ...loopTrack, edit: { ...loopTrack.edit, undo: 1 } };
        return { ...stack, viewer, edited };
    }
    const ready = (viewer: ReturnType<typeof createViewer>) => {
        const state = viewer.state.value;
        if (state.status !== 'ready') throw new Error(`not ready: ${state.status}`);
        return state;
    };

    it('shows the edited trip as the same file, with the track kept raw', async () => {
        const { viewer, edits, edited } = await open();
        const file = ready(viewer).file;

        const doing = viewer.edit({ op: 'delete', at: 3 });
        await vi.waitFor(() => expect(edits).toHaveLength(1));
        expect(edits[0]!.command).toEqual({ op: 'delete', at: 3 });
        edits[0]!.answer({ ok: true, track: edited, suggestions: [], moreSuggestions: false });

        expect(await doing).toEqual({ ok: true });
        expect(ready(viewer).track).toBe(edited);
        expect(ready(viewer).file).toBe(file);
        expect(isReactive(ready(viewer).track)).toBe(false);
    });

    const spike = {
        first: 3,
        count: 1,
        offsetM: 1500,
        basis: 'speed' as const,
        distanceChangeM: -3000,
        ascentChangeM: 0,
        descentChangeM: null,
    };

    it('keeps the suggestions beside the track: new ones with every answer, and the same track when one is turned down', async () => {
        const { viewer, edits, edited } = await open();
        expect(ready(viewer).suggestions).toEqual([]);

        const accepting = viewer.edit({ op: 'delete', at: 3 });
        await vi.waitFor(() => expect(edits).toHaveLength(1));
        edits[0]!.answer({ ok: true, track: edited, suggestions: [spike], moreSuggestions: true });
        await accepting;
        expect(ready(viewer).suggestions).toEqual([spike]);
        expect(ready(viewer).moreSuggestions).toBe(true);

        // Turning one down changes the suggestions and not the trip: the very same track object stays, so the
        // map and the graphs, which draw again for a new one, are not asked to.
        const before = ready(viewer).track;
        const rejecting = viewer.edit({ op: 'reject', at: 3 });
        await vi.waitFor(() => expect(edits).toHaveLength(2));
        expect(edits[1]!.command).toEqual({ op: 'reject', at: 3 });
        edits[1]!.answer({ ok: true, track: { ...edited }, suggestions: [], moreSuggestions: false });
        expect(await rejecting).toEqual({ ok: true });
        expect(ready(viewer).suggestions).toEqual([]);
        expect(ready(viewer).moreSuggestions).toBe(false);
        expect(ready(viewer).track).toBe(before);
    });

    it('leaves the trip as it was when the edit is refused, and says why', async () => {
        const { viewer, edits } = await open();
        const before = ready(viewer);

        const doing = viewer.edit({ op: 'undo' });
        await vi.waitFor(() => expect(edits).toHaveLength(1));
        edits[0]!.answer({ ok: false, code: 'nothing_to_do' });

        expect(await doing).toEqual({ ok: false, code: 'nothing_to_do' });
        expect(viewer.state.value).toBe(before);
    });

    it('does the edits one after the other, in the order they were asked for', async () => {
        const { viewer, edits, edited } = await open();

        const first = viewer.edit({ op: 'delete', at: 1 });
        const second = viewer.edit({ op: 'delete', at: 2 });
        await vi.waitFor(() => expect(edits).toHaveLength(1));
        // The second is not sent until the first has been answered.
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(edits).toHaveLength(1);

        edits[0]!.answer({ ok: true, track: edited, suggestions: [], moreSuggestions: false });
        await first;
        await vi.waitFor(() => expect(edits).toHaveLength(2));
        expect(edits.map((edit) => edit.command)).toEqual([
            { op: 'delete', at: 1 },
            { op: 'delete', at: 2 },
        ]);
        edits[1]!.answer({
            ok: true,
            track: { ...edited, edit: { ...edited.edit, undo: 2 } },
            suggestions: [],
            moreSuggestions: false,
        });
        expect((await second).ok).toBe(true);
        expect(ready(viewer).track.edit.undo).toBe(2);
    });

    it('drops an answer for a file that is no longer the open one', async () => {
        const { viewer, edits, calls, edited } = await open();

        const doing = viewer.edit({ op: 'delete', at: 3 });
        await vi.waitFor(() => expect(edits).toHaveLength(1));
        const opening = viewer.openFile(gpxFile('other.gpx'));
        await vi.waitFor(() => expect(calls).toHaveLength(2));
        edits[0]!.answer({ ok: true, track: edited, suggestions: [], moreSuggestions: false });

        expect(await doing).toEqual({ ok: false, code: 'no_file' });
        expect(viewer.state.value).toMatchObject({ status: 'loading', name: 'other.gpx' });
        calls[1]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await opening;
        expect(ready(viewer).track).toBe(loopTrack);
    });

    it('has nothing to edit before a file is shown, or while one is loading', async () => {
        const { parser, edits, calls } = fakeParser();
        const viewer = createViewer(parser);

        expect(await viewer.edit({ op: 'undo' })).toEqual({ ok: false, code: 'no_file' });
        void viewer.openFile(gpxFile());
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(await viewer.edit({ op: 'undo' })).toEqual({ ok: false, code: 'no_file' });
        expect(edits).toHaveLength(0);
    });

    it('is an error of the file, as when reading, when the core stops while editing', async () => {
        const { viewer, edits } = await open();

        const doing = viewer.edit({ op: 'delete', at: 3 });
        await vi.waitFor(() => expect(edits).toHaveLength(1));
        edits[0]!.answer({ ok: false, code: 'core_crashed' });

        expect(await doing).toEqual({ ok: false, code: 'core_crashed' });
        expect(viewer.state.value).toEqual({ status: 'error', problem: 'core_crashed' });
    });

    it('says the file is not open when the parser itself fails', async () => {
        const { viewer, parser } = await open();
        parser.edit = () => Promise.reject(new Error('worker gone'));

        expect(await viewer.edit({ op: 'undo' })).toEqual({ ok: false, code: 'no_file' });
        expect(ready(viewer).status).toBe('ready');
    });

    it('gives each opening of a file its own number, so the page can tell a new file from an edit', async () => {
        const { viewer, calls } = await open();
        const first = ready(viewer).file;

        const opening = viewer.openFile(gpxFile());
        await vi.waitFor(() => expect(calls).toHaveLength(2));
        calls[1]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await opening;

        expect(ready(viewer).file).toBeGreaterThan(first);
    });
});

describe('what the viewer tells a listener', () => {
    /** A viewer with one file opened and a listener that records what it is told. */
    async function listening() {
        const stack = fakeParser();
        const viewer = createViewer(stack.parser, async () => new TextEncoder().encode('<gpx>example</gpx>').buffer);
        const told: Array<Record<string, unknown>> = [];
        const stop = viewer.listen((event) =>
            told.push(event.type === 'opened' ? { ...event, bytes: textOf(event.bytes) } : { ...event }),
        );
        return { ...stack, viewer, told, stop };
    }
    const answer = { ok: true as const, track: loopTrack, suggestions: [], moreSuggestions: false };

    it('says a file is loading, then that it is shown, with the bytes it was read from and where it came from', async () => {
        const { viewer, calls, told } = await listening();

        const opening = viewer.openFile(gpxFile('loop.gpx', '<gpx>text</gpx>'));
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(told).toEqual([{ type: 'loading' }]);
        calls[0]!.answer(answer);
        await opening;

        expect(told[1]).toMatchObject({ type: 'opened', name: 'loop.gpx', from: 'file', bytes: '<gpx>text</gpx>' });
    });

    it('says the example came from the example, and says nothing of a file that could not be read', async () => {
        const { viewer, calls, told } = await listening();

        const opening = viewer.openExample('Example');
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        calls[0]!.answer({ ok: false, code: 'unreadable' } as ParseResult);
        await opening;
        const again = viewer.openExample('Example');
        await vi.waitFor(() => expect(calls).toHaveLength(2));
        calls[1]!.answer(answer);
        await again;

        expect(told.filter((event) => event.type === 'opened')).toEqual([
            expect.objectContaining({ name: 'Example', from: 'example', bytes: '<gpx>example</gpx>' }),
        ]);
    });

    it('says which edit was made, once it was, and never says it of one that was refused', async () => {
        const { viewer, calls, edits, told } = await listening();
        const opening = viewer.openFile(gpxFile());
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        calls[0]!.answer(answer);
        await opening;
        told.length = 0;

        const done = viewer.edit({ op: 'delete', at: 3 });
        await vi.waitFor(() => expect(edits).toHaveLength(1));
        edits[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await done;
        const refused = viewer.edit({ op: 'delete', at: 4 });
        await vi.waitFor(() => expect(edits).toHaveLength(2));
        edits[1]!.answer({ ok: false, code: 'out_of_range' });
        await refused;

        expect(told).toEqual([
            {
                type: 'edited',
                file: expect.any(Number),
                command: { op: 'delete', at: 3 },
                journal: journalRecord({ op: 'delete', at: 3 }),
                empty: false,
            },
        ]);
    });

    it('says a file is loading when one is refused for its size, so a kept session ends', async () => {
        const { viewer, told } = await listening();
        const huge = gpxFile();
        Object.defineProperty(huge, 'size', { value: MAX_FILE_BYTES + 1 });

        await viewer.openFile(huge);

        expect(told).toEqual([{ type: 'loading' }]);
    });

    it('stops telling when the listener is taken away, and a listener that throws does not stop the viewer or the others', async () => {
        const { viewer, calls, told, stop } = await listening();
        const second = vi.fn();
        viewer.listen(() => {
            throw new Error('the listener is broken');
        });
        viewer.listen(second);
        stop();

        const opening = viewer.openFile(gpxFile());
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        calls[0]!.answer(answer);
        await opening;

        expect(told).toEqual([]);
        expect(second).toHaveBeenCalledTimes(2);
        expect(viewer.state.value.status).toBe('ready');
    });
});

describe('restore', () => {
    const answer = { ok: true as const, track: loopTrack, suggestions: [], moreSuggestions: false };

    it('shows a kept trip under its name as a trip that came from the device, with the bytes it was read from', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);
        const told: string[] = [];
        viewer.listen((event) => event.type === 'opened' && told.push(`${event.from}:${textOf(event.bytes)}`));

        const restoring = viewer.restore(
            'loop.gpx',
            new TextEncoder().encode('<gpx>kept</gpx>').buffer,
            new Float64Array(4),
        );
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        expect(viewer.state.value).toEqual({ status: 'loading', name: 'loop.gpx' });
        calls[0]!.answer(answer);

        expect(await restoring).toEqual({ ok: true });
        expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'loop.gpx' });
        expect(told).toEqual(['saved:<gpx>kept</gpx>']);
    });

    it('leaves the viewer idle, not in an error, when the trip cannot be restored, and says why', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);

        const restoring = viewer.restore('loop.gpx', new ArrayBuffer(1), new Float64Array(4));
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        calls[0]!.answer({ ok: false, code: 'journal_refused' } as ParseResult);

        expect(await restoring).toEqual({ ok: false, code: 'journal_refused' });
        expect(viewer.state.value).toEqual({ status: 'idle' });
    });

    it('says the core could not start when the parser itself fails', async () => {
        const { parser } = fakeParser();
        parser.restore = () => Promise.reject(new Error('worker gone'));
        const viewer = createViewer(parser);

        expect(await viewer.restore('loop.gpx', new ArrayBuffer(1), new Float64Array(4))).toEqual({
            ok: false,
            code: 'core_unavailable',
        });
        expect(viewer.state.value).toEqual({ status: 'idle' });
    });

    it('yields to a file the visitor chose meanwhile', async () => {
        const { parser, calls } = fakeParser();
        const viewer = createViewer(parser);

        const restoring = viewer.restore('kept.gpx', new ArrayBuffer(1), new Float64Array(4));
        await vi.waitFor(() => expect(calls).toHaveLength(1));
        const opening = viewer.openFile(gpxFile('chosen.gpx'));
        await vi.waitFor(() => expect(calls).toHaveLength(2));
        calls[1]!.answer(answer);
        await opening;
        calls[0]!.answer(answer);

        expect(await restoring).toEqual({ ok: false, code: 'superseded' });
        expect(viewer.state.value).toMatchObject({ status: 'ready', name: 'chosen.gpx' });
    });
});

describe('exportGpx', () => {
    const answer = { ok: true as const, track: loopTrack, suggestions: [], moreSuggestions: false };

    async function open() {
        const stack = fakeParser();
        const viewer = createViewer(stack.parser);
        const opening = viewer.openFile(gpxFile('loop.gpx'));
        await vi.waitFor(() => expect(stack.calls).toHaveLength(1));
        stack.calls[0]!.answer(answer);
        await opening;
        return { ...stack, viewer };
    }

    it('has nothing to write when no trip is open', async () => {
        const { parser } = fakeParser();

        expect(await createViewer(parser).exportGpx()).toEqual({ ok: false, code: 'no_file' });
    });

    it('writes the trip under the name of the file it was opened from', async () => {
        const { viewer, parser } = await open();
        const bytes = new TextEncoder().encode('<gpx/>').buffer as ArrayBuffer;
        parser.exportGpx = async () => ({ ok: true, bytes });

        expect(await viewer.exportGpx()).toEqual({ ok: true, bytes, name: 'loop.gpx' });
    });

    it('waits for the edits asked for before it, so the file has them', async () => {
        const { viewer, parser, edits } = await open();
        const order: string[] = [];
        parser.exportGpx = async () => (order.push('export'), { ok: false, code: 'no_file' });

        void viewer.edit({ op: 'delete', at: 3 });
        const written = viewer.exportGpx();
        await vi.waitFor(() => expect(edits).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(order).toEqual([]);
        edits[0]!.answer({ ok: true, track: loopTrack, suggestions: [], moreSuggestions: false });
        await written;

        expect(order).toEqual(['export']);
    });

    it('says the core stopped, and shows it, when the core did', async () => {
        const { viewer, parser } = await open();
        parser.exportGpx = async () => ({ ok: false, code: 'core_crashed' });

        expect(await viewer.exportGpx()).toEqual({ ok: false, code: 'core_crashed' });
        expect(viewer.state.value).toEqual({ status: 'error', problem: 'core_crashed' });
    });

    it('says no file when the parser itself fails', async () => {
        const { viewer, parser } = await open();
        parser.exportGpx = () => Promise.reject(new Error('worker gone'));

        expect(await viewer.exportGpx()).toEqual({ ok: false, code: 'no_file' });
        expect(viewer.state.value.status).toBe('ready');
    });
});
