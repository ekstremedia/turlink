// Compare only the two submitted snapshots. Neither original recordings nor private plan IDs are needed.
import type { I18n } from '../i18n';
import { metresText } from '../record/format';
import { creditLine } from './credit';
import type { Place, Point, Snapshot } from './route';

/** Only the changed part, including a neighbouring point on each end to join it to the rest of the line. */
export interface LineChange {
    before: Point[];
    after: Point[];
}

const samePoint = (a: Point, b: Point) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

/** Ignore the common ends without realigning every later point when a new bend is inserted. */
export function changedLine(before: Point[], after: Point[]): LineChange | null {
    const length = Math.min(before.length, after.length);
    let start = 0;
    while (start < length && samePoint(before[start]!, after[start]!)) start++;
    if (start === length && before.length === after.length) return null;
    let end = 0;
    while (start + end < length && samePoint(before[before.length - end - 1]!, after[after.length - end - 1]!)) end++;
    const section = (line: Point[]) =>
        line.slice(Math.max(0, Math.min(start - 1, line.length - 2)), Math.max(2, line.length - end + 1));
    return { before: section(before), after: section(after) };
}

interface Pin {
    index: number;
    place: Place;
}
/** A uniquely matched pair that changed position. Indices belong to their own version. */
export interface PlaceMove {
    before: Pin;
    after: Pin;
}

interface PlaceChange {
    before?: Pin;
    after?: Pin;
}
const samePosition = (a: Place, b: Place) => a.lat === b.lat && a.lon === b.lon;
// A GPX round trip can turn an absent name or note into an empty string.
const samePlace = (a: Place, b: Place) =>
    samePosition(a, b) && a.kind === b.kind && (a.name ?? '') === (b.name ?? '') && (a.note ?? '') === (b.note ?? '');

/** Submitted places have no IDs. Match exact copies first, then edits, then unambiguous moves. */
export function changedPlaces(before: Place[], after: Place[]): PlaceChange[] {
    const old = before.map((place, index) => ({ place, index }));
    const next = after.map((place, index) => ({ place, index }));
    const changes: PlaceChange[] = [];
    const match = (alike: (a: Place, b: Place) => boolean, unchanged = false) => {
        for (const a of old.slice()) {
            const matches = next.filter((b) => alike(a.place, b.place));
            if (!matches.length) continue;
            const b = matches[0]!;
            // Several toilets at the same parking area can look identical. Do not guess which one moved.
            if (!unchanged && (matches.length > 1 || old.filter((item) => alike(item.place, b.place)).length > 1))
                continue;
            old.splice(old.indexOf(a), 1);
            next.splice(next.indexOf(b), 1);
            if (!unchanged) changes.push({ before: a, after: b });
        }
    };
    match(samePlace, true);
    match(samePosition);
    match(
        (a, b) =>
            a.kind === b.kind && (a.name ?? '') === (b.name ?? '') && (!!a.name || (a.note ?? '') === (b.note ?? '')),
    );
    return [...changes, ...next.map((after) => ({ after })), ...old.map((before) => ({ before }))];
}

type Amendment = Pick<
    Snapshot,
    'title' | 'description' | 'activity' | 'grade' | 'finish' | 'months' | 'suitable' | 'access' | 'places'
>;

/** Describe just the selected public changes. A name distinguishes markers of the same kind, without copying notes or positions. */
export function amendmentSummary(before: Snapshot, after: Amendment, lineChanged: boolean, { t, locale }: I18n) {
    const items: string[] = [];
    const label = (place: Place) => {
        const kind = t(`trip.story.${place.kind}`).toLocaleLowerCase(locale);
        const name = place.name?.trim();
        return name && name.toLocaleLowerCase(locale) !== kind ? `${kind} (${name})` : kind;
    };
    const places = changedPlaces(before.places, after.places);
    for (const { before: old, after: next } of places) {
        if (!old) items.push(t('community.editor.amend_added', { items: label(next!.place) }));
        else if (!next) items.push(t('community.editor.amend_removed', { items: label(old.place) }));
        else {
            const from = label(old.place);
            const to = label(next.place);
            const moved = !samePosition(old.place, next.place);
            items.push(
                t(moved ? 'community.editor.amend_moved' : 'community.editor.amend_edited', {
                    items: from === to ? to : `${from} → ${to}`,
                }),
            );
        }
    }
    const edited = (name: string) =>
        items.push(t('community.editor.amend_edited', { items: name.toLocaleLowerCase(locale) }));
    if (!places.length && before.places.some((place, i) => !samePlace(place, after.places[i]!)))
        edited(t('community.editor.amend_order'));
    // Only edits confined to the places can be attested by someone who did not walk the whole route.
    const placeCount = items.length;
    if (lineChanged) edited(t('community.editor.amend_line'));
    for (const field of ['title', 'description', 'activity', 'grade', 'finish', 'access'] as const)
        if (before[field] !== after[field]) edited(t(`community.editor.${field}`));
    if (before.months.join() !== after.months.join()) edited(t('community.editor.months'));
    if (before.suitable.join() !== after.suitable.join()) edited(t('community.editor.amend_suitable'));
    return {
        placesOnly: placeCount > 0 && items.length === placeCount,
        // Place changes come first. Keep locations separate from the text that goes into public history.
        targets: places.map(({ before, after }) => (after ?? before!).place),
        items: items.length ? items : [t('community.editor.amend_none')],
    };
}

