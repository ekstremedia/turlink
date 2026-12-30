/**
 * The walks a worktree's site starts with (bin/example-data.mjs): Trollstien, whole or in part, on days counted back from
 * today so that the statistics have something in them. They go through the API as an app's do.
 */
import { readFileSync } from 'node:fs';

const day = 86_400_000;
/** Ids that nobody else makes. bin/copy-account.sh leaves walks with this beginning out of account. */
const id = (number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;

/** `from` and `to` are shares of the walk. */
const walks = [
    { id: id(1), owner: 'admin', name: 'Trollstien', daysAgo: 3, from: 0, to: 1 },
    { id: id(2), owner: 'admin', name: 'Kort tur på Trollstien', daysAgo: 24, from: 0, to: 0.4 },
    { id: id(3), owner: 'admin', name: 'Trollstien', daysAgo: 66, from: 0, to: 1 },
    { id: id(4), owner: 'tester', name: 'Trollstien', daysAgo: 5, from: 0, to: 1 },
    { id: id(5), owner: 'tester', name: 'Siste del av Trollstien', daysAgo: 38, from: 0.5, to: 1 },
    { id: id(6), owner: 'friend', name: 'Trollstien', daysAgo: 1, from: 0, to: 1, sharedWith: 'admin' },
];

/** Position, height and time of each point of the file. */
function recorded() {
    const gpx = readFileSync(new URL('../../gpx/Trollstien.gpx', import.meta.url), 'utf8');
    const point = /<trkpt lat="([\d.]+)" lon="([\d.]+)">\s*<ele>([\d.-]+)<\/ele>\s*<time>([^<]+)<\/time>/g;
    return Array.from(gpx.matchAll(point), ([, lat, lon, ele, time]) => ({
        lat: Number(lat),
        lon: Number(lon),
        ele: Number(ele),
        t: Date.parse(time),
    }));
}

/**
 * Sends the walks that are missing. `request(who, method, path, body, accept)` answers `{ status, data }` and fails on
 * any other status than a success or one of `accept`. Somebody who has walks of their own, such as a copied account,
 * gets none, and a walk that was deleted stays deleted.
 */
export async function sendWalks(request, names, now = Date.now()) {
    const track = recorded();
    for (const who of ['admin', 'tester', 'friend']) {
        const own = walks.filter((walk) => walk.owner === who);
        const { data } = await request(who, 'GET', '/trips');
        if (data.trips.some((trip) => !own.some((walk) => walk.id === trip.uuid))) continue;
        for (const walk of own) await sendWalk(request, names, track, walk, now);
    }
}

async function sendWalk(request, names, track, walk, now) {
    const { owner, sharedWith } = walk;
    const path = `/trips/${walk.id}`;
    const part = track.slice(Math.floor(walk.from * track.length), Math.ceil(walk.to * track.length));
    // Whole days, so that the walk keeps its time of day.
    const shift = (Math.floor(now / day) - walk.daysAgo - Math.floor(track[0].t / day)) * day;
    const points = part.map((point, seq) => ({ ...point, seq, t: point.t + shift }));

    const made = await request(owner, 'PUT', path, { started_at_ms: points[0].t, utc_offset_s: 3600 }, [404]);
    // Deleted, or there already. One that was interrupted goes on: the API takes a point it has once more.
    if (!made.data || made.data.trip.ended_at_ms !== undefined) return;
    for (let at = 0; at < points.length; at += 500)
        await request(owner, 'POST', `${path}/points`, { points: points.slice(at, at + 500) });
    await request(owner, 'PATCH', path, { name: walk.name, ended_at_ms: points.at(-1).t });
    if (!sharedWith) return;

    const { data } = await request(owner, 'GET', '/friends');
    const friend = data.friendships.find(({ user }) => user.username === names[sharedWith]);
    if (!friend) return;
    const { revision } = (await request(owner, 'GET', `${path}/unshared`)).data;
    const grant = { username: names[sharedWith], expected: null, hide_ends_m: 200, gpx: true, revision };
    await request(owner, 'PUT', `${path}/friend-share/${friend.id}`, grant);
}
