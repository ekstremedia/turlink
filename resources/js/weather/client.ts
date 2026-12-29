// The gate to the weather where the map looks: what may be asked, and what the screen is to show. The browser never asks
// MET: each question is one to our own server, and how it is asked and its answer kept is `question.ts`. There are two
// behind the one gate, the forecast and the rain of the next two hours (R46), each with its own answer, expiry and
// failures: they are asked for the same cell, the forecast first. A third, the rain at the start of the outing in a
// route preview (`start`), is withheld wherever a hidden zone touches its cell.
//
// What it promises (`docs/app-api.md`, "Weather"):
//   * a map request carries no cookie, no referrer and only a two-decimal cell, even in a hidden zone;
//   * a change of the zones sends nothing by itself (`memory.ts`);
//   * nothing is asked while the map is not in use (`look(null)`), and a newer place cancels the request on its way;
//     a start is asked about only while its preview is shown (`start(null)` otherwise), and a change of the zones never
//     asks for it, not even once: it can only take the answer away;
//   * the same cell is not asked again until the answer expires, and after a failure not before a wait: there is no retry
//     loop. A `429` holds every cell of its route back, a `404` (the weather is switched off) ends the asking of it: the
//     map's rain and the start's are one route;
//   * a start is not asked about while a walk is recorded, in this window or another;
//   * a forecast past its expiry is shown as old, for 6 hours while no newer one is to be had, and then no more. A
//     nowcast is dropped 10 minutes past its expiry, unmarked, and its cell is not asked about twice within a minute.
//
// THE CELL ON THE SCREEN. What is shown names its cell only for the forecast and radar links to Yr, a second way out of the
// device, and by one rule: the cell is taken off what is on the screen, and so off what the panel keeps, at once and before
// anything is read, the moment anything could change the verdict (a look of any kind, the zones being read again, a removal); it
// is put back only by a look that read the zones and found the cell it looks at allowed: not in a zone, not with the zones
// unread, and not held by a change of them. So another cell's forecast, left up while its successor is fetched, names none. The
// rain's renewal every few minutes is not such a moment: it judges the zones first, and takes the cell off only where
// they no longer allow it.
import type { Zone } from '../record/types';
import { checkedCut } from '../record/zones';
import { FORGET_EVENT, ZONES_EVENT } from './forget';
import { createMemory } from './memory';
import { KEPT_AFTER_MS, nextHourAt, parseAnswer, type Answer, type Shown } from './model';
import { MIN_ZOOM } from '../components/map/weather-source';
import {
    cellOf,
    mapWeatherPlace,
    reachesWeatherCell,
    outingWeatherPlace,
    type Looked,
    type WeatherPlace,
} from './place';
import { createQuestion, RETRY_MS, type Gate, type Held, type Hold, type Kind } from './question';
import { parseRain, RAIN_KEPT_MS, type Rain } from './rain';

export { RETRY_MS, SETTLE_MS, TIMEOUT_MS } from './question';

/** MET's forecast, shown as old for hours past its expiry. */
const FORECAST: Kind<Answer> = {
    address: (key) => `/api/weather?${key}`,
    parse: parseAnswer,
    keptFor: KEPT_AFTER_MS,
    again(answer, now) {
        const expires = Date.parse(answer.expires);
        return answer.stale || expires <= now ? now + RETRY_MS : expires;
    },
    changes: nextHourAt,
};

/**
 * A stale copy of a nowcast comes with its expiry already past: its cell is not asked about again at once for that. Only
 * the last answer is kept, so this holds for its cell alone: a map that goes to another cell and back asks again.
 */
export const RAIN_WAIT_MS = 60_000;

/** MET's nowcast, good for minutes. */
const RAIN: Kind<Rain> = {
    address: (key) => `/api/weather/rain?${key}`,
    parse: parseRain,
    keptFor: RAIN_KEPT_MS,
    again: (answer, now) => Math.max(Date.parse(answer.expires), now + RAIN_WAIT_MS),
};

