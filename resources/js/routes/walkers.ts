// Unlike an area search the public overview is identical for every visitor. Keep it in memory
// for one minute at most, including when the network disappears or the page goes to sleep.
import type { Spot } from '../map/route-layer';
import { DEADLINE_MS, readJson } from './client';
import { walkerMap } from './contract';

// Several thousand simplified lines can exceed the limit for one full route.
// Bound the decoded overview independently of the limits for individual previews and lines.
const OVERVIEW_BYTES = 8 << 20;

/** Read an approved set of lines without sending a position, session or referring map link. */
export async function walkerLines(may: () => Promise<boolean>, signal: AbortSignal): Promise<Spot[]> {
    try {
        if (!(await may()) || signal.aborted) return [];
        const reply = await fetch('/api/routes/walkers', {
            signal: AbortSignal.any([signal, AbortSignal.timeout(DEADLINE_MS)]),
            mode: 'same-origin',
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
        });
        if (!reply.ok) {
            await reply.body?.cancel();
            return [];
        }
        const data = await readJson(reply, OVERVIEW_BYTES);
        if (!walkerMap(data) || !(await may()) || signal.aborted) return [];
        return data.routes.map(({ id, name, activity, grade, total_m, community_revision, walker_path }) => ({
            id,
            name,
            grade,
            length_m: total_m,
            lon: walker_path[0]![0],
            lat: walker_path[0]![1],
            walker: { revision: community_revision, line: walker_path, activity },
        }));
    } catch {
        return [];
    }
}
