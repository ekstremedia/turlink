// A recorded walk uses the file editor's selection, map, profile and worker. The server owns cuts and breaks.
// History keeps ranges and individual moves on the original revision, never a second line per step.
import { computed, markRaw, nextTick, ref, shallowReactive, shallowRef, type InjectionKey } from 'vue';
import { createTripCursor } from '../../gpx/cursor';
import { createEditing, DIRECTIONS, NUDGE_M, type Direction } from '../../gpx/editing';
import { offsetPlace } from '../../gpx/hit';
import { createParser } from '../../gpx/parser';
import { recordedWalk } from '../../gpx/recorded-walk';
import { createViewer } from '../../gpx/viewer';
import type { I18n } from '../../i18n';
import type { LatLon } from '../../record/types';
import { parseServerTrip, type ServerTrack } from '../../trips/server-trip';
import {
    keptTrack,
    previewOf,
    removeFrom,
    savedIndex,
    survivingMoves,
    type MovedPoint,
    type Span,
} from './line-preview';
import { edgeDistance, waypoint } from './place-changes';
import type { WalkPlace } from '../../trips/story';
import type { WalkOwner } from './owner';

/** Keep the distance function for the new marker's end check after validating local zones. */
async function checkPlaces(places: LatLon[]) {
    try {
        const [{ idbStore }, { recordCore }, { insideAnyZone }] = await Promise.all([
            import('../../record/store'),
            import('../../record/core'),
            import('../../record/zones'),
        ]);
        const [store, core] = await Promise.all([idbStore(), recordCore()]);
        const zones = await store.zones();
        if (places.some((p) => insideAnyZone(zones, p, core.distance))) return { warning: 'trip.page.zone' };
        return { distance: core.distance };
    } catch {
        return { warning: 'trip.page.zone_error' };
    }
}

/** Check the latest local zones before coordinates leave the device, including for a cut preview. */
async function placeWarning(places: LatLon[]): Promise<string | null> {
    return places.length ? ((await checkPlaces(places)).warning ?? null) : null;
}

interface Step {
    name: string;
    description: string;
    places: WalkPlace[];
    ranges: string;
    moves: MovedPoint[];
    spans: Span[];
    count: number;
}

/** Refer only to the owner's saved revision, never resend the entire recording. */
function selection(ranges: string, moves: MovedPoint[]) {
    return { action: 'selection', ...(ranges ? { ranges } : {}), ...(moves.length ? { moves } : {}) };
}

