// The favourite marked routes: what the star of a preview and the rows of "Merkede ruter" read and change. An
// account's list is held in memory and asked of `/account/favourites` (`docs/app-api.md`, "Favourite routes"); a guest's
// is this browser's own, in `localStorage`, and nothing of it is sent unless it is moved to an account at a sign-in.
// Fetched on demand, by the route finder and by that move: nothing the page loads up front holds this module.
import { computed, effectScope, shallowReactive, shallowRef, watch } from 'vue';
import { registerIcons } from '../icons';
import type { FavouriteApi } from '../record/api';
import type { Controller } from '../record/controller';
import { GUEST_FAVOURITES as KEY, guestForgotten } from '../record/library';
import { onConcealed } from '../record/observer';
import type { Reply } from '../record/sync';
import { GUEST, type Owner } from '../record/types';
import {
    favourite,
    favouriteAnswer,
    favouritesAnswer,
    type Favourite,
    type FavouriteRow,
    type Notice,
    type PreviewAnswer,
} from './contract';
import { drawingOf } from './parts';

// Lucide, ISC; resources/icons.LICENSE.txt.
const icons = {
    star: '<path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z"/>',
} as const;
/** The star comes with this module, not with the page: only what the finder's chunk draws has one. */
export type FavouriteIconName = keyof typeof icons;
registerIcons(icons);

// A guest's favourites are kept under `KEY` (`record/library.ts`), newest first, as the account's list would answer them.

/** The server's limit, which holds for a guest too. Only for taking a new one: what is read is never cut. */
const MOST = 500;

/** What tells one result from another: of a row of the list, or of a preview's answer. */
type Result = Pick<FavouriteRow, 'kind' | 'id' | 'route_id' | 'covers_route'>;

/** The id a favourite is kept under: an outing that is all of its route is one with the route. */
export const keptId = ({ kind, id, route_id, covers_route }: Result): string =>
    kind === 'outing' && covers_route && route_id ? route_id : id;

/**
 * How the finder's public view opens a favourite's preview: it says how while it stands (`RouteFinder.vue`), and the group
 * of "Mine and shared" (`RouteFavourites.vue`) asks by it.
 */
export const openers = new WeakMap<object, (id: string, title: string) => void>();

/**
 * Why a press or a read did not go through. `unavailable` is a catalogue that is closed or cannot be read; `held` is a
 * walk, for which nothing was asked, so that nothing is known to be unreadable.
 */
export type Trouble = 'full' | 'failed' | 'unavailable' | 'held';

export interface Favourites {
    /**
     * The favourites of whoever the page is of now, newest first; `null` while it is not known whose that is, or the
     * account's list has not been read. Reactive, as `has` is.
     */
    list(): readonly Favourite[] | null;
    has(result: Result): boolean;
    /** Why the account's list could not be read the last time; reactive. A closed catalogue says nothing of what is gone. */
    unread(): Trouble | undefined;
    /** Whose data the list's rows are. */
    notice(): Notice | undefined;
    /**
     * The catalogue has nothing under `id`, which a preview asked for. Where `id` is what showed a favourite that is kept
     * under another (an outing that has lapsed), answers that one. Else a guest's favourite, of which no list tells, is
     * marked as gone. An account's list is read anew either way.
     */
    lost(id: string): string | undefined;
    /**
     * An outing whose review has run out by date still has a preview, which says that it covers its route no longer. Where
     * it is what shows a favourite of that route, answers the route, and an account's list is read anew.
     */
    outlived(result: Result): string | undefined;
    /** Reads the list: the browser's at once, an account's from the server, never while a walk is recorded. */
    load(): Promise<Trouble | undefined>;
    /** Saves or removes what is previewed. Shown at once; taken back where it did not go through. */
    set(preview: PreviewAnswer, on: boolean): Promise<Trouble | undefined>;
    /** Removes by the listed id: what a favourite that is gone has, and no preview. */
    remove(...ids: string[]): Promise<Trouble | undefined>;
    /** A guest's row of what is previewed is made anew from the preview. An account's rows are the server's. */
    renew(preview: PreviewAnswer): void;
    /**
     * Moves the guest's favourites under `ids` to the account that said yes while signed in as `sign` (`Controller.signIn`).
     * One leaves this browser only once the server has answered that it has it; those it shows nothing of stay, marked as
     * gone. Answers why nothing was moved, or `undefined` once it is done.
     */
    move(ids: string[], sign: string): Promise<Trouble | undefined>;
}

/** What the model reads of the page's controller. */
type Page = Pick<Controller, 'signIn' | 'gateState'> & {
    state: Pick<Controller['state'], 'account' | 'ready'>;
    shares: FavouriteApi;
};

