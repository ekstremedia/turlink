// The public view of the finder ("Routes", R39 of `docs/map-screen.md`), without a screen: what is asked of the
// catalogue and when, the routes of the search, the one that is selected and its preview. It asks only through the
// route client (`client.ts`), and the map only through `FinderMap`. It draws nothing, stores nothing and logs nothing.
//
//   * Opening the view makes one search, of what the map shows. After that one is made when the map shows another area than the
//     list is of, including after a press to zoom out (`movedAway`, at `pace.ts`'s rest), on Try again, a changed filter
//     or a changed name. While the map follows the position, "another" is half the view away.
//   * There are no pages: the first answer is shown at once, and the rest are asked for one after another and added at the
//     end; after a move of the map's, when it has stood still a while or the list is near its end. A stop in the middle keeps
//     what has come; only a press asks again for the rest. Each route is in the list once.
//   * The rows stay until the answer to a move is there, and an answer with the same routes moves none of them: what a row
//     shows otherwise is renewed in place.
//   * A filter or a name searches the area asked for again, and the view where that has become another one.
//   * The area is chosen before the gate and by the view's size and by whether a name is typed (`areaOf`), never by a
//     refusal.
//   * A name is looked for in the whole catalogue where the server says so (`in_area`): the rows in the area come first,
//     and those elsewhere say how far from its middle they are. They are in blocks of their own.
//   * A path pressed on the map may be of a route that is not in the list: it is looked at like a row, from its id alone.
//     Where the preview says that there are outings of it, they are what is looked at (`leadTo`).
//   * The chosen one's line at full detail is asked for after its preview. Without it nothing is said: the map has a line.
//   * The list is thousands of rows at most. The state is shallow: a change of a list is a new array, never a change inside
//     it. The rows are also cut in blocks as they come, which are drawn and skipped as one and never filled up later.
//   * Only a press follows, and only the preview it was made on: anything that takes that preview away, or gets a newer one,
//     calls the start off, and a line that comes after all is nobody's.
//   * While a preview or a choice is on show nothing is asked for the map: a move is owed until Back.
//   * `superseded` changes nothing; `ended` and the client's own clearing drop what was found.
import { shallowReactive } from 'vue';
import { aroundBox, type Box } from '../trips/geometry';
import type { Failure, Outcome, RouteClient, SearchPage } from './client';
import type { RecordCore } from '../record/core';
import type { FollowableOuting, Trips } from '../trips/types';
import type {
    Activity,
    FollowReason,
    LineAnswer,
    LinesAnswer,
    PreviewAnswer,
    SearchResult,
    WaitingAnswer,
    WholeAnswer,
} from './contract';
import { creditOf, type Credit } from './credit';
import { fitsSearch, longestSideM } from './gate';
import { createPace, SETTLE_MS } from './pace';
import { lookedAt } from './parts';

/** Every activity the catalogue is searched by, in the order of the sheet of activities. */
export const ACTIVITIES: readonly Activity[] = [
    'walking',
    'skiing',
    'cycling',
    'paddling',
    'riding',
    'snowshoeing',
    'climbing',
    'other',
];
/** How long presses in that sheet may go on before what they made is asked for. */
export const COALESCE_MS = 500;
/** The same after a letter of the name: short, and still one search for a word typed without a stop. */
export const TYPING_MS = 300;
/** How long an answer is waited for before the line says that it is fetched. */
export const LATE_MS = 500;
/** How long the map stands still, after a move, before the rest of a long answer is asked for. */
export const STILL_MS = 1000;
/** A wider area is offered only while twice the side stays under this, so that it is always one the server takes (200 km). */
const WIDEST_M = 150_000;
/** Of a view too large for one search: this far each way from its middle, when no side of it is over `MIDDLE_OF_M`. */
const MIDDLE_M = 90_000;
export const MIDDLE_OF_M = 400_000;
/** The longest name the server takes. */
export const TEXT_MAX = 80;
/** Metres of a degree of latitude. */
const DEGREE_M = 111_195;

/** All the model asks of the map. */
export interface FinderMap {
    /** The ground the map shows now, unrounded; `null` while there is no map. */
    view(): Box | null;
    /** What the map showed before the panel took its room from it, when it has. */
    before?(): Box | null;
    /** Puts a place in the middle of the map, at once. */
    keep?(place: Place): void;
    /**
     * What the map will show once the screen has made room for the finder, with `keep` in the middle of it where `keep()`
     * will put it there; `null` where that cannot be told yet.
     */
    coming?(keep: Place | null): Box | null;
    /** The gate has let a search through: what is asked for beside it, as the paths' address, may be. */
    admitted?(): void;
    /** The map is on the move, or on its way to another size: it says nothing of where it will stand. */
    moving?(): boolean;
}

export interface Place {
    lat: number;
    lon: number;
}

/** Why there is no answer: `Failure` of the client, less those a view never sees. */
export type Problem = Exclude<Failure['why'], 'superseded' | 'no_search' | 'no_more' | 'not_followable'>;

/** A route that is not in the list, as the map's paths know it (its id, and the name they give it), or an outing of one. */
export interface Unlisted {
    id: string;
    name?: string;
    /** An outing: how it is gone, and the route whose path is all of it. */
    going?: { finish: NonNullable<SearchResult['finish']>; total_m: number; crossing_m?: number };
    path?: string;
    /** The route itself is meant, though there are outings of it. */
    itself?: boolean;
}

/** A route of the list. One elsewhere than the area asked about also says how many metres from its middle it is. */
export type Row = SearchResult & {
    awayM?: number;
    /** It waits for a reviewer, and is in no public answer (`in-review.ts`). */
    waiting?: true;
};

/** What can be looked at or chosen among. */
export type Selected = Row | Unlisted;

export const isListed = (selected: Selected): selected is Row => 'marker' in selected;
/** No search has it: it is asked for by its id alone. */
const isAlone = (selected: Selected) => !isListed(selected) || !!selected.waiting;

