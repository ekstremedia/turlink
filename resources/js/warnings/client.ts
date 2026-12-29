// Asks our own server for the warnings of the whole country, and keeps them while they are wanted. The browser never asks
// NVE or MET.
//
// What it promises (`docs/app-api.md`, "Warnings"):
//   * the requests are the same for every place: none names one, and none is made or held back because of where the map looks
//     or of a hidden zone, or of which layers are on. They carry no cookie and no referrer;
//   * MET's `weather` warnings are asked about only where the list names them. Where the site has them on (`weatherOn`) and
//     there is no list, or one that does not name them, they are not available; else they are `null`, and nothing says that
//     they were looked at;
//   * the list is read at the start, every five minutes while the page is seen, and when it is seen again. The clock is
//     looked at first, so that yesterday is not shown as today while the answer is on its way, nor a list from hours ago
//     as current: past `STALE_MS` what it holds is old, and an empty flood or landslide list is not available;
//   * after a `404` for shapes the list is read once more past the cache. The same hash again, or a second failure, and
//     those areas are not available: it never loops, and a hash that answered `404` is not asked for again. Shapes that
//     failed otherwise are asked for again with the next look, and when the network is back;
//   * a list that cannot be had leaves the last one, said to be old, until its warnings run out. An old answer with nothing
//     left in it is not available, never "nothing is warned";
//   * while a walk is on (`keep`), the list, its shapes and the whole warnings of every source that has some are held on the
//     device too (`kept.ts`), and asked for as soon as the list changes: the same requests for everyone. A page with no list
//     and no network takes that copy, as old. A newer answer replaces it, or removes it when no walk is on.
import { forgetWarnings } from './forget';
import { readKept, writeKept, type Kept } from './kept';
import { look, now } from './now';
import {
    endOf,
    holding,
    holds,
    parseList,
    parseOutlines,
    parseShapes,
    parseTexts,
    running,
    SOURCES,
    type AreaWarning,
    type ForecastDay,
    type Hazard,
    type Item,
    type NveWarning,
    type Outlines,
    type Shapes,
    type Source,
    type SourceState,
    type Texts,
    type WarningList,
    type WeatherWarning,
} from './model';

/** How often the list is read while the page is seen. */
export const EVERY_MS = 5 * 60_000;
/** A list this old is not current, and says nothing by being empty: warnings may have been issued since. */
export const STALE_MS = 3 * EVERY_MS;
/** After this long a request is given up: our server may be waiting for NVE's forecast and then for its map service. */
const TIMEOUT_MS = 20_000;
/** How often the clock is looked at, for a new day and for one that has run out. */
const TICK_MS = 60_000;

/** What there is to show of one source. */
interface ShownSource {
    state: SourceState;
    fetched?: string;
    /** `false` where the source has something to draw and its shapes are not here. */
    areas: boolean;
    /** The source's answer, or the shapes of its list, are on their way; outlines held of another set may be shown meanwhile. */
    pending: boolean;
}

export interface ShownAvalanche extends ShownSource {
    /** The days that have not run out. */
    days: ForecastDay[];
    shapes: Shapes | null;
}

/** A source whose warnings have areas of their own. */
export interface ShownAreas<Warning> extends ShownSource {
    /** The warnings that have not run out. One with no outline in `shapes` counts everywhere. */
    warnings: Warning[];
    /** Those with no end that no longer count in a list that is not current: nothing says they ended. */
    lapsed?: Item['id'][];
    shapes: Outlines | null;
}

export type ShownHazard = ShownAreas<AreaWarning>;
export type ShownWeather = ShownAreas<WeatherWarning>;

export interface Shown {
    avalanche: ShownAvalanche;
    flood: ShownHazard;
    landslide: ShownHazard;
    /** `null` where MET's warnings are not part of the site. */
    weather: ShownWeather | null;
}

async function get(address: string, more: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    try {
        const response = await fetch(address, {
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            mode: 'same-origin',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(TIMEOUT_MS),
            ...more,
        });
        return { status: response.status, body: response.ok ? await response.json() : null };
    } catch {
        // Offline, given up or not JSON.
        return { status: 0, body: null };
    }
}

