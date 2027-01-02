// Editing the open trip: what the visitor can do to it, which point is selected, and what is said about it.
//
// The page's one editor, made once per page next to the viewer. It holds only what the visitor is doing
// (edit mode on or off, the tool the map uses, the selected point, the sentence the live region speaks); the
// trip itself, its history and every number are the core's (`gpx/core.ts`, `crates/turlink-core/src/edit.rs`),
// reached through `viewer.edit`, which shows the edited trip. Every action here is one edit and so one step of
// undo, except a run of arrow-key nudges of one point, which the core joins into one step.
//
// A point is addressed by its index in the track's columns. The selected point is the one thing the graph, the
// map and the keyboard share: moving the graph's cursor selects the nearest point (while editing), and selecting
// a point moves the graph's cursor to it, so the graphs and the map always agree on where the visitor is.
//
// Actions run one after the other. A nudge reads the place of its point when it runs, not when it was asked for,
// so a key held down moves the point one metre a press and never two presses from the same old place.
import { computed, nextTick, shallowRef, watch, type ComputedRef, type ShallowRef } from 'vue';
import type { EditCommand, GeometryEdit } from './core';
import { bend, controls, smoothBends } from '../map/shape';
import type { TripCursor } from './cursor';
import { metresPerPixel, offsetPlace, placeOnLeg } from './hit';
import { pointsOf } from './suggestions';
import { MARK_HEIGHT_COMPUTED, nearestPoint, type Suggestion, type Track, type Waypoint } from './track';
import type { TripMap } from '../map/trip-map';
import type { Viewer } from './viewer';
import type { I18n } from '../i18n';
import { formattersFor } from '../units';

/** The active map tool. Moving one point and translating the whole route have separate hit targets. */
export type EditTool = 'pan' | 'select' | 'translate' | 'add' | 'draw' | 'freehand';

/** A point of a preview, still independent of the open file. */
export interface Position {
    lon: number;
    lat: number;
}

/** An endpoint picked on press. Its coordinates guard against a queued edit moving another point into its slot. */
export type StrokeEnd = Position & { index: number };

/** The end where the stroke began and, when snapped on release, the other end it reaches. */
type Stroke = StrokeEnd & { to?: StrokeEnd };

/** How far an arrow key moves a point, in metres: one, and ten with Shift. The buttons have the same two (`reach`). */
export const NUDGE_M = 1;
export const NUDGE_LARGE_M = 10;
/** How far the buttons that draw "a point to the north" put it from the end of the route, in metres. */
export const DRAW_STEP_M = 100;

/** How long an edit waits for the terrain's height before it is made without one. Every later edit waits behind it. */
export const TERRAIN_WAIT_MS = 5_000;

/**
 * What the map, which is loaded on its own and later, gives the editor: the ground's height at a place (from the terrain
 * tiles, `null` where there is none), and the place at the middle of the map. The editor holds no map code, so a visitor
 * who never draws never loads any for it.
 */
export interface MapAccess {
    /** The current map scale, so pasted lines sit a short drag from the original. */
    zoom?(): number;
    heightAt(lon: number, lat: number): Promise<number | null>;
    /** Drawing may use the nearest path when snapping is on. */
    centre(snap?: boolean): { lon: number; lat: number } | null;
}

/** The four ways a point is nudged: east and north in metres, and the word for the direction in the texts. */
export const DIRECTIONS = {
    north: { east: 0, north: 1 },
    east: { east: 1, north: 0 },
    south: { east: 0, north: -1 },
    west: { east: -1, north: 0 },
} as const;
export type Direction = keyof typeof DIRECTIONS;