/** The most rows of one block: what the screen draws, or skips while it is out of sight, as one. */
const BLOCK_ROWS = 50;

/**
 * The most rows of an answer that are put into the list in one go. A larger answer goes in pieces, the browser having a turn
 * between two, so that no task is long on a slow phone.
 */
export const PIECE_ROWS = 150;

/** Rows that came in one answer, in the list's order. It is never changed: one that loses a row is another object. */
export interface Block {
    key: number;
    results: Row[];
    /** They are elsewhere than the area asked about. */
    elsewhere: boolean;
}

/** `waiting` is for the map to show something. */
export type Status = 'idle' | 'waiting' | 'loading' | 'ready' | Problem;

export interface FinderState {
    activities: Activity[];
    source: import('./client').RouteSource;
    /** The name as typed. */
    text: string;
    status: Status;
    /** New routes that wait for a reviewer, for their sender and for an admin. No search answers them. */
    inReview: readonly Row[];
    /** The routes of the search that have come; `null` before an answer and after what was found was dropped. */
    results: Row[] | null;
    /** The same routes as the list is drawn. */
    blocks: Block[];
    /** The name and activities the rows are of, to tell another lot from more of the same; empty with no rows. */
    of: string;
    /** Where the device was when the search was answered: what each row's distance is measured from. */
    from: Place | null;
    /** All that match, where the server says it. */
    total: number | undefined;
    /** How many of `total` are in the area, where a name was looked for in the whole catalogue; else `undefined`. */
    inArea: number | undefined;
    /**
     * The answers after the first: `coming`; why they stopped before all were there; `stopped` when a newer search ended
     * them; `null` once all are there.
     */
    rest: null | 'coming' | 'stopped' | Problem;
    credit: Credit | null;
    /** The results are of a name search: the map lets them stand out. */
    named: boolean;
    /**
     * The catalogue may be asked for the map's paths too: a search has passed the gate, and no walk or other account has
     * been seen since.
     */
    allowed: boolean;
    /** The results are of the middle of a view too large to search as a whole. */
    middle: boolean;
    /** The search that is on its way has been long about it. */
    late: boolean;
    /** The rows on show came after a move of the map: the list keeps its place for them, and takes no focus. */
    followed: boolean;
    /** The map shows another area than the one that was asked about last. */
    elsewhere: boolean;
    /** A search that found nothing may be asked again for twice the side. */
    canWiden: boolean;
    /** What `throttled` asked to wait, and whether it is still to be waited. */
    retryAfterS: number;
    waiting: boolean;
    /** The routes that stand on one spot of the map, to choose among by name. */
    choices: Selected[] | null;
    /** The route being looked at, and what was fetched for it (the map draws `preview.preview`). */
    selected: Selected | null;
    /** Whether the map should frame `selected` when its bounds are known (`false` for a `/kart` view link's `r=`). */
    framePreview: boolean;
    preview: PreviewAnswer | null;
    /** The chosen one's line at full detail, once it has come. */
    full: WholeAnswer['lines'] | null;
    /** That line was asked for and is not to be had; `full` then stays `null` until it is asked for again. */
    fullLost: boolean;
    /** Of a route that is in parts: how many of `full`'s lines each part of `preview.sections` has. */
    fullCounts: number[] | null;
    /** The part of a route that is in parts that is looked at, by its number; `null` for the whole route. */
    part: number | null;
    previewStatus: 'loading' | 'ready' | Problem;
    /**
     * How the press on "Follow the outing" goes: its line is on the way; why there was none; `updated` when what was looked at
     * was another publication's, so that the new one is on show and is to be pressed on; or why it may not be followed after
     * all. `null` before a press, after one that was called off and once it is followed.
     */
    following: null | 'loading' | 'updated' | FollowReason | Problem;
}

/** What following needs of the page. */
export interface FollowDeps {
    /** The one switch of what is followed (`trips/following.ts`). */
    start: Trips['startFollowOuting'];
    /** The outing to follow, or `null` for a line that is not what its preview says (`follow.ts`). */
    outing(core: RecordCore, line: LineAnswer | LinesAnswer, preview: PreviewAnswer): Promise<FollowableOuting | null>;
    /** The preview is still before the person. */
    wanted(): boolean;
}

export interface FinderDeps {
    client: RouteClient;
    map: FinderMap;
    position: () => Place | null;
    follow: FollowDeps;
    /** While a pointer is down on the list: resolves when it is up, and rows are not swapped before. */
    released?: () => Promise<void> | undefined;
    /** The map follows the position ("My position"): its moves are a walk's, which is not to be sent step by step. */
    following?: () => boolean;
    /** What is typed, as the server is asked it (`askedText`); the field keeps what was typed. */
    asked?: (text: string) => string;
    /** Reads one of `inReview`. */
    review?: (id: string) => Promise<Outcome<WaitingAnswer>>;
}

/** How far of a view it takes for another area: of its width and height for the middle, and of its width for the scale. */
const NEAR_SHARE = 1 / 20;
const FOLLOWED_SHARE = 1 / 2;

/** Metres between two places, flat: exact enough for "800 m to the start" and needs neither the core nor the recorder. */
export function metresBetween(from: Place, to: Place): number {
    const east = (to.lon - from.lon) * Math.cos((((from.lat + to.lat) / 2) * Math.PI) / 180);
    return Math.hypot(east, to.lat - from.lat) * DEGREE_M;
}

/** Whether `place` stands in the middle of `view`: within 15 % of its width and height of the centre. */
export function centredOn(view: Box, place: Place): boolean {
    return (
        Math.abs(place.lon - (view.west + view.east) / 2) <= (view.east - view.west) * 0.15 &&
        Math.abs(place.lat - (view.south + view.north) / 2) <= (view.north - view.south) * 0.15
    );
}

/**
 * Whether `view` is clearly another one than `asked`: its middle more than `share` of `asked`'s width or height away, or its
 * width over that share wider or narrower.
 */
