// A stand-in for the route catalogue with reviewed outings to follow (`docs/app-api.md`, "The route catalogue"), all of them made up:
// a round trip, a way out and back, and a way through that begins 2 km from where the person is; and two marked routes nobody has
// reviewed, a line and a loop. What is asked is counted, and a test says when an answer comes and what it is. The server's own answers are `tests/route_catalogue.rs`'s.
import type { BrowserContext, Page, Route } from '@playwright/test';
import { pathTile } from './path-tiles';

/** Route tests only use weather supplied by the page's own forecast fixture. */
export async function withoutForecast(context: BrowserContext) {
    await context.route(
        (url) => /^\/api\/(weather|radar)(\/|$)/.test(url.pathname),
        (route) => route.fulfill({ status: 204 }),
    );
}

/** Where the person stands: 10 m to the side of the round trip's last stretch, and as far from its start. */
export const HERE = { latitude: 61.6365, longitude: 8.3135, accuracy: 8 };
const DEGREE_M = 111_195;
const EAST_M = DEGREE_M * Math.cos((HERE.latitude * Math.PI) / 180);
export type Place = [number, number];
/** The place so many metres east and north of where the person stands. */
export const from = (east: number, north: number): Place => [
    HERE.longitude + east / EAST_M,
    HERE.latitude + north / DEGREE_M,
];

/** A line through corners given in metres, with a point about every `step` metres and a little of a path's unrest. */
export function through(corners: Array<[number, number]>, step = 12): Place[] {
    const line: Place[] = [from(...corners[0]!)];
    for (let at = 1; at < corners.length; at++) {
        const [[ax, ay], [bx, by]] = [corners[at - 1]!, corners[at]!];
        const long = Math.hypot(bx - ax, by - ay);
        const steps = Math.max(1, Math.round(long / step));
        for (let n = 1; n <= steps; n++) {
            const wave = n === steps ? 0 : Math.sin((n * Math.PI) / 4) * Math.min(6, long / 40);
            const [ox, oy] = [(-(by - ay) / long) * wave, ((bx - ax) / long) * wave];
            line.push(from(ax + ((bx - ax) * n) / steps + ox, ay + ((by - ay) * n) / steps + oy));
        }
    }
    return line;
}

const lengthOf = (line: Place[]) =>
    line.slice(1).reduce((sum, [lon, lat], at) => {
        const [x, y] = line[at]!;
        const east = (lon - x) * DEGREE_M * Math.cos((((lat + y) / 2) * Math.PI) / 180);
        return sum + Math.hypot(east, (lat - y) * DEGREE_M);
    }, 0);

export interface Made {
    n: number;
    name: string;
    finish: 'loop' | 'one_way' | 'return_same_way';
    /** A marked route, not an outing of one: it has no start and no direction, and a loop's finish says its shape alone. */
    marked?: boolean;
    /** The line as it is walked, the way back included. */
    line: Place[];
    turnsAt?: number;
    /** A marked route that branches: `line` is then these one after another, for its bounds and its picture alone. */
    branches?: Place[][];
    grade: string;
    access: string;
    evidence: string;
}

export const uuid = (n: number) => `0d6f0d0e-7a43-4a2c-9a39-${String(n).padStart(12, '0')}`;

const out = through([
    [40, -30],
    [260, -190],
    [420, -420],
    [700, -520],
]);
export const ROUND: Made = {
    n: 1,
    name: 'Øvelsesrunden',
    finish: 'loop',
    line: through([
        [0, 10],
        [0, 330],
        [380, 470],
        [640, 180],
        [420, 10],
        [0, 10],
    ]),
    grade: 'easy',
    access: 'parking',
    evidence: 'visited',
};
export const BACK: Made = {
    n: 2,
    name: 'Prøvestien',
    finish: 'return_same_way',
    line: [...out, ...out.slice(0, -1).reverse()],
    turnsAt: out.length - 1,
    grade: 'medium',
    access: 'another_trail',
    evidence: 'maintainer',
};
export const THROUGH: Made = {
    n: 3,
    name: 'Testveien',
    finish: 'one_way',
    line: through([
        [-1400, 1430],
        [-1100, 1000],
        [-560, 820],
        [-420, 420],
    ]),
    grade: 'demanding',
    access: 'public_transport',
    evidence: 'authority',
};

