// What the four requests of the catalogue that answer in JSON get back (a search, a preview, the whole line, the line to
// follow: `docs/app-api.md`, "The route catalogue"), and what the account's favourites answer ("Favourite routes"),
// written once: each shape is a check of a parsed body, and its TypeScript type is read off the check, so the two cannot
// drift. An answer of another shape is not used at all (`client.ts`, `favourites.ts`). A key the client does not know is
// ignored.
import { catalogueDay } from './credit';

/**
 * How many rows are asked for: first few, so that a list is on the screen soon, then many, as every answer does the whole
 * search again. The server gives at most 1,000 at a time.
 */
export const FIRST_ROWS = 50;
export const MORE_ROWS = 1000;

/** Whether a parsed JSON value is a `T`. */
export type Check<T> = (value: unknown) => value is T;

/** The type a check lets through. */
export type Checked<C> = C extends Check<infer T> ? T : never;

/** An object of the fields `S` checks; one whose check lets `undefined` through may be left out. */
type Fields<S> = {
    [K in keyof S as undefined extends Checked<S[K]> ? never : K]: Checked<S[K]>;
} & {
    [K in keyof S as undefined extends Checked<S[K]> ? K : never]?: Exclude<Checked<S[K]>, undefined>;
};

const text: Check<string> = (value): value is string => typeof value === 'string';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Only an opaque UUID from the public response can become a route or avatar path segment. */
export const publicId: Check<string> = (value): value is string => text(value) && UUID.test(value);
const flag: Check<boolean> = (value): value is boolean => typeof value === 'boolean';
const number: Check<number> = (value): value is number => typeof value === 'number' && Number.isFinite(value);
const count: Check<number> = (value): value is number => number(value) && Number.isInteger(value) && value >= 0;

function oneOf<const T extends readonly string[]>(...words: T): Check<T[number]> {
    return (value): value is T[number] => text(value) && words.includes(value);
}

function list<T>(item: Check<T>, most = Number.POSITIVE_INFINITY, least = 0): Check<T[]> {
    return (value): value is T[] =>
        Array.isArray(value) && value.length >= least && value.length <= most && value.every(item);
}

function optional<T>(check: Check<T>): Check<T | undefined> {
    return (value): value is T | undefined => value === undefined || check(value);
}

function shape<S extends Record<string, Check<unknown>>>(fields: S): Check<Fields<S>> {
    return (value): value is Fields<S> =>
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        Object.entries(fields).every(([key, check]) => check((value as Record<string, unknown>)[key]));
}

/** `[longitude, latitude]` on the globe. */
const point = (value: unknown): value is [number, number] =>
    Array.isArray(value) &&
    value.length === 2 &&
    number(value[0]) &&
    number(value[1]) &&
    Math.abs(value[0]) <= 180 &&
    Math.abs(value[1]) <= 90;

/** `[west, south, east, north]` on the globe, in that order: a camera is fitted to it. */
const bounds = (value: unknown): value is [number, number, number, number] =>
    Array.isArray(value) &&
    value.length === 4 &&
    point([value[0], value[1]]) &&
    point([value[2], value[3]]) &&
    value[0] <= value[2] &&
    value[1] <= value[3];

/** The language of the page that something was written on. An answer of an older server does not say it. */
const locale = optional(text);

const activity = oneOf('walking', 'skiing', 'cycling', 'paddling', 'riding', 'snowshoeing', 'climbing', 'other');
/** One of the activities the catalogue is searched by. */
export type Activity = Checked<typeof activity>;

/**
 * Why a result cannot be followed: a text key. The server may give a reason this page has not heard of, whose text then comes
 * with the finder's (`/map/route-texts`): it is a reason like any other, and no cause to drop the whole answer.
 */
export type FollowReason = `catalogue.follow.${string}`;
export const isFollowReason = (value: unknown): value is FollowReason =>
    typeof value === 'string' && /^catalogue\.follow\.[a-z_]{1,40}$/.test(value);

const finish = oneOf('loop', 'one_way', 'return_same_way');

/** Whose data it is, told once for a whole answer (`credit.ts` makes what a view shows of it). */
const notice = shape({
    attribution: (value: unknown): value is string => text(value) && value.length > 0 && value.length <= 200,
    licence_url: text,
    source_url: text,
    source_updated: optional(text),
});
export type Notice = Checked<typeof notice>;

/** What is said of a route or an outing wherever it is shown. */
/** The short public lines of currently published contributions. */
export const walkerMap = shape({
    routes: list(
        shape({
            id: publicId,
            community_revision: text,
            name: text,
            activity,
            grade: text,
            total_m: count,
            walker_path: list(point, 64, 2),
        }),
    ),
});