/** The editor of the open trip. */
export interface Editing {
    /** A saved walk shares selection with a file, but only the owner’s correction handlers may change it. */
    recorded?: boolean;
    /** The current map is local to this editor, including its fullscreen host. */
    map: ShallowRef<TripMap | null>;
    /** The crosshair takes the map until the place is confirmed or cancelled. */
    placing: ShallowRef<boolean>;
    /** The inspector owns the place picker and supplies a command while placement is available. */
    addPlace: ShallowRef<((event: MouseEvent) => void) | null>;
    /** Open the inspector's place form for a rendered marker in waypoint order. */
    editPlace: ShallowRef<((index: number) => void) | null>;
    /** Both fields belong to one undo step. */
    details(title: string, description: string): Promise<boolean>;
    /** The file's independent waypoints use GPX order. */
    waypoint(at: number, waypoint: Waypoint | null): Promise<boolean>;
    /** Move a place independently of any route under its icon. */
    movePlace(index: number, position: Position): Promise<boolean>;
    /** While a range is shaded, the dock and keyboard must target the same fixes as the inspector. */
    correction?: Readonly<ShallowRef<{ first: number; last: number; trim: boolean } | null>>;
    /** Whether editing is on: the tools and the handles on the map are shown only then. */
    on: ShallowRef<boolean>;
    tool: ShallowRef<EditTool>;
    /** The selected point, or null when none is. */
    selected: ShallowRef<number | null>;
    /** The highlighted GPX segment in Move route. Null moves the complete track. */
    routePart: ShallowRef<number | null>;
    /** Where the move tool's menu was requested, in viewport pixels. */
    routeMenu: ShallowRef<{ x: number; y: number } | null>;
    /** The in-memory clipboard belongs to this open file and contains geometry only. */
    routeCopy: ShallowRef<Position[] | null>;
    copyRoute(): void;
    pasteRoute(): Promise<boolean>;
    deleteRoute(): Promise<boolean>;
    /** Additional selected vertices, with the primary point kept separately for keyboard actions. */
    group: ShallowRef<number[]>;
    inkReady: ShallowRef<boolean>;
    docked: ShallowRef<boolean>;
    mapOnly: ShallowRef<boolean>;
    grouping: ShallowRef<boolean>;
    snapping: ShallowRef<boolean>;
    /** A temporary operation may be cancelled from either the toolbar or Escape. */
    cancelDrag: ShallowRef<(() => void) | null>;
    curve: ShallowRef<boolean>;
    /** Add or remove a point from a group without moving the active point. */
    togglePoint(index: number): void;
    /** Replace the selection in one step, or extend it with a second rectangle. */
    selectPoints(indices: number[], additive?: boolean): void;
    /** Soften the selected bends without changing the sample count. */
    smoothSelected(): Promise<boolean>;
    /** One eligible end can invite a second pick. Two eligible ends preview a connection. */
    connection: ComputedRef<'pick' | 'join' | null>;
    /** Close the gap between the two selected endpoints as a single undoable change. */
    connectSelected(): Promise<boolean>;
    /** Only a deliberate click in Freehand arms a join. Drawing a stroke also selects a point. */
    joinFrom: ShallowRef<number | null>;
    /** Whether hovering this endpoint should draw a preview from the marked end. */
    canJoin(to: number, from?: number): boolean;
    /** Mark or clear the first end. Return true only when the second pick joined two segments. */
    pickEnd(index: number | null): Promise<boolean>;
    /** A free stroke or extension, a curve after a point, or a selection moved together. */
    reshape(points: Position[], target?: Stroke | number | number[]): Promise<boolean>;
    /** Tell the user when a tool could not be loaded. */
    toolFailed(): void;
    /** Says `text` in the live region. `alone` when the screen shows it already, so that only a screen reader is told. */
    say(text: string, alone?: boolean): void;
    /** The sentence for the live region: what was done, or why it was not. */
    announcement: ShallowRef<string>;
    /**
     * The sentence as a live region shows it: empty for a moment first. A region whose text does not change is not read again,
     * and a second nudge north says the same words as the first.
     */
    heard: ShallowRef<string>;
    /** What is said can be seen already, such as the number of the point that is selected: only a screen reader is told. */
    unseen: ShallowRef<boolean>;
    /** How many edits are waiting or being made. */
    busy: ShallowRef<number>;
    /** Wait for the file edits requested so far, including any terrain lookup before the worker runs. */
    settled(): Promise<unknown>;
    /**
     * The `first` of the suggestion the visitor is looking at (hovering or focusing it in the list), or null: the
     * map and the graphs draw that one stronger. A suggestion belongs to the trip it came with, so any edit clears it.
     */
    focusedSuggestion: ShallowRef<number | null>;
    /** The next point drawn starts a segment of its own (a break before it) instead of extending the one being drawn. */
    breakNext: ShallowRef<boolean>;
    toggle(): void;
    /** Turns editing on or off, as the Overview/Edit switch and "Done" do: it says so, and does nothing when it already is so. */
    setOn(on: boolean): void;
    setTool(tool: EditTool): void;
    /** Press a tool button. Pressing the active pointer switches between single and multiple selection. */
    pressTool(tool: EditTool): void;
    /** Change how points are picked, keeping the primary point when returning to single selection. */
    toggleGrouping(): void;
    /** Start a new route in navigation mode until the visitor chooses a drawing tool. */
    startDrawing(): void;
    /** What the map gives while it is shown (null before and after): heights for the points drawn, and the middle of the map. */
    attachMap(map: MapAccess | null): void;
    /** Selects point `index` (null: none) and moves the graph's cursor to it. */
    select(index: number | null): void;
    /** Selects the next point (1) or the one before (-1), and says which it is. */
    step(by: 1 | -1): void;
    /** Moves point `at` to a place, as a drag ends. */
    move(at: number, lon: number, lat: number): Promise<boolean>;
    /**
     * Draws a point at a place: at the end of the segment of the selected point if that point ends one, otherwise at the end of
     * the route. With `breakNext` it is a segment of its own. Its height is the terrain's there, or none.
     */
    drawAt(lon: number, lat: number): Promise<boolean>;
    /** Draws a point at the middle of the map: the keyboard's way to point at a place. */
    drawAtCentre(bypass?: boolean): Promise<boolean>;
    /** Draws a point `metres` from the end of the route toward `direction`. */
    drawStep(direction: Direction, metres?: number): Promise<boolean>;
    /** Puts a break after the selected point: it ends a segment and the next point starts another. */
    splitHere(): Promise<boolean>;
    /** Takes away the break after the selected point, which must end a segment that another follows. */
    mergeHere(): Promise<boolean>;
    /** How many metres the four buttons move it with one press: as chosen in their row, for as long as the editor is there. */
    reach: ShallowRef<number>;
    /** Moves the selected point `metres` toward `direction`; a run of these is one step of undo. */
    nudge(direction: Direction, metres?: number): Promise<boolean>;
    /** Move every segment together, keeping its recorded samples and one undo step. */
    moveRoute(shift: (lon: number, lat: number) => Position): Promise<boolean>;
    /** Adds a point after `after` at a place: where a click on the line was. */
    insertAt(after: number, lon: number, lat: number): Promise<boolean>;
    /** Adds a point midway between the selected point and the next one. */
    insertAfterSelected(): Promise<boolean>;
    removeSelected(): Promise<boolean>;
    /** Everything before the selected point goes. */
    trimStartHere(): Promise<boolean>;
    /** Everything after the selected point goes. */
    trimEndHere(): Promise<boolean>;
    /** The Trim tool is open: the map shows its preview, and a press there edits nothing. */
    trimming: ShallowRef<boolean>;
    /** Whether there is a route the Trim tool can cut now: two points or more, and no edit on its way. */
    canTrim: ComputedRef<boolean>;
    /** Opens the Trim tool. No point needs to be selected. */
    startTrim(): void;
    /** Closes the Trim tool and cuts nothing. Another tool, and any change to the trip, do the same. */
    endTrim(): void;
    /** Keeps the points `from` to `to` (`null`: that end is not cut), as one step of undo, and closes the Trim tool. */
    trimTo(from: number | null, to: number | null): Promise<boolean>;
    undo(): Promise<boolean>;
    redo(): Promise<boolean>;
    /** Empty a drawing at the current map position. One undo restores all its strokes. */
    clearDrawing(): Promise<boolean>;
    /** Takes back every step at once (they can be done again). */
    reset(): Promise<boolean>;
    /** Marks the suggestion starting at `first` as the one in focus (null: none). Works with editing on or off. */
    focusSuggestion(first: number | null): void;
    /** Removes the run of `suggestion`: one step of undo. Works with editing on or off. */
    acceptSuggestion(suggestion: Suggestion): Promise<boolean>;
    /** Turns `suggestion` down: not a step of undo; it is hidden until an edit changes its points or the file is opened again. */
    rejectSuggestion(suggestion: Suggestion): Promise<boolean>;
    /** Removes the runs of every suggestion at once: ONE step of undo, however many there are. */
    acceptAllSuggestions(): Promise<boolean>;
    /** Handles undo and redo in Edit, leaving Overview and text inputs alone. */
    shortcut(event: KeyboardEvent): boolean;
    /** Handles a key pressed on the selected point; true when it was one of ours. */
    pointKey(event: KeyboardEvent): boolean;
    /** Stops listening to the graph's cursor. */
    dispose(): void;
}

