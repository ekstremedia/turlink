// Keep the profile's incoming count current without downloading the lists of friends, blocks or activity.
import { accountGeneration, rememberAccount, rememberedAccountId } from '../account';
import { createAccountApi } from '../record/api';
import { observeViewer, removeDeleted } from '../record/observer';
import { validBadges, type Me } from '../record/types';
import { retryUpdate } from '../record/update-retry';
import { listen } from '../record/updates';

/** Refresh this profile’s count on a private hint, or once a minute where the site has no socket. */
export function watchRequests(id: number, generation: number, show: (count: number) => void) {
    let active = true;
    const current = () => active && generation === accountGeneration() && (rememberedAccountId() ?? id) === id;
    function retire() {
        if (!active) return;
        show(0);
        stop();
    }
    const check = () => {
        if (!current()) retire();
    };
    const api = createAccountApi({
        observe: () =>
            observeViewer(id, generation, current, async () => {
                if (current()) rememberAccount(false);
                retire();
                await removeDeleted(id);
            }),
        viewer: {
            id,
            current,
            mismatch: retire,
            refused: async () => {
                if (current()) rememberAccount(false, 'expired');
                retire();
            },
        },
    });
    const close = listen(
        api,
        current,
        (fresh) =>
            retryUpdate(fresh, async () => {
                const { status, body, retryAfter } = await api.me();
                if (!fresh()) return;
                const me = body as unknown as Me | undefined;
                if (status !== 200 || me?.user?.id !== id || !validBadges(me.badges)) return retryAfter ?? 0;
                show(me.badges.friend_requests);
            }),
        { viewer: id, cost: () => 1, pollLists: true },
    );
    function stop() {
        active = false;
        close();
        window.removeEventListener('storage', check);
        window.removeEventListener('pageshow', check);
    }
    window.addEventListener('storage', check);
    window.addEventListener('pageshow', check);
    check();
    return stop;
}
