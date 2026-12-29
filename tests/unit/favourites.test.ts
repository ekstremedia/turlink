// The favourites model (`routes/favourites.ts`): a guest's in `localStorage`, an account's in memory from `/account`, the
// press shown at once and taken back when it fails, and nothing of one account shown to another.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { reactive } from 'vue';
import type { Discovered } from '../../resources/js/record/account';
import type { Reply } from '../../resources/js/record/sync';
import { forgetGuestFavourites } from '../../resources/js/record/library';
import { concealPrivateMap } from '../../resources/js/record/observer';
import type { Controller } from '../../resources/js/record/controller';
import { GUEST, accountOwner } from '../../resources/js/record/types';
import type { PreviewAnswer } from '../../resources/js/routes/contract';
import { favouritesOf, keptId } from '../../resources/js/routes/favourites';

const uuid = (n: number) => `0d6f0d0e-7a43-4a2c-9a39-${String(n).padStart(12, '0')}`;
const notice = { attribution: '© Kartverket', licence_url: 'https://x', source_url: 'https://y' };
const summary = (n: number, more: object = {}) => ({
    kind: 'route' as const,
    id: uuid(n),
    label: 'named' as const,
    name: `Runde ${n}`,
    activity: 'walking' as const,
    special_types: [],
    grade_state: 'graded' as const,
    shape: 'line' as const,
    sections: 1,
    length_m: 640,
    bounds: [10.06, 60, 10.12, 60.02] as [number, number, number, number],
    follow: false,
    ...more,
});
const preview = (n: number, more: object = {}): PreviewAnswer => ({
    revision: '12',
    result: { ...summary(n), end: [10.07, 60.01], restrictions: ['fee'], ...more },
    preview: {
        lines: [
            [
                [10.07, 60.01],
                [10.07001, 60.010001],
                [10.08, 60.011],
            ],
        ],
        partial: false,
    },
    notice,
});
/** A favourite as the account's list answers it. */
const saved = (n: number, more: object = {}) => ({
    id: uuid(n),
    saved_at: '2026-12-20T08:00:00.000Z',
    result: summary(n),
    ...more,
});

const account = (id: number) => ({ kind: 'account', owner: accountOwner(id), me: {} }) as unknown as Discovered;
const GUEST_PAGE: Discovered = { kind: 'guest', owner: GUEST };

/** As much of the controller as the model reads, and an account server that answers from a queue. */
function page(who: Discovered = GUEST_PAGE, ready = true) {
    const state = reactive({ ready, account: who });
    const asked: string[] = [];
    const queue: Array<Reply | Promise<Reply>> = [];
    let generation = 0;
    const ctl = {
        state,
        signIn: () => `${state.account.owner}:${generation}`,
        recording: false as boolean | null,
        gateState: async () => ({ recording: ctl.recording }),
        shares: {
            favourites: async (method: string, of?: string | string[], brief?: boolean) => {
                asked.push(of ? `${method} ${String(of)}` : brief ? `${method} brief` : method);
                return queue.shift() ?? { status: 0 };
            },
        },
    };
    return {
        ctl,
        asked,
        queue,
        favourites: favouritesOf(ctl),
        signInAs: (next: Discovered) => {
            generation++;
            state.account = next;
        },
    };
}
const list = (...favourites: unknown[]): Reply => ({ status: 200, body: { favourites, notice } });
const put = (n: number, more: object = {}): Reply => ({
    status: 201,
    body: { favourite: saved(n, more), notice },
});
const held = () => {
    let give!: (reply: Reply) => void;
    const reply = new Promise<Reply>((resolve) => (give = resolve));
    return { reply, give };
};
const stored = () => JSON.parse(localStorage.getItem('turlink-favourites') ?? 'null') as Array<Record<string, any>>;
const persist = vi.fn(async () => true);

