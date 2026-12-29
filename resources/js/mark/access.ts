// Ephemeral same-origin invalidation for changes from the map or another ordinary TurLink tab.

/** The DOM event and cross-tab channel for immediate invalidation. */
export const channelName = 'turlink-mark-access';

/** The previous generation only, with no owner or request information. */
export const expiredKey = 'turlink-mark-expired-generation';

/** The viewer asks the local server to certify this exact friend cut for replay. */
export const previewHeaders = { 'X-Mark-Preview': '1' };

/** The explicit build can only run on a local HTTP listener. */
export function localPreview(origin: string) {
    const port = Number(origin.split(':').at(-1));
    return port >= 1024 && port <= 65535 && /^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin);
}

/** A share edit is local to the owner's window. Only session and friendship changes cross tabs. */
export function invalidateReplay(uuid?: string) {
    if (!localPreview(location.origin)) return;
    if (uuid) {
        window.dispatchEvent(new CustomEvent(channelName, { detail: uuid }));
        return;
    }
    window.dispatchEvent(new Event(channelName));
    if (typeof BroadcastChannel !== 'undefined') {
        try {
            const channel = new BroadcastChannel(channelName);
            channel.postMessage(null);
            channel.close();
        } catch {
            // A browser that forbids channels must still let the user revoke access.
        }
    }
    // Some tabs forbid channels while peers can still send on them. A value-free pulse reaches
    // those listeners too. No route, account, timestamp or persistent replay state is written.
    try {
        localStorage.setItem(channelName, '');
        localStorage.removeItem(channelName);
    } catch {
        // With both browser transports disabled, the same-window signal and remote checks remain.
    }
}
