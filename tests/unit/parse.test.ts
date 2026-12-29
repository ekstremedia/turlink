// The reader the worker runs: when the module is fetched, how often, and what a visitor is told when it cannot be.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';
import { createReader } from '../../resources/js/gpx/parse';
import { recordedWalk } from '../../resources/js/gpx/recorded-walk';
import { MAX_FILE_BYTES } from '../../resources/js/gpx/problems';
import { gpxFromTrack } from '../../resources/js/trips/server-trip';
import { bytesOf, fixtureText } from './support';

const wasm = readFileSync('resources/wasm/turlink_core.wasm');
const ok = () => new Response(wasm);
/** A `fetch` that answers from the list, one answer a call, and counts its calls. */
const fetching = (...answers: Array<() => Response | Promise<Response>>) => {
    let call = 0;
    return vi.fn(async () => answers[Math.min(call++, answers.length - 1)]!()) as unknown as typeof fetch & {
        mock: { calls: unknown[][] };
    };
};

describe('createReader', () => {
    it('measures every recorded fix and offers the same GPS corrections as the equivalent GPX', async () => {
        const reader = createReader('/core.wasm', fetching(ok));
        const name = 'Ås & myr';
        const count = 800;
        const track = {
            count,
            lat: Array.from({ length: count }, (_, i) => 61.5 + i * 0.00009),
            lon: Array.from({ length: count }, (_, i) => (i % 30 === 10 ? 8.82 : 8.8)),
            ele: Array.from({ length: count }, (_, i) => (i % 7 ? 1000 + i / 100 : null)),
            t: Array.from({ length: count }, (_, i) => Date.UTC(2026, 6, 4, 6) + i * 3000 + 15),
            starts: [450, 599],
        };
        const fromFile = await reader.read(gpxFromTrack(name, track));
        expect(fromFile.ok && fromFile.moreSuggestions).toBe(true);
        const packed = recordedWalk(name, track);
        expect(packed.fixes.byteLength).toBe(40 * count + new TextEncoder().encode(name).length);
        const measured = await reader.read(packed);
        expect(measured).toEqual(fromFile);
        expect(reader.edit({ op: 'delete', at: 2 })).toEqual({ ok: false, code: 'no_file' });
        expect(reader.exportGpx()).toEqual({ ok: false, code: 'no_file' });
    });

    it('refuses broken recorded input and does not treat an uploaded binary as a recording', async () => {
        const reader = createReader('/core.wasm', fetching(ok));
        const packed = recordedWalk('', { count: 1, t: [0], lat: [60], lon: [9], ele: [null], starts: [] });
        expect((await reader.read(packed.fixes)).ok).toBe(false);
        expect((await reader.read({ ...packed, fixes: packed.fixes.slice(1) })).ok).toBe(false);
        expect((await reader.read({ ...packed, nameLength: 99 })).ok).toBe(false);
        expect((await reader.read({ ...packed, fixes: new ArrayBuffer(0) })).ok).toBe(false);
        expect((await reader.read(packed)).ok).toBe(true);
    });

    it('asks for nothing until a file is on its way', () => {
        const fetched = fetching(ok);

        createReader('/core.wasm', fetched);

        expect(fetched).not.toHaveBeenCalled();
    });

    it('fetches the module once, however many files and prepares, and reads each file', async () => {
        const fetched = fetching(ok);
        const reader = createReader('/core.wasm', fetched);

        reader.prepare();
        reader.prepare();
        const first = await reader.read(bytesOf(fixtureText('loop')));
        const second = await reader.read(bytesOf(fixtureText('spain')));

        expect([first.ok, second.ok]).toEqual([true, true]);
        expect(fetched.mock.calls).toEqual([['/core.wasm']]);
    });

    it('fetches at the first read when nobody prepared it', async () => {
        const fetched = fetching(ok);

        const result = await createReader('/core.wasm', fetched).read(bytesOf(fixtureText('loop')));

        expect(result.ok).toBe(true);
        expect(fetched).toHaveBeenCalledTimes(1);
    });

    it('says the core is unavailable when the module cannot be fetched, and tries again for the next file', async () => {
        const fetched = fetching(() => new Response('gone', { status: 500 }), ok);
        const reader = createReader('/core.wasm', fetched);

        expect(await reader.read(bytesOf(fixtureText('loop')))).toEqual({ ok: false, code: 'core_unavailable' });
        // A second try is a second request: a visitor who was offline for a moment is not stuck.
        expect((await reader.read(bytesOf(fixtureText('loop')))).ok).toBe(true);
        expect(fetched).toHaveBeenCalledTimes(2);
    });

    it('says the core is unavailable when the network fails outright, and when the answer is not a module', async () => {
        const offline = createReader(
            '/core.wasm',
            fetching(() => Promise.reject(new TypeError('Failed to fetch'))),
        );
        const html = createReader(
            '/core.wasm',
            fetching(() => new Response('<html></html>')),
        );

        for (const reader of [offline, html]) {
            expect(await reader.read(bytesOf('<gpx/>'))).toEqual({ ok: false, code: 'core_unavailable' });
        }
    });

    it('does not leave an unhandled rejection behind when only prepare was asked and the fetch failed', async () => {
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        try {
            createReader(
                '/core.wasm',
                fetching(() => Promise.reject(new Error('blocked'))),
            ).prepare();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it('hands a refusal of the core on as it is', async () => {
        const reader = createReader('/core.wasm', fetching(ok));

        expect(await reader.read(bytesOf(fixtureText('doctype')))).toEqual({
            ok: false,
            code: 'unsupported_doctype',
        });
    });
});

describe('editing the file that was read', () => {
    it('edits the file read last, in the instance that read it', async () => {
        const reader = createReader('/core.wasm', fetching(ok));
        const opened = await reader.read(bytesOf(fixtureText('loop')));

        const edited = reader.edit({ op: 'delete', at: 5 });

        expect(opened.ok && edited.ok && edited.track.pointCount).toBe(opened.ok ? opened.track.pointCount - 1 : -1);
        expect(reader.edit({ op: 'undo' }).ok).toBe(true);
    });

    it('has no file to edit before one is read, or after one was refused', async () => {
        const reader = createReader('/core.wasm', fetching(ok));
        expect(reader.edit({ op: 'undo' })).toEqual({ ok: false, code: 'no_file' });

        await reader.read(bytesOf(fixtureText('loop')));
        await reader.read(bytesOf(fixtureText('doctype')));

        // The refused file replaced the one before: its history is gone with it.
        expect(reader.edit({ op: 'undo' })).toEqual({ ok: false, code: 'no_file' });
    });

    it('lets the last file asked for be the open one, whichever answers first', async () => {
        const reader = createReader('/core.wasm', fetching(ok));
        const slow = reader.read(bytesOf(fixtureText('spain')));
        const last = reader.read(bytesOf(fixtureText('loop')));
        const [, opened] = await Promise.all([slow, last]);

        const edited = reader.edit({ op: 'delete', at: 5 });

        // 401 points in the loop, 240 in the spain fixture.
        expect(opened.ok && opened.track.pointCount).toBe(401);
        expect(edited.ok && edited.track.pointCount).toBe(400);
    });
});

describe('the size limit', () => {
    it('is 20 MB, checked before the file is read: the core would refuse a bigger one too, but only after it was in memory', () => {
        expect(MAX_FILE_BYTES).toBe(20 * 1024 * 1024);
    });
});
