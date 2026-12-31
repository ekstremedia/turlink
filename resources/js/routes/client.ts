// The only way the web client asks the route catalogue (`docs/app-api.md`, "The route catalogue"; what leaves the device is
// `docs/route-catalogue.md`, "What leaves the device"). It is the same for guests and signed-in people and knows nothing of
// an account beyond that it changed.
//
//   * Every request passes `gate.ts` before it is sent and again after the answer, with the device as it is at that moment.
//     A search, and what comes after it (the next page, a preview, its whole line, the line to follow), is judged with the
//     search's view. A preview, its whole line and the line to follow may go without a search: of a path pressed on the map,
//     or of a favourite, which send no area, so only a walk stops them.
//   * One owner. Closing, a new search, a walk that begins and a changed account abort what is on its way, and a late answer
//     is not used. All of them but a new search also forget what was found; a new search keeps the old until its own answer
//     is there. A call that was replaced answers `superseded`, one that was ended `ended`.
//   * Between the last check of an answer and keeping or handing it out nothing is awaited.
//   * The request carries no cookie and no referrer and follows no redirect. No answer to a search, a preview or a line is
//     kept by a cache (map tiles are, base map and paths alike; the map asks for those itself). The body is read as it
//     comes and dropped over a ceiling, before it is parsed, and then its shape is checked (`contract.ts`). The request and
//     each reading of the device have a deadline.
//   * No call throws, and nothing here logs: an error would carry the term or the place. Nothing is stored, nothing is
//     retried, and a line that is already being followed is the device's own and is not touched.
import type { Box } from '../trips/geometry';
import { gate, withheld, type GateState, type Refusal, type SentBox } from './gate';
import {
    FIRST_ROWS,
    isFollowReason,
    publicId,
    lineAnswer,
    MORE_ROWS,
    previewAnswer,
    wholeAnswer,
    searchAnswer,
    type Activity,
    type Check,
    type Checked,
    type FollowReason,
    type LineAnswer,
    type LinesAnswer,
    type Notice,
    type PreviewAnswer,
    type WholeAnswer,
    type SearchResult,
} from './contract';
import { followedAsLines } from './follow';

/**
 * How long an answer is waited for, and each reading of the device before and after it. The server stops a query after 2
 * seconds; a line is up to 1 MiB.
 */
export const DEADLINE_MS = 15_000;

/**
 * The most bytes of an answer that are read, decoded. A search's is the server's 1 MiB with room for one row over it; a
 * preview may contain 50 Unicode place names and notes plus a description (256 KiB); the line to follow is 1 MiB, the map line
 * about 1 MB at the most.
 */
export const CEILINGS = { search: (1 << 20) + (64 << 10), preview: 256 << 10, line: 1 << 20, whole: 2 << 20 } as const;

/** What is read of a refusal: a key, and a `422` its `errors` too. */
const REFUSAL_BYTES = 4 << 10;

/** The wait after a `429` that does not say one. */
const THROTTLE_S = 60;

const PATH = '/api/routes';

export interface ClientDeps {
    /** Whether a walk is being taken. A rejection, or no answer in time, is not knowing. */
    state: () => Promise<GateState>;
    /** A value that changes when the account does. */
    account: () => string;
    fetch?: typeof fetch;
    /** Runs `run` after `ms`, and answers how to call it off. */
    after?: (ms: number, run: () => void) => () => void;
    /** How many rows the first answer of a search and each later one are asked for. */
    rows?: { first: number; more: number };
}

/** Why a call answered nothing. */
export type Failure =
    | {
          why: /** The gate: nothing was sent, or what was sent may not be used any more. */
              | Refusal
              /**
               * A newer call of its kind, or a new search, took its place. This one is finished: a view stops its loading
               * state and keeps the old list, also when the new search then fails. Only a newer call of the same kind
               * answers in its place.
               */
              | 'superseded'
              /** Closed, or a walk or the account: what was found is gone, and nothing more is coming. */
              | 'ended'
              /** There is no search to go on from. */
              | 'no_search'
              | 'no_more'
              /** `409`: another publication. Search again, or ask for the latest. */
              | 'stale'
              /** `409`: a smaller box, or more of the name. */
              | 'too_broad'
              | 'not_found'
              /** `413` and `422`: the server does not take what was asked (a text over 80 characters). */
              | 'too_large'
              | 'rejected'
              /** `503`, or any other answer of a server that is not well. */
              | 'unavailable'
              /** No answer: offline, a deadline, a cut connection or a redirect. */
              | 'no_network'
              /** An answer that is too long, not JSON or of another shape. */
              | 'bad_answer';
      }
    | { why: 'throttled'; retryAfterS: number }
    | { why: 'not_followable'; reason: FollowReason };

