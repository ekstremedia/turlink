// What a tab remembers about what it has told the server, so that a change of the hidden zones tells nothing by itself.
//
// What is sent is to follow from where the map is moved, never from a change of the zones: a request that comes as a zone is
// removed or resized, under a map that stands still, would say that there was one. So from the change on, the cell looked at
// then, and the one last asked about, are left alone until the map moves or the page is opened again. Route starts
// stay held across reloads. The tab keeps a mark of the zones in `sessionStorage`, never the zones themselves.
//
// A route preview asks about one place the map need not look at, the start of its outing. That is never taken for a look
// (`holdsStart`), but a change of the zones holds the start as it holds the cell on screen, also a change that the map
// never looks under because it is taken back first.
//
// "Remove everything from this device" takes the zones, the cells and the mark. Once anything has been asked from the tab, all
// that stays is that something was (`forget.ts`), and nothing is asked until the map has moved.
import { cutCircle } from '../record/zones';
import type { Zone } from '../record/types';
import { MEMORY_KEY, type Remembered } from './forget';

/** FNV-1a over what the zones cut: equal for equal cuts, and not readable back. */
function mark(zones: readonly Zone[]): string {
    const cuts = zones.map((zone) => {
        const { lat, lon, radius } = cutCircle(zone);
        return `${lat},${lon},${radius}`;
    });
    let hash = 0x811c9dc5;
    for (const char of cuts.sort().join(';')) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193);
    return (hash >>> 0).toString(36);
}

export function createMemory() {
    // Storage can be absent or refused: then it is remembered for as long as the chip lives.
    let state: Remembered = { held: [] };
    try {
        const stored = JSON.parse(sessionStorage.getItem(MEMORY_KEY) ?? 'null') as Remembered | null;
        if (Array.isArray(stored?.held)) state = stored;
    } catch {}
    /** The cell looked at the time before, in this page load. */
    let last: string | undefined;
    /**
     * A start was held since the map's last look. The map's next move may be one made before the change that held it, so it
     * releases no start. Never stored: the first look of a page load releases nothing.
     */
    let unlooked = false;
    /**
     * While `state.wiped`: the cells left alone, and how many there may be. The cell on screen at the wipe is one. A map
     * starts on a view of its own and then jumps to where it was, so until it has been seen to move in this page load there
     * are two: a page loaded after the wipe, or a wipe before the jump. Never stored.
     */
    let quiet: string[] = [];
    let room = 2;
    let moved = false;
    // A new page requests its own forecast, even when the last page edited a zone. Off-screen
    // route starts still respect the saved hold. A device wipe silences both across reloads.
    let editedHere = false;

    function save() {
        try {
            sessionStorage.setItem(MEMORY_KEY, JSON.stringify(state));
        } catch {}
    }

    /** Whether a change of the zones holds `cell`: on screen then, last asked about, or the start of a preview. */
    const isHeld = (cell: string) => state.held.includes(cell) || !!state.starts?.includes(cell);

    /** Whether the map has not moved since everything was removed; a move to one cell more than there is room for ends it. */
    function stillSinceWipe(cell: string): boolean {
        if (!state.wiped) return false;
        if (quiet.includes(cell)) return true;
        if (quiet.length < room) {
            quiet.push(cell);
            return true;
        }
        delete state.wiped;
        return false;
    }

    return {
        /**
         * Takes note of the zones as just read while the map looks at `cell`, and says whether nothing may be asked for it.
         * The first read of a tab has nothing to compare with.
         */
        holds(zones: readonly Zone[], cell: string): boolean {
            const now = mark(zones);
            if (state.zones !== undefined && state.zones !== now) {
                editedHere = last !== undefined;
                state.held = [state.told, cell, state.outing].filter((held) => held !== undefined);
            } else if (last !== undefined && isHeld(last) && !isHeld(cell)) {
                // Only a move away from a held cell: a reloaded map starts on a view of its own before it jumps back.
                editedHere = false;
                state.held = [];
                if (!unlooked) delete state.starts;
            }
            unlooked = false;
            state.zones = now;
            if (last !== undefined && last !== cell) moved = true;
            last = cell;
            const still = stillSinceWipe(cell);
            save();
            return still || (editedHere && state.held.includes(cell)) || !!state.starts?.includes(cell);
        },
        /**
         * Whether nothing may be asked about `cell`, the start of an outing in a route preview. It notes that a preview is
         * about it and nothing of where the map is: no look, no move and no release of what is held. A start seen while the
         * zones are other than the map last saw them is held from then on; the mark stays the map's, so that its next look
         * still finds the change.
         */
        holdsStart(zones: readonly Zone[], cell: string): boolean {
            const now = mark(zones);
            state.zones ??= now;
            // Not after a change: the map's look is still to hold the start that was on show when it came.
            if (state.zones === now) state.outing = cell;
            else {
                unlooked = true;
                if (!state.starts?.includes(cell)) state.starts = [...(state.starts ?? []), cell];
            }
            save();
            return !!state.wiped || isHeld(cell);
        },
        /** A request about the start of an outing is leaving: what "Remove everything" goes by, should the map never ask. */
        toldStart(cell: string) {
            state.told ??= cell;
            save();
        },
        /** A request for what is looked at in `cell` is leaving. */
        told(cell: string) {
            state.told = cell;
            save();
        },
        /** Everything on this device is being removed; `forgetWeather` has seen to what is stored. */
        forget() {
            const asked = state.told !== undefined || state.wiped;
            state = asked ? { held: [], wiped: true } : { held: [] };
            editedHere = false;
            quiet = last === undefined ? [] : [last];
            room = moved ? 1 : 2;
        },
    };
}
