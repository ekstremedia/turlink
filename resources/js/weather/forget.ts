// What the recorder's controller tells the weather: "Remove everything from this device" (the tab's memory of what it asked,
// `memory.ts`, holds cells that were looked at, some of them inside a hidden zone) and that the zones are being read again.
// On its own, and small, because the controller calls it and everything else of the weather is fetched only where the
// weather is shown.

/** The `sessionStorage` key of `memory.ts`. */
export const MEMORY_KEY = 'turlink-weather';
/** The radar's browser-only choice of open or minimized controls. No key when the layer is off. */
export const RADAR_KEY = 'turlink-radar';
/** Says to a weather client that is running to drop what it holds. */
export const FORGET_EVENT = 'turlink:forget-weather';
/**
 * Says to a running weather client that the zones may have changed, before they are read: the read can fail, and then
 * nothing else says so.
 */
export const ZONES_EVENT = 'turlink:weather-zones';

/** What `memory.ts` keeps under that key. */
export interface Remembered {
    /** The mark of the zones as last read. */
    zones?: string;
    /** The cell looked at when the last request left; an outing's start where the map has asked about none. */
    told?: string;
    /** The start of the outing a route preview was last about, asked or not: a change of the zones holds it too. */
    outing?: string;
    /** The starts a preview was about while the zones were other than marked: held also if the zones go back. */
    starts?: string[];
    /** The cells nothing is asked for. */
    held: string[];
    /** Everything was removed after something had been asked: nothing is asked until the map has moved. */
    wiped?: boolean;
}

/**
 * Removes the radar choice, the cells and the mark. Where a request has left the tab, a bare `wiped` stays, so that the cell
 * on screen is not asked about right after another was, also after a reload and where no client was running to hear of this.
 */
export function forgetWeather() {
    try {
        localStorage.removeItem(RADAR_KEY);
    } catch {}
    try {
        const stored = sessionStorage.getItem(MEMORY_KEY);
        sessionStorage.removeItem(MEMORY_KEY);
        const before = JSON.parse(stored ?? 'null') as Remembered | null;
        if (before?.told !== undefined || before?.wiped) {
            const bare: Remembered = { held: [], wiped: true };
            sessionStorage.setItem(MEMORY_KEY, JSON.stringify(bare));
        }
    } catch {}
    window.dispatchEvent(new Event(FORGET_EVENT));
}
