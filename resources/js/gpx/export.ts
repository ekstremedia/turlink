// Giving the visitor the corrected trip as a file: its name, and the download.
//
// The GPX file is made by the core (`Session.exportGpx` in `core.ts`: GPX with the times and measurements of every
// untouched point, and what was changed marked, see `crates/turlink-core/src/write.rs`), the GeoJSON one by
// `geojson.ts` from the trip on the page. What happens here is the browser's part: a `Blob` of the file, an object
// URL for it, a click on an anchor with a `download` name, and the URL given back. Nothing is sent anywhere and no request is
// made: a `blob:` address is memory of this page, which `tests/browser/saved.spec.ts` shows with a log of every request.
import { shallowRef, type ShallowRef } from 'vue';
import { MAX_FILE_BYTES } from './problems';
import type { Viewer } from './viewer';
import type { SourceCredit } from '../route-library/route';
import type { I18n } from '../i18n';

/** The longest base name of the file, in characters: file systems stop at 255 bytes, and the suffix and a counter need room. */
const MAX_BASE_CHARS = 120;

/** The suffix that marks a file as one TurLink wrote. */
const SUFFIX = '-turlink';

/** The formats a trip is exported as, each with the type of its file. The key is the file's extension too. */
const FORMATS = { gpx: 'application/gpx+xml', geojson: 'application/geo+json' } as const;

export type ExportFormat = keyof typeof FORMATS;

/**
 * The name of the exported file for a trip opened as `name`: `<original>-turlink.gpx`, or with the other `format`'s
 * extension. The original's `.gpx` goes (the name is not `trip.gpx-turlink.gpx`), and a name TurLink wrote already does not
 * get a second suffix. What no file name may hold (path separators, control characters and the characters Windows
 * refuses) becomes `_`, a name that is nothing but dots or space is `trip`, and a long one is cut.
 */
export function exportFileName(name: string, format: ExportFormat = 'gpx'): string {
    // By code points, so that a letter outside the basic plane is one character and never cut in two.
    const clean = Array.from(name, (char) =>
        char.codePointAt(0)! < 0x20 || char === '\u007f' || '<>:"/\\|?*'.includes(char) ? '_' : char,
    ).join('');
    let base = clean
        .trim()
        .replace(/\.gpx$/i, '')
        .trim();
    base = Array.from(base)
        .slice(0, MAX_BASE_CHARS)
        .join('')
        .replace(new RegExp(`${SUFFIX}$`, 'i'), '');
    // A user-supplied title can have many four-byte characters. Reserve the suffix and stop at a complete code point.
    const ending = `${SUFFIX}.${format}`;
    const { read } = new TextEncoder().encodeInto(base, new Uint8Array(255 - ending.length));
    base = base.slice(0, read);
    // A name of dots alone would be a directory ("." or ".."), and one with a dot or a space at the end is refused on Windows.
    base = base.replace(/[. ]+$/, '').replace(/^\.+/, '');
    return `${base === '' ? 'trip' : base}${ending}`;
}

/** What `download` needs of the browser, so a test can look at what it does. */
export interface DownloadDeps {
    createObjectURL: (blob: Blob) => string;
    revokeObjectURL: (url: string) => void;
    /** Makes the anchor the click is made on (it is never put in the page). */
    createAnchor: () => HTMLAnchorElement;
    /** Runs `callback` after `ms` (the URL is given back a moment after the click, once the browser has started the download). */
    later: (callback: () => void, ms: number) => void;
}

const browser = (): DownloadDeps => ({
    createObjectURL: (blob) => URL.createObjectURL(blob),
    revokeObjectURL: (url) => URL.revokeObjectURL(url),
    createAnchor: () => document.createElement('a'),
    later: (callback, ms) => void setTimeout(callback, ms),
});

/**
 * How long the object URL lives after the click, in milliseconds. The click starts the download at once in every
 * browser, but Safari reads the blob a moment later; giving the URL back at once would make that file empty.
 */
export const REVOKE_AFTER_MS = 10_000;

/** Hands `file` to the visitor as a download called `fileName`, and gives the object URL back after `REVOKE_AFTER_MS`. */
export function download(file: BlobPart, fileName: string, type: string, deps: DownloadDeps = browser()): void {
    const url = deps.createObjectURL(new Blob([file], { type }));
    const anchor = deps.createAnchor();
    anchor.href = url;
    anchor.download = fileName;
    // Never shown: the click is all it is for.
    anchor.rel = 'noopener';
    anchor.click();
    deps.later(() => deps.revokeObjectURL(url), REVOKE_AFTER_MS);
}

/** The export button's state: what is being done, and the sentence for the live region. */
export interface Exporter {
    /** Whether a file is being made. */
    busy: ShallowRef<boolean>;
    /** The sentence for the live region: that the file was made, or why not. */
    announcement: ShallowRef<string>;
    /** Counts every sentence said, even one equal to the last (see `Editing.said`). */
    said: ShallowRef<number>;
    /** Makes the file and offers it as a download. Resolves true when the download was started. */
    run(format?: ExportFormat): Promise<boolean>;
}

/** The exporter of `viewer`'s trip, saying what it does with `i18n`; `deps` is the browser's part (a test passes its own). */
export function createExporter(
    viewer: Viewer,
    i18n: Pick<I18n, 't'>,
    deps?: DownloadDeps,
    source?: () => SourceCredit | undefined,
): Exporter {
    const busy = shallowRef(false);
    const announcement = shallowRef('');
    const said = shallowRef(0);
    const say = (text: string) => {
        announcement.value = text;
        said.value++;
    };

    async function make(format: ExportFormat) {
        if (format === 'gpx') return viewer.exportGpx();
        const [trip, { geojson }] = await Promise.all([viewer.settledTrip(), import('./geojson')]);
        return trip.ok ? { ok: true as const, bytes: geojson(trip.track), name: trip.name } : trip;
    }

    return {
        busy,
        announcement,
        said,
        async run(format = 'gpx') {
            if (busy.value) return false;
            busy.value = true;
            say(i18n.t('gpx.export.working'));
            try {
                const credit = source?.();
                const outcome = await make(format);
                if (!outcome.ok) {
                    // Not a failure to try again: there is nothing to write until a point is drawn.
                    if (outcome.code === 'empty') say(i18n.t('gpx.export.empty'));
                    else say(i18n.t('gpx.export.failed'));
                    return false;
                }
                const fileName = exportFileName(outcome.name, format);
                const output = credit
                    ? (await import('../route-library/credit')).creditFile(outcome.bytes, credit)
                    : outcome.bytes;
                if (credit && source?.() !== credit) return false;
                download(output, fileName, FORMATS[format], deps);
                // A GPX file TurLink wrote can be bigger than the biggest it reads (heart rates make a long trip 20 MB
                // or more); it is the visitor's all the same, and they are told before they find out by trying.
                if (typeof outcome.bytes !== 'string' && outcome.bytes.byteLength > MAX_FILE_BYTES) {
                    say(i18n.t('gpx.export.done_big', { file: fileName, megabytes: MAX_FILE_BYTES / (1024 * 1024) }));
                } else {
                    say(i18n.t('gpx.export.done', { file: fileName }));
                }
                return true;
            } catch {
                say(i18n.t('gpx.export.failed'));
                return false;
            } finally {
                busy.value = false;
            }
        },
    };
}
