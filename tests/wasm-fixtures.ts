// Three tiny WebAssembly modules, written out byte by byte, that break in the ways the page must survive:
// one that cannot be instantiated, one that traps the moment it is used and one that lacks an export. The
// real core is the file `npm run build:wasm` makes; these exist so that a test can make "the core failed"
// happen on purpose, in the unit tests and in the browser tests (which serve them in place of the real module).

/** A section with its size as unsigned LEB128, which the export names make two bytes long. */
const section = (id: number, ...bytes: number[]) => [
    id,
    ...(bytes.length < 128 ? [bytes.length] : [(bytes.length & 127) | 128, bytes.length >> 7]),
    ...bytes,
];

/** The bytes of the name as a WebAssembly string: its length, then its characters. */
const name = (text: string) => [text.length, ...Array.from(text, (character) => character.charCodeAt(0))];

const MAGIC_AND_VERSION = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
/** One function type, `() -> ()`. */
const TYPES = section(1, 0x01, 0x60, 0x00, 0x00);

/**
 * A module that needs an import (`env.f`) which a page never gives it: compiling it works, instantiating it
 * fails with a `LinkError`. The page reports that as "the core could not start".
 */
export const UNLINKABLE_MODULE = new Uint8Array([
    ...MAGIC_AND_VERSION,
    ...TYPES,
    ...section(2, 0x01, ...name('env'), ...name('f'), 0x00, 0x00),
]);

/**
 * A module with the eleven exports the page looks for (memory and ten functions, two of them one body), each function of
 * which is `unreachable`: it instantiates, and the first call traps, as a panic with `panic = "abort"` does. The page
 * reports that as "the core stopped".
 */
export const TRAPPING_MODULE = new Uint8Array([
    ...MAGIC_AND_VERSION,
    ...TYPES,
    // Nine functions of that type, and one page of memory.
    ...section(3, 0x09, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00),
    ...section(5, 0x01, 0x00, 0x01),
    ...section(
        7,
        0x0b,
        ...name('memory'),
        0x02,
        0x00,
        ...name('tl_alloc'),
        0x00,
        0x00,
        ...name('tl_open'),
        0x00,
        0x01,
        ...name('tl_answer'),
        0x00,
        0x02,
        ...name('tl_close'),
        0x00,
        0x03,
        ...name('tl_edit'),
        0x00,
        0x04,
        ...name('tl_replay'),
        0x00,
        0x05,
        ...name('tl_gesture'),
        0x00,
        0x05,
        ...name('tl_export'),
        0x00,
        0x06,
        ...name('tl_output'),
        0x00,
        0x07,
        ...name('tl_release_output'),
        0x00,
        0x08,
    ),
    // Each body: no locals, `unreachable`, `end`.
    ...section(10, 0x09, ...Array.from({ length: 9 }, () => [0x03, 0x00, 0x00, 0x0b]).flat()),
]);

/**
 * A module that starts but lacks `tl_close`: not the core this page was built for (a stale or wrong file
 * served under the core's name). The page reports that as "the core could not start", not as a crash.
 */
export const INCOMPLETE_MODULE = new Uint8Array([
    ...MAGIC_AND_VERSION,
    ...TYPES,
    ...section(3, 0x03, 0x00, 0x00, 0x00),
    ...section(5, 0x01, 0x00, 0x01),
    ...section(
        7,
        0x04,
        ...name('memory'),
        0x02,
        0x00,
        ...name('tl_alloc'),
        0x00,
        0x00,
        ...name('tl_open'),
        0x00,
        0x01,
        ...name('tl_answer'),
        0x00,
        0x02,
    ),
    ...section(10, 0x03, ...Array.from({ length: 3 }, () => [0x03, 0x00, 0x00, 0x0b]).flat()),
]);