beforeEach(() => {
    localStorage.clear();
    persist.mockClear();
    vi.stubGlobal('navigator', { storage: { persist } });
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('which id a favourite is kept under', () => {
    it('keeps an outing that is all of its route under the route’s, any other under its own', () => {
        expect(keptId(summary(1))).toBe(uuid(1));
        expect(keptId({ kind: 'outing', id: uuid(2), route_id: uuid(1), covers_route: true })).toBe(uuid(1));
        expect(keptId({ kind: 'outing', id: uuid(2), route_id: uuid(1), covers_route: false })).toBe(uuid(2));
    });

    it('is one favourite for a route and the outing that is all of it', async () => {
        const { favourites } = page();
        const outing = preview(2, { kind: 'outing', route_id: uuid(1), covers_route: true });
        await favourites.set(outing, true);
        expect(favourites.has(summary(1))).toBe(true);
        expect(favourites.has(outing.result)).toBe(true);
        await favourites.set(preview(1), false);
        expect(favourites.has(outing.result)).toBe(false);
    });
});

describe('a guest', () => {
    it('keeps only a walker route id and date on disk and checks the route again when opened', async () => {
        const { favourites } = page();
        await favourites.set(preview(1, { community_revision: '45' }), true);
        expect(stored()).toEqual([{ id: uuid(1), saved_at: expect.any(String), walker: true }]);
        const again = page().favourites;
        expect(again.has(summary(1))).toBe(true);
        again.lost(uuid(1));
        expect(again.list()?.[0]?.gone).toBe(true);
        expect(again.list()?.[0]?.name).toBeUndefined();
    });
    it('keeps the favourite in the browser with its row, newest first, and sends nothing', async () => {
        const { favourites, asked } = page();
        await favourites.load();
        expect(favourites.list()).toEqual([]);
        await favourites.set(preview(1), true);
        await favourites.set(preview(2), true);
        expect(favourites.has(summary(1))).toBe(true);
        expect(stored().map(({ id }) => id)).toEqual([uuid(2), uuid(1)]);
        const [newest] = stored();
        expect(newest!.saved_at).toMatch(/^\d{4}-\d\d-\d\dT/);
        expect(newest!.result).toMatchObject({ name: 'Runde 2', kind: 'route', length_m: 640 });
        // What only a preview says is not kept, and the drawing is in the row's square, without points that add nothing.
        expect(newest!.result).not.toHaveProperty('restrictions');
        expect(newest!.result).not.toHaveProperty('end');
        expect(newest!.result.drawing[0]).toHaveLength(4);
        expect(asked).toEqual([]);
    });

    it('removes, and saving twice keeps one', async () => {
        const { favourites } = page();
        await favourites.set(preview(1), true);
        await favourites.set(preview(1), true);
        expect(stored()).toHaveLength(1);
        await favourites.set(preview(1), false);
        expect(stored()).toEqual([]);
        expect(favourites.has(summary(1))).toBe(false);
    });

    it('asks the browser to keep the storage at the first one only', async () => {
        const { favourites } = page();
        await favourites.set(preview(1), true);
        await favourites.set(preview(2), true);
        expect(persist).toHaveBeenCalledTimes(1);
    });

    it('reads anew before each write, so that two tabs lose nothing', async () => {
        const one = page();
        const other = page();
        await one.favourites.set(preview(1), true);
        await other.favourites.set(preview(2), true);
        await one.favourites.set(preview(3), true);
        expect(stored().map(({ id }) => id)).toEqual([uuid(3), uuid(2), uuid(1)]);
        // What the other tab wrote is shown once the browser says it did.
        window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-favourites' }));
        expect(other.favourites.has(summary(3))).toBe(true);
    });

    it('takes at most 500, and still reads and removes from more', async () => {
        localStorage.setItem('turlink-favourites', JSON.stringify(Array.from({ length: 501 }, (_, n) => saved(n + 1))));
        const { favourites } = page();
        expect(favourites.list()).toHaveLength(501);
        expect(await favourites.set(preview(900), true)).toBe('full');
        expect(favourites.has(summary(900))).toBe(false);
        expect(await favourites.set(preview(1), false)).toBeUndefined();
        expect(stored()).toHaveLength(500);
    });

    it('keeps them for the page’s life where the storage is refused', async () => {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('refused', 'QuotaExceededError');
        });
        const { favourites } = page();
        expect(await favourites.set(preview(1), true)).toBeUndefined();
        await favourites.set(preview(2), true);
        await favourites.load();
        expect(favourites.list()!.map(({ id }) => id)).toEqual([uuid(2), uuid(1)]);
    });

    it('starts empty from a storage that holds something else, and leaves out an entry it cannot read', () => {
        localStorage.setItem('turlink-favourites', 'not json');
        expect(page().favourites.list()).toEqual([]);
        localStorage.setItem('turlink-favourites', JSON.stringify([{ nothing: true }, saved(1)]));
        expect(
            page()
                .favourites.list()!
                .map(({ id }) => id),
        ).toEqual([uuid(1)]);
    });

    it('renews the row of a favourite from its preview, and writes nothing for another', async () => {
        const { favourites } = page();
        await favourites.set(preview(1), true);
        const [before] = stored();
        const written = vi.spyOn(Storage.prototype, 'setItem');
        favourites.renew(preview(2));
        expect(written).not.toHaveBeenCalled();
        favourites.renew(preview(1, { name: 'Nytt navn' }));
        expect(stored()).toHaveLength(1);
        expect(stored()[0]!.result.name).toBe('Nytt navn');
        expect(stored()[0]!.saved_at).toBe(before!.saved_at);
    });

    it('moves an outing that has come to cover its route under the route’s id, as one with it', async () => {
        const { favourites } = page();
        await favourites.set(preview(1), true);
        await favourites.set(preview(2, { kind: 'outing', route_id: uuid(1), covers_route: false }), true);
        expect(stored()).toHaveLength(2);
        favourites.renew(preview(2, { kind: 'outing', route_id: uuid(1), covers_route: true }));
        expect(stored().map(({ id }) => id)).toEqual([uuid(1)]);
    });

    it('keeps the outing’s row where the route’s own preview says that an outing covers it', async () => {
        const { favourites } = page();
        const outing = preview(2, { kind: 'outing', route_id: uuid(1), covers_route: true });
        await favourites.set(outing, true);
        favourites.renew(preview(1, { outings: [{ id: uuid(2), covers_route: true }] }));
        expect(stored()[0]!.result.id).toBe(uuid(2));
    });

    it.each([
        ['has run out', [{ id: uuid(2), covers_route: false }]],
        ['is not there any more', []],
    ])('takes the route’s own row where the outing shown %s, though another covers the route', async (_, shown) => {
        const { favourites } = page();
        await favourites.set(preview(2, { kind: 'outing', route_id: uuid(1), covers_route: true }), true);
        const other = { id: uuid(3), covers_route: true };
        favourites.renew(preview(1, { outings: [...shown, other] }));
        expect(stored()).toMatchObject([{ id: uuid(1), result: { id: uuid(1), kind: 'route' } }]);
    });
});

