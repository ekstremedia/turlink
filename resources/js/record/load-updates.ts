/** Try the lazy chunk three times. After an outage only a recovery signal starts another burst. */
export function loadUpdates<T>(
    current: () => boolean,
    load: () => Promise<T>,
    start: (module: T) => () => void,
    unavailable?: () => void,
) {
    let gone = false;
    let stop: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const active = () => !gone && current();

    function detach() {
        document.removeEventListener('visibilitychange', recover);
        window.removeEventListener('online', recover);
        window.removeEventListener('turlink:check-updates', recover);
    }
    function recover(event: Event) {
        // Scope hints from ordinary account traffic must never turn into import polling.
        if (
            event instanceof CustomEvent ||
            (event.type === 'visibilitychange' && document.visibilityState !== 'visible')
        )
            return;
        detach();
        void run();
    }
    async function run(attempt = 0) {
        if (!active()) return;
        // A stalled import cannot be cancelled. Its late completion belongs only
        // to this attempt and must not replace a recovered subscriber.
        const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), 15_000);
        });
        const module = await Promise.race([load().catch(() => null), timeout]);
        clearTimeout(timer);
        if (!active()) return;
        if (module) stop = start(module);
        else if (attempt < 2) timer = setTimeout(() => void run(attempt + 1), (attempt + 1) * 1000);
        else {
            unavailable?.();
            document.addEventListener('visibilitychange', recover);
            window.addEventListener('online', recover);
            window.addEventListener('turlink:check-updates', recover);
        }
    }
    void run();
    return () => {
        if (gone) return;
        gone = true;
        clearTimeout(timer);
        detach();
        stop?.();
    };
}
