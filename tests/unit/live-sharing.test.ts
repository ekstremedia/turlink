// Opening Friends before the first upload must not ask for a walk the server does not have.
import { reactive, nextTick, ref } from 'vue';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import LiveWalks from '../../resources/js/components/LiveWalks.vue';
import type { Controller } from '../../resources/js/record/controller';
import type { Reply } from '../../resources/js/record/sync';
import type { UploadMode } from '../../resources/js/record/types';
import { createLiveFriends, type LiveFriends } from '../../resources/js/trips/live-friends';
import { mountPage } from '../components/mount';
import { tripRecord } from './record-support';

const generation = 'a'.repeat(64);
let live: LiveFriends;
afterEach(() => {
    live.dispose();
    vi.unstubAllGlobals();
});

function recording(upload: UploadMode = 'live', messages: Record<string, string> = nb) {
    const trip = tripRecord('local', 'a7', { running: true, endedAtMs: undefined });
    const { promise, resolve } = Promise.withResolvers<Reply>();
    const audience = vi.fn(() => promise);
    const allowed = ref<string>();
    const prepareWalk = vi.fn(async (_uuid: string) => {});
    const uploadThisWalk = vi.fn(async (uuid: string) => {
        allowed.value = uuid;
        return true;
    });
    const ctl = reactive({
        state: {
            account: { kind: 'account', owner: trip.owner },
            recorder: { phase: 'recording', trip },
            trips: [trip],
            settings: { upload },
        },
        uploadMode: (uuid?: string) => (uuid && allowed.value === uuid ? 'live' : upload),
        uploadThisWalk,
        prepareWalk,
        sync: { audience },
    }) as unknown as Controller;
    vi.stubGlobal('navigator', { onLine: true, locks: {} });
    live = createLiveFriends(ctl, { liveWalk: vi.fn(), liveWalks: vi.fn() }, () => true, 7);
    live.panel(true);
    const host = mountPage(LiveWalks, { live, recording: true, disabled: false, friendships: [] }, { messages });
    const status = () => host.querySelector('[role=status]')?.textContent;
    function uploaded() {
        ctl.state.trips = [{ ...trip, created: true, nextSeq: 1, device: { generation, confirmed: 1, secret: '' } }];
    }
    return { host, status, uploaded, audience, resolve, ctl, uploadThisWalk, prepareWalk };
}

it.each(['after', 'never'] as const)('offers to upload only this walk with %s selected', async (mode) => {
    const { host, status, audience, uploaded, ctl, uploadThisWalk, prepareWalk } = recording(mode);
    await nextTick();
    expect(status()).toBe(nb['friends.live_upload_setting']);
    const once = host.querySelector<HTMLButtonElement>('[data-testid=live-upload-once]')!;
    expect(once).not.toBeNull();
    expect(host.querySelector('[data-testid=live-upload-settings]')).not.toBeNull();
    expect(host.querySelector('[data-testid=live-public]')).toBeNull();
    expect(uploadThisWalk).not.toHaveBeenCalled();
    expect(prepareWalk).not.toHaveBeenCalled();
    expect(audience).not.toHaveBeenCalled();
    once.click();
    await vi.waitFor(() => expect(prepareWalk).toHaveBeenCalledOnce());
    expect(uploadThisWalk).toHaveBeenCalledExactlyOnceWith('local');
    expect(ctl.state.settings.upload).toBe(mode);
    expect(audience).not.toHaveBeenCalled();
    uploaded();
    await vi.waitFor(() => expect(audience).toHaveBeenCalledOnce());
});