describe('an account', () => {
    it('asks for its list, keeps it in memory alone and never shows the guest’s', async () => {
        localStorage.setItem('turlink-favourites', JSON.stringify([saved(9)]));
        const { favourites, asked, queue } = page(account(7));
        expect(favourites.list()).toBeNull();
        queue.push(list(saved(1)));
        await favourites.load();
        expect(asked).toEqual(['GET']);
        expect(favourites.has(summary(1))).toBe(true);
        expect(favourites.has(summary(9))).toBe(false);
        expect(stored().map(({ id }) => id)).toEqual([uuid(9)]);
    });

    it('asks once when two ask together', async () => {
        const { favourites, asked, queue } = page(account(7));
        queue.push(list(saved(1)));
        await Promise.all([favourites.load(), favourites.load()]);
        expect(asked).toEqual(['GET']);
    });

    it('saves and removes, shown at once', async () => {
        const { favourites, asked, queue } = page(account(7));
        queue.push(list());
        await favourites.load();
        const answer = held();
        queue.push(answer.reply);
        const press = favourites.set(preview(1), true);
        expect(favourites.has(summary(1))).toBe(true);
        answer.give(put(1));
        expect(await press).toBeUndefined();
        expect(favourites.list()!.map(({ id }) => id)).toEqual([uuid(1)]);
        queue.push({ status: 204 });
        const off = favourites.set(preview(1), false);
        expect(favourites.has(summary(1))).toBe(false);
        expect(await off).toBeUndefined();
        expect(favourites.list()).toEqual([]);
        expect(asked).toEqual(['GET', `PUT ${uuid(1)}`, `DELETE ${uuid(1)}`]);
    });

    it('removes by the listed id, also where an outing shows the route', async () => {
        const { favourites, asked, queue } = page(account(7));
        const outing = summary(2, { kind: 'outing', route_id: uuid(1), covers_route: true });
        queue.push(list(saved(1, { result: outing })), { status: 204 });
        await favourites.load();
        expect(favourites.has(outing)).toBe(true);
        await favourites.set(preview(2, { kind: 'outing', route_id: uuid(1), covers_route: true }), false);
        expect(asked.at(-1)).toBe(`DELETE ${uuid(1)}`);
        expect(favourites.list()).toEqual([]);
    });

    it.each([
        ['a full list', { status: 422, body: { message: 'api.error.favourites_full' } }, 'full'],
        ['an unknown route', { status: 404 }, 'failed'],
        ['a closed catalogue', { status: 503, body: { message: 'api.error.catalogue_unavailable' } }, 'unavailable'],
        ['no network', { status: 0 }, 'failed'],
        ['another refusal of the request', { status: 422, body: { message: 'api.error.invalid' } }, 'failed'],
    ])('takes the star back after %s, and says why', async (_, reply, why) => {
        const { favourites, queue } = page(account(7));
        queue.push(list(), reply as Reply);
        await favourites.load();
        expect(await favourites.set(preview(1), true)).toBe(why);
        expect(favourites.has(summary(1))).toBe(false);
    });

    it('keeps the star filled when the removal fails', async () => {
        const { favourites, queue } = page(account(7));
        queue.push(list(saved(1)), { status: 0 });
        await favourites.load();
        expect(await favourites.set(preview(1), false)).toBe('failed');
        expect(favourites.has(summary(1))).toBe(true);
    });

    // A reply that is lost says nothing of what the server did: its list does.
    it.each([
        ['a save that was done', true, list(saved(1)), undefined, true],
        ['a save that was not', true, list(), 'failed', false],
        ['a save, and the list cannot be read either', true, { status: 0 }, 'failed', false],
        ['a removal that was done', false, list(), undefined, false],
        ['a removal that was not', false, list(saved(1)), 'failed', true],
        ['a removal, and the list cannot be read either', false, { status: 0 }, 'failed', true],
    ])('settles the star by the list after a lost reply to %s', async (_, on, then, why, stands) => {
        const { favourites, asked, queue } = page(account(7));
        queue.push(on ? list() : list(saved(1)));
        await favourites.load();
        const answer = held();
        queue.push({ status: 0 }, answer.reply);
        const press = favourites.set(preview(1), on);
        // The read that settles it has the short limit; the list's own, above, has not.
        await vi.waitFor(() => expect(asked).toEqual(['GET', `${on ? 'PUT' : 'DELETE'} ${uuid(1)}`, 'GET brief']));
        // As it was pressed until it is known.
        expect(favourites.has(summary(1))).toBe(on);
        answer.give(then as Reply);
        expect(await press).toBe(why);
        expect(favourites.has(summary(1))).toBe(stands);
    });

    // The star's other ids were the last account's.
    it('sends no further removal where the sign-in changed while a lost one was settled', async () => {
        const { favourites, asked, queue, signInAs } = page(account(7));
        const second = saved(2, { result: summary(1) });
        queue.push(list(saved(1), second));
        await favourites.load();
        const answer = held();
        queue.push({ status: 0 }, answer.reply);
        const press = favourites.set(preview(1), false);
        await vi.waitFor(() => expect(asked).toHaveLength(3));
        signInAs(account(8));
        answer.give(list(second));
        expect(await press).toBeUndefined();
        expect(asked.filter((request) => request.startsWith('DELETE'))).toEqual([`DELETE ${uuid(1)}`]);
    });

    it('sends two presses in their order, and the last one stands', async () => {
        const { favourites, asked, queue } = page(account(7));
        queue.push(list());
        await favourites.load();
        const first = held();
        queue.push(first.reply, { status: 204 });
        const on = favourites.set(preview(1), true);
        const off = favourites.set(preview(1), false);
        expect(favourites.has(summary(1))).toBe(false);
        first.give(put(1));
        await on;
        expect(favourites.has(summary(1))).toBe(false);
        await off;
        expect(favourites.has(summary(1))).toBe(false);
        expect(asked).toEqual(['GET', `PUT ${uuid(1)}`, `DELETE ${uuid(1)}`]);
    });

    it('does not let a list on its way undo a press', async () => {
        const { favourites, queue } = page(account(7));
        queue.push(list());
        await favourites.load();
        const answer = held();
        queue.push(answer.reply, put(1));
        const again = favourites.load();
        const press = favourites.set(preview(1), true);
        answer.give(list());
        await again;
        expect(favourites.has(summary(1))).toBe(true);
        await press;
        expect(favourites.has(summary(1))).toBe(true);
    });

    it('asks and sends nothing while a walk is recorded', async () => {
        const { ctl, favourites, asked, queue } = page(account(7));
        ctl.recording = true;
        await favourites.load();
        expect(favourites.list()).toBeNull();
        // Held back, not unreadable: nothing is said of it.
        expect(favourites.unread()).toBeUndefined();
        ctl.recording = false;
        queue.push(list());
        await favourites.load();
        ctl.recording = null;
        expect(await favourites.set(preview(1), true)).toBe('failed');
        expect(favourites.has(summary(1))).toBe(false);
        expect(asked).toEqual(['GET']);
    });

    it('knows nothing until the page knows whose it is', async () => {
        const offline = { kind: 'offline', owner: accountOwner(7), me: null } as Discovered;
        for (const { favourites, asked } of [page(offline), page(GUEST_PAGE, false)]) {
            await favourites.load();
            expect(favourites.list()).toBeNull();
            await favourites.set(preview(1), true);
            expect(asked).toEqual([]);
        }
        expect(localStorage.getItem('turlink-favourites')).toBeNull();
    });

    it('never shows one account’s list to another, nor after logging out', async () => {
        const { favourites, queue, signInAs } = page(account(7));
        queue.push(list(saved(1)));
        await favourites.load();
        signInAs(account(8));
        expect(favourites.list()).toBeNull();
        expect(favourites.has(summary(1))).toBe(false);
        signInAs(GUEST_PAGE);
        expect(favourites.list()).toEqual([]);
        signInAs(account(7));
        expect(favourites.list()).toBeNull();
    });

    it('drops an answer that comes after the account has changed', async () => {
        const { favourites, asked, queue, signInAs } = page(account(7));
        const answer = held();
        queue.push(answer.reply);
        const load = favourites.load();
        await vi.waitFor(() => expect(asked).toEqual(['GET']));
        signInAs(account(8));
        answer.give(list(saved(1)));
        await load;
        expect(favourites.list()).toBeNull();
        expect(favourites.has(summary(1))).toBe(false);
    });

    it('asks for the next account’s list while the last one’s is still on its way', async () => {
        const { favourites, asked, queue, signInAs } = page(account(7));
        const answer = held();
        queue.push(answer.reply, list(saved(2)));
        const first = favourites.load();
        await vi.waitFor(() => expect(asked).toEqual(['GET']));
        signInAs(account(8));
        const second = favourites.load();
        answer.give(list(saved(1)));
        await Promise.all([first, second]);
        expect(asked).toEqual(['GET', 'GET']);
        expect(favourites.list()!.map(({ id }) => id)).toEqual([uuid(2)]);
    });

    it('does not send a press for the account that signed in after it', async () => {
        const { favourites, asked, queue, signInAs } = page(account(7));
        queue.push(list());
        await favourites.load();
        const answer = held();
        queue.push(answer.reply);
        const first = favourites.set(preview(1), true);
        const second = favourites.set(preview(2), true);
        await vi.waitFor(() => expect(asked).toHaveLength(2));
        signInAs(account(8));
        answer.give(put(1));
        expect(await first).toBeUndefined();
        expect(await second).toBeUndefined();
        expect(asked).toEqual(['GET', `PUT ${uuid(1)}`]);
        expect(favourites.has(summary(2))).toBe(false);
    });
});