export function movedAway(asked: Box, view: Box, share = NEAR_SHARE): boolean {
    const width = asked.east - asked.west;
    const scale = (view.east - view.west) / width;
    return (
        Math.abs(view.west + view.east - asked.west - asked.east) / 2 > width * share ||
        Math.abs(view.south + view.north - asked.south - asked.north) / 2 > (asked.north - asked.south) * share ||
        scale > 1 + share ||
        scale < 1 / (1 + share)
    );
}

/** Whether `view` has been zoomed in from `asked`, however little. */
const smaller = (view: Box, asked: Box) =>
    view.east - view.west < (asked.east - asked.west) * 0.999 &&
    view.north - view.south < (asked.north - asked.south) * 0.999;

/** What a search of `view` asks about. */
export interface Area {
    area: Box;
    /** It is the middle of a view that is too large as a whole. */
    middle: boolean;
    /** It is asked only because a name is typed: without one this view asks nothing. */
    forName?: boolean;
}

/**
 * The view itself when it can be searched as it is; else its middle, when the view is not very large or a name is searched;
 * else the view again, which the gate refuses without a request. A refusal never makes it another or a smaller area.
 */
export function areaOf(view: Box, named = false): Area {
    const huge = !fitsSearch(view) && longestSideM(view) > MIDDLE_OF_M;
    if (fitsSearch(view) || (huge && !named)) return { area: view, middle: false };
    const centre = { lon: (view.west + view.east) / 2, lat: (view.south + view.north) / 2 };
    return { area: aroundBox(centre, MIDDLE_M), middle: true, ...(huge && { forName: true }) };
}

