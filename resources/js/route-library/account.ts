// A live account check is required even when the public tool has a signed-in hint.
import { accountGeneration, rememberAccount } from '../account';
import { walkSession } from '../gpx/walk-import';
import { createAccountApi } from '../record/api';
import { isExpiredGeneration, observeViewer, removeDeleted } from '../record/observer';

/** Bind reads and writes, including CSRF retries, to the account that opened this dialog. */
export async function libraryAccount(signal: AbortSignal, retire: () => void, expired = retire) {
    const generation = accountGeneration();
    const session = await walkSession(signal);
    const id = session.id;
    if (!id) return null;
    const current = () => !signal.aborted && session.current();
    const remove = async () => {
        if (current()) rememberAccount(false);
        retire();
        await removeDeleted(id);
    };
    const api = createAccountApi({
        observe: () => observeViewer(id, generation, current, remove),
        viewer: {
            id,
            current,
            mismatch: retire,
            refused: async () => {
                if (current()) rememberAccount(false, 'expired');
                expired();
            },
        },
    });
    const { username, hideEndsM } = session;
    return { current, api, id, username, hideEndsM, expired: () => isExpiredGeneration(generation) };
}
