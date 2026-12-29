// The map page's session (`record/session.ts`) is plumbing, and this pins what it joins: the other tabs' `storage` events, the
// zone announcement, and the order of the first account question and the reading of the device. The controller, the store's
// IndexedDB and the browser's adapters are faked; the account discovery, `account.ts` and `localStorage` are the real ones.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { Reply } from '../../resources/js/record/sync';

const fake = vi.hoisted(() => {
    const deferred = <T = void>() => {
        let resolve!: (value: T) => void;
        const promise = new Promise<T>((done) => (resolve = done));
        return { promise, resolve };
    };
    return {
        deferred,
        calls: [] as string[],
        remove: vi.fn(),
        openDevice: vi.fn(),
        deps: null as null | Record<string, (...args: unknown[]) => unknown>,
        init: deferred(),
        me: null as null | (() => Promise<unknown>),
    };
});

vi.mock('../../resources/js/record/controller', () => ({
    createController: (deps: Record<string, (...args: unknown[]) => unknown>) => {
        fake.deps = deps;
        return {
            init: () => (fake.calls.push('init'), fake.init.promise),
            lockDeleted: (owner: string) => void fake.calls.push(`lock:${owner}`),
            accountFound: async (found: { kind: string }) => void fake.calls.push(`accountFound:${found.kind}`),
            syncNow: async () => void fake.calls.push('syncNow'),
            tick: () => void fake.calls.push('tick'),
            accountChanged: async () => void fake.calls.push('accountChanged'),
            settingsChanged: async () => void fake.calls.push('settingsChanged'),
            zonesChanged: async () => void fake.calls.push('zonesChanged'),
            dispose: () => void fake.calls.push('dispose'),
            recorder: { discard: async (owner: string) => void fake.calls.push(`discard:${owner}`) },
        };
    },
}));
vi.mock('../../resources/js/record/api', () => ({
    createAccountApi: () => ({ me: () => (fake.calls.push('me'), fake.me!()) }),
}));
vi.mock('../../resources/js/record/store', async (original) => {
    const real = await original<typeof import('../../resources/js/record/store')>();
    return {
        ...real,
        idbStore: async () => {
            await fake.openDevice();
            return { ...real.memoryStore(), removeOwner: fake.remove };
        },
    };
});
vi.mock('../../resources/js/record/browser', () => ({
    createSharedGeo: () => ({}),
    createSyncLock: () => ({}),
    createTabLock: () => ({}),
    createWakeLock: () => ({}),
}));
vi.mock('../../resources/js/record/core', () => ({ recordCore: async () => null }));

import { openSession, type Session } from '../../resources/js/record/session';

const ME = {
    user: { id: 7, name: 'Kari', username: 'kari', email: 'kari@example.test' },
    badges: { friend_requests: 0, shared_trips: 0 },
};
const t = ((key: string) => key) as Parameters<typeof openSession>[0]['t'];
let session: Session | null = null;

async function open() {
    session = await openSession({ lang: () => 'nb', t, navigate: () => {} });
    return session;
}
const storageEvent = (key: string | null) => window.dispatchEvent(new StorageEvent('storage', { key }));
const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    delete document.documentElement.dataset.account;
    fake.calls.length = 0;
    fake.remove.mockReset();
    fake.openDevice.mockReset();
    fake.init = fake.deferred();
    fake.me = async () => ({ status: 200, body: ME }) satisfies Reply;
});
afterEach(() => {
    session?.dispose();
    session = null;
    vi.useRealTimers();
});