export interface WeatherDeps {
    // Properties and not methods: they are called without the object.
    /** The hidden zones as stored now, or `null` where they cannot be read. */
    zones: () => Promise<readonly Zone[] | null>;
    /** Whether a walk is being recorded, in this window or another, or that cannot be read. Asked for a start alone. */
    walking: () => Promise<boolean>;
    /** What the screen is to show from now on; `null` for nothing. */
    show: (shown: Shown | null) => void;
    /** The rain at the start of the previewed outing from now on; `null` for none to be said. */
    showStart: (rain: Rain | null) => void;
}

export function createWeather({ zones: readZones, walking, show, showStart }: WeatherDeps) {
    // Check again when the request leaves, including after the map's settling delay.
    async function zones() {
        const known = await readZones();
        return known?.every(checkedCut) ? known : null;
    }
    let looked: Looked | null = null;
    /** Counts the looks, so that a slow read of the zones does not answer for an older one. */
    let turn = 0;
    const memory = createMemory();
    /** What is on the screen, so that its cell can be taken off it. */
    let onScreen: Shown | null = null;
    /** The cell the look in hand found may be sent; none until it has read the zones. */
    let named: { key: string; cell: WeatherPlace } | undefined;

    /** Where the previewed outing begins, `[lon, lat]`, while its preview is shown, and the key of its cell. */
    let startsAt: readonly [number, number] | null = null;
    let startKey: string | undefined;
    let startTurn = 0;

    /** The forecast held, and the rain's answer (`null`: none is to be had), each with the key it is of. */
    let seen: { key: string; held: Held<Answer> } | null = null;
    let heard: { key: string; rain: Rain | null } | undefined;

    function unname() {
        if (!onScreen?.cell) return;
        const rest = { ...onScreen };
        delete rest.cell;
        show((onScreen = rest));
    }

    function put(shown: Shown | null) {
        // A panel keeps the last answer to ease out with: not with its cell.
        if (!shown) unname();
        show((onScreen = shown));
    }

    /** The rain said is of the same cell as the forecast on the screen, or none is. */
    const rainOf = (key: string) => (heard?.key === key ? heard.rain : undefined);

    function draw() {
        if (!seen) return put(null);
        const { key, held } = seen;
        const rain = rainOf(key);
        put({ ...held, ...(named?.key === key && { cell: named.cell }), ...(rain !== undefined && { rain }) });
    }

    /** Takes all of it off the screen: nothing may be shown of where the map looks. */
    function clear() {
        seen = null;
        heard = undefined;
        put(null);
    }

    const gate: Gate = {
        zones,
        holds: (known, cell) => memory.holds(known, cell),
        told: (cell) => memory.told(cell),
        refused: () => look(looked),
        due: () => void look(looked),
    };
    const forecast = createQuestion(FORECAST, gate, (key, held) => {
        seen = held && { key, held };
        draw();
    });
    /** The rain's route, of which the map's question and the start's are told to wait together. */
    const rainHold: Hold = { until: 0 };
    const rain = createQuestion(
        RAIN,
        { ...gate, due: () => void renew() },
        (key, held, renewing) => {
            // With no answer while one is about to be asked for, nothing is said yet: not that there is none.
            heard = held || !renewing ? { key, rain: held?.answer ?? null } : undefined;
            // The screen is drawn again only when the rain on it changes.
            if (onScreen && seen && onScreen.rain !== rainOf(seen.key)) draw();
        },
        rainHold,
    );

    /** As `gate`, for a cell the map need not look at. */
    const startGate: Gate = {
        // Read as the request is about to leave: none does while a walk is recorded.
        zones: async () => ((await walking()) ? null : zones()),
        holds: (known, cell) => memory.holdsStart(known, cell),
        told: (cell) => memory.toldStart(cell),
        refused: () => start(startsAt),
        due: () => void start(startsAt),
    };
    const ahead = createQuestion(
        RAIN,
        startGate,
        (key, held) => {
            if (key === startKey) showStart(held?.answer ?? null);
        },
        rainHold,
    );

    /**
     * Only a route start is suppressed by an existing zone. Both requests wait after a zone edit.
     */
    function judge(at: Looked, known: readonly Zone[] | null, rule = gate) {
        const cell = cellOf(at);
        const holding = known !== null && rule.holds(known, cell);
        const place = rule === gate ? mapWeatherPlace(at, known) : outingWeatherPlace(at, known);
        return place && { place, cell, holding, key: `lat=${place.lat}&lon=${place.lon}` };
    }

    /**
     * The rain's time has come, which is every few minutes while the map is shown. The zones are judged as by a look, but
     * the cell stays on the screen meanwhile, so that the panel's link does not come and go with it. Anything but "go on"
     * is a look's to act on.
     */
    async function renew() {
        const mine = turn;
        const known = await zones();
        if (mine !== turn || !looked) return;
        const verdict = judge(looked, known);
        if (!verdict || verdict.holding || (named && known && reachesWeatherCell(known, looked))) return look(looked);
        await rain.consider(verdict.key, verdict.cell, false);
    }

    /**
     * The map has stopped at `at`, or `null`: it is not in use, and nothing may be asked until it is again. What was answered
     * is kept meanwhile.
     */
    async function look(at: Looked | null) {
        looked = at;
        const mine = ++turn;
        named = undefined;
        unname();
        // What has not left waits for this look: the zones may be what changed.
        forecast.halt(!!at);
        rain.halt(!!at);
        if (!at) return;
        const known = await zones();
        if (mine !== turn) return;
        const verdict = judge(at, known);
        if (!verdict) {
            forecast.drop();
            rain.drop();
            return clear();
        }
        const { key, cell, holding } = verdict;
        if (!holding && known && !reachesWeatherCell(known, at)) named = { key, cell: verdict.place };
        // Both wait as long, so the forecast, considered first, leaves first.
        await Promise.all([forecast.consider(key, cell, holding), rain.consider(key, cell, holding)]);
    }

    /**
     * A route preview shows a reviewed outing that begins at `at` (`[lon, lat]`), or `null`: no preview is before the
     * person, and nothing may be asked about a start. `mayAsk` is false for a change of the zones.
     */
    async function start(at: readonly [number, number] | null, mayAsk = true): Promise<void> {
        startsAt = at;
        const mine = ++startTurn;
        ahead.halt(!!at);
        if (!at) {
            startKey = undefined;
            return showStart(null);
        }
        const [walks, known] = await Promise.all([walking(), zones()]);
        if (mine !== startTurn) return;
        // Judged also during a walk, so that the memory knows which start was on show.
        const judged = judge({ lon: at[0], lat: at[1], zoom: MIN_ZOOM }, known, startGate);
        const verdict = walks ? null : judged;
        // Another cell's rain is never said of this one.
        if (verdict?.key !== startKey) showStart(null);
        startKey = verdict?.key;
        if (!verdict) return ahead.drop();
        await ahead.consider(verdict.key, verdict.cell, verdict.holding || !mayAsk);
    }

    function stop() {
        turn++;
        startTurn++;
        forecast.stop();
        rain.stop();
        ahead.stop();
    }

    // "Remove everything from this device": what was asked and answered is a record of where the map looked.
    function forget() {
        stop();
        forecast.forget();
        rain.forget();
        ahead.forget();
        memory.forget();
        named = undefined;
        startKey = undefined;
        showStart(null);
        clear();
    }
    window.addEventListener(FORGET_EVENT, forget);
    // The zones may no longer say what they said: look again, which takes the name off before it reads them.
    const reread = () => {
        void look(looked);
        void start(startsAt, false);
    };
    window.addEventListener(ZONES_EVENT, reread);

    return {
        look,
        start,
        /** The screen is going: nothing is asked and no timer runs. */
        dispose() {
            stop();
            window.removeEventListener(FORGET_EVENT, forget);
            window.removeEventListener(ZONES_EVENT, reread);
        },
    };
}
