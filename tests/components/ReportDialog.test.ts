// The map and camera points are device-only until the sender presses Send and the final zone check passes.
import { dismissDialog } from './dialog';
import { beforeEach, afterEach, expect, it, vi } from 'vite-plus/test';
import { h, ref, type Component } from 'vue';
import ReportDialog from '../../resources/js/components/routes/ReportDialog.vue';
import { mountPage, nextTick } from './mount';
import nb from '../../lang/nb.json';

const routes = vi.hoisted(() => vi.fn());
const point = { lat: 60, lon: 10 };
const zone = { ...point, radius: 100, shift: { bearing: 0, fraction: 0.3 } };
const photo = '00000000-0000-4000-8000-000000000001';
vi.mock('../../resources/js/route-library/account', () => ({
    libraryAccount: async () => ({ id: 7, current: () => true, api: { routes } }),
}));
vi.mock('../../resources/js/route-photos/PhotoMap.vue', () => ({
    default: {
        emits: ['pick'],
        setup(_: unknown, { emit }: { emit: (key: string, point: unknown) => void }) {
            return () => h('button', { type: 'button', class: 'pin-test', onClick: () => emit('pick', point) });
        },
    },
}));
vi.mock('../../resources/js/route-photos/prepare', async (original) => ({
    ...(await original<typeof import('../../resources/js/route-photos/prepare')>()),
    reportPhoto: async () => ({ gps: point, blob: new Blob(['pixels']) }),
}));

const revoke = vi.fn();
beforeEach(() => {
    revoke.mockClear();
    routes.mockReset();
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
    URL.createObjectURL = () => 'blob:synthetic';
    URL.revokeObjectURL = revoke;
});
afterEach(() => vi.restoreAllMocks());

async function open(zonesNow: () => Promise<unknown>) {
    const shown = ref(true);
    const host = mountPage({
        render: () =>
            h(ReportDialog as Component, {
                open: shown.value,
                onClose: () => (shown.value = false),
                viewer: 7,
                may: async () => true,
                zonesNow,
                preview: { result: { id: 'synthetic' }, revision: '1', preview: { lines: [] } },
            }),
    });
    const message = host.querySelector('textarea')!;
    message.value = 'Crossing closed';
    message.dispatchEvent(new Event('input'));
    await nextTick();
    return {
        host,
        reopen: async () => {
            await vi.waitFor(() => expect(host.querySelector('dialog[open]')).toBeNull());
            shown.value = true;
            await nextTick();
        },
        send: () => host.querySelector<HTMLButtonElement>('[type=submit]')!.click(),
        attach: () => {
            const input = host.querySelector<HTMLInputElement>('input[type=file]')!;
            Object.defineProperty(input, 'files', { value: [new File([], 'synthetic.jpg')] });
            input.dispatchEvent(new Event('change'));
        },
    };
}

it('refuses a hidden pin without asking the account API', async () => {
    const { host, send } = await open(async () => [zone]);
    host.querySelector<HTMLButtonElement>('.pin-test')!.click();
    send();
    await vi.waitFor(() => expect(host.textContent).toContain(nb['routes.community.hidden']));
    expect(routes).not.toHaveBeenCalled();
});

it('refuses camera GPS hidden after selection, even without a pin', async () => {
    const zones = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([zone]);
    const { host, attach, send } = await open(zones);
    attach();
    await vi.waitFor(() => expect(host.querySelector('.report-thumbs img')).not.toBeNull());
    send();
    await vi.waitFor(() => expect(host.textContent).toContain(nb['community.photos.zone']));
    expect(routes).not.toHaveBeenCalled();
});