describe('what another tab tells this one (the `storage` event)', () => {
    beforeEach(async () => {
        fake.init.resolve();
        await open();
        await flush();
        fake.calls.length = 0;
    });

    it('reads the account again when the hint or the remembered id changed, and nothing else', async () => {
        storageEvent('turlink-account');
        storageEvent('turlink-account-id');
        await flush();

        expect(fake.calls).toEqual(['accountChanged', 'accountChanged']);
    });

    it('reads the zones again when the zone announcement changed, and nothing else', async () => {
        storageEvent('turlink-zones-changed');
        await flush();

        expect(fake.calls).toEqual(['zonesChanged']);
    });

    it('checks publication when another tab changes the stored upload mode', async () => {
        localStorage.setItem('turlink-record', JSON.stringify({ upload: 'after' }));
        storageEvent('turlink-record');
        await flush();
        expect(fake.deps!.storedMode!()).toBe('after');
        expect(fake.calls).toEqual(['settingsChanged']);
    });

    it('rechecks a restored permit even when localStorage did not change', async () => {
        window.dispatchEvent(new Event('turlink-upload-restored'));
        await flush();
        expect(fake.calls).toContain('syncNow');
    });

    it('leaves alone a key that is none of its business (the theme, the layer)', async () => {
        storageEvent('turlink-theme');
        storageEvent('turlink-map-layer');
        await flush();

        expect(fake.calls).toEqual([]);
    });

    it('reads both when the whole storage was cleared (`key` is null)', async () => {
        storageEvent(null);
        await flush();

        expect(fake.calls.sort()).toEqual(['accountChanged', 'settingsChanged', 'zonesChanged']);
    });

    it('tells the controller to let go of its timers when the session is disposed', async () => {
        session!.dispose();
        expect(fake.calls).toEqual(['dispose']);
    });

    it('listens no more once the session is disposed', async () => {
        session!.dispose();
        fake.calls.length = 0;
        storageEvent('turlink-account');
        storageEvent('turlink-zones-changed');
        storageEvent(null);
        await flush();

        expect(fake.calls).toEqual([]);
    });
});

describe('the zone announcement', () => {
    beforeEach(async () => {
        fake.init.resolve();
        await open();
    });

    it('writes a value that changes every time, which is what makes the browser tell the other tabs', () => {
        const announce = fake.deps!.announceZones!;
        announce();
        const first = localStorage.getItem('turlink-zones-changed');
        announce();
        const second = localStorage.getItem('turlink-zones-changed');

        expect(first).toBeTruthy();
        expect(second).toBeTruthy();
        expect(second).not.toBe(first);
    });

    it('holds no zone: only a number, never where a zone lies', () => {
        fake.deps!.announceZones!();
        expect(localStorage.getItem('turlink-zones-changed')).toMatch(/^[\d.-]+$/);
    });

    it('does not fail when the browser refuses storage: the last gate of the upload covers the tabs not told', () => {
        const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new DOMException('full', 'QuotaExceededError');
        });
        try {
            expect(() => fake.deps!.announceZones!()).not.toThrow();
        } finally {
            refuse.mockRestore();
        }
    });
});

