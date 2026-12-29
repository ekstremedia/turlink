// The file a drawn route starts from.
//
// A route drawn on the map has no file it was opened from, but everything that keeps a trip works on "the file as it was
// opened, and the calls made to it": the kept copy on the device, and the replay that brings it back. So a drawn route
// starts from a file too, the document of a trip with nothing in it, and the core opens exactly these bytes as an empty,
// editable trip instead of refusing them as a file with no points (`blank_gpx` in `crates/turlink-core/src/write.rs`,
// `open` in `crates/turlink-wasm/src/answer.rs`). A test opens them with the real module and checks the two agree.

/**
 * The bytes of the empty GPX document, the same literal as `turlink_core::BLANK_GPX`. It is a constant and not whatever the
 * writer makes of an empty trip, so a saved drawing keeps being recognised when the writer's header changes: change neither
 * one of them (a test opens these bytes with the real module and checks the two agree).
 */
export const BLANK_GPX =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="TurLink https://turlink.no" xmlns="http://www.topografix.com/GPX/1/1" ' +
    'xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v2" xmlns:turlink="https://turlink.no/gpx/1">\n' +
    '</gpx>\n';

/** A fresh copy of the blank document's bytes (the parser and the keeper may each hold, send or transfer theirs). */
export function blankGpxBytes(): ArrayBuffer {
    return new TextEncoder().encode(BLANK_GPX).buffer as ArrayBuffer;
}
