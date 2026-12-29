// One in-memory navigation from the standalone Friends page. No identity enters the address or history.
import { grantOf, type Grant } from './live-walk';
import { accountGeneration } from '../account';

let navigation: { viewer: number; generation: number; grant: Grant; until: number; frame?: false } | undefined;

/** Arm the next successful map visit. A cancelled Inertia visit drops only its own intent. */
export function openFriend(viewer: number, grant: Grant) {
    const intent = { viewer, generation: accountGeneration(), grant: grantOf(grant), until: Date.now() + 15_000 };
    navigation = intent;
    const hidden = () => {
        if (document.visibilityState === 'hidden') cancel();
    };
    const moved = () => {
        if (navigation === intent) navigation.frame = false;
    };
    const cancel = () => {
        if (navigation === intent) navigation = undefined;
        window.removeEventListener('turlink:leave-map', cancel);
        window.removeEventListener('turlink:move-map', moved);
        window.removeEventListener('pagehide', cancel);
        window.removeEventListener('offline', cancel);
        document.removeEventListener('visibilitychange', hidden);
    };
    window.addEventListener('turlink:leave-map', cancel);
    window.addEventListener('turlink:move-map', moved);
    window.addEventListener('pagehide', cancel);
    window.addEventListener('offline', cancel);
    document.addEventListener('visibilitychange', hidden);
    setTimeout(cancel, 15_000);
    return cancel;
}

/** Consume the intent once, even when the next map belongs to someone else. */
export function takeFriend(viewer: number) {
    const intent = navigation;
    navigation = undefined;
    if (intent?.viewer === viewer && intent.generation === accountGeneration() && intent.until > Date.now())
        return { ...intent.grant, ...(intent.frame === false ? { frame: false as const } : {}) };
}