/** The elements whose keys are theirs: a shortcut must not take the undo of a text box. */
function typesText(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/**
 * The removal of the points `first` up to `end`. One call cannot cross a break, so there is one for each part, the last of them
 * first: the points before it keep their numbers. Every core that reads a kept draft knows these calls in a gesture.
 */
function removal({ starts, pointCount }: Track, first: number, end: number): GeometryEdit[] {
    return starts
        .map((start, i) => {
            const at = Math.max(start, first);
            return { op: 'deleteRange' as const, at, count: Math.min(starts[i + 1] ?? pointCount, end) - at };
        })
        .filter(({ count }) => count > 0)
        .reverse();
}

/** The editor for `viewer`'s trip, tied to `cursor`; its sentences are written with `i18n`. */
export function createEditing(
    viewer: Viewer,
    cursor: TripCursor,
    i18n: Pick<I18n, 't' | 'has' | 'number'>,
    recorded = false,
): Editing {
    const { t, has, number } = i18n;
    const units = formattersFor(i18n);
    const on = shallowRef(false);
    const tool = shallowRef<EditTool>('select');
    const selected = shallowRef<number | null>(null);
    const routePart = shallowRef<number | null>(null);
    const routeMenu: Editing['routeMenu'] = shallowRef(null);
    const routeCopy = shallowRef<Position[] | null>(null);
    const docked = shallowRef(false);
    const mapOnly = shallowRef(false);
    const group = shallowRef<number[]>([]);
    const grouping = shallowRef(false);
    const cancelDrag = shallowRef<(() => void) | null>(null);
    const snapping = shallowRef(false);
    const curve = shallowRef(false);
    const announcement = shallowRef('');
    const heard = shallowRef('');
    const unseen = shallowRef(false);
    const busy = shallowRef(0);
    const focusedSuggestion = shallowRef<number | null>(null);
    const breakNext = shallowRef(false);
    let map: MapAccess | null = null;
    /** Lookups that ran out of time and are still out. Until they end no other edit waits: a stroke asks many times. */
    let overdue = 0;

    /** `alone`: the screen shows it already, so the sentence is for a screen reader alone. */
    function say(text: string, alone = false) {
        announcement.value = text;
        unseen.value = alone;
        heard.value = '';
        void nextTick(() => void (heard.value = announcement.value));
    }

    /** How many points are selected together, which the panel and the map show as a number. */
    function sayCount() {
        if (group.value.length) say(t('gpx.edit.selected_count', { count: number(group.value.length + 1) }), true);
    }

    /** The open trip, or null while there is none. */
    const track = (): Track | null => (viewer.state.value.status === 'ready' ? viewer.state.value.track : null);

    const joinFrom = shallowRef<number | null>(null);
    const placing = shallowRef(false);
    const trimming = shallowRef(false);
    const canTrim = computed(() => {
        const now = track();
        return !recorded && on.value && busy.value === 0 && !!now?.edit.editable && now.pointCount > 1;
    });
    // The handles stand at the numbers of the points they opened with, and the map is lent out for placing.
    const stopTrim = watch([track, placing], () => void (trimming.value = false), { flush: 'sync' });

    /** The point tool and Freehand share the same rules. A recorded walk must keep its time order. */
    function connectionFor(at: number | null, other?: number) {
        const now = track();
        if (recorded || !now || at === null || now.starts.length < 2) return null;
        const { starts, pointCount, edit } = now;
        const endpoint = (i: number) => starts.includes(i) || i + 1 === pointCount || starts.includes(i + 1);
        if (other === undefined) {
            const gap = (at > 0 && starts.includes(at)) || starts.includes(at + 1);
            return (edit.drawn ? endpoint(at) : gap) ? 'pick' : null;
        }
        const low = Math.min(at, other);
        const high = Math.max(at, other);
        if (!edit.drawn) return high === low + 1 && starts.includes(high) ? 'join' : null;
        return endpoint(low) && endpoint(high) && starts.some((i) => i > low && i <= high) ? 'join' : null;
    }

    /** Check both ends against the current track before reading heights for a queued stroke. */
    function strokePlacement(now: Track, stroke?: Stroke) {
        if (!stroke) return { at: now.pointCount, prepend: false, reverse: false };
        const matches = (p: StrokeEnd) => now.lon[p.index] === p.lon && now.lat[p.index] === p.lat;
        const { to } = stroke;
        if (!matches(stroke) || (to && (!matches(to) || connectionFor(stroke.index, to.index) !== 'join'))) return null;

        // Grow the earlier segment first, even when a recorded gap was drawn backwards.
        const backwards = to !== undefined && stroke.index > to.index;
        const i = backwards ? to.index : stroke.index;
        const destination = backwards ? stroke : to;
        // An isolated point is both ends. Prefer extending it forward.
        const prepend = i + 1 !== now.pointCount && !now.starts.includes(i + 1);
        if (prepend && !now.starts.includes(i)) return null;
        return { at: prepend ? i : i + 1, prepend, reverse: prepend !== backwards, destination };
    }

    const connection = computed(() =>
        tool.value === 'select' && group.value.length <= 1 ? connectionFor(selected.value, group.value[0]) : null,
    );

    function connected() {
        select(null);
        return t('gpx.edit.connected');
    }

    function join(at: number, to: number) {
        return queue(() => run({ op: 'connect', at, to }, connected));
    }

    /** The number of the open file (an edit keeps it), or -1 while none is open. */
    const openFile = () => (viewer.state.value.status === 'ready' ? viewer.state.value.file : -1);

    function select(index: number | null, keepGrouping = false) {
        joinFrom.value = null;
        if (index === null && !keepGrouping) grouping.value = false;
        if (group.value.length) group.value = [];
        curve.value = false;
        selected.value = index;
        const now = track();
        if (index !== null && now) cursor.fromMap(now.distance[index]!);
    }

    // While editing, choosing a place on the graph (a press, a drag, a key) selects the point there. Passing the
    // pointer over it does not: the selection is what the keys and buttons act on, and it would follow the mouse
    // away from the point the visitor was about to move.
    const stopGraph = cursor.onGraphMove((metres, chosen) => {
        const now = track();
        if (
            !chosen ||
            !on.value ||
            trimming.value ||
            tool.value === 'translate' ||
            !now ||
            metres === null ||
            !now.edit.editable
        )
            return;
        joinFrom.value = null;
        group.value = [];
        curve.value = false;
        selected.value = nearestPoint(now, metres);
    });

    // A new file (or none) starts with nothing selected and editing off. An edit keeps the file number, so it keeps all this.
    const stopFile = watch(
        openFile,
        () => {
            select(null);
            routePart.value = null;
            routeMenu.value = null;
            routeCopy.value = null;
            snapping.value = false;
            grouping.value = false;
            mapOnly.value = false;
            on.value = false;
            tool.value = 'select';
            focusedSuggestion.value = null;
            breakNext.value = false;
            say('');
        },
        { flush: 'sync' },
    );

    // Edits wait for each other, so each can read the trip as the one before left it. An edit belongs to the file it was
    // asked of: one that waited (for its turn, or for the terrain's height) while another file was opened is dropped.
    let chain: Promise<unknown> = Promise.resolve();
    let askedOf = -1;
    function queue(job: () => Promise<boolean>): Promise<boolean> {
        // File commands can move samples or join gaps. A walk has its own revision-checked correction history.
        if (recorded) return Promise.resolve(false);
        const file = openFile();
        busy.value++;
        const done = chain
            .then(() => {
                askedOf = file;
                return file === openFile() && job();
            })
            .finally(() => void busy.value--);
        chain = done.catch(() => {});
        return done;
    }

    /** Does `command`; says `done` (given the trip before and after) when it is made, or why it was not. */
    async function run(command: EditCommand, done: (before: Track, after: Track) => string): Promise<boolean> {
        const before = track();
        if (!before || askedOf !== openFile()) return false;
        const outcome = await viewer.edit(command);
        if (!outcome.ok) {
            // A code the page has no sentence for (the core is newer than the texts) still gets one.
            const code = has(`gpx.edit.refused.${outcome.code}`) ? outcome.code : 'unknown_edit';
            say(t(`gpx.edit.refused.${code}`));
            return false;
        }
        const after = track();
        if (!after) return false;
        joinFrom.value = null;
        // The suggestions are about the trip as it was: the one in focus may be gone or somewhere else now.
        focusedSuggestion.value = null;
        say(done(before, after));
        return true;
    }

    /** Keeps the selection inside the trip after the number of points changed; an emptied drawing has none. */
    function clampSelection(after: Track) {
        if (routePart.value !== null && routePart.value >= after.starts.length)
            routePart.value = after.starts.length ? after.starts.length - 1 : null;
        if (selected.value === null) return;
        select(after.pointCount === 0 ? null : Math.min(selected.value, after.pointCount - 1));
    }

    /**
     * What the terrain says about the height at a place: `ele` is the ground's height, or null when there is none (no map
     * yet, or the terrain has no tile there). `unread` is a lookup that FAILED or did not answer in time (the network): the
     * height is not known for now, which is not the same as the terrain having none, and is told differently. The call
     * journalled is what is made, with no height either way, so a replay gives the same trip without any terrain.
     */
    async function lookup(lon: number, lat: number): Promise<{ ele: number | null; unread: boolean }> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const height = map?.heightAt(lon, lat);
            // With no wait a height that the map already has still comes first: it needs no turn of the event loop.
            const wait = overdue ? 0 : TERRAIN_WAIT_MS;
            const late = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    if (wait && height) {
                        const answered = () => void overdue--;
                        overdue++;
                        height.then(answered, answered);
                    }
                    reject(new Error('the terrain did not answer in time'));
                }, wait);
            });
            return { ele: (await Promise.race([height, late])) ?? null, unread: false };
        } catch {
            return { ele: null, unread: true };
        } finally {
            clearTimeout(timer);
        }
    }

    const heightAt = async (lon: number, lat: number) => (await lookup(lon, lat)).ele;

    type Move = Extract<GeometryEdit, { op: 'move' }>;

    /**
     * Gives `moves` the terrain's height at their new places, a few at a time. A height that could not be read stays as it is:
     * a weak signal must not empty a route of the heights it has. Resolves to the sentence that says so, or to nothing.
     */
    async function readHeights(now: Track, moves: Move[]): Promise<string> {
        // Drawn points use terrain. For a computed height in a file the core tries neighbours first. Recorded heights stay.
        const asked = moves.filter(({ at }) => now.edit.drawn || (now.marks?.[at] ?? 0) & MARK_HEIGHT_COMPUTED);
        const kept: Move[] = [];
        for (let i = 0; i < asked.length && askedOf === openFile(); i += 8) {
            await Promise.all(
                asked.slice(i, i + 8).map(async (move) => {
                    const { ele, unread } = await lookup(move.lon, move.lat);
                    move.ele = unread ? now.ele[move.at]! : ele;
                    if (unread) kept.push(move);
                }),
            );
        }
        return kept.length && now.edit.drawn ? ' ' + t('gpx.edit.heights_kept') : '';
    }

    /** Read the latest positions when a queued nudge starts. Project the whole shape before waiting for any terrain. */
    function movePoints(position: (now: Track, at: number, i: number) => Position, indices?: number[]) {
        return queue(async () => {
            const now = track();
            if (!now?.edit.editable || !now.pointCount) return false;
            const edits = Array.from({ length: indices?.length ?? now.pointCount }, (_, i): Move => {
                const at = indices?.[i] ?? i;
                return { op: 'move', at, ...position(now, at, i) };
            });
            const heights = await readHeights(now, edits);
            return run(
                { op: 'gesture', edits },
                () => t('gpx.edit.changed_points', { count: number(edits.length) }) + heights,
            );
        });
    }

    /**
     * The place a point drawn now takes in the line: the end of the selected point's segment if it ends
     * one, else the end of the route.
     */
    function drawPlace(now: Track): number {
        const at = selected.value;
        if (at !== null && at < now.pointCount && (at + 1 === now.pointCount || now.starts.includes(at + 1)))
            return at + 1;
        return now.pointCount;
    }

    /**
     * What is said of a drawn point (`done` is `append` or `new_segment`): its number, and its height, or that the terrain
     * has none there (`_no_height`), or that the height could not be read (`_unread`: the lookup failed, a different thing).
     */
    function drawnSaid(
        done: 'append' | 'new_segment',
        found: { ele: number | null; unread: boolean },
        index: number,
    ): string {
        const values = { number: number(index + 1) };
        if (found.unread) return t(`gpx.draw.done.${done}_unread`, values);
        return found.ele === null
            ? t(`gpx.draw.done.${done}_no_height`, values)
            : t(`gpx.draw.done.${done}`, { ...values, height: units.height(found.ele) });
    }

    /** Draws a point at a place, as the route's next (or as a segment of its own when `breakNext` is on). */
    function draw(lon: number, lat: number): Promise<boolean> {
        return queue(async () => {
            const now = track();
            if (!now?.edit.editable) return false;
            const at = drawPlace(now);
            const found = await lookup(lon, lat);
            // A first point is no break: there is nothing for it to be apart from.
            const op = breakNext.value && now.pointCount > 0 ? 'newSegment' : 'append';
            const made = await run({ op, at, lon, lat, ele: found.ele }, () => {
                select(at);
                return drawnSaid(op === 'append' ? 'append' : 'new_segment', found, at);
            });
            if (made) breakNext.value = false;
            return made;
        });
    }

    /**
     * Adds a point between `after` and the next, and selects it. A drawn route's point gets the terrain's height there, as
     * a drawn one does; where there is none, and in an opened file, the core works it out from the neighbours.
     */
    async function insert(after: number, lon: number, lat: number): Promise<boolean> {
        const ele = track()?.edit.drawn ? await heightAt(lon, lat) : null;
        return run({ op: 'insert', after, lon, lat, ele }, () => {
            select(after + 1);
            return t('gpx.edit.done.insert', { number: number(after + 2) });
        });
    }

    /** Resolve a whole segment only. A command without a single target must not remove several routes. */
    function partOf(now: Track) {
        const part = routePart.value ?? (now.starts.length === 1 ? 0 : null);
        if (part === null || now.starts[part] === undefined) return null;
        const start = now.starts[part]!;
        return { part, start, count: (now.starts[part + 1] ?? now.pointCount) - start };
    }

    const api: Editing = {
        recorded,
        map: shallowRef(null),
        placing,
        reach: shallowRef(NUDGE_M),
        addPlace: shallowRef(null),
        editPlace: shallowRef(null),
        details: (title, description) =>
            queue(() => run({ op: 'details', title, description }, () => t('trip.page.done'))),
        // The place's form knows whether it was added, moved or changed, and says so (`PlaceEditor`).
        waypoint: (at, waypoint) => queue(() => run({ op: 'waypoint', at, waypoint }, () => '')),
        async movePlace(index, { lon, lat }) {
            const point = track()?.waypoints[index];
            if (!point || busy.value || (point.lon === lon && point.lat === lat)) return false;
            const moved = await api.waypoint(index, { ...point, lon, lat, ele: null });
            if (moved) say(t('trip.page.place_moved'));
            return moved;
        },
        on,
        tool,
        selected,
        group,
        routePart,
        routeMenu,
        routeCopy,
        copyRoute() {
            const now = track();
            const part = now && partOf(now);
            if (!now || !part || busy.value) return;
            routeCopy.value = Array.from({ length: part.count }, (_, i) => ({
                lon: now.lon[part.start + i]!,
                lat: now.lat[part.start + i]!,
            }));
            say(t('gpx.edit.route.copied'));
        },
        pasteRoute() {
            const points = routeCopy.value;
            if (!points || busy.value || tool.value !== 'translate') return Promise.resolve(false);
            const zoom = map?.zoom?.() ?? 16;
            return api.reshape(
                points.map(({ lon, lat }) => {
                    const step = 24 * metresPerPixel(zoom, lat);
                    return offsetPlace(lon, lat, step, -step);
                }),
            );
        },
        deleteRoute() {
            const now = track();
            const part = now && partOf(now);
            if (!part || busy.value || tool.value !== 'translate') return Promise.resolve(false);
            return queue(() =>
                run({ op: 'deleteSegment', at: part.part }, (_, after) => {
                    clampSelection(after);
                    return t('gpx.edit.route.deleted');
                }),
            );
        },
        inkReady: shallowRef(false),
        docked,
        mapOnly,
        grouping,
        cancelDrag,
        snapping,
        curve,
        toolFailed() {
            tool.value = 'select';
            say(t('gpx.error.view_failed'));
        },
        selectPoints(indices, additive = false) {
            if (additive && selected.value !== null) {
                const combined = new Set(group.value);
                for (const i of indices) if (i !== selected.value) combined.add(i);
                group.value = [...combined];
                curve.value = false;
            } else {
                // An empty rectangle or a tap on the last selected point leaves the chosen tool active.
                select(indices[0] ?? null, true);
                if (indices.length > 1) group.value = indices.slice(1);
            }
            sayCount();
        },
        togglePoint(index) {
            const now = track();
            if (!now || index < 0 || index >= now.pointCount) return;
            if (selected.value === null) return select(index);
            curve.value = false;
            if (index === selected.value) return api.selectPoints(group.value);
            group.value = group.value.includes(index)
                ? group.value.filter((i) => i !== index)
                : [...group.value, index];
            sayCount();
        },
        connection,
        connectSelected() {
            if (busy.value || connection.value !== 'join') return Promise.resolve(false);
            return join(selected.value!, group.value[0]!);
        },
        joinFrom,
        canJoin: (to, from) => !busy.value && connectionFor(from ?? joinFrom.value, to) === 'join',
        async pickEnd(index) {
            if (!on.value || tool.value !== 'freehand' || busy.value) return false;
            const from = joinFrom.value;
            if (from !== null && index !== null && api.canJoin(index)) return join(from, index);
            const next = index !== from && connectionFor(index) === 'pick' ? index : null;
            select(next);
            joinFrom.value = next;
            return false;
        },
        smoothSelected() {
            const now = track();
            if (!now || selected.value === null || busy.value) return Promise.resolve(false);
            const { points, indices } = smoothBends(now, [selected.value, ...group.value]);
            if (!indices.length) {
                say(t('gpx.edit.refused.unchanged'));
                return Promise.resolve(false);
            }
            return api.reshape(points, indices);
        },
        reshape(points, target) {
            if (Array.isArray(target)) {
                if (!points.length || target.length !== points.length) return Promise.resolve(false);
                return movePoints((_, __, i) => points[i]!, target);
            }
            return queue(async () => {
                const now = track();
                if (!now?.edit.editable) return false;
                const curveAfter = typeof target === 'number' ? target : undefined;
                const stroke = typeof target === 'object' ? target : undefined;
                if (!points.length && !stroke?.to) return false;
                const placement = strokePlacement(now, stroke);
                if (!placement) return false;
                const { at, prepend, reverse, destination } = placement;
                // Building a prefix separately avoids shifting the existing track once per new sample.
                const separate = prepend || (!stroke && at > 0);
                const ordered = reverse ? points.slice().reverse() : points;
                const pasted = target === undefined && tool.value === 'translate';
                const edits: GeometryEdit[] = [];
                // Keep terrain reads bounded even on a long stroke. A recorded point keeps its sensor columns.
                for (let offset = 0; offset < points.length; offset += 8) {
                    if (askedOf !== openFile()) return false;
                    const batch = ordered.slice(offset, offset + 8);
                    edits.push(
                        ...(await Promise.all(
                            batch.map(async ({ lon, lat }, k): Promise<GeometryEdit> => {
                                const i = offset + k;
                                const ele =
                                    now.edit.drawn || curveAfter === undefined ? await heightAt(lon, lat) : null;
                                if (curveAfter !== undefined)
                                    return { op: 'insert', after: curveAfter + i, lon, lat, ele };
                                return { op: separate && !i ? 'newSegment' : 'append', at: at + i, lon, lat, ele };
                            }),
                        )),
                    );
                }
                if (prepend && points.length) edits.push({ op: 'merge', at: at + points.length - 1 });
                if (destination) {
                    // The later end shifted by the number of inserted samples. The core orients both lines.
                    edits.push({
                        op: 'connect',
                        at: prepend ? at : at + points.length - 1,
                        to: destination.index + points.length,
                    });
                }
                return run({ op: 'gesture', edits }, (_, after) => {
                    if (curveAfter === undefined) breakNext.value = false;
                    if (destination) return connected();
                    if (tool.value === 'translate') {
                        if (pasted) routePart.value = after.starts.length - 1;
                    } else select(prepend ? at : (curveAfter ?? at - 1) + points.length);
                    return t('gpx.edit.changed_points', { count: number(points.length) });
                });
            });
        },
        say,
        announcement,
        heard,
        unseen,
        busy,
        settled: () => chain,
        focusedSuggestion,
        breakNext,
        toggle() {
            api.setOn(!on.value);
        },
        setOn(next) {
            const now = track();
            if (!now?.edit.editable || on.value === next) return;
            if (!next) {
                trimming.value = false;
                joinFrom.value = null;
                focusedSuggestion.value = null;
                routeMenu.value = null;
                mapOnly.value = false;
                grouping.value = false;
                group.value = [];
                curve.value = false;
            }
            on.value = next;
            say(next ? t('gpx.edit.on') : t('gpx.edit.off'), true);
        },
        pressTool(next) {
            if (next === 'select' && tool.value === 'select') api.toggleGrouping();
            else api.setTool(next);
        },
        toggleGrouping() {
            if (tool.value !== 'select') api.setTool('select');
            curve.value = false;
            grouping.value = !grouping.value;
            if (!grouping.value) group.value = [];
        },
        setTool(next) {
            if (recorded && next !== 'pan' && next !== 'select' && !(next === 'translate' && track()?.waypoints.length))
                return;
            trimming.value = false;
            joinFrom.value = null;
            routeMenu.value = null;
            if (next === 'pan') select(null);
            if (next === 'translate') {
                const now = track();
                // An imported recording moves together until a segment is picked. A drawing starts with the last stroke.
                routePart.value = now?.edit.drawn && now.starts.length ? now.starts.length - 1 : null;
                select(null);
            } else routePart.value = null;
            group.value = [];
            grouping.value = false;
            curve.value = false;
            tool.value = next;
            if (recorded) say(t(`gpx.edit.tool.${next}`));
            else if (next === 'draw') say(t('gpx.draw.started'));
            // The same words stand over the buttons as what the hand does.
            else if (next === 'pan') say(t('gpx.draw.pan_hint'), true);
            else if (announcement.value === t('gpx.draw.pan_hint') || announcement.value === t('gpx.draw.started'))
                say('');
        },
        startDrawing() {
            if (recorded || !track()?.edit.editable) return;
            api.setTool('pan');
            on.value = true;
        },
        attachMap(next) {
            map = next;
        },
        select,
        step(by) {
            const count = track()?.pointCount ?? 0;
            if (!count) return;
            const at = Math.min(count - 1, Math.max(0, (selected.value ?? 0) + by));
            select(at);
            say(t('gpx.edit.point_number', { number: number(at + 1), count: number(count) }), true);
        },
        move: (at, lon, lat) =>
            queue(async () => {
                const now = track();
                if (!now) return false;
                const move: Move = { op: 'move', at, lon, lat };
                const heights = await readHeights(now, [move]);
                return run(move, () => {
                    select(at);
                    return t('gpx.edit.done.move', { number: number(at + 1) }) + heights;
                });
            }),
        drawAt: draw,
        drawAtCentre(bypass = false) {
            const centre = map?.centre(!bypass);
            if (!centre) {
                say(t('gpx.draw.no_map'));
                return Promise.resolve(false);
            }
            return draw(centre.lon, centre.lat);
        },
        drawStep(direction, metres = DRAW_STEP_M) {
            const now = track();
            // The end of the segment being drawn on: where the next point would go, and the point before it.
            const last = now && now.pointCount > 0 ? drawPlace(now) - 1 : null;
            if (!now || last === null) {
                say(t('gpx.draw.no_point_to_step_from'));
                return Promise.resolve(false);
            }
            const step = DIRECTIONS[direction];
            const place = offsetPlace(now.lon[last]!, now.lat[last]!, step.east * metres, step.north * metres);
            return draw(place.lon, place.lat);
        },
        splitHere() {
            return queue(async () => {
                const now = track();
                const at = selected.value;
                if (!now || at === null) return false;
                return run({ op: 'split', at }, () => t('gpx.edit.done.split', { number: number(at + 1) }));
            });
        },
        mergeHere() {
            return queue(async () => {
                const now = track();
                const at = selected.value;
                if (!now || at === null) return false;
                return run({ op: 'merge', at }, () => t('gpx.edit.done.merge', { number: number(at + 1) }));
            });
        },
        moveRoute(shift) {
            if (recorded) return Promise.resolve(false);
            const shown = track();
            if (routePart.value !== null && shown && shown.starts.length > 1) {
                const part = partOf(shown);
                if (!part) return Promise.resolve(false);
                const indices = Array.from({ length: part.count }, (_, i) => part.start + i);
                return movePoints((current, at) => shift(current.lon[at]!, current.lat[at]!), indices);
            }
            return movePoints((now, at) => shift(now.lon[at]!, now.lat[at]!));
        },
        nudge(direction, metres = NUDGE_M) {
            const focus = selected.value;
            const current = track();
            if (tool.value === 'translate') {
                const step = DIRECTIONS[direction];
                return api.moveRoute((lon, lat) => offsetPlace(lon, lat, step.east * metres, step.north * metres));
            }
            if (current && focus !== null && curve.value) {
                const control = controls(current, focus).at(-1);
                if (!control) return Promise.resolve(false);
                const step = DIRECTIONS[direction];
                const moved = offsetPlace(control.lon, control.lat, step.east * metres, step.north * metres);
                return api.reshape(bend(current, control.index, moved), control.index);
            }
            if (current && focus !== null && group.value.length) {
                const indices = [focus, ...group.value];
                const step = DIRECTIONS[direction];
                const next = offsetPlace(
                    current.lon[focus]!,
                    current.lat[focus]!,
                    step.east * metres,
                    step.north * metres,
                );
                const dx = next.lon - current.lon[focus]!,
                    dy = next.lat - current.lat[focus]!;
                return api.reshape(
                    indices.map((i) => ({ lon: current.lon[i]! + dx, lat: current.lat[i]! + dy })),
                    indices,
                );
            }
            return queue(async () => {
                const now = track();
                const at = selected.value;
                if (!now || at === null) return false;
                const step = DIRECTIONS[direction];
                const place = offsetPlace(now.lon[at]!, now.lat[at]!, step.east * metres, step.north * metres);
                const move: Move = { op: 'move', at, ...place, nudge: true };
                const heights = await readHeights(now, [move]);
                return run(
                    move,
                    () =>
                        t('gpx.edit.done.nudge', {
                            number: number(at + 1),
                            metres: number(metres),
                            direction: t(`gpx.edit.direction.${direction}`),
                        }) + heights,
                );
            });
        },
        insertAt: (after, lon, lat) => queue(() => insert(after, lon, lat)),
        insertAfterSelected() {
            return queue(async () => {
                const now = track();
                const after = selected.value;
                if (!now || after === null) return false;
                // The last point of a segment has no leg to put a point on; the core says so too, but this asks no one.
                if (after + 1 >= now.pointCount || now.starts.includes(after + 1)) {
                    say(t('gpx.edit.refused.no_leg_after'));
                    return false;
                }
                const { lon, lat } = placeOnLeg(now, after, 0.5);
                return insert(after, lon, lat);
            });
        },
        removeSelected() {
            return queue(async () => {
                const at = selected.value;
                if (at === null) return false;
                if (group.value.length) {
                    const breaks = new Set(track()?.starts);
                    const picked = [at, ...group.value].sort((a, b) => b - a);
                    // Work backwards so earlier indices stay valid. A dense stroke needs one record per run.
                    const edits: Extract<GeometryEdit, { op: 'deleteRange' }>[] = [];
                    for (const index of picked) {
                        const run = edits.at(-1);
                        if (run && index + 1 === run.at && !breaks.has(run.at)) {
                            run.at = index;
                            run.count++;
                        } else edits.push({ op: 'deleteRange', at: index, count: 1 });
                    }
                    return run({ op: 'gesture', edits }, () => {
                        select(null);
                        return t('gpx.edit.deleted_points', { count: number(picked.length) });
                    });
                }
                return run({ op: 'delete', at }, (_, after) => {
                    clampSelection(after);
                    return t('gpx.edit.done.delete', { number: number(at + 1) });
                });
            });
        },
        trimStartHere() {
            return queue(async () => {
                const at = selected.value;
                if (at === null) return false;
                return run({ op: 'trimStart', at }, (before, after) => {
                    select(0);
                    return t('gpx.edit.done.trim_start', { count: number(before.pointCount - after.pointCount) });
                });
            });
        },
        trimEndHere() {
            return queue(async () => {
                const at = selected.value;
                if (at === null) return false;
                return run({ op: 'trimEnd', at }, (before, after) => {
                    select(after.pointCount - 1);
                    return t('gpx.edit.done.trim_end', { count: number(before.pointCount - after.pointCount) });
                });
            });
        },
        trimming,
        canTrim,
        startTrim() {
            if (!canTrim.value || trimming.value || placing.value) return;
            select(null);
            routeMenu.value = null;
            trimming.value = true;
        },
        endTrim: () => void (trimming.value = false),
        trimTo(from, to) {
            if (!trimming.value || (from === null && to === null)) return Promise.resolve(false);
            const done = from === null ? 'trim_end' : to === null ? 'trim_start' : 'trim';
            return queue(async () => {
                const now = track();
                // An edit that was made meanwhile has moved the points, and closed the tool.
                if (!now || !trimming.value) return false;
                const edits = [
                    ...(to === null ? [] : removal(now, to + 1, now.pointCount)),
                    ...(from === null ? [] : removal(now, 0, from)),
                ];
                return run({ op: 'gesture', edits }, (before, after) => {
                    clampSelection(after);
                    return t(`gpx.edit.done.${done}`, { count: number(before.pointCount - after.pointCount) });
                });
            });
        },
        undo: () =>
            queue(() =>
                run({ op: 'undo' }, (_, after) => {
                    clampSelection(after);
                    return t('gpx.edit.done.undo', { steps: number(after.edit.undo) });
                }),
            ),
        redo: () =>
            queue(() =>
                run({ op: 'redo' }, (_, after) => {
                    clampSelection(after);
                    return t('gpx.edit.done.redo', { steps: number(after.edit.redo) });
                }),
            ),
        clearDrawing() {
            const now = track();
            if (!on.value || busy.value || !now?.edit.drawn || !now.pointCount) return Promise.resolve(false);
            const edits = removal(now, 0, now.pointCount);
            return queue(() =>
                run({ op: 'gesture', edits }, () => {
                    breakNext.value = false;
                    api.setTool('pan');
                    return t('gpx.edit.done.clear');
                }),
            );
        },
        reset: () =>
            queue(() =>
                run({ op: 'reset' }, (_, after) => {
                    clampSelection(after);
                    return t('gpx.edit.done.reset');
                }),
            ),
        focusSuggestion(first) {
            focusedSuggestion.value = first;
        },
        acceptSuggestion: (suggestion) =>
            queue(() =>
                run({ op: 'accept', at: suggestion.first }, (_, after) => {
                    clampSelection(after);
                    return t('gpx.suggest.done.accept', { points: pointsOf(suggestion, i18n) });
                }),
            ),
        rejectSuggestion: (suggestion) =>
            queue(() =>
                run({ op: 'reject', at: suggestion.first }, () =>
                    t('gpx.suggest.done.reject', { points: pointsOf(suggestion, i18n) }),
                ),
            ),
        acceptAllSuggestions: () =>
            queue(() =>
                run({ op: 'acceptAll' }, (before, after) => {
                    clampSelection(after);
                    return t('gpx.suggest.done.accept_all', { count: number(before.pointCount - after.pointCount) });
                }),
            ),
        shortcut(event) {
            if (api.placing.value) return false;
            if (!on.value || typesText(event.target) || !track()?.edit.editable) return false;
            if (!(event.ctrlKey || event.metaKey) || event.altKey) return false;
            const key = event.key.toLowerCase();
            if (key === 'z' && !event.shiftKey) void api.undo();
            else if ((key === 'z' && event.shiftKey) || (key === 'y' && !event.shiftKey)) void api.redo();
            else return false;
            event.preventDefault();
            return true;
        },
        pointKey(event) {
            if (event.ctrlKey || event.metaKey || event.altKey) return false;
            // A recorded point can be moved and removed, one at a time. Its line stays one line, with no new points.
            const arrow = event.key.startsWith('Arrow');
            if (recorded && (tool.value === 'translate' || (arrow && group.value.length))) return false;
            if (recorded && !arrow && !['PageUp', 'PageDown', 'Delete', 'Backspace'].includes(event.key)) return false;
            if (group.value.length && ['Insert', 's', 'S', 'm', 'M'].includes(event.key)) return false;
            if (tool.value === 'translate' ? !arrow : selected.value === null) return false;
            const large = event.shiftKey ? NUDGE_LARGE_M : NUDGE_M;
            switch (event.key) {
                case 'ArrowUp':
                    void api.nudge('north', large);
                    break;
                case 'ArrowDown':
                    void api.nudge('south', large);
                    break;
                case 'ArrowLeft':
                    void api.nudge('west', large);
                    break;
                case 'ArrowRight':
                    void api.nudge('east', large);
                    break;
                case 'Delete':
                case 'Backspace':
                    if (event.repeat || busy.value) return false;
                    void api.removeSelected();
                    break;
                case 'Insert':
                    void api.insertAfterSelected();
                    break;
                case 's':
                case 'S':
                    void api.splitHere();
                    break;
                case 'm':
                case 'M':
                    void api.mergeHere();
                    break;
                case 'PageUp':
                    api.step(-1);
                    break;
                case 'PageDown':
                    if (grouping.value) {
                        api.togglePoint(group.value.reduce((max, i) => Math.max(max, i), selected.value!) + 1);
                        break;
                    }
                    api.step(1);
                    break;
                default:
                    return false;
            }
            event.preventDefault();
            return true;
        },
        dispose() {
            stopGraph();
            stopFile();
            stopTrim();
        },
    };
    return api;
}
