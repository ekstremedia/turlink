// The worker encodes each call once. The page keeps those same bytes between visits.
import type { EditCommand } from './core';

/** The module's codes for the edits (`EDIT_*` in `crates/turlink-wasm/src/answer.rs`). */
const EDIT_CODES = {
    move: 1,
    nudge: 2,
    insert: 3,
    delete: 4,
    trimStart: 5,
    trimEnd: 6,
    undo: 7,
    redo: 8,
    reset: 9,
    accept: 10,
    acceptAll: 11,
    reject: 12,
    append: 13,
    newSegment: 14,
    split: 15,
    merge: 16,
    gesture: 17,
    deleteSegment: 18,
    deleteRange: 19,
    connect: 20,
    details: 21,
    waypoint: 22,
    deleteWaypoint: 23,
} as const;

/** The five numbers of one call: `op, at, lon, lat, ele`. */
export type JournalEntry = [number, number, number, number, number];

/**
 * The header of a command, `[op, at, lon, lat, ele]`. For a scalar call this is the entire record.
 *
 * `ele` is the height in metres the page looked up in the terrain for a point it draws (or moves or inserts, in a
 * drawn route), and NaN for none, which is what every other call has. A look-up that failed (the network, as opposed to a place
 * the terrain has no tile for) is journalled as none too, or as the height that a moved point had: the call that was made is
 * what is kept, so the trip replays the same. A height is data in the call, never something the module looks up, so that a
 * journal gives the same trip on every replay, with no request and no terrain.
 */
export function journalEntry(command: EditCommand): JournalEntry {
    if (command.op === 'waypoint') {
        const point = command.waypoint;
        return point
            ? [EDIT_CODES.waypoint, command.at, point.lon, point.lat, point.ele ?? NaN]
            : [EDIT_CODES.deleteWaypoint, command.at, 0, 0, NaN];
    }
    // A group starts with its size. The following records keep the original scalar format.
    if (command.op === 'gesture') return [EDIT_CODES.gesture, command.edits.length, 0, 0, NaN];
    if (command.op === 'deleteRange') return [EDIT_CODES.deleteRange, command.at, command.count, 0, NaN];
    if (command.op === 'connect') return [EDIT_CODES.connect, command.at, command.to, 0, NaN];
    const op = command.op === 'move' && command.nudge ? EDIT_CODES.nudge : EDIT_CODES[command.op];
    const at = 'at' in command ? command.at : 'after' in command ? command.after : 0;
    const [lon, lat] = 'lon' in command ? [command.lon, command.lat] : [0, 0];
    const ele = 'ele' in command && typeof command.ele === 'number' && Number.isFinite(command.ele) ? command.ele : NaN;
    return [op, at, lon, lat, ele];
}

/** Pack the header and any trailing records for one edit in the format read by `tl_replay`. */
export function journalRecord(command: EditCommand): Float64Array {
    const header = journalEntry(command);
    if (command.op === 'gesture') {
        const calls = new Float64Array((1 + command.edits.length) * header.length);
        calls.set(header);
        command.edits.forEach((edit, i) => calls.set(journalEntry(edit), (i + 1) * header.length));
        return calls;
    }
    if (command.op === 'details') return withText(header, [command.title, command.description]);
    if (command.op === 'waypoint' && command.waypoint) {
        const { name, desc, sym } = command.waypoint;
        return withText(header, [name, desc, sym]);
    }
    return new Float64Array(header);
}

// Each UTF-8 field follows its 32-bit byte length. Only the end of the whole record is padded to a 40-byte boundary.
function withText(header: JournalEntry, fields: (string | null)[]): Float64Array {
    const encoder = new TextEncoder();
    const encoded = fields.map((text) => encoder.encode(text ?? ''));
    const size = header.length * Float64Array.BYTES_PER_ELEMENT;
    const length = encoded.reduce((total, bytes) => total + 4 + bytes.length, size);
    const record = new Float64Array(Math.ceil(length / size) * header.length);
    record.set(header);
    const bytes = new Uint8Array(record.buffer);
    const view = new DataView(record.buffer);
    let offset = size;
    for (const field of encoded) {
        view.setUint32(offset, field.length, true);
        bytes.set(field, offset + 4);
        offset += 4 + field.length;
    }
    return record;
}