export type Outcome<T> = { ok: true; value: T } | ({ ok: false } & Failure);

/** One page of a search. The cursor stays in the client; `more` says whether `next` has one. */
export interface SearchPage {
    revision: string;
    results: SearchResult[];
    /** All that match, where the server says it. */
    total?: number;
    /** Of a name looked for in the whole catalogue: how many of `total` are in the box, the first of the order. */
    inArea?: number;
    more: boolean;
    notice: Notice;
}

/** A client opts into contributed routes explicitly. */
export type RouteSource = 'all' | 'walkers' | 'catalogue';
export interface SearchQuery {
    /** The map's own box, unrounded: kept, and judged again before anything that follows. */
    view: Box;
    /** Part of a name. Blank is none. */
    text?: string;
    /** Left out, walking. */
    activities?: readonly Activity[];
    source?: RouteSource;
}

export interface RouteClient {
    /**
     * The first page. It replaces the earlier search when its answer is there, not before. `admitted` is called once the
     * gate has let it through, as the request goes: what needs that permission but not the answer can start beside it.
     */
    search(query: SearchQuery, admitted?: () => void): Promise<Outcome<SearchPage>>;
    /** The page after the last one of the search. */
    next(): Promise<Outcome<SearchPage>>;
    /**
     * One result, to look at: in the search's revision, `part` (the result's) shown first. With `latest` it is asked
     * without a revision (after `stale`), and `part` means nothing then. With `alone` it is of no search (a path pressed on
     * the map, or a favourite): the latest, with or without a search.
     */
    preview(
        id: string,
        options?: { revision?: string; part?: number; latest?: boolean; alone?: boolean },
    ): Promise<Outcome<PreviewAnswer>>;
    /** The route's line at full detail for the map, in the `revision` of its preview; `alone` as that preview was. */
    whole(id: string, revision: string, options?: { alone?: boolean }): Promise<Outcome<WholeAnswer>>;
    /** The preview it was for is gone: a whole line on its way is stopped. */
    stopWhole(): void;
    /**
     * The line to follow, or the lines of a route that branches, in the `revision` of the preview it was chosen
     * from; `alone` as that preview was.
     */
    line(
        id: string,
        revision: string,
        options?: { alone?: boolean; section?: number },
    ): Promise<Outcome<LineAnswer | LinesAnswer>>;
    /** The start it was for is called off: a line on its way is stopped. */
    stopLine(): void;
    /**
     * Whether the gate lets something out now that sends no area and goes on from no search: what is asked for beside this
     * client, as the address of the map's paths. It judges only, and ends nothing.
     */
    may(): Promise<boolean>;
    /** The finder closed: what is on its way is stopped and what was found is forgotten. */
    close(): void;
    /** A walk began or the account changed: the same as `close`, told by whoever saw it. */
    invalidate(): void;
    /** Told when what was found no longer holds, so that a view drops it too. Answers how to stop being told. */
    onCleared(listener: () => void): () => void;
}

/** The search that was answered, and all that what follows it needs. */
interface Found {
    view: Box;
    text?: string;
    activities?: readonly Activity[];
    source?: RouteSource;
    revision: string;
    cursor?: string;
    stale: boolean;
    account: string;
}

/** What one call asks, once the gate has said what may be sent. */
interface Call<T> {
    /** The view it is judged with; without one it sends no area, and only a walk stops it. */
    view?: Box;
    /** The search this goes on from. */
    held?: Found;
    /** The gate has let it through. */
    admitted?: () => void;
    url(): string;
    body?: (box: SentBox) => string;
    ceiling: number;
    check: Check<T>;
}

type Slot = 'search' | 'next' | 'preview' | 'whole' | 'line';

interface Admitted {
    box?: SentBox;
}

/** What the server said, or `null` when nothing came. `json` is undefined for a body that was not read as JSON. */
type Exchanged = { status: number; retryAfter: string | null; json: unknown } | null;