it('sends only new pixels and attaches the reservation to a public-by-default report', async () => {
    const zones = vi.fn().mockResolvedValue([]);
    const { host, attach, send } = await open(zones);
    routes.mockResolvedValueOnce({ status: 201, body: { id: photo } }).mockResolvedValueOnce({ status: 201 });
    attach();
    await vi.waitFor(() => expect(host.querySelector('.report-thumbs img')).not.toBeNull());
    send();
    await vi.waitFor(() => expect(routes).toHaveBeenCalledTimes(2));
    expect(routes.mock.calls[0]!.slice(0, 3)).toEqual(['POST', 'route-reports/photos', { image: btoa('pixels') }]);
    expect(routes.mock.calls[1]![2]).toEqual({
        route_id: 'synthetic',
        revision: '1',
        category: 'info',
        locale: 'nb',
        audience: 'walkers',
        photo_ids: [photo],
        message: 'Crossing closed',
        observed_on: expect.any(String),
    });
    expect(zones).toHaveBeenCalledTimes(3);
});

it('stops a retry if the camera position became hidden after dispatch', async () => {
    const zones = vi.fn().mockResolvedValue([]);
    const { host, attach, send } = await open(zones);
    routes.mockImplementationOnce(async (_verb, _url, _data, retry) => {
        zones.mockResolvedValue([zone]);
        expect(await retry()).toBe(false);
        return { status: 0 };
    });
    attach();
    await vi.waitFor(() => expect(host.querySelector('.report-thumbs img')).not.toBeNull());
    send();
    await vi.waitFor(() => expect(host.textContent).toContain(nb['community.photos.zone']));
    expect(routes).toHaveBeenCalledTimes(1);
    expect(zones).toHaveBeenCalledTimes(3);
});

it.each(['close', 'escape', 'backdrop'] as const)(
    'resumes text, pin and photo after %s, frees them on Cancel and after a successful retry',
    async (way) => {
        const { host, attach, send, reopen } = await open(async () => []);
        const pin = () => host.querySelector<HTMLButtonElement>('.pin-test')!.click();
        const image = () => host.querySelector('.report-thumbs img');
        pin();
        attach();
        await vi.waitFor(() => expect(image()).toBeTruthy());
        dismissDialog(host.querySelector('dialog')!, way);
        await reopen();
        expect(host.querySelector('textarea')!.value).toBe('Crossing closed');
        expect(image()).toBeTruthy();
        expect(host.querySelectorAll('.report-pin-actions button')).toHaveLength(2);
        expect(revoke).not.toHaveBeenCalled();
        host.querySelector<HTMLButtonElement>('[data-testid=route-report-cancel]')!.click();
        await reopen();
        expect(host.querySelector('textarea')!.value).toBe('');
        expect(image()).toBeNull();
        expect(host.querySelectorAll('.report-pin-actions button')).toHaveLength(1);
        expect(revoke).toHaveBeenCalledOnce();
        const message = host.querySelector('textarea')!;
        message.value = 'Second crossing';
        message.dispatchEvent(new Event('input'));
        attach();
        await vi.waitFor(() => expect(image()).toBeTruthy());
        routes
            .mockResolvedValueOnce({ status: 503 })
            .mockResolvedValueOnce({ status: 201, body: { id: photo } })
            .mockResolvedValueOnce({ status: 201 });
        send();
        await vi.waitFor(() => expect(host.textContent).toContain(nb['routes.community.failed']));
        expect(image()).toBeTruthy();
        send();
        await reopen();
        expect(host.querySelector('textarea')!.value).toBe('');
        expect(image()).toBeNull();
        expect(revoke).toHaveBeenCalledTimes(2);
    },
);

it('releases a dismissed attachment and clears text as soon as the account changes', async () => {
    const { host, attach, reopen } = await open(async () => []);
    attach();
    await vi.waitFor(() => expect(host.querySelector('.report-thumbs img')).toBeTruthy());
    dismissDialog(host.querySelector('dialog')!, 'escape');
    await nextTick();
    window.dispatchEvent(new StorageEvent('storage', { key: 'turlink-account-id' }));
    expect(revoke).toHaveBeenCalledOnce();
    await reopen();
    expect(host.querySelector('textarea')!.value).toBe('');
    expect(host.querySelector('.report-thumbs img')).toBeNull();
});