const summary = {
    place: optional(text),
    mapped_m: optional(count),
    community_revision: optional(text),
    kind: oneOf('route', 'outing'),
    id: text,
    route_id: optional(text),
    covers_route: optional(flag),
    // `numbered` has no name and is called by `number`; `unnamed` has neither, and is a path that can be listed by its nearest place.
    label: oneOf('named', 'numbered', 'unnamed'),
    name: optional(text),
    number: optional(text),
    activity,
    special_types: list(text),
    grade_state: oneOf('graded', 'ungraded', 'unknown', 'partial', 'mixed', 'not_understood'),
    grade: optional(oneOf('easy', 'medium', 'demanding', 'expert')),
    // Said only of what is not marked all the way; nothing where it is, or where the source says nothing of it.
    marking: optional(oneOf('unmarked', 'partly')),
    // A walk or a ride with water in it, or one that is water from end to end; and how long that water is.
    crossing: optional(oneOf('part', 'all')),
    crossing_m: optional(number),
    shape: oneOf('line', 'loop', 'network', 'sections', 'unclear'),
    sections: count,
    length_m: optional(number),
    finish: optional(finish),
    total_m: optional(number),
    one_way_m: optional(number),
    bounds,
    start: optional(point),
    reviewed_on: optional(text),
    follow: flag,
    follow_reason: optional(isFollowReason),
    // Of a route with no one way through it: it can be followed as its lines (`followedAsLines` in `follow.ts`).
    follow_lines: optional(flag),
};

const result = shape({
    ...summary,
    walker_elsewhere: optional(flag),
    walker_path: optional(list(point, 64, 2)),
    starts_inside: flag,
    marker: point,
    part: count,
    drawing: optional(list(list(number))),
});
/** One row of a search. */
export type SearchResult = Checked<typeof result>;

/** A favourite's row: a search result's without what only a search says of it. */
const favouriteRow = shape({ ...summary, drawing: optional(list(list(number))) });
export type FavouriteRow = Checked<typeof favouriteRow>;

/** One favourite, as the account's list answers it and as a guest's browser keeps it. `id` is the one it is kept under. */
export const favourite = shape({
    id: text,
    saved_at: text,
    walker: optional(flag),
    result: optional(favouriteRow),
    // The catalogue shows nothing under the id now: no `result`, and what it was called.
    gone: optional(flag),
    name: optional(text),
    number: optional(text),
    // A guest's alone, from the preview the row was made of: the account's list tells it once for all of them.
    notice: optional(notice),
});
export type Favourite = Checked<typeof favourite>;

/** `GET favourites`. No ceiling: a list may hold more than the 500 it takes. */
export const favouritesAnswer = shape({ favourites: list(favourite), notice: optional(notice) });

/** `PUT favourites/{id}`. */
export const favouriteAnswer = shape({ favourite, notice });

/** `POST routes/search`. */
export const searchAnswer = shape({
    revision: text,
    results: list(result, Math.max(FIRST_ROWS, MORE_ROWS)),
    total: optional(count),
    // Where the whole catalogue was looked in for a name: how many of `total` have a line in the box. They come first.
    in_area: optional(count),
    next_cursor: optional(text),
    notice,
});

const lines = list(list(point, 512), 512);

function nullable<T>(check: Check<T>): Check<T | null> {
    return (value): value is T | null => value === null || check(value);
}

/** A point on the published height profile. Distance and height are in metres. */
export type ProfileSample = [distance: number, height: number];

const sample = (value: unknown): value is ProfileSample =>
    Array.isArray(value) && value.length === 2 && value.every(number) && value[0] >= 0;
const samples = list(sample, 192, 2);
const profile: Check<ProfileSample[]> = (value): value is ProfileSample[] =>
    samples(value) && value.every(([at], i) => !i || at > value[i - 1]![0]);

const community = shape({
    page: optional((value): value is string => text(value) && /^\/ruter\/[a-z0-9%-]+-[A-Za-z0-9]{22}$/i.test(value)),
    profile: optional(profile),
    can_contact: optional(flag),
    gravatar: optional(publicId),
    author: nullable(text),
    editor: optional(nullable(text)),
    revision: optional(count),
    licence: oneOf('CC0', 'CC-BY-4.0'),
    description: text,
    places: list(shape({ name: nullable(text), note: nullable(text), kind: text, lon: number, lat: number }), 50),
    duration_s: nullable(number),
    ascent_m: nullable(number),
    month: optional(nullable((value): value is string => text(value) && /^\d{4}-(0[1-9]|1[0-2])$/.test(value))),
    walked_on: optional(nullable((value): value is string => text(value) && catalogueDay(value) === value)),
    months: list(count, 12),
    suitable: list(text),
    access: text,
    changes: text,
    locale,
    credit: nullable(shape({ title: text, author: nullable(text), licence: text })),
});

const publicationTime = (value: unknown): value is string => text(value) && Number.isFinite(Date.parse(value));

/** A page of currently public routes attributed to one named creator, newest publication first. */
export const authorAnswer = shape({
    author: text,
    more: flag,
    routes: list(
        shape({
            id: publicId,
            title: text,
            published_at: publicationTime,
            distance_m: number,
            ascent_m: nullable(number),
            activity,
            grade: oneOf('easy', 'medium', 'demanding', 'expert'),
            licence: oneOf('CC0', 'CC-BY-4.0'),
            drawing: list(list(number, 2048, 2), 128),
        }),
        20,
        1,
    ),
});
/** One row in a creator's route list. */
export type AuthorRoute = Checked<typeof authorAnswer>['routes'][number];