/** A marked line that begins far off and ends 20 m from where the person stands. */
export const MARKED: Made = {
    n: 4,
    name: 'Merkestien',
    marked: true,
    finish: 'one_way',
    line: through([
        [600, 800],
        [300, 400],
        [0, 20],
    ]),
    grade: 'easy',
    access: '',
    evidence: '',
};
const junction: Array<[number, number]> = [[0, 200]];
const branches = [
    through([[0, 0], ...junction]),
    through([...junction, [300, 500]]),
    // Towards the junction: the direction of a line means nothing.
    through([[-400, 450], ...junction]),
];
/** A marked route with a junction 200 m north of the person, who stands where the first of its three lines begins. */
export const NETWORK: Made = {
    n: 6,
    name: 'Merkenettet',
    marked: true,
    finish: 'one_way',
    branches,
    line: branches.flat(),
    grade: 'easy',
    access: '',
    evidence: '',
};
/** A marked loop with the person at the middle of its last side. */
export const RING: Made = {
    n: 5,
    name: 'Merkeringen',
    marked: true,
    finish: 'loop',
    line: through([
        [300, 0],
        [300, 300],
        [-300, 300],
        [-300, 0],
        [300, 0],
    ]),
    grade: 'easy',
    access: '',
    evidence: '',
};

export const notice = {
    attribution: '© Kartverket',
    licence_url: 'https://creativecommons.org/licenses/by/4.0/',
    source_url: 'https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen',
    source_updated: '2026-12-15T06:00:00Z',
};
const six = (value: number) => Number(value.toFixed(6));
const rounded = ([lon, lat]: Place): Place => [six(lon), six(lat)];

/** One place in `every` of a line, or fewer where that would be over `most`, and its last one. */
const coarse = (line: Place[], every: number, most: number) => {
    const step = Math.max(every, Math.ceil(line.length / most));
    return line.filter((_, at) => at % step === 0 || at === line.length - 1);
};

const boundsOf = ({ line }: Made) => {
    const lons = line.map(([lon]) => lon);
    const lats = line.map(([, lat]) => lat);
    return [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)].map(six);
};

/** What is told of a marked route nobody has reviewed. */
const markedSummary = (made: Made) => ({
    kind: 'route',
    id: uuid(made.n),
    label: 'named',
    name: made.name,
    activity: 'walking',
    special_types: [],
    grade_state: 'graded',
    grade: made.grade,
    shape: made.finish === 'loop' ? 'loop' : 'line',
    sections: 1,
    length_m: Math.round(lengthOf(made.line)),
    bounds: boundsOf(made),
    follow: true,
    // What the server says of one that branches: a client that does not know its lines goes on telling why not.
    ...(made.branches && {
        shape: 'network',
        length_m: undefined,
        follow: false,
        follow_reason: 'catalogue.follow.network',
        follow_lines: true,
    }),
});

function summary(made: Made) {
    const total = Math.round(lengthOf(made.line));
    return {
        kind: 'outing',
        id: uuid(made.n),
        route_id: uuid(made.n + 100),
        covers_route: true,
        label: 'named',
        name: made.name,
        activity: 'walking',
        special_types: [],
        grade_state: 'graded',
        grade: made.grade,
        shape: made.finish === 'loop' ? 'loop' : 'line',
        sections: 1,
        finish: made.finish,
        total_m: total,
        ...(made.finish === 'loop' ? {} : { one_way_m: made.turnsAt ? Math.round(total / 2) : total }),
        bounds: boundsOf(made),
        start: rounded(made.line[0]!),
        reviewed_on: '2026-12-20',
        follow: true,
    };
}
const drawingOf = (made: Made) => {
    const [west, south, east, north] = boundsOf(made) as [number, number, number, number];
    const size = Math.max((east - west) * EAST_M, (north - south) * DEGREE_M);
    return [
        coarse(made.line.slice(0, (made.turnsAt ?? made.line.length - 1) + 1), 6, 100).flatMap(([lon, lat]) => [
            Math.round((((lon - west) * EAST_M) / size) * 240),
            Math.round((((north - lat) * DEGREE_M) / size) * 240),
        ]),
    ];
};

type Answer = { status: number; message?: string; retryAfter?: number };

export interface Asked {
    /** Every request to the catalogue, as its path and query. */
    all: string[];
    /** The ones for a line to follow. */
    lines: string[];
    previews: string[];
    /** What is published now. */
    revision: string;
    /** What the next requests for a line are told instead of it. */
    refusals: Answer[];
    /** The paths of the outings' routes are on the map, and only these outings are in the list. */
    paths(listed: readonly Made[]): void;
    /** Changes what is told of an outing from now on. */
    tell(made: Made, change: Record<string, unknown>): void;
    /** Holds every line back until what this answers is called. */
    hold(): () => void;
}