it('answers an empty message at the field, with the focus there, and takes it back at the first letter', async () => {
    const { host, send } = await open(async () => []);
    const message = host.querySelector('textarea')!;
    const write = async (words: string) => {
        message.value = words;
        message.dispatchEvent(new Event('input'));
        await nextTick();
    };
    await write('  ');
    const submit = host.querySelector<HTMLButtonElement>('[type=submit]')!;
    expect(submit.disabled).toBe(false);
    submit.focus();
    send();
    await vi.waitFor(() => expect(document.activeElement).toBe(message));
    expect(message.getAttribute('aria-invalid')).toBe('true');
    const line = document.getElementById(message.getAttribute('aria-describedby')!)!;
    expect(line.textContent!.trim()).toBe(nb['routes.community.message_missing']);
    // The same refusal again is a new line, which is read again.
    send();
    await vi.waitFor(() => expect(line.isConnected).toBe(false));
    expect(document.getElementById(line.id)!.textContent!.trim()).toBe(nb['routes.community.message_missing']);
    expect(routes).not.toHaveBeenCalled();
    await write('I');
    expect(message.hasAttribute('aria-invalid')).toBe(false);
    expect(message.hasAttribute('aria-describedby')).toBe(false);
});

it('keeps the focus and says what happens while it is sent, and when that fails', async () => {
    const { host, send } = await open(async () => []);
    const news = host.querySelector('[data-testid=route-report-news]')!;
    expect([news.getAttribute('role'), news.textContent]).toEqual(['status', '']);
    let answer!: (reply: unknown) => void;
    routes.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const submit = host.querySelector<HTMLButtonElement>('[type=submit]')!;
    submit.focus();
    send();
    await vi.waitFor(() => expect(routes).toHaveBeenCalledOnce());
    expect(news.textContent).toBe(nb['routes.community.sending']);
    expect([submit.disabled, submit.getAttribute('aria-disabled')]).toEqual([false, 'true']);
    // Pressed again meanwhile: it is sent once.
    send();
    host.querySelector<HTMLButtonElement>('[data-testid=route-report-cancel]')!.click();
    answer({ status: 503 });
    await vi.waitFor(() => expect(host.textContent).toContain(nb['routes.community.failed']));
    expect(routes).toHaveBeenCalledOnce();
    expect(host.querySelector('dialog[open]')).not.toBeNull();
    expect(document.activeElement).toBe(submit);
    expect(submit.hasAttribute('aria-disabled')).toBe(false);
    expect(news.textContent).toBe('');
});

it('puts the focus on what is next when the mark or a photo is taken away, and says what came and went', async () => {
    const { host, attach } = await open(async () => []);
    const news = host.querySelector('[data-testid=route-report-news]')!;
    const thumbs = () => host.querySelectorAll<HTMLButtonElement>('.report-thumbs button');
    host.querySelector<HTMLButtonElement>('.pin-test')!.click();
    await nextTick();
    const unpin = host.querySelectorAll<HTMLButtonElement>('.report-pin-actions button')[1]!;
    unpin.focus();
    unpin.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(host.querySelector('[data-testid=route-report-pin]')));

    attach();
    await vi.waitFor(() => expect(thumbs()).toHaveLength(1));
    expect(news.textContent).toBe(nb['routes.community.photo_added'].replace('{number}', '1'));
    host.querySelector<HTMLInputElement>('input[type=file]')!.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(thumbs()).toHaveLength(2));
    const last = thumbs()[0]!;
    thumbs()[1]!.focus();
    thumbs()[1]!.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(last));
    expect(news.textContent).toBe(nb['routes.community.photo_removed']);
    last.click();
    await vi.waitFor(() =>
        expect(document.activeElement).toBe(host.querySelector('[data-testid=route-report-add-photo]')),
    );
});