/** Keep whole lines in the 1,000-character history field, reserving space for the editor's optional note. */
export function historyLines(items: string[], note: string, { t }: I18n) {
    // Rust counts Unicode scalar values rather than UTF-16 code units.
    const count = (text: string) => Array.from(text).length;
    const room = 1000 - (note ? count(note) + 2 : 0);
    const lines = items.map((item) => '• ' + item);
    if (count(lines.join('\n')) <= room) return { lines, remaining: [] };
    let used = 0;
    for (const [index, line] of lines.entries()) {
        const more = t('community.editor.amend_more', { count: lines.length - index });
        used += count(line) + 1;
        if (used + count(more) > room)
            return { lines: [...lines.slice(0, index), more], remaining: lines.slice(index) };
    }
    return { lines, remaining: [] };
}

/** The public snapshot and computed checks used to review a submission. */
export interface Proposal extends Snapshot {
    distance_m: number;
    ascent_m: number | null;
    /** Private, so a route copied from the public ones to a local site comes without them. */
    checks?: string[];
    editor?: string | null;
}

/** The reviewer sees actual before and after values for each changed field, in the language of the review page. */
export function routeDifference(before: Proposal, after: Proposal, { t, date, number }: I18n) {
    const line = changedLine(before.segments[0]!, after.segments[0]!);
    const places = changedPlaces(before.places, after.places);
    const fields: { label: string; before: string; after: string }[] = [];
    function field(label: string, format: (route: Proposal) => string, changed = false) {
        const old = format(before);
        const next = format(after);
        if (changed || old !== next) fields.push({ label, before: old, after: next });
    }
    const month = (n: number) => date(new Date(2024, n - 1, 1), { month: 'short' });
    const row = (...values: (string | null | undefined)[]) => values.filter(Boolean).join(' · ');
    field(
        t('admin.reviews.line'),
        (route) =>
            row(
                t('admin.reviews.points', { count: number(route.segments[0]!.length) }),
                metresText(route.distance_m, number),
                route.ascent_m === null ? null : t('admin.reviews.ascent') + ' ' + metresText(route.ascent_m, number),
                t(`community.editor.finish.${route.finish}`),
            ),
        !!line,
    );
    field(t('community.editor.title'), (route) => route.title);
    field(t('community.editor.description'), (route) => route.description);
    field(t('admin.reviews.access'), (route) => route.access);
    field(t('admin.reviews.conditions'), (route) =>
        row(
            t(`community.editor.activity.${route.activity}`),
            t(`community.editor.grade.${route.grade}`),
            route.months.map(month).join(', '),
            ...route.suitable.map((option) => t(`community.editor.suitable.${option}`)),
        ),
    );
    field(t('community.editor.date'), (route) => route.walked_on || route.month || '');
    field(t('community.editor.time'), (route) => (route.duration_s ? number(route.duration_s / 60) : ''));
    field(t('admin.reviews.credit'), (route) =>
        row(route.author && '@' + route.author, route.licence, route.credit && creditLine(route.credit)),
    );
    const labels = fields.map(({ label }) => label);
    if (places.length) labels.push(t('community.editor.places'));
    const moves = places.filter(
        (change): change is PlaceMove =>
            !!change.before && !!change.after && !samePosition(change.before.place, change.after.place),
    );
    return { line, places, fields, labels, moves };
}
