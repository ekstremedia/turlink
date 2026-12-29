// The question of the first sign-in (R10a): whether the guest's trips and favourites on this device become the account's.
import type { Controller, ControllerState } from './controller-types';
import { adopt, favouritesToAsk, shouldAskAdopt, type AskedFavourites } from './library';
import { ownerKey, type Store } from './store';
import { GUEST, type Owner } from './types';

/** What the controller lends it. */
interface Host {
    state: ControllerState;
    store: Store;
    /** The controller itself, which the favourites' model is made from; it is not there yet when this is made. */
    controller: () => Controller;
    owner: () => Owner;
    /** Moves on when the page's owner does: a question or an answer for the one that went is dropped. */
    ownerVersion: () => number;
    confirmed: () => boolean;
    reloadTrips: () => Promise<void>;
    syncNow: () => Promise<void>;
}

export function createAdoption(host: Host) {
    const { state, store, owner, confirmed, reloadTrips, syncNow } = host;

    /**
     * The first sign-in on this device asks once whether to move the guest's walks (R10a), and every sign-in whether to move
     * the favourites the account has not been asked about. Of those, nothing while a walk is taken.
     */
    async function offerAdoption() {
        const version = host.ownerVersion();
        if (state.dialog || !confirmed()) return;
        const mine = owner();
        const count = (await shouldAskAdopt(store, mine))
            ? (await store.trips(GUEST)).filter((trip) => !trip.running).length
            : 0;
        let favourites = await favouritesToAsk(store, mine);
        if (favourites && (await host.controller().gateState()).recording === true) favourites = null;
        if (version !== host.ownerVersion() || state.dialog || !confirmed() || !(count || favourites)) return;
        state.notes.unmoved = null;
        state.dialog = { kind: 'adopt', count, ...(favourites ? { favourites } : {}) };
    }

    /** This account is not asked again about the favourites saved up to `until`. An older tab's answer moves nothing back. */
    async function favouritesAsked(mine: Owner, { until }: AskedFavourites) {
        const key = ownerKey('favourites-asked', mine);
        if (until > ((await store.meta<string>(key)) ?? '')) await store.putMeta(key, until);
    }

    /**
     * The yes about the guest's favourites, by `mine` while signed in as `sign`, pressed at `version`: the favourites'
     * model, which comes now, moves them. Where that fails the answer is not kept, and the question comes again; only
     * whoever pressed is told.
     */
    async function moveFavourites(mine: Owner, sign: string, version: number, asked: AskedFavourites) {
        const why = await import('../routes/favourites')
            .then(({ favouritesOf }) => favouritesOf(host.controller()).move(asked.ids, sign))
            .catch(() => 'failed' as const);
        if (!why) await favouritesAsked(mine, asked);
        else if (version === host.ownerVersion() && host.controller().signIn() === sign)
            state.notes.unmoved = why === 'full' ? 'full' : 'failed';
    }

    async function answerAdopt(yes: boolean) {
        const asked = state.dialog;
        const [sign, version] = [host.controller().signIn(), host.ownerVersion()];
        if (asked?.kind !== 'adopt' || !confirmed() || !sign) return;
        state.dialog = null;
        const mine = owner();
        // Only what was asked about: trips that were answered before stay with the guest.
        if (asked.count) {
            if (yes) await adopt(store, mine);
            else await store.putMeta(ownerKey('adopt-asked', mine), true);
        }
        // A no is kept at once: the page may be left right after it.
        if (asked.favourites && !yes) await favouritesAsked(mine, asked.favourites);
        await reloadTrips();
        if (!yes) return;
        // The trips' upload does not wait for the favourites.
        await Promise.all([syncNow(), asked.favourites && moveFavourites(mine, sign, version, asked.favourites)]);
    }

    return { offerAdoption, answerAdopt };
}