/** Scope a draft to the owner and revision which supplied the full, unthinned line. */
export function createWalkDraft(owner: WalkOwner, i18n: I18n, close: (submit?: boolean) => void) {
    const parser = createParser();
    const viewer = createViewer(parser);
    const cursor = createTripCursor();
    const editing = createEditing(viewer, cursor, i18n, true);
    const { busy, selected, group } = editing;
    const ready = computed(() => (viewer.state.value.status === 'ready' ? viewer.state.value : null));
    const history = shallowReactive<Step[]>([]);
    const step = ref(0);
    const places = computed(() => history[step.value]?.places ?? []);
    const dirty = computed(() => {
        if (!step.value) return false;
        const entry = history[step.value]!;
        const first = history[0]!;
        return (
            !!entry.ranges ||
            !!entry.moves.length ||
            entry.name !== first.name ||
            entry.description !== first.description ||
            entry.places !== first.places
        );
    });
    const notice = ref('');
    const canRestore = ref(false);
    const saving = ref(false);
    const stale = ref(false);
    const originalCount = ref(0);
    const range = shallowRef<{ first: number; last: number; start: string; end: string; trim: boolean } | null>(null);
    editing.correction = range;
    const pendingCut = computed(() => {
        const cut = range.value;
        return !!cut && (!cut.trim || cut.first !== 0 || cut.last + 1 !== ready.value?.track.pointCount);
    });
    let saved: NonNullable<typeof ready.value>;
    let line: ServerTrack;
    let revision: string;
    let disposed = false;
    const current = () => !disposed && owner.current();
    const idle = () => current() && !busy.value && !saving.value && !stale.value;

    function problem(status: number) {
        stale.value = status === 412;
        notice.value = i18n.t(
            stale.value ? 'trip.page.stale' : status === 422 ? 'trip.page.two' : 'trip.page.failed_edit',
        );
        return false;
    }

    async function load(fallback: string) {
        parser.prepare();
        const { status, body } = await owner.api.review('GET', owner.uuid, '/corrections?editor=1');
        if (!current()) return;
        const walk = parseServerTrip(body);
        if (
            status !== 200 ||
            !walk ||
            typeof body?.revision !== 'string' ||
            !body.revision ||
            walk.track.count < 2 ||
            (walk.pointCount !== null && walk.pointCount !== walk.track.count)
        )
            throw new Error('walk');
        revision = body.revision;
        line = walk.track;
        canRestore.value = body.undo === true;
        originalCount.value = line.count;
        history.length = 0;
        history.push({
            ranges: '',
            moves: [],
            spans: [],
            count: line.count,
            name: walk.name ?? '',
            description: walk.description ?? '',
            places: walk.places ?? [],
        });
        await viewer.openServer(walk.name || fallback, recordedWalk(walk.name || fallback, line));
        if (!current()) return;
        if (!ready.value || ready.value.track.pointCount !== line.count) throw new Error('walk');
        saved = ready.value;
        await show(0);
        editing.setOn(true);
    }

    // Recalculate the map, speed and elevation together. Keep the same file number so the camera stays put. `keep` is the point
    // that is selected on the new line, or the one that took its place: the controls of it stay, and the keyboard on them.
    async function show(target: number, next?: Step, keep: number | null = null) {
        const entry = next ?? history[target]!;
        const initial = saved;
        const previous = history[step.value]!;
        const sameLine = previous.ranges === entry.ranges && previous.moves === entry.moves;
        const parsed =
            sameLine && ready.value
                ? ready.value
                : !entry.ranges && !entry.moves.length
                  ? initial
                  : await parser.parse(recordedWalk(initial.name, keptTrack(line, entry.spans, entry.moves)));
        if (!current()) return false;
        if (('ok' in parsed && !parsed.ok) || parsed.track.pointCount !== entry.count) return problem(0);
        if (next) history.splice(target, history.length - target, next);
        const track = parsed.track;
        const edit = { ...track.edit, undo: target, redo: history.length - target - 1 };
        if (!sameLine) {
            editing.select(null);
            editing.focusedSuggestion.value = null;
            cursor.fromGraph(null, false);
        }
        const waypoints = entry.places.map((p) => waypoint(p, i18n.t(`trip.story.${p.kind}`)));
        viewer.state.value = {
            ...initial,
            track: markRaw({ ...track, edit, title: entry.name || null, description: entry.description, waypoints }),
            suggestions: parsed.suggestions,
            moreSuggestions: parsed.moreSuggestions,
        };
        step.value = target;
        if (!sameLine && keep !== null) editing.select(Math.min(keep, entry.count - 1));
        return true;
    }

    let working: Promise<unknown> = Promise.resolve();

    function change(action: () => Promise<boolean>) {
        if (!idle() || !ready.value) return Promise.resolve(false);
        busy.value++;
        const said = notice.value;
        notice.value = '';
        const work = (async () => {
            try {
                // A refusal can come at once. Away first, the same one twice is said twice.
                if (said) await nextTick();
                return await action();
            } catch {
                return problem(0);
            } finally {
                busy.value--;
            }
        })();
        working = work;
        return work;
    }

    // Moving either neighbour of a cut can change whether the server leaves a break there.
    async function preview(ranges: string, moves: MovedPoint[], keep: number | null, target = step.value + 1) {
        const warning = await placeWarning(moves);
        if (!current() || stale.value || editing.placing.value) return false;
        if (warning) {
            notice.value = i18n.t(warning);
            return false;
        }
        const entry = history[step.value]!;
        if (!ranges) return show(target, { ...entry, moves }, keep);
        const result = await owner.api.review('POST', owner.uuid, '/corrections', {
            revision,
            ...selection(ranges, moves),
            preview: true,
        });
        if (!current()) return false;
        const plan = previewOf(result.body?.preview, ranges, line.count);
        if (result.status !== 200 || !plan) return problem(result.status);
        return show(target, { ...entry, ranges, moves, ...plan }, keep);
    }

    function remove(picked: Parameters<typeof removeFrom>[2], keep: number | null = null) {
        return change(async () => {
            const ranges = removeFrom(line.count, history[step.value]!.spans, picked);
            if (!ranges) return problem(422);
            if (ranges.split(',').length > 100) {
                notice.value = i18n.t('walk.edit.limit');
                return false;
            }
            return preview(ranges, survivingMoves(history[step.value]!.moves, ranges), keep);
        });
    }

    /** The step the arrow keys made, and the point they moved: the next press of them goes into the same step. */
    let nudged: { entry: Step; index: number } | null = null;

    function move(at: number, lon: number, lat: number, byKeys: boolean) {
        return change(async () => {
            const entry = history[step.value]!;
            if (
                range.value ||
                editing.placing.value ||
                !Number.isInteger(at) ||
                at < 0 ||
                at >= entry.count ||
                !Number.isFinite(lat) ||
                Math.abs(lat) > 90 ||
                !Number.isFinite(lon) ||
                Math.abs(lon) > 180
            )
                return false;
            const index = savedIndex(at, entry.spans);
            const previous = entry.moves.find((p) => p.index === index);
            if (lat === (previous?.lat ?? line.lat[index]) && lon === (previous?.lon ?? line.lon[index])) return false;
            const moves = entry.moves.filter((p) => p.index !== index);
            if (lat !== line.lat[index] || lon !== line.lon[index]) moves.push({ index, lat, lon });
            if (moves.length > 100) {
                notice.value = i18n.t('walk.edit.move_limit');
                return false;
            }
            const again = byKeys && nudged?.entry === entry && nudged.index === index;
            if (!(await preview(entry.ranges, moves, at, again ? step.value : undefined))) return false;
            nudged = byKeys ? { entry: history[step.value]!, index } : null;
            return true;
        });
    }
    const number = (at: number) => i18n.number(at + 1);
    editing.move = async (at, lon, lat) => {
        const moved = await move(at, lon, lat, false);
        if (moved) editing.say(i18n.t('gpx.edit.done.move', { number: number(at) }), true);
        return moved;
    };

    /** The metres asked for with the keys or the buttons, and of which point. What comes while the line is worked out adds up. */
    const nothing = { at: -1, east: 0, north: 0 };
    let asked = nothing;
    let nudging: Promise<boolean> | null = null;
    async function nudge(): Promise<boolean> {
        const { at, east, north } = asked;
        asked = { at, east: 0, north: 0 };
        const track = ready.value?.track;
        if ((!east && !north) || !track || at !== selected.value) return false;
        const { lon, lat } = offsetPlace(track.lon[at]!, track.lat[at]!, east, north);
        if (!(await move(at, lon, lat, true))) return false;
        let said = i18n.t('gpx.edit.done.move', { number: number(at) });
        if (!east || !north) {
            const direction: Direction = east ? (east > 0 ? 'east' : 'west') : north > 0 ? 'north' : 'south';
            said = i18n.t('gpx.edit.done.nudge', {
                number: number(at),
                metres: i18n.number(Math.abs(east + north)),
                direction: i18n.t(`gpx.edit.direction.${direction}`),
            });
        }
        editing.say(said, true);
        await nudge();
        return true;
    }
    editing.nudge = (direction, metres = NUDGE_M) => {
        const at = selected.value;
        if (at === null || group.value.length || (busy.value && !nudging)) return Promise.resolve(false);
        const { east, north } = DIRECTIONS[direction];
        if (asked.at !== at) asked = nothing;
        asked = { at, east: asked.east + east * metres, north: asked.north + north * metres };
        return (nudging ??= nudge().finally(() => {
            nudging = null;
            asked = nothing;
        }));
    };
    editing.settled = () => nudging ?? working;

    function updatePlace(p: WalkPlace, deleting: boolean) {
        const entry = history[step.value]!;
        const next = entry.places.slice();
        const index = next.findIndex((row) => row.uuid === p.uuid);
        if (deleting) {
            if (index < 0) return Promise.resolve(false);
            next.splice(index, 1);
        } else next[index < 0 ? next.length : index] = p;
        return show(step.value + 1, { ...entry, places: next });
    }

    function putPlace(p: WalkPlace, deleting: boolean) {
        return change(() => updatePlace(p, deleting));
    }

    editing.movePlace = (index, { lat, lon }) =>
        change(async () => {
            const place = places.value[index];
            if (
                !place ||
                pendingCut.value ||
                editing.placing.value ||
                !Number.isFinite(lat) ||
                !Number.isFinite(lon) ||
                Math.abs(lat) > 90 ||
                Math.abs(lon) > 180 ||
                (place.lat === lat && place.lon === lon)
            )
                return false;
            // A sharing exception near the start or finish belongs only to the old location.
            const moved = { ...place, lat, lon, show_near_ends: false };
            const checked = await checkPlaces([moved]);
            if (!current() || stale.value || pendingCut.value || editing.placing.value || places.value[index] !== place)
                return false;
            if (!checked.distance) {
                notice.value = i18n.t(checked.warning);
                return false;
            }
            moved.edge_m = edgeDistance(ready.value!.track, moved, checked.distance);
            return updatePlace(moved, false);
        });

    editing.details = (name, description) =>
        change(() => show(step.value + 1, { ...history[step.value]!, name, description }));

    const go = (to: number) =>
        change(() => (to >= 0 && to < history.length ? show(to, undefined, selected.value) : Promise.resolve(false)));
    editing.undo = async () => {
        const done = await go(step.value - 1);
        if (done) editing.say(i18n.t('gpx.edit.done.undo', { steps: i18n.number(step.value) }), true);
        return done;
    };
    editing.redo = async () => {
        const done = await go(step.value + 1);
        const steps = i18n.number(history.length - step.value - 1);
        if (done) editing.say(i18n.t('gpx.edit.done.redo', { steps }), true);
        return done;
    };
    editing.removeSelected = () => {
        const cut = range.value;
        if (cut) return cut.trim ? Promise.resolve(false) : remove({ first: cut.first, last: cut.last, keep: false });
        if (selected.value === null) return Promise.resolve(false);
        // The point after the one that goes takes its number, and the next press of Delete.
        return remove([selected.value, ...group.value], group.value.length ? null : selected.value);
    };
    editing.trimStartHere = () =>
        selected.value === null
            ? Promise.resolve(false)
            : remove({ first: selected.value, last: ready.value!.track.pointCount - 1, keep: true });
    editing.trimEndHere = () =>
        selected.value === null ? Promise.resolve(false) : remove({ first: 0, last: selected.value, keep: true });

    async function save(restore = false, submit = false) {
        if (
            !idle() ||
            !ready.value ||
            pendingCut.value ||
            (restore ? step.value !== 0 || !canRestore.value : !dirty.value)
        )
            return;
        saving.value = true;
        notice.value = '';
        busy.value++;
        try {
            const entry = history[step.value]!;
            const first = history[0]!;
            const changedPlaces = entry.places !== first.places;
            if (changedPlaces || entry.moves.length) {
                const warning = await placeWarning(changedPlaces ? [...entry.places, ...entry.moves] : entry.moves);
                if (!current()) return;
                if (warning) {
                    notice.value = i18n.t(warning);
                    return;
                }
            }
            const request = restore
                ? { revision, action: 'undo' }
                : {
                      revision,
                      ...(entry.ranges || entry.moves.length
                          ? selection(entry.ranges, entry.moves)
                          : { action: 'details' }),
                      ...(entry.name !== first.name ? { name: entry.name } : {}),
                      ...(entry.description !== first.description ? { description: entry.description } : {}),
                      ...(changedPlaces
                          ? {
                                places: entry.places.map(
                                    ({ uuid, kind, lat, lon, name, note, only_for_me, show_near_ends }) => ({
                                        uuid,
                                        kind,
                                        lat,
                                        lon,
                                        name,
                                        note,
                                        only_for_me: !!only_for_me,
                                        show_near_ends: !!show_near_ends,
                                    }),
                                ),
                            }
                          : {}),
                  };
            const result = await owner.api.review('POST', owner.uuid, '/corrections', request);
            if (!current()) return;
            if (result.status === 200) close(submit);
            else problem(result.status === 422 ? 0 : result.status);
        } catch {
            problem(0);
        } finally {
            saving.value = false;
            busy.value--;
        }
    }

    /** Save once and start from a fresh owner read. A rejected correction must leave the draft open. */
    async function contribute() {
        if (!idle() || pendingCut.value || !ready.value) return;
        if (dirty.value) return save(false, true);
        close(true);
    }

    function dispose() {
        disposed = true;
        editing.dispose();
        parser.dispose();
    }

    return {
        viewer,
        cursor,
        editing,
        ready,
        notice,
        step,
        dirty,
        range,
        pendingCut,
        originalCount,
        revision: () => revision,
        places,
        putPlace,
        placeWarning,
        saving,
        contribute,
        canRestore,
        stale,
        load,
        remove,
        save,
        dispose,
    };
}

/** The inspector and the page bar operate on the same in-memory walk. */
export const walkDraft: InjectionKey<ReturnType<typeof createWalkDraft>> = Symbol('walk-draft');