/** `language` is the sources', of the whole warnings; `weatherOn` is the site's switch for MET's. */
export function createWarnings(show: (shown: Shown) => void, language: 'nb' | 'en', weatherOn = false) {
    let list: WarningList | null = null;
    /** `list` as it was answered, to keep. */
    let answered: unknown;
    /** When `list` came. */
    let received = 0;
    let failed = false;
    /** A walk is recorded or a route followed. */
    let walking = false;
    /** The whole warnings that were last answered, and the `fetched` of the list they were asked under. */
    let texts: Kept['texts'] = {};
    /** Sources whose texts are asked for this moment. */
    let asking = new Set<Source>();
    const held: Partial<Record<Source, { hash: string; shapes: Shapes | Outlines }>> = {};
    /** Hashes whose shapes are not there to be had: our server answered `404`. */
    const dead = new Set<string>();
    const pending = new Set<Source>();
    const onItsWay = (source: Source) => pending.has(source);
    let checked = 0;
    let busy = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    /** Counts the stops, so that an answer on its way is dropped. */
    let turn = 0;

    type Answer = { list: WarningList; body: unknown };
    async function readList(fresh = false): Promise<Answer | null> {
        const { body } = await get('/api/warnings', fresh ? { cache: 'no-cache' } : {});
        const read = parseList(body);
        return read && { list: read, body };
    }
    function take(next: Answer) {
        list = next.list;
        answered = next.body;
        received = Date.now();
    }

    /** While a walk is on, what is here is kept on the device, as far as anything of it still holds. */
    function save() {
        const at = Date.now();
        const current = list;
        if (!walking || !current) return;
        // Nothing left: an older copy, with a warning since called off, must not stand in for this.
        if (!SOURCES.some((source) => holds(current, source, at, failed))) return void forgetWarnings();
        const copy: Kept = { list: answered, received, language, shapes: {}, texts: {} };
        for (const source of SOURCES) {
            // Nothing of a source that says nothing is warned, or that it cannot be had.
            if (!holds(current, source, at, failed)) continue;
            const outlines = held[source];
            if (outlines && outlines.hash === current[source]?.shapes) copy.shapes[source] = outlines;
            copy.texts[source] = texts[source];
        }
        void writeKept(copy);
    }

    /** The kept copy, where there is no list and none can be had. One in which nothing holds any more is removed. */
    async function restore() {
        const copy = await readKept();
        const read = copy && parseList(copy.list);
        if (!copy || !read || list) return;
        // A kept list is one that could not be had again.
        if (!SOURCES.some((source) => holds(read, source, Date.now(), true))) return forgetWarnings();
        list = read;
        // Never `ok`, also where this look is given up before it says so.
        failed = true;
        answered = copy.list;
        received = copy.received;
        for (const source of SOURCES) {
            const outlines = copy.shapes[source];
            const shapes =
                outlines && (source === 'avalanche' ? parseShapes(outlines.shapes) : parseOutlines(outlines.shapes));
            if (shapes) held[source] = { hash: outlines.hash, shapes };
            if (copy.language === language) texts[source] = copy.texts[source];
        }
    }

    const readWhole = <Warning>(source: Source, body: unknown) =>
        parseTexts<Warning>(
            body,
            Date.now(),
            source === 'weather' ? (endOf as (warning: Warning) => number) : undefined,
        );

    /** Asks for the whole warnings of `source`; what comes is held, and kept. `undefined` where the network gave none. */
    async function askTexts(source: Source, more: RequestInit = {}): Promise<unknown> {
        const listed = list?.[source]?.fetched;
        const target = texts;
        const { status, body } = await get(`/api/warnings/texts/${source}/${language}`, more);
        if (status !== 200 || target !== texts) return undefined;
        if (readWhole(source, body).state === 'unavailable') delete texts[source];
        else texts[source] = { list: listed, body };
        save();
        return body;
    }

    /** The whole warnings that the list on the map has and the device does not hold, while a walk is on. */
    async function readTexts() {
        const current = list;
        if (!walking || !current || failed) return;
        const wanted = SOURCES.filter(
            (source) =>
                holds(current, source, Date.now()) &&
                !asking.has(source) &&
                texts[source]?.list !== current[source]?.fetched,
        );
        await Promise.all(
            wanted.map(async (source) => {
                const requests = asking;
                requests.add(source);
                // Past the browser's cache, which may hold an answer from before this list.
                await askTexts(source, { cache: 'no-cache' });
                requests.delete(source);
            }),
        );
    }

    /**
     * The whole warnings of `source`, asked at each opening: the browser's cache keeps the body. Where the network gives
     * none, the ones held serve, said to be old, unless they are from before the list on the map.
     */
    async function wholeTexts<Warning = NveWarning>(source: Source): Promise<Texts<Warning>> {
        const body = await askTexts(source);
        if (body !== undefined) return readWhole<Warning>(source, body);
        const here = texts[source];
        const kept = readWhole<Warning>(source, here?.body);
        const listed = list?.[source]?.fetched;
        const current = here?.list === listed || Date.parse(kept.fetched ?? '') >= Date.parse(listed ?? '');
        if (kept.state === 'unavailable' || !current) return { state: 'unavailable', warnings: [] };
        return { ...kept, state: 'old' };
    }

    /** The hash of the shapes the list names for `source`, when they are not here and may still be had. */
    function missing(source: Source): string | undefined {
        const hash = list?.[source]?.shapes;
        return hash && held[source]?.hash !== hash && !dead.has(hash) ? hash : undefined;
    }

    /** The shapes the list names, asked for once; `reread` reads the list again, once for all sources. */
    async function readShapes(source: Source, reread: () => Promise<Answer | null>) {
        const hash = missing(source);
        if (!hash) return;
        let answer = await get(`/api/warnings/shapes/${hash}`);
        let asked = hash;
        if (answer.status === 404) {
            const next = await reread();
            if (!next) return;
            take(next);
            const newer = next.list[source]?.shapes;
            if (!newer || newer === hash) {
                dead.add(hash);
                return;
            }
            asked = newer;
            answer = await get(`/api/warnings/shapes/${asked}`);
            if (answer.status !== 200) {
                // The first hash is gone for good; the second is only if it too is said to be.
                dead.add(hash);
                if (answer.status === 404) dead.add(asked);
                return;
            }
        }
        const read = source === 'avalanche' ? parseShapes(answer.body) : parseOutlines(answer.body);
        if (read) held[source] = { hash: asked, shapes: read };
    }

    /** The list was read so long ago that nothing in it is current. */
    const stale = () => now.value - received > STALE_MS;

    /**
     * The shapes that are the list's areas: those of its hash. A flood, landslide or weather outline goes by its warning's
     * id, so what is here serves a new set while that is fetched, and the sign and the rows do not go for the wait.
     */
    function shapesOf(source: Source) {
        const hash = list?.[source]?.shapes;
        const here = held[source];
        if (!hash || !here) return null;
        return here.hash === hash || (source !== 'avalanche' && onItsWay(source)) ? here.shapes : null;
    }

    function avalanche(): ShownAvalanche {
        const source = list!.avalanche;
        const days = holding(source.days, now.value);
        const shapes = shapesOf('avalanche') as Shapes | null;
        if (!days.length) return { state: 'unavailable', days: [], shapes: null, areas: false, pending: false };
        return {
            state: failed || stale() || source.state === 'old' ? 'old' : 'ok',
            fetched: source.fetched,
            days,
            shapes,
            areas: !!shapes,
            pending: !shapes && onItsWay('avalanche'),
        };
    }

    function areasOf<Warning extends { id: number | string; to?: string }>(
        name: Hazard | 'weather',
        source: { state: SourceState; fetched?: string; shapes?: string; warnings: Warning[] },
    ): ShownAreas<Warning> {
        const failing = failed || source.state !== 'ok';
        const doubtful = failing || stale();
        const warnings = running(source.warnings, source, doubtful, now.value);
        const counted = new Set(warnings.map((one) => one.id));
        const lapsed = doubtful ? source.warnings.filter((one) => !one.to && !counted.has(one.id)) : [];
        // An empty list speaks only of now: an old one is asked about again before anything is said.
        if (source.state === 'unavailable' || (!warnings.length && doubtful)) {
            // A source that is known to fail goes on saying so while it is asked again.
            return { state: 'unavailable', warnings: [], shapes: null, areas: false, pending: busy && !failing };
        }
        const shapes = shapesOf(name) as Outlines | null;
        const areas = warnings.every((one) => shapes?.features.some((feature) => feature.id === one.id));
        return {
            state: doubtful ? 'old' : 'ok',
            fetched: source.fetched,
            warnings,
            lapsed: lapsed.map((one) => one.id),
            shapes,
            areas,
            // Outlines of another set under the same numbers may be smaller than the areas are now.
            pending: onItsWay(name) && (!areas || held[name]?.hash !== source.shapes),
        };
    }

    /** MET's part: what the list says of it, not available where the site has it and no list says, else nothing. */
    function weather(): ShownWeather | null {
        const source = list?.weather;
        if (source) return areasOf('weather', source);
        if (!weatherOn) return null;
        return { state: 'unavailable', warnings: [], shapes: null, areas: false, pending: false };
    }

    function tell() {
        look();
        const current = list;
        // A copy in which nothing holds any more goes as soon as that is seen.
        if (current && failed && !SOURCES.some((source) => holds(current, source, now.value, true)))
            void forgetWarnings();
        if (!list) {
            const nothing = { state: 'unavailable', areas: false, pending: false, shapes: null } as const;
            show({
                avalanche: { ...nothing, days: [] },
                flood: { ...nothing, warnings: [] },
                landslide: { ...nothing, warnings: [] },
                weather: weather(),
            });
            return;
        }
        show({
            avalanche: avalanche(),
            flood: areasOf('flood', list.flood),
            landslide: areasOf('landslide', list.landslide),
            weather: weather(),
        });
    }

    async function refresh() {
        if (busy) return;
        busy = true;
        const mine = turn;
        checked = Date.now();
        // What is so at this moment is shown before anything is asked: the clock may have moved since the last look.
        if (list) tell();
        const next = await readList();
        if (!next && !list) await restore();
        if (mine === turn) {
            failed = !next;
            if (next) take(next);
            const wanted = SOURCES.filter(missing);
            if (wanted.length) {
                for (const source of wanted) pending.add(source);
                // The levels and the warnings are not kept waiting for the outlines.
                tell();
                let again: Promise<Answer | null> | undefined;
                const reread = () => (again ??= readList(true));
                await Promise.all(
                    wanted.map(async (source) => {
                        await readShapes(source, reread);
                        pending.delete(source);
                        if (mine === turn && pending.size) tell();
                    }),
                );
            }
            if (next) {
                // A newer answer takes the place of the kept one.
                if (walking) save();
                else void forgetWarnings();
                void readTexts();
            }
        }
        busy = false;
        // Stopped, or stopped and started again, while it was on its way: what came is left for the next look.
        if (mine === turn) tell();
        else if (timer !== undefined) void refresh();
    }

    const due = () => Date.now() - checked >= EVERY_MS;
    /** Asks, if there is reason to, and shows what is so at this moment without waiting for the answer. */
    function catchUp(ask: boolean) {
        look();
        if (ask && !busy) void refresh();
        else if (list) tell();
    }
    function seen() {
        if (document.hidden) return;
        catchUp(due() || failed || SOURCES.some(missing));
        // Texts that did not come are asked for again; those of an old list wait for the new one.
        void readTexts();
    }
    function tick() {
        if (document.hidden) return;
        catchUp(due());
    }

    return {
        texts: wholeTexts,
        /** Only the warning texts vary by language. A late answer must never enter the new language's saved copy. */
        setLanguage(next: 'nb' | 'en') {
            if (next === language) return;
            language = next;
            texts = {};
            asking = new Set();
            void readTexts();
        },
        /** Whether a walk is on: what is here is then kept on the device, and the whole warnings are fetched for it. */
        keep(on: boolean) {
            walking = on;
            save();
            void readTexts();
        },
        /** Reads the list and, with it, the shapes, and goes on doing so. */
        start() {
            if (timer !== undefined) return;
            timer = setInterval(tick, TICK_MS);
            document.addEventListener('visibilitychange', seen);
            window.addEventListener('online', seen);
            catchUp(true);
        },
        /** Nothing is asked and no timer runs. What was answered is kept in memory. */
        stop() {
            turn++;
            clearInterval(timer);
            timer = undefined;
            document.removeEventListener('visibilitychange', seen);
            window.removeEventListener('online', seen);
        },
    };
}