const failed = <T>(failure: Failure): Outcome<T> => ({ ok: false, ...failure });

/** Why a request was stopped from here: the reason its controller was aborted with. */
type Stop = 'replaced' | 'ended';

/** What a stopped call answers. */
const stopped = (signal: AbortSignal): Failure => ({ why: signal.reason === 'replaced' ? 'superseded' : 'ended' });

/**
 * The body as JSON; `undefined` when it is longer than `ceiling`, ends early or is not JSON. Throws when the network does.
 */
export async function readJson(response: Response, ceiling: number): Promise<unknown> {
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > ceiling) {
            await reader.cancel().catch(() => {});
            return undefined;
        }
        chunks.push(value);
    }
    const whole = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
        whole.set(chunk, at);
        at += chunk.byteLength;
    }
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(whole)) as unknown;
    } catch {
        return undefined;
    }
}

/** What a status that is no `200` means. */
function refusal({ status, retryAfter, json }: NonNullable<Exchanged>): Failure {
    const message = (json as { message?: unknown } | null | undefined)?.message;
    if (status === 404) return { why: 'not_found' };
    if (status === 409) {
        if (message === 'api.error.search_stale') return { why: 'stale' };
        if (message === 'api.error.search_too_broad') return { why: 'too_broad' };
        return isFollowReason(message) ? { why: 'not_followable', reason: message } : { why: 'bad_answer' };
    }
    if (status === 413) return { why: 'too_large' };
    if (status === 422) return { why: 'rejected' };
    if (status === 429) {
        const seconds = Number(retryAfter);
        return { why: 'throttled', retryAfterS: Number.isInteger(seconds) && seconds > 0 ? seconds : THROTTLE_S };
    }
    return { why: 'unavailable' };
}