const made = new WeakMap<Page, Favourites>();

/** The page's one model, which outlives the finder: opened again, it has what it had. */
export function favouritesOf(ctl: Page): Favourites {
    let own = made.get(ctl);
    if (!own) made.set(ctl, (own = createFavourites(ctl)));
    return own;
}

/** 240 units of a drawing are 48 px of a row: a point within a pixel of the last adds nothing but bytes. */
const thinned = (lines: number[][]) =>
    lines.map((line) => {
        const kept = line.slice(0, 2);
        for (let at = 2; at < line.length; at += 2) {
            const far = Math.abs(line[at]! - kept.at(-2)!) + Math.abs(line[at + 1]! - kept.at(-1)!);
            if (far >= 5 || at === line.length - 2) kept.push(line[at]!, line[at + 1]!);
        }
        return kept;
    });

/**
 * A guest's favourite that the catalogue shows nothing of, with what it was called. The row stays in the entry, unused
 * while it is gone: one answer must not delete what a later preview can bring back.
 */
function goneOf(entry: Favourite & { result: FavouriteRow }): Favourite {
    if (entry.result.community_revision) return { id: entry.id, saved_at: entry.saved_at, walker: true, gone: true };
    return { ...entry, gone: true, name: entry.result.name, number: entry.result.number };
}

/** The row a guest keeps, from the preview's answer without what only a preview says. */
function rowOf({ result, preview }: PreviewAnswer): FavouriteRow {
    // Named only to be left out of the rest.
    // oxlint-disable-next-line no-unused-vars
    const { end, start_evidence, access, restrictions, recheck_on, outings, ...row } = result;
    return { ...row, drawing: thinned(drawingOf(preview.lines)) };
}

/** Whether a kept favourite is what is under one of `ids`, or shows it. */
const isOf = (ids: string[]) => (entry: Favourite) =>
    ids.includes(entry.id) || (!!entry.result && ids.includes(entry.result.id));