describe('a move to the account that said yes', () => {
    const sign = `${accountOwner(7)}:0`;
    const keep = (...entries: unknown[]) => localStorage.setItem('turlink-favourites', JSON.stringify(entries));

    it('sends those asked about that are still here and not gone, and keeps the rest', async () => {
        keep(saved(3), saved(2, { gone: true }), saved(1));
        const { favourites, asked, queue } = page(account(7));
        const sent: unknown[] = [];
        queue.push({ status: 200, body: { gone: [] } });
        const ask = favourites.move([uuid(2), uuid(1), uuid(9)], sign);
        sent.push(await ask);
        expect(sent).toEqual([undefined]);
        expect(asked).toEqual([`POST ${uuid(1)}`]);
        expect(stored().map(({ id }) => id)).toEqual([uuid(3), uuid(2)]);
    });

    it('is done with nothing left to send, as when another tab moved them', async () => {
        const { favourites, asked } = page(account(7));
        expect(await favourites.move([uuid(1)], sign)).toBeUndefined();
        expect(asked).toEqual([]);
    });

    it('reads a list it already held anew, in turn', async () => {
        keep(saved(2));
        const { favourites, asked, queue } = page(account(7));
        queue.push(list(saved(1)), { status: 200, body: { gone: [] } }, list(saved(2), saved(1)));
        await favourites.load();
        await favourites.move([uuid(2)], sign);
        await vi.waitFor(() => expect(favourites.has(summary(2))).toBe(true));
        expect(asked).toEqual(['GET', `POST ${uuid(2)}`, 'GET']);
    });

    it('sends nothing for another sign-in than the one that said yes, nor during a walk', async () => {
        keep(saved(1));
        const { ctl, favourites, asked, signInAs } = page(account(7));
        ctl.recording = true;
        expect(await favourites.move([uuid(1)], sign)).toBe('held');
        ctl.recording = false;
        signInAs(account(8));
        expect(await favourites.move([uuid(1)], sign)).toBe('failed');
        expect(asked).toEqual([]);
        expect(stored()).toHaveLength(1);
    });
});

