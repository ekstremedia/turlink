// What can be wrong with a file a visitor opens, and the limits that decide it.
//
// Every kind has its own translated message (`gpx.error.<kind>`), so a visitor learns whether
// the file is too big, is not GPX at all, is damaged, or is fine and simply holds nothing to
// show. The Rust core names most of them with a stable `code` (`Error::code` in turlink-core: the
// codes are the kinds' names); the rest are decided here, before the core runs, or are about the
// core itself (`core_unavailable`, `core_crashed`).

/**
 * Largest file opened, in bytes. The core refuses more than this too (`MAX_GPX_BYTES`), but only after the file has been read
 * into memory, so the size is checked first.
 */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** A track with more points than this opens with a warning; it is still shown. */
export const WARNING_POINT_COUNT = 100_000;

/** Why a file could not be shown. Each is a key under `gpx.error.`. */
export type ProblemKind =
    | 'too_large'
    | 'empty'
    | 'invalid_xml'
    | 'unsupported_doctype'
    /** The file is in an encoding the core does not read (UTF-16 and the like); UTF-8 and Latin-1 are read. */
    | 'unsupported_encoding'
    | 'not_gpx'
    | 'invalid_coordinate'
    | 'no_track'
    | 'unreadable'
    | 'example_failed'
    /** WebAssembly could not start: not supported or blocked, the module not fetched, not valid. */
    | 'core_unavailable'
    /** The core stopped on this file (a panic, or no memory left). */
    | 'core_crashed';

/**
 * The problem a core error code stands for. A file with no point at all reads `no_track`:
 * "nothing to show". A code the page does not know (the core changed) is `unreadable`, never a blank page.
 */
export function problemFor(code: unknown): ProblemKind {
    switch (code) {
        case 'too_large':
        case 'empty':
        case 'invalid_xml':
        case 'unsupported_doctype':
        case 'unsupported_encoding':
        case 'not_gpx':
        case 'invalid_coordinate':
        case 'no_track':
        case 'core_unavailable':
        case 'core_crashed':
            return code;
        default:
            return 'unreadable';
    }
}