function createFavourites(ctl: Page): Favourites {
    const app = ctl.state;
    /** Whose the page is; `null` until that is known. An account another tab has signed out of is nobody's yet. */
    function whose(): Owner | null {
        const { kind, owner } = app.account;
        if (!app.ready || kind === 'offline') return null;
        if (kind !== 'account') return GUEST;
        return ctl.signIn() === null ? null : owner;
    }

    // A storage that refuses a write keeps nothing: from then on this page's memory is the guest's list.
    let unstored = false;
    const guest = shallowRef<Favourite[]>([]);
    function read(): Favourite[] {
        if (!unstored) {
            try {
                const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
                return Array.isArray(kept) ? kept.filter(favourite) : [];
            } catch {
                // No storage, or something else under the key: what the page has.
            }
        }
        return guest.value;
    }
    function write(list: Favourite[]) {
        guest.value = list;
        try {
            // Do not persist a revocable route's name, geometry, drawing or author on another browser.
            const kept = list.map((entry) =>
                entry.result?.community_revision ? { id: entry.id, saved_at: entry.saved_at, walker: true } : entry,
            );
            localStorage.setItem(KEY, JSON.stringify(kept));
        } catch {
            unstored = true;
        }
    }
    guest.value = read();
    window.addEventListener('storage', ({ key }) => {
        if (key === KEY || key === null) guest.value = read();
    });

    const account = shallowRef<{ owner: Owner; list: Favourite[]; notice?: Notice } | null>(null);
    const unread = shallowRef<Trouble>();
    /** The latest press of each that has not been answered. */
    const pressed = shallowReactive(new Map<string, { on: boolean }>());
    function list() {
        const who = whose();
        if (who === null) return null;
        if (who === GUEST) return guest.value;
        return account.value?.owner === who ? account.value.list : null;
    }
    /** Counts the times the account's list was let go of: a read that was on its way then is not taken. */
    let forgotten = 0;
    function forget() {
        forgotten++;
        account.value = null;
        unread.value = undefined;
        pressed.clear();
    }
    // A log out and a refused session end the account before the page has another owner.
    onConcealed(ctl, forget);
    // Outside the finder's scope, which ends when the finder does.
    const ids = effectScope(true).run(() => {
        // An account's list leaves the memory as soon as the page is another's.
        watch(() => app.account.owner, forget, { flush: 'sync' });
        watch(guestForgotten, () => (guest.value = []), { flush: 'sync' });
        return computed(() => new Set(list()?.flatMap(({ id, result }) => (result ? [id, result.id] : [id]))));
    })!;

    /**
     * One request at a time, in the order asked, so that a list on its way does not undo a press, nor a removal its save.
     * None while a walk is recorded, and none for another sign-in than the one that asked. `run` is told whether that
     * sign-in still holds, to drop an answer that is not its own.
     */
    let last: Promise<unknown> = Promise.resolve();
    function inTurn(run: (same: () => boolean) => Promise<Trouble | undefined>): Promise<Trouble | undefined> {
        const sign = ctl.signIn();
        const same = () => ctl.signIn() === sign;
        const turn = last.then(async () => {
            const { recording } = await ctl.gateState();
            // Looked at last: the session would send it as whoever is signed in by now.
            if (!same()) return;
            if (recording === false) return run(same);
            return recording ? 'held' : 'failed';
        });
        last = turn.catch(() => {});
        return turn;
    }

    const trouble = ({ status, body }: Reply): Trouble => {
        if (status === 422 && body?.message === 'api.error.favourites_full') return 'full';
        return status === 503 ? 'unavailable' : 'failed';
    };

    /** A press of an account's: shown at once, and over when its request is. */
    async function press(key: string, on: boolean, send: Parameters<typeof inTurn>[0]) {
        const mine = { on };
        pressed.set(key, mine);
        const why = await inTurn(send);
        // A later press speaks for itself.
        if (pressed.get(key) !== mine) return;
        pressed.delete(key);
        return why;
    }
    const change = (owner: Owner, to: (list: Favourite[]) => Favourite[], notice?: Notice) => {
        const held = account.value;
        if (held?.owner === owner) account.value = { owner, list: to(held.list), notice: notice ?? held.notice };
    };

    /** `GET favourites`, kept as the account's list where what asked for it still stands. */
    async function fetchList(who: Owner, current: () => boolean, brief?: boolean): Promise<Trouble | undefined> {
        const reply = await ctl.shares.favourites('GET', undefined, brief);
        if (!current()) return;
        if (reply.status !== 200 || !favouritesAnswer(reply.body)) return trouble(reply);
        account.value = { owner: who, list: reply.body.favourites, notice: reply.body.notice };
        unread.value = undefined;
    }

    /**
     * A reply that was lost says nothing of what the server did, so its list is read, in the turn of the press: `failed`
     * only where the list cannot be read, or does not show what was pressed for.
     */
    async function settle(who: Owner, same: () => boolean, done: () => boolean): Promise<Trouble | undefined> {
        if ((await ctl.gateState()).recording !== false) return 'failed';
        if (!same()) return;
        const at = forgotten;
        const why = await fetchList(who, () => same() && at === forgotten, true);
        return why || !done() ? 'failed' : undefined;
    }

    /** The read that is on its way, and the sign-in that asked for it: another one asks for itself. */
    let reading: { sign: string | null; at: number; turn: Promise<Trouble | undefined> } | null = null;
    async function load() {
        const who = whose();
        if (who === null) return;
        if (who === GUEST) return void (guest.value = read());
        const [sign, at] = [ctl.signIn(), forgotten];
        if (reading?.sign === sign && reading.at === at) return reading.turn;
        const turn = inTurn((same) => fetchList(who, () => same() && at === forgotten))
            .then((why) => {
                if (ctl.signIn() === sign && at === forgotten) unread.value = why === 'held' ? undefined : why;
                return why;
            })
            .finally(() => {
                if (reading?.turn === turn) reading = null;
            });
        reading = { sign, at, turn };
        return turn;
    }

    /** `key` is what the star of it goes by, `wanted` gives the listed ids to remove, read when its turn has come. */
    async function drop(key: string, wanted: () => string[]) {
        const who = whose();
        if (who === null) return;
        if (who === GUEST) {
            const gone = isOf(wanted());
            return void write(read().filter((entry) => !gone(entry)));
        }
        return press(key, false, async (same) => {
            for (const id of wanted()) {
                const reply = await ctl.shares.favourites('DELETE', id);
                if (!same()) return;
                if (reply.status === 0) {
                    const why = await settle(who, same, () => !list()?.some((entry) => entry.id === id));
                    // Another sign-in's by now: the ids that are left are not its to remove.
                    if (why || !same()) return why;
                    continue;
                }
                if (reply.status !== 204) return trouble(reply);
                change(who, (list) => list.filter((entry) => entry.id !== id));
            }
        });
    }

    return {
        list,
        has(result) {
            const key = keptId(result);
            return pressed.get(key)?.on ?? (ids.value.has(key) || ids.value.has(result.id));
        },
        load,
        unread: () => unread.value,
        notice() {
            if (whose() === GUEST) return guest.value.find((entry) => entry.notice?.source_url)?.notice;
            return account.value?.notice;
        },
        lost(id) {
            const who = whose();
            const entry = list()?.find(isOf([id]));
            if (who === null || !entry) return;
            const under = entry.id !== id ? entry.id : undefined;
            const { result } = entry;
            if (who !== GUEST) void load();
            else if (entry.walker) write(read().map((kept) => (kept.id === id ? { ...kept, gone: true } : kept)));
            else if (!under && result) {
                write(read().map((kept) => (kept.id === id ? goneOf({ ...entry, result }) : kept)));
            }
            return under;
        },
        outlived({ kind, id, route_id, covers_route }) {
            // A walker's route names itself as its route: put in its own place it would be opened without end.
            if (kind !== 'outing' || covers_route || !route_id || route_id === id) return;
            const under = list()?.find((entry) => entry.id === route_id && entry.result?.id === id)?.id;
            if (under && whose() !== GUEST) void load();
            return under;
        },
        remove: (...gone) => drop(gone[0]!, () => gone),
        async move(wanted, sign) {
            let done = false;
            const why = await inTurn(async () => {
                // Looked at last: the yes was the account's that was asked, and nobody else's.
                if (ctl.signIn() !== sign) return;
                const sent = read()
                    .filter(({ id, gone }) => !gone && wanted.includes(id))
                    .map(({ id }) => id);
                if (sent.length) {
                    const reply = await ctl.shares.favourites('POST', sent);
                    const lost: unknown = reply.body?.gone;
                    if (reply.status !== 200 || !Array.isArray(lost)) return trouble(reply);
                    write(
                        read().flatMap((entry) => {
                            if (!sent.includes(entry.id)) return [entry];
                            if (!lost.includes(entry.id)) return [];
                            const { result } = entry;
                            return [result ? goneOf({ ...entry, result }) : { ...entry, gone: true }];
                        }),
                    );
                }
                done = true;
            });
            if (!done) return why ?? 'failed';
            // A list that was read before the move does not have them.
            if (account.value) void load();
        },
        async set(preview, on) {
            const who = whose();
            if (who === null) return;
            const { result } = preview;
            const key = keptId(result);
            const same = isOf([key, result.id]);
            if (!on) {
                return drop(key, () => {
                    const listed = (list() ?? []).filter(same).map(({ id }) => id);
                    return listed.length ? listed : [key];
                });
            }
            if (who === GUEST) {
                const kept = read();
                if (kept.some(same)) return void (guest.value = kept);
                if (kept.length >= MOST) return 'full';
                // Worth asking for at the first: Safari may else delete it after some days without a visit.
                if (!kept.length) navigator.storage?.persist?.().catch(() => {});
                const saved_at = new Date().toISOString();
                return void write([{ id: key, saved_at, result: rowOf(preview), notice: preview.notice }, ...kept]);
            }
            return press(key, true, async (still) => {
                const reply = await ctl.shares.favourites('PUT', result.id);
                if (!still()) return;
                if (reply.status === 0) return settle(who, still, () => !!list()?.some(same));
                if ((reply.status !== 200 && reply.status !== 201) || !favouriteAnswer(reply.body)) {
                    return trouble(reply);
                }
                const saved = reply.body.favourite;
                change(
                    who,
                    (list) =>
                        list.some(({ id }) => id === saved.id)
                            ? list.map((entry) => (entry.id === saved.id ? saved : entry))
                            : [saved, ...list],
                    reply.body.notice,
                );
            });
        },
        renew(preview) {
            if (whose() !== GUEST) return;
            const { result } = preview;
            const key = keptId(result);
            const kept = read();
            // By the listed id alone: an outing whose review has lapsed leaves the favourite to its route.
            const held = kept.filter(({ id }) => id === key || id === result.id);
            const oldest = held.at(-1);
            if (!oldest) return;
            // A route that an outing covers is listed as that outing: its row stays, unless it was marked gone, or the
            // outing it shows is none of those that cover the route any more.
            const covering = result.outings?.filter(({ covers_route }) => covers_route) ?? [];
            const shown = oldest.result?.kind === 'outing' ? oldest.result.id : undefined;
            if (!oldest.gone && covering.length && (!shown || covering.some(({ id }) => id === shown))) return;
            const { notice } = preview;
            const renewed: Favourite = { id: key, saved_at: oldest.saved_at, result: rowOf(preview), notice };
            const next = kept.flatMap((entry): Favourite[] =>
                entry === oldest ? [renewed] : held.includes(entry) ? [] : [entry],
            );
            if (JSON.stringify(next) !== JSON.stringify(kept)) write(next);
        },
    };
}
