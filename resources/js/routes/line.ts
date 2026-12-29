// The one line under the finder's field (`components/routes/RouteFinder.vue`): how many routes are in the area on show, or the
// sentence of the state, and where that state's button stands. Worked out here alone.
import type { Status } from './finder';

export interface Said {
    /** How the last thing asked for goes, or why there is no answer. */
    status: Status;
    /** The routes on show. */
    rows: number;
    /** The answer that is on its way has been long about it. */
    late: boolean;
    /** The state has a button. */
    action: boolean;
    /** The map shows another area than the rows are of, and it cannot be asked about for now. */
    held?: boolean;
}

export interface Line {
    /** The count of what is on show, or the state's sentence. */
    words: 'count' | 'state';
    /** The state's button: at the end of the line over a kept list, which does not scroll, and under the sentence with none. */
    button: 'line' | 'below' | null;
}

/** `before` is what the line says now: it goes on saying it while an answer is on its way, and not for long. */
export function lineOf({ status, rows, late, action, held }: Said, before: Line): Line {
    // A count would be of another area than the one on show: the reason stands in its place.
    if (held) return { words: 'state', button: null };
    if (status === 'loading' && !late) return before;
    if (status === 'ready' && rows) return { words: 'count', button: null };
    return { words: 'state', button: !action ? null : rows ? 'line' : 'below' };
}
