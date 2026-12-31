// The map and camera points are device-only until the sender presses Send and the final zone check passes.
import { beforeEach, afterEach, expect, it, vi } from 'vite-plus/test';
import { h } from 'vue';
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

beforeEach(() => {
    routes.mockReset();
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    URL.createObjectURL = () => 'blob:synthetic';
    URL.revokeObjectURL = vi.fn();
});
afterEach(() => vi.restoreAllMocks());

async function open(zonesNow: () => Promise<unknown>) {
    const host = mountPage(ReportDialog, {
        open: true,
        viewer: 7,
        may: async () => true,
        zonesNow,
        preview: { result: { id: 'synthetic' }, revision: '1', preview: { lines: [] } },
    });
    const message = host.querySelector('textarea')!;
    message.value = 'Crossing closed';
    message.dispatchEvent(new Event('input'));
    await nextTick();
    return {
        host,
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
