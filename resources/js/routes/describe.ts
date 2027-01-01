// What a row and a preview of the route finder say about a result, in the page's language: its title, its facts and its
// picture. Every value is text, never markup: a source name is shown as it is written, but for its underscores (`shownName`).
// A code with no text here is left out, so no code of the server reaches the screen.
import type { I18n } from '../i18n';
import { placeKind } from '../place-icons';
import { listDistanceText, wayText } from '../record/format';
import type { FollowFacts } from '../trips/types';
import { hasLines, type FollowReason, type LineAnswer, type LinesAnswer, type PreviewAnswer } from './contract';
import { pathOf } from './drawing';
export { pathOf } from './drawing';
import { catalogueDay, creditOf } from './credit';
import { metresBetween, type Place, type Row, type Unlisted } from './finder';

/** What a row of the list and the head of a preview have in common. */
type Summary = Row | PreviewAnswer['result'];

/** One part of the line under a title; `grade` also gives it its colour. */
export interface Fact {
    text: string;
    grade?: string;
}

/** A source name as it is shown: some of them have an underscore where a space belongs. Only the showing changes. */
export const shownName = (name: string): string => name.replace(/_+/g, ' ').trim();

/** What a path with neither a name nor a number is called: by what one does on it. */
export const pathTitle = (activity: string, { t, has }: I18n, place?: string): string =>
    place && has(`routes.path_near.${activity}`)
        ? t(`routes.path_near.${activity}`, { place })
        : t(has(`routes.path.${activity}`) ? `routes.path.${activity}` : 'routes.path.other');

/** What a route with a number and no name is called. */
export const numberTitle = (number: string, { t }: I18n): string => t('routes.name.numbered', { number });

/** The word the server finds a numbered route by, whatever the page's language (`route_catalogue/derive.rs`). */
const SERVERS_NUMBERED = 'Rute';

/**
 * What is typed, as the server is asked it: where it begins with the page's own word for a numbered route and a number
 * follows ("Route 12a"), with the server's word in its place. The field keeps what was typed.
 */
export function askedText(text: string, i18n: I18n): string {
    const word = numberTitle('', i18n).trim().toLocaleLowerCase();
    const first = /^\S+(?=\s+\S*\d)/u.exec(text)?.[0];
    return first && first.toLocaleLowerCase() === word ? SERVERS_NUMBERED + text.slice(first.length) : text;
}

/**
 * The name, or the number of a route that has none, or for a path with neither what kind of path it is: one that is water from
 * end to end is a boat crossing, whoever's walk the source says it is.
 */
export function titleOf(summary: Summary, i18n: I18n): string {
    const name = shownName(summary.name ?? '');
    if (summary.label === 'named' && name) return name;
    if (summary.label === 'numbered' && summary.number) return numberTitle(summary.number, i18n);
    return pathTitle(summary.crossing === 'all' ? 'boat' : summary.activity, i18n, summary.place);
}

/** Use whole metres for short connectors, tens below a kilometre and tenths of a kilometre after that. */
export function routeDistanceText(metres: number, number: I18n['number']): string {
    return metres < 995 ? wayText(metres, number) : listDistanceText(metres, number);
}

const withoutBoat = (metres: number, byBoat?: number) => Math.max(0, metres - (byBoat ?? 0));

/** A card and its map marker show the length travelled without a boat. Mapped segments already exclude crossings. */
export function routeMetres(result: Pick<Summary, 'length_m' | 'total_m' | 'mapped_m' | 'crossing' | 'crossing_m'>) {
    if (result.crossing === 'all') return;
    const length = result.total_m ?? result.length_m;
    return length === undefined ? result.mapped_m : withoutBoat(length, result.crossing_m);
}

/** A walk's length as it is told: what is by boat is not part of it, and it says so. */
export function lengthText(metres: number, byBoat: number | undefined, { t, number }: I18n): string {
    const distance = routeDistanceText(withoutBoat(metres, byBoat), number);
    return byBoat ? t('routes.boat.without', { distance }) : distance;
}

/**
 * What tells one part of a route from another: how long it is, or that it is a boat crossing and no walk, and its shape
 * where it is not one line.
 */
