// Binary input to the saved walk editor. Keep this packer out of the public file viewer's initial scripts.
import type { ServerTrack } from '../trips/server-trip';
import type { RecordedWalk } from './core';

/** Pack a saved walk in the recorder's wire format, preserving every fix and break. The UTF-8 name can
 * have any byte length, so the five little-endian doubles per fix need an unaligned DataView. */
export function recordedWalk(name: string, track: ServerTrack): RecordedWalk {
    const title = new TextEncoder().encode(name);
    const stride = 5 * Float64Array.BYTES_PER_ELEMENT;
    const fixes = new ArrayBuffer(title.length + stride * track.count);
    new Uint8Array(fixes).set(title);
    const view = new DataView(fixes, title.length);
    for (let i = 0, at = 0; i < track.count; i++, at += stride) {
        view.setFloat64(at, track.lat[i]!, true);
        view.setFloat64(at + 8, track.lon[i]!, true);
        view.setFloat64(at + 16, track.ele[i] ?? NaN, true);
        view.setFloat64(at + 24, track.t[i]!, true);
    }
    for (const start of track.starts) {
        if (Number.isInteger(start) && start > 0 && start < track.count) view.setFloat64(stride * start + 32, 1, true);
    }
    return { fixes, nameLength: title.length };
}