/** Searches the ground the map shows and holds the public preview chosen from it. */
export function createRouteFinder({
    client,
    map,
    position,
    follow: following,
    released,
    following: walked,
    asked: wording,
    review,
}: FinderDeps) {
    const state = shallowReactive<FinderState>({
        activities: ['walking'],
        source: 'all',
        text: '',
        status: 'idle',
        inReview: [],
        results: null,
        blocks: [],
        of: '',
        from: null,
        total: undefined,
        inArea: undefined,
        rest: null,
        credit: null,
        named: false,
        allowed: false,
        middle: false,
        late: false,
        followed: false,
        elsewhere: false,
        canWiden: false,
        retryAfterS: 0,
        waiting: false,
        choices: null,
        selected: null,
        framePreview: true,
        preview: null,
        full: null,
        fullLost: false,
        fullCounts: null,
        part: null,
        previewStatus: 'loading',
        following: null,
    });

    /** The ids that have been in the list, one that was taken off it too: an answer may tell one again. */
    let held = new Set<string>();
    let blockKey = 0;
    /**
     * Of the search the list is of: how many rows its answers have told, how many of the first are in the area (all, where
     * the server does not say), and the area's middle.
     */
    let told = 0;
    let near = Infinity;
    let centre: Place = { lat: 0, lon: 0 };
    let asked: Area | null = null;
    /** The name and activities of the last search. */
    let askedKey: string | null = null;
    /** What a search of the map would have asked about when an area was last chosen: what the map is compared with. */
    let baseline: Box | null = null;
    /** A newer search or preview makes the older one's answer nobody's. */
    /** The rows on show: those of the search, and before them those that wait and are not in it. */
    const known = (): Row[] => {
        const found = state.results ?? [];
        return [...state.inReview.filter(({ id }) => !found.some((row) => row.id === id)), ...found];
    };
    let turn = 0;
    let previewTurn = 0;
    /** The request for the whole line that still counts. */
    let wholeTurn = 0;
    /** The press on "Follow the outing" that still counts. */
    let followTurn = 0;
    let typing: ReturnType<typeof setTimeout> | undefined;
    let throttle: ReturnType<typeof setTimeout> | undefined;
    /** The map was centred on the position when the view was asked for, before the screen made room for it. */
    let aimed = false;
    /** A search made at the press, with the panel still on its way: what is owed when it stands. */
    let early: { keep: Place | null } | null = null;
    /** The page holds the map's searches back: the finder is not before the person, a walk, or no network. */
    let hidden = false;
    /** A collapsed preview keeps its list but asks for no further pages until it is reopened. */
    let collapsed = false;
    let resumePages: (() => void) | undefined;
    /** The area is asked about once more though it is the same: after a wait, and when the network is back. */
    let anew = false;
    let lateness: ReturnType<typeof setTimeout> | undefined;
    /** The wait for the map to stand still before the rest is asked for: ended at once, or started over by another move. */
    let waits: { now: () => void; over: () => void } | null = null;
    let stillness: ReturnType<typeof setTimeout> | undefined;

    const key = () => JSON.stringify([state.text.trim(), state.activities, state.source]);

    const pace = createPace({
        held: () => hidden || !!early || !!state.selected || !!state.choices || state.waiting || !!map.moving?.(),
        ask: askView,
    });

    /** Resolves when the map has stood still for `STILL_MS`, or when the list asks for more. */
    function still(): Promise<void> {
        return new Promise((resolve) => {
            const now = () => {
                clearTimeout(stillness);
                waits = null;
                resolve();
            };
            const over = () => {
                clearTimeout(stillness);
                stillness = setTimeout(() => (map.moving?.() ? over() : now()), STILL_MS);
            };
            waits = { now, over };
            over();
        });
    }

    /** Whether the map shows another area than the one that was asked about last. */
    function showsAnother(view: Box): boolean {
        return !!baseline && movedAway(baseline, areaFor(view).area, walked?.() ? FOLLOWED_SHARE : NEAR_SHARE);
    }

    /** The map is compared with what the list is of: at once for the line, and at its rest for a search. */
    function compare() {
        const view = map.view();
        if (view) state.elsewhere = showsAnother(view);
        pace.rested();
    }

    /** A row as the list holds it: one past those of the area is elsewhere, and measured from the area's middle. */
    function placed(result: SearchResult): Row {
        if (!result.walker_elsewhere && told++ < near) return result;
        const [lon, lat] = result.marker;
        return { ...result, awayM: metresBetween(centre, { lat, lon }) };
    }

    /**
     * Adds an answer's routes at the end of the list, those that are not in it already, in blocks of their own: none holds
     * both rows of the area and rows elsewhere.
     */
    function add(results: SearchResult[]) {
        const fresh = results.map(placed).filter(({ id }) => !held.has(id) && !!held.add(id));
        if (!fresh.length) return;
        const made = [true, false].flatMap((walkers) =>
            [false, true].flatMap((elsewhere) => {
                const rows = fresh.filter(
                    ({ awayM, community_revision }) =>
                        !!community_revision === walkers && (awayM !== undefined) === elsewhere,
                );
                return Array.from({ length: Math.ceil(rows.length / BLOCK_ROWS) }, (_, at) => ({
                    key: ++blockKey,
                    results: rows.slice(at * BLOCK_ROWS, (at + 1) * BLOCK_ROWS),
                    elsewhere,
                }));
            }),
        );
        state.results = state.results!.concat(fresh);
        state.blocks = state.blocks.concat(made);
    }

    /** Takes a route that is gone off the list; only its own block is another one then. */
    function drop(id: string) {
        const at = state.blocks.findIndex((block) => block.results.some((result) => result.id === id));
        if (at < 0) return;
        const blocks = state.blocks.slice();
        const { results, elsewhere } = blocks[at]!;
        blocks[at] = { ...blocks[at]!, results: results.filter((result) => result.id !== id) };
        state.blocks = blocks;
        state.results = state.results!.filter((result) => result.id !== id);
        if (state.total) state.total--;
        if (state.inArea && !elsewhere) state.inArea--;
    }

    function clearList() {
        held = new Set();
        state.of = '';
        state.results = state.choices = null;
        state.blocks = [];
        state.total = state.inArea = undefined;
        state.rest = null;
        state.canWiden = state.named = false;
        state.credit = null;
    }

    function dropWhole() {
        client.stopWhole();
        state.full = null;
        state.fullLost = false;
        state.fullCounts = null;
    }

    /** The preview that was pressed on is not the one before the person any more: nothing starts by itself. */
    function callOff() {
        followTurn++;
        client.stopLine();
        state.following = null;
    }

    /** Keep the displayed preview while cancelling the action its details offered. */
    function cancelFollow() {
        if (state.following === 'loading') callOff();
    }

    function closePreview() {
        previewTurn++;
        dropWhole();
        callOff();
        state.selected = null;
        state.framePreview = true;
        state.preview = null;
        state.part = null;
    }

    function stopTyping() {
        clearTimeout(typing);
        typing = undefined;
    }

    function wait(seconds: number) {
        clearTimeout(throttle);
        state.retryAfterS = seconds;
        state.waiting = true;
        throttle = setTimeout(() => {
            state.waiting = false;
            // A search that was told to wait is asked once more, of the view as it is by then.
            if (state.status === 'throttled') anew = true;
            compare();
        }, seconds * 1000);
    }

    /** What a refused search or page means for the list: it stays only while it is of the same name and activities. */
    function refused(outcome: Failure, forKey: string) {
        if (outcome.why === 'superseded') return;
        state.allowed = !['no_search', 'ended', 'recording', 'unread'].includes(outcome.why);
        if (outcome.why === 'no_search' || outcome.why === 'ended') {
            clearList();
            state.status = 'ended';
        } else {
            if (forKey !== state.of) clearList();
            if (outcome.why === 'throttled') wait(outcome.retryAfterS);
            state.status = outcome.why as Problem;
        }
        state.canWiden = false;
        // The map may have been zoomed in while it was on its way, which is then to be asked about.
        const view = map.view();
        if (outcome.why === 'too_broad' && view && baseline && smaller(areaFor(view).area, baseline)) pace.rested();
    }

    /** Whether an answer has the routes of the list, all of it, in its order, and is of the same data. */
    function sameList({ results, total, inArea, more, notice }: SearchPage): boolean {
        const rows = state.results;
        if (!rows || total !== state.total || inArea !== state.inArea) return false;
        // Of an answer with more to come, the number that match says whether the rest are as many.
        if (more ? total === undefined || results.length > rows.length : results.length !== rows.length) return false;
        if (creditOf(notice)?.sourceDate !== state.credit?.sourceDate) return false;
        // Past what the answer tells, whether a start lies in the area is not known, and a row says so without a position.
        if (results.length < rows.length && !position() && rows.some(({ start }) => !!start)) return false;
        // The catalogue date cannot tell us whether a walk on a later page changed or was withdrawn.
        for (let at = results.length; at < rows.length; at++) if (rows[at]!.community_revision) return false;
        return results.every(
            ({ id, walker_elsewhere }, at) =>
                id === rows[at]!.id && !!walker_elsewhere === !!rows[at]!.walker_elsewhere,
        );
    }

    /**
     * Takes what an answer of the same list says otherwise into the rows where they stand: how far off the new middle those
     * elsewhere are, how far a start is from where the device is now, and what the answer itself tells. No row moves.
     */
    function renew(results: SearchResult[], area: Box) {
        const fresh = new Map(results.map((result) => [result.id, result]));
        const from = position();
        const gone = from && state.from ? metresBetween(state.from, from) >= 10 : from !== state.from;
        centre = { lat: (area.south + area.north) / 2, lon: (area.west + area.east) / 2 };
        let changed = false;
        const blocks = state.blocks.map((block) => {
            let touched = false;
            const rows = block.results.map((row) => {
                const { awayM, ...was } = row;
                const now: SearchResult = fresh.get(row.id) ?? was;
                const [lon, lat] = now.marker;
                const away = awayM === undefined ? undefined : metresBetween(centre, { lat: lat!, lon: lon! });
                const same =
                    !(gone && now.start) &&
                    Math.round((away ?? 0) / 10) === Math.round((awayM ?? 0) / 10) &&
                    JSON.stringify(now) === JSON.stringify(was);
                if (same) return row;
                touched = changed = true;
                return away === undefined ? { ...now } : { ...now, awayM: away };
            });
            return touched ? { ...block, results: rows } : block;
        });
        if (gone) state.from = from;
        if (!changed) return;
        // The blocks keep their keys: the list is the one it was.
        state.blocks = blocks;
        state.results = blocks.flatMap((block) => block.results);
    }

    /** `followed`: asked because the map moved. */
    async function run(wanted: Area, followed = false) {
        stopTyping();
        pace.started();
        const mine = ++turn;
        const forKey = key();
        // What is open now is of the list this search replaces; what is opened after it was asked for stays.
        const opened = previewTurn;
        const chooser = state.choices;
        const { area, middle } = wanted;
        // The same area asked about again (a name, the activities, once more) changes nothing of what the map is compared with.
        if (wanted !== asked) {
            const view = map.view();
            if (view) baseline = areaFor(view).area;
        }
        asked = wanted;
        askedKey = forKey;
        anew = false;
        const current = map.view();
        state.elsewhere = !!current && showsAnother(current);
        // Another name or other activities than the rows on show are of start at the top, whatever asked for them.
        const kept = followed && forKey === state.of;
        // The list on show has all of its search's routes, which an answer may find it can keep.
        const complete = state.rest === null;
        // One that was on its way is waited for from when it was asked.
        if (state.status !== 'loading') {
            state.late = false;
            clearTimeout(lateness);
            lateness = setTimeout(() => (state.late = true), LATE_MS);
        }
        state.status = 'loading';
        // What was still coming of the search before is not wanted any more.
        if (state.rest === 'coming') state.rest = 'stopped';
        const text = state.text.trim();
        const search = {
            view: area,
            text: wording?.(text) ?? text,
            activities: [...state.activities],
            source: state.source,
        };
        const outcome = await client.search(search, () => {
            if (mine !== turn) return;
            // The paths need the gate's yes and no answer: they are asked for beside the search.
            state.allowed = true;
            map.admitted?.();
        });
        if (mine !== turn) return;
        // Rows are not swapped under a pointer that is down on them.
        const pressed = released?.();
        if (pressed) {
            await pressed;
            if (mine !== turn) return;
        }
        clearTimeout(lateness);
        if (!outcome.ok) return refused(outcome, forKey);
        const { results, total, inArea, more, notice } = outcome.value;
        if (previewTurn === opened) closePreview();
        // The client stopped what it was getting of the one that stays: asked for again, of what its id is now, or only its full
        // line, which calls off no start.
        else if (state.selected && !state.preview) void fetchPreview(state.selected, true);
        else if (state.selected && !state.full) {
            void fetchWhole(state.selected, state.preview!.revision, previewTurn);
        }
        if (state.choices === chooser) state.choices = null;
        state.allowed = true;
        state.middle = middle;
        // Where the whole catalogue was looked in, a wider area would find no more.
        state.canWiden = !results.length && !more && inArea === undefined && longestSideM(area) * 2 <= WIDEST_M;
        // A move that ends in the same routes moves none of them.
        if (kept && complete && sameList(outcome.value)) {
            renew(results, area);
            state.rest = null;
            state.status = 'ready';
            return;
        }
        held = new Set();
        told = 0;
        near = inArea ?? Infinity;
        centre = { lat: (area.south + area.north) / 2, lon: (area.west + area.east) / 2 };
        state.followed = kept;
        state.results = [];
        state.blocks = [];
        state.from = position();
        add(results);
        state.of = forKey;
        state.named = !!text;
        state.total = total;
        state.inArea = inArea;
        state.rest = more ? 'coming' : null;
        state.credit = creditOf(notice);
        state.status = 'ready';
        if (!more) return;
        if (kept) await still();
        if (mine === turn) await follow(mine);
    }

    /** Asks for one answer after another until all are there, adding each at the end of the list. */
    async function follow(mine: number) {
        state.rest = 'coming';
        for (;;) {
            if (collapsed) {
                await new Promise<void>((resolve) => (resumePages = resolve));
                if (mine !== turn) return;
            }
            const outcome = await client.next();
            if (mine !== turn) return;
            if (!outcome.ok) return stopped(outcome);
            const { results, more } = outcome.value;
            for (let at = 0; at < results.length; at += PIECE_ROWS) {
                // Also before the first of a large answer, whose reading has had this task.
                if (results.length > PIECE_ROWS) await new Promise((resolve) => setTimeout(resolve));
                if (mine !== turn) return;
                // Cleared meanwhile, by a call beside this one: no answer is coming to say so.
                if (!state.results) return ended();
                add(results.slice(at, at + PIECE_ROWS));
            }
            if (!more) return void (state.rest = null);
        }
    }

    /** What was found is no longer this person's to see; a press searches again. */
    function ended() {
        state.status = 'ended';
    }

    /** The rest did not all come: what is there stays, unless the client has dropped it. */
    function stopped(outcome: Failure) {
        if (outcome.why === 'superseded') return;
        // A walk or another account: the list went with the search.
        if (!state.results) return refused(outcome, askedKey!);
        if (outcome.why === 'no_more') return void (state.rest = null);
        if (outcome.why === 'throttled') wait(outcome.retryAfterS);
        // `stale` is another publication: the list stays as it is until a new search is pressed for. `too_broad` after a
        // first answer is a query that ran out of time (too many matches are refused at once): the rest can be asked for
        // again like after any other stop.
        state.rest = outcome.why as Problem;
    }

    /** What a search of `view` asks about, with the name as it is typed now. */
    const areaFor = (view: Box) => areaOf(view, !!state.text.trim());

    /** A search of an area of the map's, or of a wider one: chosen by its size. */
    const runOver = (view: Box) => void run(areaFor(view));

    /** The view was too large to search, so nothing of the area that was asked for is worth keeping to. */
    const wasTooLarge = () => state.status === 'too_wide' || state.status === 'invalid';

    /**
     * Asks about `last` again, or anew about what the map shows: where there is none to keep to, and where only a name that
     * is gone had it asked.
     */
    function again(last: Area | null) {
        if (last && !(last.forName && !state.text.trim())) return void run(last);
        const view = map.view();
        if (view) runOver(view);
        else state.status = 'waiting';
    }

    /**
     * Asks for what the field and the sheet now say, if that is not what was asked for last: of the view as it is where that is
     * another area than the list is of, so that one search has all of it.
     */
    function settle(insist = false) {
        stopTyping();
        if (state.status === 'idle' || state.status === 'waiting') return;
        if (key() === askedKey && (!insist || state.status === 'ready' || state.status === 'loading')) return;
        // A map that is on its way is waited for; Enter is not.
        if (!insist && map.moving?.()) return later(SETTLE_MS);
        const view = map.view();
        again(wasTooLarge() || (view && showsAnother(view)) ? null : asked);
    }

    function later(ms = COALESCE_MS) {
        stopTyping();
        typing = setTimeout(settle, ms);
    }

    function onPosition(view: Box | null): boolean {
        const place = position();
        return !!view && !!place && centredOn(view, place);
    }

    /** The position, where it is to be put back in the middle of what the panel leaves of the map. */
    const toKeep = (view: Box) => {
        const place = position();
        return place && (aimed || onPosition(view)) ? place : null;
    };

    /** The one search of an opening: what the map shows. */
    function open() {
        if (state.selected) return;
        if (state.status !== 'idle' && state.status !== 'waiting') return;
        const view = map.view();
        if (!view) return void (state.status = 'waiting');
        // The map was on the position and the panel has taken its room: put the position back in what is left, before the
        // search takes what the map shows.
        const keep = toKeep(view);
        if (keep) map.keep?.(keep);
        runOver(map.view() ?? view);
    }

    /**
     * The same search at the press, of the view as it will be when the panel stands, where that can be told; `stands` is
     * then owed. False where the opening has to wait and call `open`.
     */
    function openAhead(): boolean {
        if (state.selected) return false;
        const now = map.view();
        if (state.status !== 'idle' || !now) return false;
        const keep = toKeep(now);
        const view = map.coming?.(keep);
        if (!view) return false;
        early = { keep };
        runOver(view);
        // What a move is measured from is what was asked about, not the map on its way there.
        baseline = areaFor(view).area;
        return true;
    }

    /**
     * The map came to rest, was given another size, or follows the position no more: a view that was waited for is searched,
     * and else it is compared with what the list is of.
     */
    function viewChanged() {
        const view = map.view();
        if (!view) return;
        // Before the first search: a map that was on the position at any time on the way there still counts.
        if (state.status === 'idle') return void (aimed ||= onPosition(view));
        // Not while the list is not before the person: then it is made when it is.
        if (state.status === 'waiting') return void (hidden || open());
        compare();
        // Another move starts the wait for the rest over; a walk's small steps do not.
        if (state.elsewhere || !walked?.()) waits?.over();
    }

    /** The view is asked about where it is another area than the list is of. */
    function askView() {
        const view = map.view();
        if (!view || state.status === 'idle' || state.status === 'waiting') return;
        const wanted = areaFor(view);
        // After a view that was too large, anything that can be searched. A failure is measured as an answer is.
        const due = wasTooLarge()
            ? fitsSearch(wanted.area)
            : anew ||
              !baseline ||
              showsAnother(view) ||
              // After too many, the person was told to zoom in: any zoom is worth a search then.
              (state.status === 'too_broad' && smaller(wanted.area, baseline));
        if (due) void run(wanted, true);
    }

    async function fetchPreview(row: Selected, latest: boolean): Promise<void> {
        const mine = ++previewTurn;
        dropWhole();
        callOff();
        // A part's number holds only within its publication.
        state.part = null;
        state.previewStatus = 'loading';
        const waiting = isListed(row) && row.waiting && (await review?.(row.id));
        if (mine !== previewTurn) return;
        if (waiting && waiting.ok) {
            state.preview = waiting.value;
            state.previewStatus = 'ready';
            state.full = waiting.value.lines;
            return;
        }
        // One that waits no more may be public by now.
        if (waiting && waiting.why !== 'not_found') return void (state.previewStatus = waiting.why as Problem);
        const outcome: Outcome<PreviewAnswer> = await client.preview(
            row.id,
            isAlone(row)
                ? { alone: true }
                : latest
                  ? { latest }
                  : (row as Row).community_revision
                    ? { revision: (row as Row).community_revision! }
                    : { part: (row as Row).part },
        );
        if (mine !== previewTurn) return;
        if (outcome.ok) {
            state.allowed = true;
            // The search and the layer check publication changes. Paging through cards reuses that address.
            const { outings } = outcome.value.result;
            // Where all of them were offered beside it in the chooser, and it was chosen, it is the route that is meant.
            const more = outings?.some(({ id }) => !state.choices?.some((choice) => choice.id === id));
            if (!isListed(row) && !row.itself && more) return leadTo(outings!, row);
            state.preview = outcome.value;
            state.previewStatus = 'ready';
            // After the preview, so that the panel comes first.
            return fetchWhole(row, outcome.value.revision, mine);
        }
        // A new publication: the preview is asked for once more, of what the id is now.
        if (outcome.why === 'stale' && !latest) return fetchPreview(row, true);
        if (outcome.why === 'superseded') return;
        if (outcome.why === 'not_found') return gone(row.id);
        if (outcome.why === 'recording' || outcome.why === 'unread') state.allowed = false;
        if (outcome.why === 'throttled') wait(outcome.retryAfterS);
        state.previewStatus = outcome.why as Problem;
    }

    /**
     * The path of a route that is in no list was pressed, and there are outings of it: the one that is all of it is looked at in
     * its place, as the list has one row for both. Of several, or beside a route of which it is only a part, one chooses.
     */
    function leadTo(
        outings: NonNullable<PreviewAnswer['result']['outings']>,
        { id, name }: Unlisted,
    ): Promise<void> | void {
        const found: Unlisted[] = outings.map(({ id: outing, covers_route: covers, ...going }) => ({
            id: outing,
            name,
            going,
            path: covers ? id : undefined,
        }));
        if (!found.some(({ path }) => path)) found.unshift({ id, name, itself: true });
        if (found.length > 1) {
            closePreview();
            return void (state.choices = found);
        }
        state.selected = found[0]!;
        return fetchPreview(found[0]!, false);
    }

    /** The one that is looked at is not in the catalogue any more. */
    function gone(id: string) {
        const choices = state.choices?.filter((other) => other.id !== id);
        state.choices = choices?.length ? choices : null;
        if (!choices?.length) compare();
        drop(id);
        dropWhole();
        state.preview = null;
        state.previewStatus = 'not_found';
    }

    /**
     * "Follow the outing": the line of the preview that is on show, in its revision. It is asked for beside the core, checked,
     * and followed at once; where it cannot be, what is followed already goes on (`trips/following.ts`).
     */
    async function startFollowing() {
        const { selected, part } = state;
        const preview = state.preview && lookedAt(state.preview, part);
        if (!selected || !preview?.result.follow || state.previewStatus !== 'ready') return;
        // Its button can be pressed all the same: it keeps the focus.
        if (state.following === 'loading' || (state.following === 'throttled' && state.waiting)) return;
        const mine = ++followTurn;
        state.following = 'loading';
        const line = client.line(selected.id, preview.revision, {
            alone: isAlone(selected),
            section: part ?? undefined,
        });
        const outcome = await following.start(
            async (core) => {
                const answer = await line;
                return answer.ok ? following.outing(core, answer.value, preview) : null;
            },
            () => mine === followTurn && following.wanted(),
        );
        // Followed, or called off by something else than this view (Stop, another route, a walk): nothing to say.
        if (outcome !== 'failed') return void (mine === followTurn && callOff());
        const answer = await line;
        if (mine !== followTurn) return;
        // Stopped from here, by a new search: the start is not wanted any more, which is nothing to say.
        if (!answer.ok && answer.why === 'superseded') return callOff();
        // A line that is not what its preview says, or no core to follow it with.
        if (answer.ok) return void (state.following = 'bad_answer');
        if (answer.why === 'not_followable') return void (state.following = answer.reason);
        if (answer.why === 'stale') {
            // Another publication: what it says now is shown, once, and it takes another press.
            void fetchPreview(selected, true);
            return void (state.following = 'updated');
        }
        if (answer.why === 'not_found') {
            callOff();
            return gone(selected.id);
        }
        if (answer.why === 'recording' || answer.why === 'unread') state.allowed = false;
        if (answer.why === 'throttled') wait(answer.retryAfterS);
        // The search it was found by is gone.
        state.following = answer.why === 'no_search' ? 'ended' : (answer.why as Problem);
    }

    async function fetchWhole(row: Selected, revision: string, mine: number) {
        const asking = ++wholeTurn;
        state.fullLost = false;
        const outcome = await client.whole(row.id, revision, { alone: isAlone(row) });
        if (mine !== previewTurn || asking !== wholeTurn) return;
        if (outcome.ok) {
            state.fullCounts = outcome.value.section_lines ?? null;
            state.full = outcome.value.lines;
            return;
        }
        // Also one that a search stopped and, having failed, did not ask for again.
        state.fullLost = true;
        if (outcome.why === 'recording' || outcome.why === 'unread') state.allowed = false;
    }

    const stopListening = client.onCleared(() => {
        clearPages();
        // With a search or its rest on the way, the answer says the rest.
        const coming = state.status === 'loading' || state.rest === 'coming';
        clearList();
        closePreview();
        state.allowed = false;
        if (!coming) ended();
    });

    /** Continue a paused page request, also when closing so that the invalidated search can finish. */
    function resume() {
        collapsed = false;
        resumePages?.();
        resumePages = undefined;
    }

    function close() {
        resume();
        stopTyping();
        clearTimeout(throttle);
        clearTimeout(lateness);
        clearTimeout(stillness);
        waits = null;
        pace.forget();
        turn++;
        // Before the client closes, so that its "cleared" is not taken for a search that was stopped.
        state.status = 'loading';
        client.close();
        clearList();
        closePreview();
        asked = baseline = null;
        askedKey = null;
        aimed = anew = false;
        early = null;
        state.text = '';
        state.status = 'idle';
        state.late = state.followed = state.elsewhere = state.middle = state.waiting = state.allowed = false;
    }

    /**
     * The route on show, read again. A new version takes its place where the person is, without a word of loading; the map
     * stays as it is. Nothing that was started is called off for less. A read under way may have begun before the decision, so
     * each one is its own.
     */
    async function refresh() {
        const row = state.selected;
        const shown = state.preview;
        if (!row || !shown || state.previewStatus !== 'ready' || state.following === 'loading') return;
        const mine = previewTurn;
        const outcome = await client.preview(row.id, isAlone(row) ? { alone: true } : { latest: true });
        if (mine !== previewTurn || state.preview !== shown) return;
        if (!outcome.ok) return void (outcome.why === 'not_found' && gone(row.id));
        // An approved route keeps the version that waited.
        if (outcome.value.revision === shown.revision && !shown.waiting) return;
        dropWhole();
        callOff();
        state.part = null;
        state.preview = outcome.value;
        void fetchWhole(row, outcome.value.revision, mine);
    }

    // Only retain completed public reads for the current group of overlapping lines.
    const pages = new Map<string, Pick<typeof state, 'preview' | 'full' | 'fullCounts'>>();
    let pageId: string | undefined;
    /** A new press cannot reuse a line from the previous group, even if the first page has the same id. */
    function clearPages() {
        pages.clear();
        pageId = undefined;
    }
    return {
        state,
        clearPages,
        turnPage(id?: string, name?: string) {
            if (state.preview && state.preview.result.id === pageId && !state.preview.waiting && state.full) {
                const { preview, full, fullCounts } = state;
                pages.set(preview.result.id, { preview, full, fullCounts });
            }
            pageId = id;
            closePreview();
            if (!id) return;
            const row = { id, name, itself: true };
            state.selected = row;
            const kept = pages.get(id);
            if (kept) Object.assign(state, kept, { previewStatus: 'ready', allowed: true });
            else void fetchPreview(row, false);
        },
        /**
         * The press that brings the view, before the panel takes its room from the map: the map keeps its ground while it
         * is made smaller, so a position in the middle of it then is not in the middle afterwards.
         */
        aim() {
            // The map may have made room already, when the view's code came after the panel.
            aimed = onPosition(map.view()) || onPosition(map.before?.() ?? null);
        },
        open,
        openAhead,
        /**
         * The panel of a search made ahead has stopped, `there` still before the person: the position goes back into
         * sight, and the map is compared with what was asked about.
         */
        stands(there: boolean) {
            const keep = early?.keep;
            early = null;
            if (!there) return;
            if (keep) map.keep?.(keep);
            viewChanged();
        },
        viewChanged,
        /** Leaving a preview on the map must not let a pending Follow start behind the panel. */
        collapse() {
            collapsed = true;
            cancelFollow();
        },
        resume,
        /** The page holds the map's searches back, or lets them go on. */
        hold(on: boolean) {
            hidden = on;
            if (on) return;
            // One that waited for a map that came meanwhile is made now.
            if (state.status === 'waiting') open();
            else compare();
        },
        /** The network is back: what it failed is asked once more. */
        online() {
            if (state.status !== 'no_network') return;
            anew = true;
            pace.rested();
        },
        /** The list is near its end: the rest is not waited with. */
        more: () => waits?.now(),
        /** The field changed. */
        type(text: string) {
            state.text = text.slice(0, TEXT_MAX);
            later(TYPING_MS);
        },
        /** Enter in the field. */
        submit: () => settle(true),
        /** Source changes apply to the whole list, including later pages. */
        setSource(source: import('./client').RouteSource) {
            state.source = source;
            later();
        },
        /** None chosen is all of them. */
        setActivities(chosen: readonly Activity[]) {
            const some = ACTIVITIES.filter((activity) => chosen.includes(activity));
            state.activities = some.length ? some : [...ACTIVITIES];
            later();
        },
        /** The one button of a state that did not answer: of the preview where one is open, else of the search. */
        retry() {
            if (state.selected) void fetchPreview(state.selected, false);
            // Of what the map shows, where that is another area by now, and after a list that ended.
            else if (asked) again(state.status === 'ended' || state.elsewhere ? null : asked);
        },
        refresh,
        /** The list is asked for again as it is: a route that waited may be among the public ones. */
        async renew() {
            // Under a preview the list is not on show, and is asked for when it is.
            if (state.selected) anew = true;
            else if (asked && state.status === 'ready') await run(asked, true);
        },
        /** The one button of a list that did not all come: the rest from where it stopped. */
        fetchRest() {
            if (state.status !== 'ready' || state.rest === null || state.rest === 'coming') return;
            // Another publication has no rest to give: it is searched again.
            if (state.rest === 'stale') return again(state.elsewhere ? null : asked);
            void follow(turn);
        },
        /**
         * Several routes on one spot of the map were pressed: they are listed, to choose one by name. Those of the list come
         * first, as rows; `nameOf` names the others.
         */
        choose(ids: readonly string[], nameOf: (id: string) => string | undefined = () => undefined) {
            if (!ids.length) return;
            const wanted = new Set(ids);
            const listed = known().filter((result) => wanted.has(result.id));
            for (const { id } of listed) wanted.delete(id);
            closePreview();
            state.choices = [...listed, ...[...wanted].map((id) => ({ id, name: nameOf(id) }))];
        },
        unchoose() {
            state.choices = null;
            compare();
        },
        /**
         * A row, a marker or a path was pressed. A route that is not in the list has `name` from the map. With `itself` what is
         * under this very id is meant, as a favourite's row shows it: asked for by the id alone, with no search's area, and no
         * outing stands in a route's place.
         */
        select(id: string, name?: string, itself?: boolean) {
            // One pressed in the chooser that is in no list keeps the name the chooser has.
            const found = () =>
                known().find((result) => result.id === id) ?? state.choices?.find((choice) => choice.id === id);
            const row: Selected = (!itself && found()) || { id, name, itself };
            stopTyping();
            state.framePreview = true;
            state.selected = row;
            state.preview = null;
            void fetchPreview(row, false);
        },
        /**
         * Opens an exact public route or outing id from a `/kart` view link (`r=`): never replaced by `leadTo`, never
         * framed by the map, and never started as a follow.
         */
        selectExact(id: string) {
            const row: Unlisted = { id, itself: true };
            stopTyping();
            state.choices = null;
            state.framePreview = false;
            state.selected = row;
            state.preview = null;
            void fetchPreview(row, false);
        },
        follow: () => void startFollowing(),
        cancelFollow,
        /** A part of the route that is looked at was chosen, or with `null` the whole route again. */
        choosePart(part: number | null) {
            if (part === state.part || (part !== null && !state.preview?.sections?.[part])) return;
            callOff();
            state.part = part;
        },
        back() {
            closePreview();
            if (state.status === 'idle' || state.status === 'waiting') {
                if (hidden) state.status = 'waiting';
                else open();
                return;
            }
            compare();
            // What was typed just before the row was pressed still counts.
            if (key() !== askedKey && state.status === 'ready') later();
        },
        close,
        dispose() {
            close();
            stopListening();
        },
    };
}

export type RouteFinderModel = ReturnType<typeof createRouteFinder>;
