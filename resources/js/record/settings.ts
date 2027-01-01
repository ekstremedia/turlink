// The settings of this device (R25; the layers panel's choices follow the account too, `record/map-choices.ts`), in
// `localStorage`: small, read before the first paint of the map, and never the zones or anything about a place (those
// are in IndexedDB and go nowhere). A value that is not one of the choices is the default, one key at a time, so an old
// or hand-edited entry never breaks the page. The web has no mobile-data switch and no optional sensors; language and
// theme are the site's own (the URL and the header's button).
import type { AccountChoices, UnsentChoices } from './map-choices';
import { DEFAULT_SETTINGS, type Owner, type Settings } from './types';

/** The `localStorage` key. */
export const SETTINGS_KEY = 'turlink-record';

const UPLOAD = ['live', 'after', 'never'] as const;
const INTERVALS = [10, 5, 2] as const;
const LAYERS = ['outdoor', 'satellite'] as const;

const pick = <T>(allowed: readonly T[], value: unknown, otherwise: T): T =>
    allowed.includes(value as T) ? (value as T) : otherwise;
const flag = (value: unknown, otherwise: boolean) => (typeof value === 'boolean' ? value : otherwise);

/** The saved settings, with the default for whatever is missing or not one of the choices. */
export function loadSettings(): Settings {
    let saved: Record<string, unknown> = {};
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? 'null');
        if (parsed && typeof parsed === 'object') saved = parsed as Record<string, unknown>;
    } catch {
        // Unreadable or refused: the defaults.
    }
    return {
        upload: pick(UPLOAD, saved.upload, DEFAULT_SETTINGS.upload),
        interval: pick(INTERVALS, saved.interval, DEFAULT_SETTINGS.interval),
        screen: flag(saved.screen, DEFAULT_SETTINGS.screen),
        layer: pick(LAYERS, saved.layer, DEFAULT_SETTINGS.layer),
        routes: flag(saved.routes, DEFAULT_SETTINGS.routes),
        heat: flag(saved.heat, DEFAULT_SETTINGS.heat),
        heatFriends: flag(saved.heatFriends, DEFAULT_SETTINGS.heatFriends),
        tracks: flag(saved.tracks, DEFAULT_SETTINGS.tracks),
        contours: flag(saved.contours, DEFAULT_SETTINGS.contours),
        huts: flag(saved.huts, DEFAULT_SETTINGS.huts),
        peaks: flag(saved.peaks, DEFAULT_SETTINGS.peaks),
        avalanche: flag(saved.avalanche, DEFAULT_SETTINGS.avalanche),
        flood: flag(saved.flood, DEFAULT_SETTINGS.flood),
        landslide: flag(saved.landslide, DEFAULT_SETTINGS.landslide),
        pad: flag(saved.pad, DEFAULT_SETTINGS.pad),
        creditsRead: flag(saved.creditsRead, DEFAULT_SETTINGS.creditsRead),
    };
}

/** Writes the settings down. A browser that refuses storage keeps them for the page's life only. */
export function saveSettings(settings: Settings): void {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
        // Private browsing: not saved.
    }
}

/** The `localStorage` key of the map choices an account has not been told of yet. */
export const UNSENT_KEY = 'turlink-map-unsent';

/** What a browser that refuses storage could not write: kept for the page's life. */
let unwritten: Record<Owner, AccountChoices> | null = null;

function readUnsent(): Record<Owner, AccountChoices> {
    if (unwritten) return unwritten;
    try {
        const parsed: unknown = JSON.parse(localStorage.getItem(UNSENT_KEY) ?? 'null');
        if (parsed && typeof parsed === 'object') return parsed as Record<Owner, AccountChoices>;
    } catch {
        // Unreadable or refused: nothing waits.
    }
    return {};
}

function writeUnsent(all: Record<Owner, AccountChoices>): void {
    try {
        if (Object.keys(all).length) localStorage.setItem(UNSENT_KEY, JSON.stringify(all));
        else localStorage.removeItem(UNSENT_KEY);
        unwritten = null;
    } catch {
        unwritten = all;
    }
}

/** Read from storage each time, because another tab of the same account writes there too. */
export const unsentChoices: UnsentChoices = {
    get(owner) {
        const choices = readUnsent()[owner] ?? {};
        // Older tabs could queue a path toggle while offline. Never replay it against the account.
        if (choices.paths !== undefined) {
            const { paths: _, ...current } = choices;
            return current;
        }
        return choices;
    },
    set(owner, choices) {
        const { [owner]: _, ...others } = readUnsent();
        writeUnsent(Object.keys(choices).length ? { ...others, [owner]: choices } : others);
    },
    clear: () => writeUnsent({}),
};
