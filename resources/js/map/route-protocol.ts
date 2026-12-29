// MapLibre can ask for a tile long after its source was added. Each map has its own recording check.
const readers = new Map<string, () => Promise<boolean>>();
let counter = 0;

/** Give a map its own protocol address. A request left over from a disposed map cannot borrow another map's gate. */
export function routeProtocol(may: () => Promise<boolean>) {
    const id = String(++counter);
    readers.set(id, may);
    return {
        transform: (url: string) => ({
            url: url.startsWith(location.origin + '/api/routes/map/')
                ? `route-tile://${id}${url.slice(location.origin.length)}`
                : url,
        }),
        dispose: () => readers.delete(id),
    };
}

/** Check the recorder in all tabs just before the network request, including retries and cached source addresses. */
export async function readRouteTile({ url }: { url: string }, { signal }: AbortController) {
    const { hostname, pathname } = new URL(url);
    const may = readers.get(hostname);
    if (!pathname.startsWith('/api/routes/map/') || !may) throw new Error('Route tile unavailable');
    const allowed = await may();
    signal.throwIfAborted();
    // A paused view is an empty tile, not a network error to retry while the person is walking.
    if (!allowed || !readers.has(hostname)) return { data: new ArrayBuffer(0) };
    const response = await fetch(location.origin + pathname, {
        signal,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
    });
    if (!response.ok) throw Object.assign(new Error('Route tile unavailable'), { status: response.status });
    return { data: await response.arrayBuffer() };
}