describe('when a session or the device’s data goes', () => {
    it('forgets the account’s list when the private map is concealed', async () => {
        const { ctl, favourites, queue } = page(account(7));
        queue.push(list(saved(1)));
        await favourites.load();
        concealPrivateMap(ctl as unknown as Controller);
        expect(favourites.list()).toBeNull();
        expect(favourites.has(summary(1))).toBe(false);
    });

    it('drops a list that was on its way when the session was refused, and asks anew after it', async () => {
        const { ctl, favourites, asked, queue } = page(account(7));
        const answer = held();
        queue.push(answer.reply, { status: 0 });
        const load = favourites.load();
        await vi.waitFor(() => expect(asked).toEqual(['GET']));
        // A refusal conceals before the page has another owner or another sign-in.
        concealPrivateMap(ctl as unknown as Controller);
        const again = favourites.load();
        answer.give(list(saved(1)));
        await Promise.all([load, again]);
        expect(favourites.list()).toBeNull();
        expect(asked).toEqual(['GET', 'GET']);
    });

    it('forgets the guest’s with "Remove everything", also where the storage takes no writes', async () => {
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('refused', 'QuotaExceededError');
        });
        const { favourites } = page();
        await favourites.set(preview(1), true);
        forgetGuestFavourites();
        expect(favourites.list()).toEqual([]);
        expect(favourites.has(summary(1))).toBe(false);
    });
});