export function partFacts(
    { shape, length_m, crossing, crossing_m }: NonNullable<PreviewAnswer['sections']>[number],
    i18n: I18n,
): Fact[] {
    const { t } = i18n;
    const text = crossing === 'all' ? t('routes.path.boat') : lengthText(length_m, crossing_m, i18n);
    return shape === 'line' ? [{ text }] : [{ text }, { text: t(`routes.shape.${shape}`) }];
}

/**
 * The grade, by its hardest part where the parts differ, and saying so where some have none. The dot has the hardest's colour.
 */
function gradeOf({ grade, grade_state: state }: Summary, { t }: I18n): Fact | undefined {
    if (!grade) return;
    const name = t(`routes.grade.${grade}`);
    if (state === 'graded') return { text: name, grade };
    if (state === 'mixed') return { text: t('routes.grade.hardest', { grade: name }), grade };
    if (state === 'partial') return { text: t('routes.grade.partial', { grade: name }), grade };
}

/**
 * Activity, grade, length or what it is instead, and how far a verified start or a marked route is from `position`, in a straight
 * line. A row elsewhere than the area says instead how far from its middle it is. A boat crossing from end to end has no grade
 * and no length of a walk.
 */
export function factsOf(result: Summary, position: Place | null, i18n: I18n, showLength = true): Fact[] {
    const { t, number, has } = i18n;
    const boat = result.crossing === 'all';
    const facts: Fact[] = [{ text: boat ? t('routes.path.boat') : t(`routes.activity.${result.activity}`) }];
    const grade = boat ? undefined : gradeOf(result, i18n);
    if (grade) facts.push(grade);
    const { shape } = result;
    if (boat) {
        // Nothing of it is walked.
    } else if (shape === 'network' || shape === 'sections' || shape === 'unclear') {
        // A path without a name or a number is only what hangs together: it is never told as a route in parts.
        const parts = shape === 'sections' && result.label === 'unnamed';
        if (!parts && has(`routes.shape.${shape}`)) facts.push({ text: t(`routes.shape.${shape}`) });
    } else {
        const length = result.total_m ?? result.length_m;
        if (showLength && length !== undefined) facts.push({ text: lengthText(length, result.crossing_m, i18n) });
        if (result.finish === 'loop' || shape === 'loop') facts.push({ text: t('routes.shape.loop') });
        // The length is all of it as it is gone, so what comes back the same way has to say so.
        else if (result.finish) facts.push({ text: t(`routes.finish.${result.finish}`) });
    }
    if ('awayM' in result && result.awayM !== undefined) {
        facts.push(distanceAway(result.awayM, i18n));
    } else if (result.start && position) {
        const distance = routeDistanceText(
            metresBetween(position, { lon: result.start[0], lat: result.start[1] }),
            number,
        );
        // A marked route can be begun anywhere: its `start` is the place of it nearest the person.
        const route = 'kind' in result && result.kind === 'route';
        facts.push({ text: route ? t('map.follow.to_route', { distance }) : t('routes.start_away', { distance }) });
    } else if (result.start && 'starts_inside' in result && !result.starts_inside) {
        facts.push({ text: t('routes.passes') });
    }
    return facts;
}

/** How far an outing is and how it ends, all that is known of one that is in no list. */
export const wayOf = ({ finish, total_m, crossing_m }: NonNullable<Unlisted['going']>, i18n: I18n): Fact[] => [
    { text: lengthText(total_m, crossing_m, i18n) },
    { text: finish === 'loop' ? i18n.t('routes.shape.loop') : i18n.t(`routes.finish.${finish}`) },
];

/** One that ends within so many metres of its start is a round trip, as the core has it (`CLOSED_M` of `follow.rs`). */
const CLOSED_M = 50;
const comesBack = ({ start, end }: PreviewAnswer['result']) =>
    !!start && !!end && metresBetween({ lon: start[0], lat: start[1] }, { lon: end[0], lat: end[1] }) <= CLOSED_M;

/** Over this far from a start, what the distance is and is not is said too. */
const FAR_M = 500;

/** How one gets to an outing's start, and what that rests on, where the catalogue knows either. */
export function startOf(result: PreviewAnswer['result'], { t }: I18n): string {
    const { start, access, start_evidence: evidence } = result;
    if (!start || !(access || evidence)) return '';
    const known = [t(`routes.start.${access ?? 'place'}`), ...(evidence ? [t(`routes.start.${evidence}`)] : [])];
    return `${known.join(', ')}.`;
}

