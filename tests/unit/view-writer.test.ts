// Unit tests for the throttled `/kart` URL fragment writer (`resources/js/map/view-writer.ts`).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
    WRITE_INTERVAL_MS,
    createViewWriter,
    type WriterHistory,
    type WriterLocation,
} from '../../resources/js/map/view-writer';

/** Minimal fake `location` + `history` pair that updates `location.hash` on `replaceState`. */
function fakeBrowser(
    initial = { pathname: '/kart', search: '', hash: '', state: { page: { component: 'Map' } } as unknown },
) {
    const location: WriterLocation & { hash: string } = {
        pathname: initial.pathname,
        search: initial.search,
        hash: initial.hash,
    };
    const calls: Array<{ state: unknown; url: string }> = [];
    const replaceState = vi.fn((state: unknown, _unused: string, url?: string | URL | null) => {
        const next = String(url ?? '');
        calls.push({ state, url: next });
        const hashAt = next.indexOf('#');
        location.hash = hashAt >= 0 ? next.slice(hashAt) : '';
    });
    const history: WriterHistory = {
        get state() {
            return initial.state;
        },
        replaceState,
    };
    return { location, history, calls, replaceState };
}

describe('createViewWriter', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-24T12:00:00Z'));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('writes immediately on the first call, suppresses intermediate calls within 400 ms, and flushes the last at 400 ms', () => {
        const browser = fakeBrowser();
        const writer = createViewWriter({ location: browser.location, history: browser.history });

        writer.write('#14/61.5/8.8');
        expect(browser.calls).toHaveLength(1);
        expect(browser.calls[0]?.url).toBe('/kart#14/61.5/8.8');

        vi.advanceTimersByTime(100);
        writer.write('#14.1/61.51/8.81');
        vi.advanceTimersByTime(150);
        writer.write('#14.2/61.52/8.82');
        vi.advanceTimersByTime(149);
        // Still inside the 400 ms window (399 ms elapsed): nothing written yet.
        expect(browser.calls).toHaveLength(1);

        // At 400 ms, the trailing flush commits only the last value.
        vi.advanceTimersByTime(1);
        expect(browser.calls).toHaveLength(2);
        expect(browser.calls[1]?.url).toBe('/kart#14.2/61.52/8.82');

        // A further burst after the flush starts a fresh 400 ms window.
        vi.advanceTimersByTime(50);
        writer.write('#14.3/61.53/8.83');
        expect(browser.calls).toHaveLength(2);
        vi.advanceTimersByTime(WRITE_INTERVAL_MS - 50);
        expect(browser.calls).toHaveLength(3);
        expect(browser.calls[2]?.url).toBe('/kart#14.3/61.53/8.83');

        writer.dispose();
    });

    it('preserves history.state, pathname and search query', () => {
        const inertiaState = { page: { component: 'Map', url: '/en/kart?from=home' }, scrollRegions: [] };
        const browser = fakeBrowser({
            pathname: '/en/kart',
            search: '?from=home',
            hash: '',
            state: inertiaState,
        });
        const writer = createViewWriter({ location: browser.location, history: browser.history });

        writer.write('#12/60/10&satellite');

        expect(browser.calls).toHaveLength(1);
        expect(browser.calls[0]?.state).toBe(inertiaState);
        expect(browser.calls[0]?.url).toBe('/en/kart?from=home#12/60/10&satellite');

        writer.dispose();
    });

    it('skips replaceState when the target hash already equals location.hash', () => {
        const browser = fakeBrowser({ pathname: '/kart', search: '', hash: '#14/61.5/8.8', state: null });
        const writer = createViewWriter({ location: browser.location, history: browser.history });

        writer.write('#14/61.5/8.8');
        expect(browser.calls).toHaveLength(0);

        // Because nothing was written, a different hash right after still writes immediately.
        writer.write('#14.5/61.5/8.8');
        expect(browser.calls).toHaveLength(1);

        // Scheduling a trailing write that reverts to the current hash becomes a no-op when the timer fires.
        vi.advanceTimersByTime(100);
        writer.write('#15/61.5/8.8');
        writer.write('#14.5/61.5/8.8');
        vi.advanceTimersByTime(WRITE_INTERVAL_MS);
        expect(browser.calls).toHaveLength(1);

        writer.dispose();
    });

    it('flush() commits a pending trailing write immediately and clears the timer', () => {
        const browser = fakeBrowser();
        const writer = createViewWriter({ location: browser.location, history: browser.history });

        writer.write('#14/61.5/8.8');
        vi.advanceTimersByTime(50);
        writer.write('#14.5/61.55/8.85');
        expect(browser.calls).toHaveLength(1);

        writer.flush();
        expect(browser.calls).toHaveLength(2);
        expect(browser.calls[1]?.url).toBe('/kart#14.5/61.55/8.85');

        vi.advanceTimersByTime(WRITE_INTERVAL_MS);
        expect(browser.calls).toHaveLength(2);

        writer.dispose();
    });

    it('cancel() drops a pending trailing write while keeping the writer usable', () => {
        const browser = fakeBrowser();
        const writer = createViewWriter({ location: browser.location, history: browser.history });

        writer.write('#14/61.5/8.8');
        vi.advanceTimersByTime(100);
        writer.write('#14.5/61.55/8.85');
        writer.cancel();

        vi.advanceTimersByTime(WRITE_INTERVAL_MS);
        expect(browser.calls).toHaveLength(1);

        writer.write('#15/62/9');
        expect(browser.calls).toHaveLength(2);
        expect(browser.calls[1]?.url).toBe('/kart#15/62/9');

        writer.dispose();
    });

    it('dispose() cancels any pending trailing write and ignores subsequent calls', () => {
        const browser = fakeBrowser();
        const writer = createViewWriter({ location: browser.location, history: browser.history });

        writer.write('#14/61.5/8.8');
        vi.advanceTimersByTime(100);
        writer.write('#14.5/61.55/8.85');
        writer.dispose();

        vi.advanceTimersByTime(WRITE_INTERVAL_MS * 2);
        expect(browser.calls).toHaveLength(1);

        writer.write('#16/62/9');
        vi.advanceTimersByTime(WRITE_INTERVAL_MS * 2);
        expect(browser.calls).toHaveLength(1);
    });

    it('swallows SecurityError / DOMException if the browser throttles replaceState', () => {
        const browser = fakeBrowser();
        browser.replaceState.mockImplementation(() => {
            throw new DOMException(
                'Attempt to use history.replaceState() more than 100 times per 30 seconds',
                'SecurityError',
            );
        });
        const writer = createViewWriter({ location: browser.location, history: browser.history });

        expect(() => writer.write('#14/61.5/8.8')).not.toThrow();
        writer.dispose();
    });
});
