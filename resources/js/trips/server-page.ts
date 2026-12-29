// What a trip page does to show a trip the server holds (`pages/Trip.vue` for the owner, `pages/SharedTrip.vue` for a code): one
// read of the trip, which the policy answers (`GET /account/trips/{uuid}` or `GET /api/shared/{code}`), then the trip opened in
// the viewer, which the trip view shows. The page is told the address and which credentials the read carries: a code's read
// carries none, as the route itself takes none (`docs/app-api.md`, "By link or view code"), so a signed-in visitor opening a link
// reads what anyone does.
//
// What the page can be in: reading (`loading`), showing the trip (`ready`), the trip not there (`gone`: a withdrawn code, a
// deleted trip), a trip with no point to show (`empty`), or any other failure (`failed`: no network, a server error, a body that
// is not a trip, a core that stopped). A refusal says no more than that: the page cannot tell why a
// code is dead, nor does it need to.
import { createShareClock, shareDeadline, type ShareClock } from './deadline';
import { shallowRef, type ShallowRef } from 'vue';
import type { Reply } from '../record/sync';
import type { Viewer } from '../gpx/viewer';
import { gpxFromTrack, parseServerTrip, type TripAnswer } from './server-trip';

/**
 * How long a read waits for the server to begin its answer. A lost connection often hangs instead of failing, and a browser gives
 * it minutes: this long, and the page can offer to try again. A long trip that is on its way is not hurried.
 */
const ANSWER_MS = 30_000;

export type ServerPageState = 'loading' | 'ready' | 'gone' | 'empty' | 'failed';

export interface ServerPage {
    state: ShallowRef<ServerPageState>;
    /** The trip as the answer had it, once read: the share's GPX flag is here. */
    trip: ShallowRef<TripAnswer | null>;
    /** When the share the trip is read by ends: from then on the trip is `gone`, whatever the page was in. */
    clock: ShareClock;
    /** Reads the trip and opens it in the viewer. Safe to call again after a failure. */
    load(): Promise<void>;
    /** The page is left: an answer that is still on its way opens nothing. */
    dispose(): void;
}

export interface ServerPageOptions {
    /** Where the trip is read from. */
    url: string;
    credentials: RequestCredentials;
    viewer: Pick<Viewer, 'state' | 'openServer'>;
    /** What a trip with no name of its own is shown as. */
    fallbackName: string;
    fetch?: typeof fetch;
    /**
     * The reader owns the trip, so it stays though what it was read by runs out: the apps open the 3D view of one's own trip
     * with a code that works for ten minutes, which is time to open the page and says nothing of how long to look at it.
     */
    ownView?: boolean;
    /** Owner pages share the sheet's expected-account and one-shot deletion guard. */
    readOwner?: () => Promise<Reply>;
}

export function createServerPage({
    url,
    credentials,
    viewer,
    fallbackName,
    ownView = false,
    fetch: send = fetch,
    readOwner,
}: ServerPageOptions): ServerPage {
    const state = shallowRef<ServerPageState>('loading');
    const trip = shallowRef<TripAnswer | null>(null);
    let gone = false;
    /** The read that is on its way: given up when nothing answers it, or when the page is left. */
    let reading: AbortController | undefined;
    const clock = createShareClock(() => {
        gone = true;
        trip.value = null;
        state.value = 'gone';
    });

    /** The read: the trip, `'gone'` for a `404`, or `null` for anything else. */
    async function read(): Promise<TripAnswer | 'gone' | null> {
        if (readOwner) {
            const reply = await readOwner();
            if (reply.status === 404) return 'gone';
            return reply.status === 200 ? parseServerTrip(reply.body) : null;
        }
        const started = Date.now();
        const mine = (reading = new AbortController());
        const limit = setTimeout(() => mine.abort(), ANSWER_MS);
        let response: Response;
        try {
            response = await send(url, { headers: { Accept: 'application/json' }, credentials, signal: mine.signal });
        } catch {
            return null;
        } finally {
            clearTimeout(limit);
        }
        if (response.status === 404) return 'gone';
        if (!response.ok) return null;
        const remaining = response.headers?.get('X-Share-Remaining-Ms');
        clock.hear(remaining == null || ownView ? Infinity : shareDeadline(started, remaining), started);
        try {
            return parseServerTrip(await response.json());
        } catch {
            return null;
        }
    }

    async function load() {
        state.value = 'loading';
        const found = await read();
        // The page was left while the answer was on its way: nothing is shown, and the state is not touched.
        if (gone) return;
        if (found === 'gone') return void (state.value = 'gone');
        if (!found) return void (state.value = 'failed');
        trip.value = found;
        if (found.track.count === 0) return void (state.value = 'empty');

        await viewer.openServer(
            found.name ?? fallbackName,
            gpxFromTrack(found.name ?? fallbackName, found.track, found.places),
        );
        if (gone) return;
        state.value = viewer.state.value.status === 'ready' ? 'ready' : 'failed';
    }

    return {
        state,
        trip,
        clock,
        load,
        dispose() {
            clock.stop();
            gone = true;
            reading?.abort();
        },
    };
}