/**
 * The quiet line under "Follow": how far it is to the start (of a marked route, which one joins anywhere, to `to`, the place of
 * it nearest the person), that one ends somewhere else, and, for one who is not there, that no way to it is shown.
 */
export function goingOf(
    result: PreviewAnswer['result'],
    to: [number, number] | undefined,
    position: Place | null,
    i18n: I18n,
): string {
    const { t, number } = i18n;
    const said: string[] = [];
    if (to && position) {
        const distance = routeDistanceText(metresBetween(position, { lon: to[0], lat: to[1] }), number);
        const text =
            result.kind === 'route' ? t('map.follow.to_route', { distance }) : t('routes.start_away', { distance });
        said.push(`${text[0]!.toLocaleUpperCase()}${text.slice(1)}.`);
    }
    if (result.finish === 'one_way' && !comesBack(result)) said.push(t('routes.follow.elsewhere'));
    if (to && isFar(to, position)) said.push(t('routes.follow.far'));
    return said.join(' ');
}

/** The pieces of a measure, its figures apart from its units, which are drawn smaller: "1 t 20 min" is four of them. */
export const piecesOf = (measure: string): Array<{ text: string; figure: boolean }> =>
    [...measure.matchAll(/(\d+(?:[.,\s]\d+)*)|\D+/g)].map(([text, figure]) => ({ text, figure: !!figure }));

/** The place on these lines nearest a position. */
export function nearestOf(lines: ReadonlyArray<ReadonlyArray<[number, number]>>, { lon, lat }: Place) {
    const narrow = Math.cos((lat * Math.PI) / 180);
    let [best, nearest] = [Infinity, undefined as [number, number] | undefined];
    for (const line of lines) {
        for (let i = 1; i < line.length; i++) {
            const [a, b] = [line[i - 1]!, line[i]!];
            const [ax, ay] = [(a[0] - lon) * narrow, a[1] - lat];
            const [dx, dy] = [(b[0] - a[0]) * narrow, b[1] - a[1]];
            const long = dx * dx + dy * dy;
            const share = long ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / long)) : 0;
            const away = Math.hypot(ax + share * dx, ay + share * dy);
            if (away < best) [best, nearest] = [away, [a[0] + share * (b[0] - a[0]), a[1] + share * (b[1] - a[1])]];
        }
    }
    return nearest;
}
const isFar = ([lon, lat]: [number, number], position: Place | null) =>
    !!position && metresBetween(position, { lon, lat }) > FAR_M;

/** Why one cannot be followed, in the server's words; a reason that came before its words says only that it cannot be now. */
export const whyNot = (reason: FollowReason, { t, has }: I18n): string =>
    has(reason) ? t(reason) : t('routes.state.unavailable');

/**
 * Pieces so short and far apart that a row would show specks: under 60 units (10 px) of line in all, the route's sign says more.
 */
export function pictureOf(drawing: number[][] | undefined): string {
    let long = 0;
    for (const line of drawing ?? [])
        for (let at = 2; at + 1 < line.length; at += 2)
            long += Math.hypot(line[at]! - line[at - 2]!, line[at + 1]! - line[at - 1]!);
    return long < 60 ? '' : pathOf(drawing);
}

// From 10 km use whole kilometres. A tenth of one says little that far off.
function distanceAway(metres: number, { t, number }: I18n): Fact {
    const rounded = metres < 10_000 ? metres : Math.round(metres / 1000) * 1000;
    return { text: t('routes.away', { distance: routeDistanceText(rounded, number) }) };
}

/** The short line under a drawing. A sum of separate sections is a mapped length, not one continuous walk. */
export function listFacts(result: Summary, i18n: I18n): Fact[] {
    if (result.crossing === 'all') return [{ text: i18n.t('routes.path.boat') }];
    const metres = result.total_m ?? result.length_m ?? result.mapped_m;
    const facts: Fact[] = [];
    if (metres)
        facts.push({ text: lengthText(metres, result.mapped_m === metres ? undefined : result.crossing_m, i18n) });
    if (result.sections > 1 && result.label !== 'unnamed')
        facts.push({ text: i18n.t('routes.parts.count', { count: i18n.number(result.sections) }) });
    if ('awayM' in result && result.awayM !== undefined) facts.push(distanceAway(result.awayM, i18n));
    const grade = gradeOf(result, i18n);
    if (grade) facts.push(grade);
    return facts;
}

