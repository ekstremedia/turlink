// What a test's account client and core say for the parts that the test is not about: the server has no ghosts, no heat
// and no trip to read, and the core follows nothing. The tests of those parts (`trips-model.test.ts`) write their own.
import type { BrowseApi, SharedApi } from '../../resources/js/trips/api';
import type { FriendsApi } from '../../resources/js/trips/friends';
import type { ShareApi } from '../../resources/js/trips/shares';
import type { FavouriteApi } from '../../resources/js/record/api';
import type { RecordCore } from '../../resources/js/record/core';

/** `lines`, `heat`, `trip` and `rename` answering "nothing there". */
export const browseNothing: BrowseApi = {
    lines: async () => ({ status: 200, body: { type: 'FeatureCollection', features: [] } }),
    heat: async () => ({ status: 200, body: { trails: [] } }),
    trip: async () => ({ status: 404 }),
    shared: async () => ({ status: 404 }),
    rename: async () => ({ status: 404 }),
};

/** The share sheet's requests answering "nothing there", for the tests of a screen that never opens the sheet. */
export const sharesNothing: Pick<ShareApi, 'shares' | 'makeShare' | 'changeShare' | 'withdrawShare'> & FavouriteApi = {
    // No favourite either (the finder's star, `favourites.test.ts`).
    favourites: async () => ({ status: 404 }),
    shares: async () => ({ status: 404 }),
    makeShare: async () => ({ status: 404 }),
    changeShare: async () => ({ status: 404 }),
    withdrawShare: async () => ({ status: 404 }),
};

/** What friends shared with the account and the friends' requests: nobody shared anything and nothing is asked. */
export const friendsNothing: SharedApi & FriendsApi = {
    sharedTrips: async () => ({ status: 200, body: { trips: [], server_time: 'T' } }),
    markSharedSeen: async () => ({ status: 204 }),
    friends: async () => ({ status: 200, body: { friendships: [] } }),
    blocks: async () => ({ status: 200, body: { blocks: [] } }),
    ask: async () => ({ status: 422 }),
    accept: async () => ({ status: 404 }),
    endFriendship: async () => ({ status: 404 }),
    block: async () => ({ status: 422 }),
    unblock: async () => ({ status: 404 }),
};

/** The core's follow parts, for a core that follows nothing. */
export const followsNothing: Pick<RecordCore, 'follow' | 'followLines' | 'distanceToLine' | 'broken'> = {
    broken: () => false,
    follow: () => null,
    followLines: () => null,
    distanceToLine: () => null,
};

/** A group of identical synthetic walks and the line they share. */
export function heatAnswer(n: number, line: number[][]) {
    const walks = Array.from({ length: n }, (_, i) => ({
        uuid: 'walk-' + i,
        name: 'Walk ' + i,
        started_at_ms: 1000 - i,
        distance_m: 1100,
    }));
    return { trails: [{ walks, parts: [{ n, line }] }] };
}