// What "Mine and shared" says besides the rows: whose data they are, that a list could not be read, and what is gone.
describe('what the group is told', () => {
    it('says whose data a guest’s rows are, from the preview they were made of', async () => {
        const { favourites } = page();
        expect(favourites.notice()).toBeUndefined();
        await favourites.set(preview(1), true);
        expect(favourites.notice()).toEqual(notice);
        expect(stored()[0]!.notice).toEqual(notice);
    });

    it('says whose data an account’s rows are, from the list or the first save', async () => {
        const { favourites, queue } = page(account(7));
        queue.push({ status: 200, body: { favourites: [] } }, put(1));
        await favourites.load();
        expect(favourites.notice()).toBeUndefined();
        await favourites.set(preview(1), true);
        expect(favourites.notice()).toEqual(notice);
    });

    it('says why an account’s list could not be read, until it is, and never of another’s', async () => {
        const { favourites, queue, signInAs } = page(account(7));
        queue.push({ status: 503 }, list(saved(1)), { status: 0 });
        await favourites.load();
        expect([favourites.unread(), favourites.list()]).toEqual(['unavailable', null]);
        await favourites.load();
        expect(favourites.unread()).toBeUndefined();
        // What was read stays, and removing still works, while the catalogue cannot be read.
        await favourites.load();
        expect([favourites.unread(), favourites.list()!.length]).toEqual(['failed', 1]);
        queue.push({ status: 204 });
        expect(await favourites.remove(uuid(1))).toBeUndefined();
        expect(favourites.list()).toEqual([]);
        signInAs(account(8));
        expect(favourites.unread()).toBeUndefined();
    });

    it('marks a guest’s favourite that the catalogue has nothing of as gone, with what it was called', async () => {
        const { favourites, asked } = page();
        await favourites.set(preview(1), true);
        await favourites.set(preview(2), true);
        expect(favourites.lost(uuid(3))).toBeUndefined();
        expect(favourites.lost(uuid(1))).toBeUndefined();
        // The row stays in the entry: one answer does not delete what can be asked about again.
        expect(stored()[1]).toMatchObject({
            id: uuid(1),
            gone: true,
            name: 'Runde 1',
            result: { id: uuid(1) },
            notice,
        });
        expect(favourites.list()![0]).not.toHaveProperty('gone');
        // Found again, its preview makes the row anew.
        favourites.renew(preview(1, { name: 'Nytt navn' }));
        expect(stored()[1]!.result).toMatchObject({ name: 'Nytt navn' });
        expect(stored()[1]).not.toHaveProperty('gone');
        expect(asked).toEqual([]);
    });

    it('brings a gone route back by its preview, also where an outing covers it', async () => {
        const { favourites } = page();
        await favourites.set(preview(1), true);
        favourites.lost(uuid(1));
        favourites.renew(preview(1, { outings: [{ id: uuid(2), covers_route: true }] }));
        expect(stored()[0]).not.toHaveProperty('gone');
    });

    it('answers the route where the outing that shows it covers it no longer, and for no other', async () => {
        const run = { kind: 'outing', route_id: uuid(1), covers_route: false } as const;
        const { favourites } = page();
        await favourites.set(preview(2, { ...run, covers_route: true }), true);
        await favourites.set(preview(3, { ...run, route_id: uuid(4) }), true);
        expect(favourites.outlived(preview(2, run).result)).toBe(uuid(1));
        expect(favourites.outlived(preview(2, { ...run, covers_route: true }).result)).toBeUndefined();
        // Saved under its own id, it is the outing that is the favourite.
        expect(favourites.outlived(preview(3, { ...run, route_id: uuid(4) }).result)).toBeUndefined();
        expect(favourites.outlived(preview(1).result)).toBeUndefined();
    });

    it('answers nothing in the place of a walker’s route, which names itself as its route', async () => {
        const walkers = { kind: 'outing', route_id: uuid(1), community_revision: '4' } as const;
        const guest = page();
        await guest.favourites.set(preview(1, walkers), true);
        expect(guest.favourites.outlived(preview(1, walkers).result)).toBeUndefined();

        const { favourites, asked, queue } = page(account(7));
        queue.push(list(saved(1, { result: summary(1, walkers) })));
        await favourites.load();
        expect(favourites.outlived(preview(1, walkers).result)).toBeUndefined();
        expect(asked).toEqual(['GET']);
    });

    it('answers the route a lapsed outing’s favourite is kept under, and calls neither gone', async () => {
        const { favourites } = page();
        await favourites.set(preview(2, { kind: 'outing', route_id: uuid(1), covers_route: true }), true);
        expect(favourites.lost(uuid(2))).toBe(uuid(1));
        expect(stored()[0]!.result).toBeDefined();
    });

    it('reads an account’s list anew where the outing that showed a favourite has lapsed', async () => {
        const { favourites, asked, queue } = page(account(7));
        const outing = summary(2, { kind: 'outing', route_id: uuid(1), covers_route: true });
        queue.push(list(saved(1, { result: outing })), list(saved(1)));
        await favourites.load();
        expect(favourites.lost(uuid(2))).toBe(uuid(1));
        await vi.waitFor(() => expect(favourites.list()![0]!.result!.id).toBe(uuid(1)));
        expect(asked).toEqual(['GET', 'GET']);
    });

    it('answers the route where the outing that shows an account’s favourite covers it no longer, and reads anew', async () => {
        const { favourites, asked, queue } = page(account(7));
        const run = { kind: 'outing', route_id: uuid(1), covers_route: false } as const;
        const outing = summary(2, { ...run, covers_route: true });
        queue.push(list(saved(1, { result: outing }), saved(3)), list(saved(1), saved(3)));
        await favourites.load();
        // Saved under its own id, or of no favourite: nothing is read for it.
        expect(favourites.outlived(preview(3, run).result)).toBeUndefined();
        expect(favourites.outlived(preview(4, run).result)).toBeUndefined();
        expect(favourites.outlived(preview(2, run).result)).toBe(uuid(1));
        await vi.waitFor(() => expect(favourites.list()![0]!.result!.id).toBe(uuid(1)));
        expect(asked).toEqual(['GET', 'GET']);
    });

    it('reads an account’s list anew where the catalogue has nothing of one of its rows', async () => {
        const { favourites, asked, queue } = page(account(7));
        queue.push(list(saved(1)), list({ id: uuid(1), saved_at: saved(1).saved_at, gone: true, name: 'Runde 1' }));
        await favourites.load();
        expect(favourites.lost(uuid(1))).toBeUndefined();
        await vi.waitFor(() => expect(favourites.list()![0]!.gone).toBe(true));
        expect(asked).toEqual(['GET', 'GET']);
    });
});