/** A result as a row of the list and of the chooser draws it. */
export function rowOf(result: Row, _position: Place | null, i18n: I18n) {
    return {
        id: result.id,
        title: titleOf(result, i18n),
        waiting: result.waiting,
        // That it is the catalogue's goes without saying.
        source: result.waiting
            ? i18n.t('photos.pending')
            : result.community_revision
              ? i18n.t('routes.community.walkers')
              : undefined,
        contributed: !!result.community_revision,
        facts: listFacts(result, i18n),
        path: pictureOf(result.drawing),
    };
}

/** The public byline and date at exactly the precision the walker chose. */
export function walkedOn(walk: NonNullable<PreviewAnswer['community']>, { date, t }: I18n): string {
    if (walk.walked_on)
        return t('routes.community.walked_on', { date: date(walk.walked_on, { dateStyle: 'long', timeZone: 'UTC' }) });
    return walk.month
        ? t('routes.community.walked', {
              month: date(walk.month + '-15', { month: 'long', year: 'numeric', timeZone: 'UTC' }),
          })
        : '';
}

/** Keep the original work's author distinct from the person who shared the walk. */
export function basedOn(from: NonNullable<PreviewAnswer['community']>['credit'], t: I18n['t']) {
    if (!from) return '';
    const whose = [from.author, from.licence.replaceAll('-', ' ')].filter(Boolean).join(', ');
    return `${t('routes.community.original', { title: from.title })} · ${whose}`;
}

/**
 * The `lang` of what a walker wrote, so that a screen reader reads it with the right voice. The best that is known is the language of
 * the page it was written on: nothing is said where that is this page's, or is not known.
 */
export const langOf = (written: string | undefined, { locale }: I18n) => (written === locale ? undefined : written);

/** Retain only what the route name opens. The preview and its catalogue translations can then be released. */
export function followFacts(
    { result, community, notice }: PreviewAnswer,
    line: LineAnswer | LinesAnswer,
    i18n: I18n,
): FollowFacts {
    const { t, date } = i18n;
    if (community) {
        const { author, licence, credit, changes, ascent_m, duration_s, description, profile, places } = community;
        const by = [author ?? t('routes.community.anonymous'), walkedOn(community, i18n)].filter(Boolean).join(' · ');
        return {
            ascentM: ascent_m,
            distanceM: result.total_m ?? line.total_m,
            durationS: duration_s,
            byline: by,
            description,
            profile,
            places: places.map(({ name, kind, note }) => ({ label: name || t(`trip.story.${placeKind(kind)}`), note })),
            changes,
            lang: langOf(community.locale, i18n),
            notes: [basedOn(credit, t), licence.replaceAll('-', ' ')].filter(Boolean),
        };
    }
    const { attribution, sourceDate } = creditOf(notice);
    const added = catalogueDay(result.added_on);
    const day = (value: string) => date(value, { dateStyle: 'medium', timeZone: 'UTC' });
    return {
        ...(hasLines(line) && { mapped: t('routes.details.mapped'), distanceM: line.total_m }),
        notes: [
            `${t('routes.details.source')} · Turrutebasen ${attribution}, ${t('routes.credit.processed')} · CC BY 4.0`,
            added ? `${t('routes.details.added')} ${day(added)}` : '',
            sourceDate ? `${t('routes.details.updated')} ${day(sourceDate)}` : '',
        ].filter(Boolean),
    };
}

/** Time for a walk at 4 km/h, adding ten minutes per 100 metres of ascent. Even a short walk takes time. */
export function walkingMinutes(metres: number, climb: number): number {
    return Math.max(10, Math.round(((metres * 60) / 4000 + climb / 10) / 10) * 10);
}

/** A duration in the reader's language, leaving out empty units. */
export function durationText(minutes: number, number: I18n['number']): string {
    const hours = Math.floor(minutes / 60);
    return [
        hours && number(hours, { style: 'unit', unit: 'hour' }),
        minutes % 60 && number(minutes % 60, { style: 'unit', unit: 'minute' }),
    ]
        .filter(Boolean)
        .join(' ');
}