/** Approved editions only. The server returns up to 50 at a time, newest first. */
export const historyAnswer = shape({
    more: flag,
    revisions: list(
        shape({
            revision: count,
            editor: nullable(text),
            published_at: publicationTime,
            changes: text,
            locale,
        }),
        50,
        1,
    ),
});
/** Public credit and change note for one edition. */
export type RouteRevision = Checked<typeof historyAnswer>['revisions'][number];

/** Public, reviewed notes for the exact version in an open preview. */
export const reportAnswer = shape({
    reports: list(
        shape({
            category: oneOf('info', 'danger', 'obstruction', 'correction'),
            message: text,
            locale,
            observed_on: text,
            photo_ids: optional(list(publicId, 3)),
            expires_on: nullable(text),
            lon: nullable(number),
            lat: nullable(number),
        }),
        50,
    ),
});
export type RouteReport = Checked<typeof reportAnswer>['reports'][number];

/** `GET routes/{id}`. */
const previewShape = {
    // A walker's new route that no reviewer has approved. No public answer says it (`in-review.ts`).
    waiting: optional(flag),
    has_photo_texts: optional(flag),
    community: optional(community),
    revision: text,
    result: shape({
        ...summary,
        added_on: optional(text),
        segment_count: optional(count),
        axis: optional(oneOf('ns', 'we')),
        road_m: optional(count),
        end: optional(point),
        start_evidence: optional(oneOf('visited', 'maintainer', 'authority')),
        access: optional(oneOf('public_road', 'parking', 'public_transport', 'boat', 'another_trail')),
        restrictions: optional(list(text)),
        recheck_on: optional(text),
        // Of a route: what the reviewed outings of it are, where there are any.
        outings: optional(
            list(shape({ id: text, covers_route: flag, finish, total_m: number, crossing_m: optional(number) }), 8),
        ),
    }),
    preview: shape({
        lines,
        partial: flag,
        detail: optional(lines),
        detail_partial: optional(flag),
        detail_bounds: optional(bounds),
    }),
    // Of a route that is in parts: the longest of them, each with its own picture. A part's number is its place here.
    sections: optional(
        list(
            shape({
                section: count,
                position: optional(count),
                shape: oneOf('line', 'loop', 'network', 'unclear'),
                length_m: number,
                crossing: optional(oneOf('part', 'all')),
                crossing_m: optional(number),
                follow: flag,
                follow_reason: optional(isFollowReason),
                follow_lines: optional(flag),
                lines,
            }),
            50,
        ),
    ),
    notice,
};
export const previewAnswer = shape(previewShape);
export type PreviewAnswer = Checked<typeof previewAnswer>;

/** `GET routes-in-review`: rows like those of a search. */
export const waitingList = shape({ routes: list(result, 100) });
/** `GET routes-in-review/{id}`: a preview with its whole line. */
export const waitingAnswer = shape({ ...previewShape, lines: list(list(point)) });
export type WaitingAnswer = Checked<typeof waitingAnswer>;

/** `GET routes/{id}/line`: the whole route for the map, every point where `exact`. */
export const wholeAnswer = shape({
    revision: text,
    id: text,
    exact: flag,
    // As many pieces and points as the source has: what bounds them is the bytes read (`client.ts`, `CEILINGS.whole`), as
    // the server's promise is one of bytes.
    lines: list(list(point)),
    // Of a route that is in parts: how many of `lines` each part of the preview's `sections` has, in their order.
    section_lines: optional(list(count, 50)),
    notice,
});
export type WholeAnswer = Checked<typeof wholeAnswer>;

/** The most points of a route to follow, on however many lines. */
const FOLLOWED_POINTS = 20_000;
const followed = { revision: text, id: text, route_id: text, activity, total_m: number, notice };
const oneLine = shape({
    ...followed,
    // Of an outing: the source says no end of a route.
    finish: optional(finish),
    one_way_m: optional(number),
    turns_at: optional(count),
    line: list(point, FOLLOWED_POINTS, 2),
});
export type LineAnswer = Checked<typeof oneLine>;
const itsLines = shape({ ...followed, lines: list(list(point, FOLLOWED_POINTS, 2), FOLLOWED_POINTS / 2, 1) });
/** Of a route that branches or lies in loose parts. The order and the direction of its lines mean nothing. */
export type LinesAnswer = Checked<typeof itsLines>;
export const hasLines = (answer: LineAnswer | LinesAnswer): answer is LinesAnswer => 'lines' in answer;

/** `GET routes/{id}/geometry`: the line to follow, or the lines, with every point of the source. */
export const lineAnswer: Check<LineAnswer | LinesAnswer> = (value): value is LineAnswer | LinesAnswer =>
    oneLine(value)
        ? !('lines' in value) &&
          // The point where it turns back is one of the line's own, neither its first nor its last.
          (value.turns_at === undefined || (value.turns_at > 0 && value.turns_at < value.line.length - 1))
        : itsLines(value) &&
          !['line', 'finish', 'one_way_m', 'turns_at'].some((key) => key in value) &&
          value.lines.reduce((points, line) => points + line.length, 0) <= FOLLOWED_POINTS;