export async function outings(page: Page, made: readonly Made[] = [ROUND, BACK, THROUGH]): Promise<Asked> {
    let held: Promise<void> | undefined;
    let listed: readonly Made[] | undefined;
    const changes = new Map<number, Record<string, unknown>>();
    const asked: Asked = {
        all: [],
        lines: [],
        previews: [],
        revision: '7',
        refusals: [],
        paths: (rows) => void (listed = rows),
        tell: ({ n }, change) => void changes.set(n, change),
        hold() {
            let release!: () => void;
            held = new Promise((resolve) => (release = resolve));
            return release;
        },
    };
    const told = (one: Made) => ({ ...(one.marked ? markedSummary(one) : summary(one)), ...changes.get(one.n) });
    // On the context, so that what the map's worker fetches is answered too.
    await page.context().route('**/api/routes/**', async (route: Route) => {
        const url = new URL(route.request().url());
        asked.all.push(url.pathname + url.search);
        const json = (body: object) => route.fulfill({ json: { revision: asked.revision, ...body } });
        if (url.pathname === '/api/routes/walkers') return route.fulfill({ json: { routes: [] } });
        if (url.pathname.endsWith('/reports')) return route.fulfill({ json: { reports: [] } });
        if (url.pathname.endsWith('/photos')) return route.fulfill({ json: { photos: [] } });
        if (url.pathname === '/api/routes/search') {
            const results = (listed ?? made).map((one) => ({
                ...told(one),
                starts_inside: true,
                marker: rounded(one.line[Math.floor(one.line.length / 3)]!),
                part: 0,
                drawing: drawingOf(one),
            }));
            return json({ results, total: results.length, notice });
        }
        // No paths are published here, unless a test says so.
        if (url.pathname === '/api/routes/map') {
            const tiles = { tiles: '/api/routes/map/first/{z}/{x}/{y}', minzoom: 9, maxzoom: 12 };
            return route.fulfill({ json: listed ? tiles : {} });
        }
        const [, , , id, what, z, x, y] = url.pathname.split('/');
        if (id === 'map') {
            const routes = made.map(({ n, name, line }) => ({ id: uuid(n + 100), name, line }));
            const body = pathTile(routes, +z!, +x!, +y!);
            return body
                ? route.fulfill({ body, contentType: 'application/vnd.mapbox-vector-tile' })
                : route.fulfill({ status: 204 });
        }
        const its = made.find(({ n }) => uuid(n + 100) === id);
        if (its) {
            const lines = [its.line.map(rounded)];
            if (what === 'line') return json({ id, exact: true, lines, notice });
            asked.previews.push(id!);
            const { id: outing, covers_route, finish, total_m, name, bounds } = summary(its);
            const result = {
                kind: 'route',
                id,
                label: 'named',
                name,
                activity: 'walking',
                special_types: [],
                grade_state: 'ungraded',
                shape: 'line',
                sections: 1,
                length_m: total_m,
                bounds,
                follow: false,
                follow_reason: 'catalogue.follow.too_long',
                outings: [{ id: outing, covers_route, finish, total_m }],
            };
            return json({ result, preview: { lines, partial: false }, notice });
        }
        const one = made.find(({ n }) => uuid(n) === id)!;
        const revision = url.searchParams.get('revision');
        const refuse = ({ status, message, retryAfter }: Answer) =>
            route.fulfill({
                status,
                json: { message },
                headers: retryAfter ? { 'Retry-After': String(retryAfter) } : {},
            });
        const stale = revision !== null && revision !== asked.revision;
        const way = one.line.slice(0, (one.turnsAt ?? one.line.length - 1) + 1).map(rounded);
        if (what === 'geometry') {
            asked.lines.push(`${id} ${revision}`);
            await held;
            const refusal = asked.refusals.shift();
            if (refusal) return refuse(refusal);
            if (stale) return refuse({ status: 409, message: 'api.error.search_stale' });
            if (one.branches) {
                const total_m = Math.round(one.branches.reduce((sum, line) => sum + lengthOf(line), 0));
                return json({ id, route_id: id, activity: 'walking', total_m, lines: one.branches, notice });
            }
            if (one.marked) {
                const { length_m: total_m, activity } = markedSummary(one);
                return json({ id, route_id: id, activity, total_m, line: one.line, notice });
            }
            const { total_m, finish, activity, route_id } = summary(one);
            return json({ id, route_id, activity, finish, total_m, turns_at: one.turnsAt, line: one.line, notice });
        }
        if (stale) return refuse({ status: 409, message: 'api.error.search_stale' });
        const ways = one.branches?.map((line) => line.map(rounded)) ?? [way];
        if (what === 'line') return json({ id, exact: true, lines: ways, notice });
        asked.previews.push(id!);
        // The whole of it, which begins and ends where the line does.
        if (one.marked) {
            const lines = ways.map((line) => coarse(line, 3, 500));
            return json({ result: told(one), preview: { lines, partial: false }, notice });
        }
        return json({
            result: {
                ...told(one),
                end: one.finish === 'loop' ? rounded(one.line[0]!) : way.at(-1),
                start_evidence: one.evidence,
                access: one.access,
                restrictions: one === ROUND ? ['dogs_on_leash'] : [],
                recheck_on: '2999-01-01',
            },
            preview: { lines: [coarse(way, 3, 500)], partial: false },
            notice,
        });
    });
    return asked;
}