describe('the first question and the reading of the device', () => {
    beforeEach(() => {
        document.documentElement.dataset.account = '';
        localStorage.setItem('turlink-account', '1');
    });

    it('asks `/account/me` at once, while the device is still being read, and acts on the answer only after it', async () => {
        await open();
        await flush();

        // The question goes out first, and the reading of the device (still going on) does not hold it back.
        expect(fake.calls).toEqual(['me', 'init']);

        fake.init.resolve();
        await session!.started;
        expect(fake.calls).toEqual(['me', 'init', 'accountFound:account']);
    });

    it('is not held back by a device that is read slowly: the question is asked even when the reading never ends', async () => {
        await open();
        await flush();

        expect(fake.calls.filter((call) => call === 'me')).toHaveLength(1);
        expect(fake.calls).not.toContain('accountFound:account');
    });

    it('stops the walk of a deleted account only after the device has been read (a walk picked up meanwhile is the one stopped)', async () => {
        localStorage.setItem('turlink-account-id', '7');
        fake.me = async () => ({ status: 401, body: { message: 'api.error.account_deleted' } });
        await open();
        await flush();

        expect(fake.calls).not.toContain('discard:a7');

        fake.init.resolve();
        await session!.started;
        expect(fake.calls.indexOf('discard:a7')).toBeGreaterThan(fake.calls.indexOf('init'));
        expect(fake.calls).toContain('discard:a7');
    });

    it('locks a provisional viewer before repeated cleanup failures and retries without another refusal', async () => {
        localStorage.setItem('turlink-account-id', '7');
        fake.me = async () => ({ status: 401, body: { message: 'api.error.account_deleted' } });
        fake.remove.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'));
        await open();
        fake.init.resolve();
        await session!.started;
        expect(fake.calls).toContain('lock:a7');
        expect(fake.remove).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(10000);
        expect(fake.remove).toHaveBeenCalledTimes(3);
        expect(fake.calls).toContain('accountFound:deleted');
        expect(fake.calls.filter((call) => call === 'me')).toHaveLength(1);
    });

    it('still clears persistent trips when a temporary store cannot erase browser notices', async () => {
        localStorage.setItem('turlink-account-id', '7');
        fake.openDevice.mockRejectedValueOnce(new Error('busy'));
        fake.me = async () => ({ status: 401, body: { message: 'api.error.account_deleted' } });
        fake.init.resolve();
        const remove = localStorage.removeItem.bind(localStorage);
        const denied = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation((key) => {
            if (key === 'turlink-wait-7') throw new Error('blocked');
            remove(key);
        });
        try {
            const active = await open();
            await active.started;
            expect(active.storage).toBe('memory');
            expect(fake.remove).toHaveBeenCalledWith('a7');
            expect(fake.calls).not.toContain('accountFound:deleted');
        } finally {
            denied.mockRestore();
        }
        await vi.advanceTimersByTimeAsync(10000);
        expect(fake.calls).toContain('accountFound:deleted');
        expect(fake.calls.filter((call) => call === 'me')).toHaveLength(1);
    });
    it('retains the proven owner until the persistent store is available after memory fallback', async () => {
        localStorage.setItem('turlink-account-id', '7');
        fake.openDevice.mockRejectedValueOnce(new Error('busy')).mockRejectedValueOnce(new Error('busy'));
        fake.me = async () => ({ status: 401, body: { message: 'api.error.account_deleted' } });
        fake.init.resolve();
        const active = await open();
        await active.started;
        expect(active.storage).toBe('memory');
        expect(fake.deps!.zonesAvailable).toBe(false);
        localStorage.setItem('turlink-record', JSON.stringify({ upload: 'after' }));
        expect(fake.deps!.storedMode!()).toBe('after');
        expect(fake.calls).toContain('lock:a7');
        expect(fake.calls).not.toContain('accountFound:deleted');
        expect(fake.remove).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10000);
        expect(fake.remove).toHaveBeenCalledExactlyOnceWith('a7');
        expect(fake.calls).toContain('accountFound:deleted');
        expect(fake.calls.filter((call) => call === 'me')).toHaveLength(1);
    });

    it('looks at the pause reminder on every beat of the upload (R13), a closed page has none', async () => {
        await open();
        fake.init.resolve();
        await session!.started;
        fake.calls.length = 0;
        await vi.advanceTimersByTimeAsync(5_000);

        expect(fake.calls.filter((call) => call === 'tick').length).toBeGreaterThanOrEqual(1);
        expect(fake.calls.indexOf('tick')).toBeLessThan(fake.calls.indexOf('syncNow'));
    });

    it('hands an answer that came late to the controller only after the device has been read', async () => {
        const slow = fake.deferred<Reply>();
        fake.me = () => slow.promise;
        await open();
        // The page gave up waiting for the answer and went on unconfirmed.
        await vi.advanceTimersByTimeAsync(5_000);
        slow.resolve({ status: 200, body: ME as never });
        await flush();

        expect(fake.calls).not.toContain('accountFound:account');

        fake.init.resolve();
        await flush();
        await session!.started;
        await flush();
        expect(fake.calls).toContain('accountFound:account');
        expect(fake.calls.indexOf('accountFound:account')).toBeGreaterThan(fake.calls.indexOf('init'));
    });
});