export function createRouteClient({
    state,
    account,
    fetch: send = (input, init) => fetch(input, init),
    after = (ms, run) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
    },
    rows = { first: FIRST_ROWS, more: MORE_ROWS },
}: ClientDeps): RouteClient {
    let found: Found | null = null;
    /** The request on its way for each kind of call: a newer one of the same kind makes it stale. */
    const running = new Map<Slot, AbortController>();
    const listeners = new Set<() => void>();

    /** Stops what is on its way, all but `spare`: one request, or those of one kind. */
    function stopAll(why: Stop, spare?: AbortSignal | Slot) {
        for (const [slot, request] of running) {
            if (request.signal === spare || slot === spare) continue;
            request.abort(why);
            running.delete(slot);
        }
    }

    function forget() {
        if (!found) return;
        found = null;
        for (const listener of listeners) listener();
    }

    /** The search is over, and all that went on from it. */
    function end(spare?: AbortSignal) {
        stopAll('ended', spare);
        forget();
    }

    /** What is on its way of one kind is not wanted any more. */
    function stop(slot: Slot) {
        running.get(slot)?.abort('replaced' satisfies Stop);
        running.delete(slot);
    }

    function claim(slot: Slot): AbortController {
        stop(slot);
        const request = new AbortController();
        running.set(slot, request);
        return request;
    }

    /** The state as it is now. A reading that hangs, fails or is no longer wanted is not knowing. */
    function read(signal: AbortSignal): Promise<GateState> {
        return new Promise((resolve) => {
            const settle = (now: GateState) => {
                calledOff();
                signal.removeEventListener('abort', unknown);
                resolve(now);
            };
            const unknown = () => settle({ recording: null });
            const calledOff = after(DEADLINE_MS, unknown);
            signal.addEventListener('abort', unknown);
            void (async () => state())().then(settle, unknown);
        });
    }

    /**
     * The gate, asked at this moment; `goingOn` for a call that goes on from a search. What it finds changed since that
     * search ends it, with the calls beside this one, and with this one too unless it is a new search.
     */
    async function admit(view: Box | undefined, signal: AbortSignal, goingOn: boolean): Promise<Admitted | Failure> {
        const now = await read(signal);
        // A call that was stopped judges nothing: it must not end what came after it.
        if (signal.aborted) return stopped(signal);
        const unable = withheld(now);
        if (unable) {
            end();
            return { why: unable };
        }
        if (found && found.account !== account()) end(goingOn ? undefined : signal);
        const gated = view && gate(view, now);
        if (gated && 'refused' in gated) return { why: gated.refused };
        return signal.aborted ? stopped(signal) : { box: gated?.box };
    }

    async function exchange(url: string, body: string | undefined, ceiling: number, owner: AbortSignal) {
        const request = new AbortController();
        const stop = () => request.abort();
        owner.addEventListener('abort', stop);
        const calledOff = after(DEADLINE_MS, stop);
        try {
            const response = await send(url, {
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    Accept: 'application/json',
                    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
                },
                ...(body === undefined ? {} : { body }),
                mode: 'same-origin',
                credentials: 'omit',
                referrerPolicy: 'no-referrer',
                cache: 'no-store',
                redirect: 'error',
                signal: request.signal,
            });
            const ok = response.status === 200;
            const json = await readJson(response, ok ? ceiling : REFUSAL_BYTES);
            // A body over its ceiling is not downloaded to its end.
            if (json === undefined) stop();
            return { status: response.status, retryAfter: response.headers.get('Retry-After'), json };
        } catch {
            return null;
        } finally {
            calledOff();
            owner.removeEventListener('abort', stop);
        }
    }

    /**
     * The one way out: the gate, the request, the gate again, and only then the answer, which `take` keeps and hands out
     * at once.
     */
    async function ask<T, R>(
        slot: Slot,
        call: Call<T>,
        take: (answer: T, asker: string) => Outcome<R>,
    ): Promise<Outcome<R>> {
        const { signal } = claim(slot);
        const asker = account();
        const goingOn = call.held !== undefined;
        // Another account: what was found is not this person's, and neither is the answer. A call that was already
        // stopped says nothing about that: what runs now may be the new account's own.
        const lost = () => {
            if (!signal.aborted && account() !== asker) end();
            return signal.aborted;
        };

        // A refusal of the gate is told as it is, also where it has just ended this call with the others.
        const sent = await admit(call.view, signal, goingOn);
        if ('why' in sent) return failed(sent);
        if (lost()) return failed(stopped(signal));
        call.admitted?.();

        // Only a call with a view has a body, and its box is what the view came to.
        const exchanged: Exchanged = await exchange(call.url(), call.body?.(sent.box!), call.ceiling, signal);
        if (lost()) return failed(stopped(signal));

        const again = await admit(call.view, signal, goingOn);
        if ('why' in again) {
            // The answer may not be used and the search is over. A call that was stopped meanwhile ends nothing: what
            // runs now may be a search made by whoever was just told that the old one was cleared.
            if (!signal.aborted) end();
            return failed(again);
        }
        if (lost()) return failed(stopped(signal));

        // From here to the end nothing is awaited: what was just judged is what is kept and handed out.
        if (!exchanged) return failed({ why: 'no_network' });
        if (exchanged.status !== 200) {
            const why = refusal(exchanged);
            if (why.why === 'stale' && slot === 'next') call.held!.stale = true;
            return failed(why);
        }
        const { json } = exchanged;
        if (!call.check(json)) return failed({ why: 'bad_answer' });
        return take(json, asker);
    }

    /** `POST routes/search` of `asked`, from the first page or after `cursor`. */
    const searching = (
        asked: Pick<Found, 'view' | 'text' | 'activities' | 'source' | 'cursor'>,
        held?: Found,
    ): Call<Checked<typeof searchAnswer>> => ({
        view: asked.view,
        held,
        url: () => `${PATH}/search`,
        body: (box) =>
            JSON.stringify({
                box,
                text: asked.text,
                activities: asked.activities,
                paths: true,
                source: asked.source,
                limit: held ? rows.more : rows.first,
                cursor: asked.cursor,
            }),
        ceiling: CEILINGS.search,
        check: searchAnswer,
    });

    const page = (answer: Checked<typeof searchAnswer>): SearchPage => {
        const { revision, results, total, in_area: inArea, next_cursor, notice } = answer;
        return { revision, results, total, inArea, more: next_cursor !== undefined, notice };
    };

    return {
        search({ view: { west, south, east, north }, text, activities, source }, admitted) {
            stopAll('replaced');
            const asked = {
                view: { west, south, east, north },
                text: text?.trim() ? text : undefined,
                activities: activities && [...activities],
                source,
            };
            return ask('search', { ...searching(asked), admitted }, (answer, asker) => {
                // What was asked from the earlier search, while this one was on its way, is nobody's now. But a line to follow
                // was pressed for on a preview, and only its caller knows whether that one stays (`stopLine`).
                stopAll('replaced', 'line');
                found = {
                    ...asked,
                    revision: answer.revision,
                    cursor: answer.next_cursor,
                    stale: false,
                    account: asker,
                };
                return { ok: true, value: page(answer) };
            });
        },

        async next() {
            const held = found;
            if (!held) return failed({ why: 'no_search' });
            if (held.stale) return failed({ why: 'stale' });
            if (held.cursor === undefined) return failed({ why: 'no_more' });
            return ask('next', searching(held, held), (answer) => {
                if (answer.revision !== held.revision) return failed({ why: 'bad_answer' });
                held.cursor = answer.next_cursor;
                return { ok: true, value: page(answer) };
            });
        },

        async preview(id, { part, revision, latest = false, alone = false } = {}) {
            const held = alone ? undefined : (found ?? undefined);
            if (!alone && !held) return failed({ why: 'no_search' });
            if (!publicId(id)) return failed({ why: 'not_found' });
            const query = new URLSearchParams();
            if (held && !latest) {
                query.set('revision', revision ?? held.revision);
                if (part !== undefined) query.set('part', String(part));
            }
            const call = {
                view: held?.view,
                held,
                url: () => `${PATH}/${id}${query.size ? `?${query}` : ''}`,
                ceiling: CEILINGS.preview,
                check: previewAnswer,
            };
            return ask('preview', call, (answer) => {
                const asked =
                    answer.result.id === id && (!held || latest || answer.revision === (revision ?? held.revision));
                return asked ? { ok: true, value: followedAsLines(answer) } : failed({ why: 'bad_answer' });
            });
        },

        async whole(id, revision, { alone = false } = {}) {
            const held = alone ? undefined : (found ?? undefined);
            if (!alone && !held) return failed({ why: 'no_search' });
            if (!publicId(id)) return failed({ why: 'not_found' });
            const call = {
                view: held?.view,
                held,
                url: () => `${PATH}/${id}/line?${new URLSearchParams({ revision })}`,
                ceiling: CEILINGS.whole,
                check: wholeAnswer,
            };
            return ask('whole', call, (answer) => {
                const asked = answer.id === id && answer.revision === revision;
                return asked ? { ok: true, value: answer } : failed({ why: 'bad_answer' });
            });
        },

        stopWhole: () => stop('whole'),
        stopLine: () => stop('line'),

        async line(id, revision, { alone = false, section } = {}) {
            const held = alone ? undefined : (found ?? undefined);
            if (!alone && !held) return failed({ why: 'no_search' });
            if (!publicId(id)) return failed({ why: 'not_found' });
            const call = {
                view: held?.view,
                held,
                url: () => {
                    const query = new URLSearchParams({ revision });
                    if (section !== undefined) query.set('section', String(section));
                    return `${PATH}/${id}/geometry?${query}`;
                },
                ceiling: CEILINGS.line,
                check: lineAnswer,
            };
            return ask('line', call, (answer) => {
                const asked = answer.id === id && answer.revision === revision;
                return asked ? { ok: true, value: answer } : failed({ why: 'bad_answer' });
            });
        },

        may: async () => !withheld(await read(new AbortController().signal)),

        close: () => end(),
        invalidate: () => end(),
        onCleared(listener) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
    };
}

/** A public byline preview or a page of history. No account or map area goes with it. */
export async function readRoutePage<T>(
    id: string,
    page: { part: 'author'; limit: number } | { part: 'history'; before?: number },
    may: () => Promise<boolean>,
    controller: AbortController,
    accepts: Check<T>,
): Promise<T | undefined> {
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), DEADLINE_MS);
    try {
        if (!(await may()) || signal.aborted) return;
        const query = page.part === 'author' ? '?limit=' + page.limit : page.before ? '?before=' + page.before : '';
        const url = PATH + '/' + encodeURIComponent(id) + '/' + page.part + query;
        const reply = await fetch(url, {
            signal,
            mode: 'same-origin',
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
            referrerPolicy: 'no-referrer',
        });
        const body: unknown = reply.ok && (await readJson(reply, CEILINGS.preview));
        if (accepts(body) && (await may()) && !signal.aborted) return body;
    } catch {
        // An unavailable page can be requested again from the same preview.
    } finally {
        clearTimeout(timer);
    }
}
