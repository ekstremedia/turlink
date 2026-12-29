// Owner reads for the GPX picker. The list has no coordinates to draw, the preview is thinned,
// and only the final press asks for a GPX containing every recorded point.
import { accountGeneration, rememberAccount, rememberedAccountId } from '../account';
import { fileSafe } from '../record/format';
import { observeViewer } from '../record/observer';
import { accountOwner } from '../record/types';
import { parseListed, parseTrip, type Lines } from '../trips/api';
import { pointsOf, segmentsOf } from '../trips/reading';
import type { DeviceWalk } from './device-walks';
import { MAX_FILE_BYTES } from './problems';

/** Rows from the recorder keep their private read functions. Account rows have only a summary until selected. */
export type Walk = Pick<DeviceWalk, 'uuid' | 'name' | 'startedAtMs' | 'utcOffsetS' | 'distanceM'> & {
    device?: DeviceWalk;
};

/** No previous list, preview or pending import may outlive a change of account. */
export class WalkSessionChanged extends Error {}

const GPX = 'application/gpx+xml';

/**
 * Who is signed in now, and whether that still holds. After a login no page remembers an id until the map has opened, so
 * the id of `owner`, whom the server has named, may be written down later: that is the same person, not a change.
 */
function snapshot() {
    const generation = accountGeneration();
    const remembered = rememberedAccountId();
    const current = (owner: number | null) => {
        const now = rememberedAccountId();
        return generation === accountGeneration() && (now === remembered || (now !== null && now === owner));
    };
    return { generation, remembered, current };
}

/** The server reports a deletion only once. Retry for that exact owner if IndexedDB is busy. */
export async function removeDeleted(id: number) {
    try {
        const { idbStore } = await import('../record/store');
        await (await idbStore()).removeOwner(accountOwner(id));
    } catch {
        setTimeout(() => void removeDeleted(id), 5000);
    }
}

/** Stop the whole read on timeout, including a response whose body never finishes. */
async function read<T>(
    path: string,
    id: number | null,
    signal: AbortSignal,
    decode: (response: Response) => Promise<T>,
    guest?: T,
) {
    const request = new AbortController();
    const cancel = () => request.abort();
    signal.throwIfAborted();
    const { generation, remembered, current } = snapshot();
    const owner = id ?? remembered;
    // Nobody is named before `me` has answered: `walkSession` compares the answer itself.
    const changed = () => id !== null && !current(id);
    // A debounced preview can start after another tab has already signed in as somebody else.
    const ownsHint = () => current(owner) && (remembered === null || remembered === owner);
    const session =
        owner === null
            ? undefined
            : observeViewer(owner, generation, ownsHint, async () => {
                  if (ownsHint()) rememberAccount(false);
                  await removeDeleted(owner);
              });
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(cancel, path.endsWith('/gpx?plan=1') ? 60_000 : 15_000);
    try {
        const headers = new Headers({ Accept: path.endsWith('/gpx?plan=1') ? GPX : 'application/json' });
        if (id !== null) headers.set('X-Expected-Account', String(id));
        else headers.set('X-Deletion-Owner', String(remembered ?? 0));
        const response = await fetch('/account/' + path, {
            signal: request.signal,
            headers,
            credentials: 'same-origin',
            cache: 'no-store',
            redirect: 'error',
        });
        if (response.status === 401) {
            const body = await response.json().catch(() => null);
            const message = body?.message;
            if ((await session?.refused(message)) && ownsHint()) rememberAccount(false, 'expired');
            if (guest !== undefined && message === 'api.error.unauthenticated' && current(null)) return guest;
            throw new WalkSessionChanged();
        }
        session?.finish();
        if (response.status === 412 || changed()) throw new WalkSessionChanged();
        if (!response.ok) throw new Error('walk unavailable');
        const result = await decode(response);
        if (changed()) throw new WalkSessionChanged();
        return result;
    } finally {
        session?.finish();
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
    }
}

/** Discover the viewer on demand. Keep the handle for distinguishing a walker from their own visitor. */
export async function walkSession(signal: AbortSignal) {
    const { current } = snapshot();
    const viewer = await read(
        'me',
        null,
        signal,
        async (response): Promise<{ id: number; username?: string } | null> => {
            const body = await response.json();
            const owner = body?.user?.id;
            if (!Number.isSafeInteger(owner) || owner < 1) throw new Error('no viewer');
            const username = body.user.username;
            return { id: owner, username: typeof username === 'string' ? username : undefined };
        },
        null,
    );
    const id = viewer?.id ?? null;
    if (!current(id)) throw new WalkSessionChanged();
    return { id, username: viewer?.username, current: () => current(id) };
}

/** Read one page in recording order, even if every walk on this page is unfinished. */
export function walkPage(id: number, cursor: string | null, signal: AbortSignal) {
    const query = new URLSearchParams({ limit: '100' });
    if (cursor) query.set('cursor', cursor);
    return read('trips?' + query, id, signal, async (response) => {
        const body = await response.json();
        if (!Array.isArray(body?.trips)) throw new Error('missing walk list');
        const trips = body.trips.filter(
            (trip: { access?: string; totals?: { point_count?: number } }) =>
                trip?.access === 'owner' && (trip.totals?.point_count ?? 0) > 0,
        );
        const walks: Walk[] = parseListed({ ...body, trips }).filter((trip) => !trip.running);
        const next: string | null =
            typeof body.next_cursor === 'string' && body.next_cursor !== cursor ? body.next_cursor : null;
        return { walks, next };
    });
}

/** A preview can never be used as the file. Keep each recorded break visible. */
export async function previewWalk(walk: Walk, id: number | null, signal: AbortSignal): Promise<Lines> {
    if (walk.device) return walk.device.preview();
    if (id === null) throw new WalkSessionChanged();
    return read('trips/' + encodeURIComponent(walk.uuid) + '?max_points=500', id, signal, async (response) => {
        const trip = parseTrip(await response.json());
        if (trip?.access !== 'owner' || trip.uuid !== walk.uuid || trip.endedAtMs === null)
            throw new Error('invalid walk');
        return segmentsOf(pointsOf(trip));
    });
}

/** Ask for editable GPX with original recording data but without private or hidden-end places. */
export async function walkFile(walk: Walk, name: string, id: number | null, signal: AbortSignal): Promise<File> {
    if (walk.device) return walk.device.file(name);
    if (id === null) throw new WalkSessionChanged();
    return read('trips/' + encodeURIComponent(walk.uuid) + '/gpx?plan=1', id, signal, async (response) => {
        if (response.headers.get('content-type')?.split(';')[0] !== GPX) throw new Error('invalid walk file');
        if (Number(response.headers.get('content-length')) > MAX_FILE_BYTES) throw new RangeError();
        const blob = await response.blob();
        if (blob.size > MAX_FILE_BYTES) throw new RangeError();
        if (!blob.size) throw new Error('empty walk');
        return new File([blob], fileSafe(name) + '.gpx', { type: GPX });
    });
}