it('opening Friends is read-only until the walker asks to prepare sharing, with a retry after failure', async () => {
    const { host, prepareWalk, audience, uploaded, status } = recording();
    await nextTick();
    expect(prepareWalk).not.toHaveBeenCalled();
    const button = () => host.querySelector<HTMLButtonElement>('[data-testid=live-prepare]')!;
    prepareWalk.mockRejectedValueOnce(new Error('offline'));
    button().click();
    await vi.waitFor(() => expect(host.textContent).toContain(nb['friends.live_upload_failed']));
    expect(audience).not.toHaveBeenCalled();
    const pending = Promise.withResolvers<void>();
    prepareWalk.mockReturnValueOnce(pending.promise);
    button().click();
    await vi.waitFor(() => expect(status()).toBe(nb['friends.live_checking']));
    expect(prepareWalk).toHaveBeenCalledTimes(2);
    uploaded();
    pending.resolve();
    await vi.waitFor(() => expect(audience).toHaveBeenCalledOnce());
});

it('leaves the choice open when the device cannot authorize an upload', async () => {
    const { host, uploadThisWalk, audience } = recording('never');
    uploadThisWalk.mockResolvedValueOnce(false);
    host.querySelector<HTMLButtonElement>('[data-testid=live-upload-once]')!.click();
    await vi.waitFor(() =>
        expect(host.querySelector('[role=alert]')?.textContent).toBe(nb['friends.live_upload_failed']),
    );
    expect(audience).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid=live-upload-once]')).not.toBeNull();
});

it('never offers to upload a guest walk or a walk left by another account', async () => {
    const { host, ctl, uploadThisWalk } = recording('never');
    for (const owner of ['guest', 'a8']) {
        ctl.state.recorder.trip!.owner = owner;
        await nextTick();
        expect(host.querySelector('[data-testid=live-upload-once]')).toBeNull();
    }
    expect(uploadThisWalk).not.toHaveBeenCalled();
});

it.each(['success', 'mismatch', 'failure'])('shows the pending check after upload until %s', async (outcome) => {
    const { host, status, uploaded, audience, resolve } = recording();
    await nextTick();
    expect(audience).not.toHaveBeenCalled();
    expect(status()).toBe(nb['friends.live_waiting']);
    expect(host.querySelector('[role=alert]')).toBeNull();
    expect(host.textContent).not.toContain(nb['friends.live_unavailable']);
    uploaded();
    await vi.waitFor(() => expect(audience).toHaveBeenCalledOnce());
    expect(status()).toBe(nb['friends.live_checking']);
    expect(host.querySelector('[data-testid=live-public]')).toBeNull();
    resolve(
        outcome === 'failure'
            ? { status: 404 }
            : {
                  status: 200,
                  body: {
                      generation: outcome === 'mismatch' ? 'b'.repeat(64) : generation,
                      version: 'c'.repeat(64),
                      active: false,
                      epoch: 0,
                      consent_epoch: 0,
                      pulse: 0,
                      audience: [],
                      server_ms: Date.now(),
                      grant_until_ms: null,
                      source_until_ms: null,
                  },
              },
    );
    await vi.waitFor(() => expect(status()).not.toBe(nb['friends.live_checking']));
    expect(audience).toHaveBeenCalledOnce();
    if (outcome === 'failure') {
        expect(host.querySelector('[role=alert]')?.textContent).toBe(nb['friends.live_failed']);
    } else if (outcome === 'mismatch') {
        expect(status()).toBe(nb['friends.live_unavailable']);
    } else {
        expect(host.textContent).toContain(nb['friends.live_no_friends']);
    }
    expect(!!host.querySelector('[data-testid=live-public]')).toBe(outcome === 'success');
});

it.each(['live', 'after'] as const)('falls back to older translations in %s mode', async (mode) => {
    const messages: Record<string, string> = { ...nb };
    delete messages['friends.live_checking'];
    delete messages['friends.live_upload_setting'];
    const { status, uploaded, audience } = recording(mode, messages);
    if (mode === 'live') {
        uploaded();
        await vi.waitFor(() => expect(audience).toHaveBeenCalledOnce());
    }
    expect(status()).toBe(nb['friends.live_unavailable']);
});
