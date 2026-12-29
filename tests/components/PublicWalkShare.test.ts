// Live link actions stay available with the settings folded. A route belongs only to its explicit confirmation.
import { shallowReactive, shallowRef } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import PublicWalkShare from '../../resources/js/components/PublicWalkShare.vue';
import type { Decision } from '../../resources/js/record/publication';
import type { Follow } from '../../resources/js/trips/types';
import { mountPage, nextTick, unmountPages } from './mount';

const code = 'x_-' + 'a'.repeat(19);
const url = location.origin + '/w#' + code;
const segments = (): Follow['segments'] => [
    [
        [8, 60],
        [9, 60],
    ],
];
const part = <T extends HTMLElement = HTMLButtonElement>(host: HTMLElement, name: string) =>
    host.querySelector<T>(`[data-testid="live-public-${name}"]`)!;
const route = (host: HTMLElement) => part<HTMLInputElement>(host, 'route');
const settings = (host: HTMLElement) => host.querySelector('details')!;

afterEach(() => vi.unstubAllGlobals());

async function click(button: HTMLElement) {
    button.click();
    await nextTick();
    await nextTick();
}

/** Model an active grant and the credential kept only by the recording tab, independently. */
function setup({ mask = 0, known = false, friends = false } = {}) {
    const follow = shallowReactive({ source: 'trip' as Follow['source'], shared: false, segments: segments() });
    const state = shallowReactive({
        working: false,
        owner: {
            consent_epoch: 1,
            active: !!mask,
            public_mask: mask,
            public_preview: mask & 64 ? 'P'.repeat(24) : undefined,
            public_has_route: false,
            public_viewers: 2,
            audience: friends ? [{ id: 3, state: 'accepted' }] : [],
        },
    });
    const address = shallowRef(known ? code : undefined);
    let confirmed: Follow['segments'] | undefined;
    const share = vi.fn(async (_owner: unknown, choice: Extract<Decision, { public_mask: number }>) => {
        confirmed = choice.route;
        address.value = choice.public_mask ? code : undefined;
        state.owner = { ...state.owner, active: true, public_mask: choice.public_mask, public_has_route: !!confirmed };
        return { status: 200 };
    });
    const stop = vi.fn();
    const live = { state, share, stop, publicCode: () => address.value, publicRoute: () => confirmed };
    const onCopied = vi.fn();
    const onClearCopied = vi.fn();
    function open() {
        const host = mountPage(PublicWalkShare, { live, disabled: false, follow, onCopied, onClearCopied });
        host.querySelector<HTMLElement>('.live-link')!.scrollIntoView = vi.fn();
        return host;
    }
    return { host: open(), open, follow, live, onCopied, onClearCopied };
}

describe('planned route consent', () => {
    it('requires an explicit choice of what to show before creating a public link', async () => {
        const { host, live } = setup();
        settings(host).open = true;
        for (const field of ['path', 'position', 'stats', 'graphs', 'name', 'username', 'card', 'route']) {
            expect(part<HTMLInputElement>(host, field).checked).toBe(false);
        }
        expect(part(host, 'confirm').disabled).toBe(true);
        await click(part(host, 'confirm'));
        expect(live.share).not.toHaveBeenCalled();
        await click(part(host, 'stats'));
        expect(part(host, 'preview').textContent).not.toContain(nb['friends.public_username']);
        await click(part(host, 'confirm'));
        expect(live.share).toHaveBeenCalledWith(expect.anything(), { public_mask: 4 });
    });

    it('only sends the selected identity and location fields', async () => {
        const { host, live } = setup();
        settings(host).open = true;
        await click(part(host, 'username'));
        expect(part(host, 'confirm').disabled).toBe(true);
        await click(part(host, 'position'));
        expect(part(host, 'preview').textContent).toContain(nb['friends.public_username']);
        await click(part(host, 'confirm'));
        expect(live.share).toHaveBeenCalledWith(expect.anything(), { public_mask: 34 });
    });

    it('never adds a username when editing an existing link and refuses identity alone', async () => {
        const { host, live } = setup({ mask: 17, known: true });
        settings(host).open = true;
        const username = part<HTMLInputElement>(host, 'username');
        expect(username.checked).toBe(false);
        expect(part<HTMLInputElement>(host, 'name').checked).toBe(true);
        await click(username);
        await click(part(host, 'path'));
        expect(part(host, 'confirm').disabled).toBe(true);
        await click(part(host, 'confirm'));
        expect(live.share).not.toHaveBeenCalled();
    });

    it('discards an unsaved route choice when another tab replaces the grant', async () => {
        const { host, live } = setup({ mask: 1, known: true });
        settings(host).open = true;
        await click(route(host));
        expect(route(host).checked).toBe(true);
        live.state.owner = { ...live.state.owner, consent_epoch: 3 };
        await nextTick();
        expect(route(host).checked).toBe(false);
    });

    it('publishes a route only on request and remembers the same line when the panel reopens', async () => {
        const { host, follow, live, open } = setup();
        settings(host).open = true;
        await click(part(host, 'stats'));
        expect(part(host, 'revoke')).toBeNull();
        expect(route(host).checked).toBe(false);
        expect(part(host, 'preview').textContent).not.toContain(nb['friends.public_route']);
        await click(part(host, 'confirm'));
        expect(live.share.mock.calls[0][1]).toEqual({ public_mask: 4 });
        expect(settings(host).open).toBe(false);
        expect(document.activeElement).toBe(part(host, 'copy'));
        settings(host).open = true;
        await click(route(host));
        expect(part(host, 'preview').textContent).toContain(nb['friends.public_route']);
        expect(live.share).toHaveBeenCalledOnce();
        await click(part(host, 'confirm'));
        expect(live.share.mock.calls[1][1].route).toBe(follow.segments);
        unmountPages();
        const again = open();
        settings(again).open = true;
        expect(route(again).checked).toBe(true);
        expect(again.textContent).toContain(nb['friends.public_route_active']);
        follow.segments = segments();
        await nextTick();
        expect(route(again).checked).toBe(false);
        expect(again.textContent).toContain(nb['friends.public_route_remove']);
        await click(part(again, 'confirm'));
        expect(live.share.mock.calls[2][1]).toEqual({ public_mask: 4 });
    });

    it.each(['friend', 'link'])('drops an unsaved choice when switching to a %s route', async (source) => {
        const { host, follow, live } = setup();
        follow.source = 'outing';
        await nextTick();
        settings(host).open = true;
        await click(part(host, 'stats'));
        await click(route(host));
        follow.source = source === 'link' ? 'link' : 'trip';
        follow.shared = source === 'friend';
        await nextTick();
        expect(route(host)).toBeNull();
        expect(part(host, 'preview').textContent).not.toContain(nb['friends.public_route']);
        await click(part(host, 'confirm'));
        expect(live.share.mock.calls[0][1]).toEqual({ public_mask: 4 });
    });

    it('keeps settings open and reports a refused route without silently publishing less', async () => {
        const { host, live } = setup();
        settings(host).open = true;
        await click(part(host, 'stats'));
        await click(route(host));
        live.share.mockResolvedValueOnce({ status: 412 });
        await click(part(host, 'confirm'));
        expect(settings(host).open).toBe(true);
        expect(host.textContent).toContain(nb['friends.public_route_failed']);
        expect(live.share).toHaveBeenCalledOnce();
        expect(part(host, 'url')).toBeNull();
    });

    it('does not count the route alone as a valid public walk or a request to revoke one', async () => {
        const { host, live } = setup({ mask: 1, known: true });
        settings(host).open = true;
        await click(route(host));
        await click(part(host, 'path'));
        expect(part(host, 'confirm').disabled).toBe(true);
        await click(part(host, 'confirm'));
        expect(live.share).not.toHaveBeenCalled();
        expect(live.stop).not.toHaveBeenCalled();
    });
});

describe('current link', () => {
    it('recovers the address on confirmation and keeps Copy and a new-tab preview outside the folded settings', async () => {
        const { host, live } = setup({ mask: 5 });
        expect(host.textContent).toContain(nb['friends.public_recover']);
        for (const name of ['url', 'copy', 'open']) expect(part(host, name)).toBeNull();
        expect(live.share).not.toHaveBeenCalled();
        settings(host).open = true;
        await click(part(host, 'confirm'));
        expect(live.share.mock.calls[0][1]).toEqual({ public_mask: 5 });
        expect(settings(host).open).toBe(false);
        expect(part(host, 'url').textContent).toBe(url);
        expect(part(host, 'viewers').textContent).toContain('2');
        expect(part(host, 'copy').closest('details')).toBeNull();
        const preview = part<HTMLAnchorElement>(host, 'open');
        expect(preview.closest('details')).toBeNull();
        expect(preview.href).toBe(url);
        expect(preview.target).toBe('_blank');
        expect(preview.rel).toContain('noopener');
    });

    it('emits a confirmation on success and leaves the address available to select when clipboard access is denied', async () => {
        const writeText = vi.fn(async () => {});
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        const { host, onCopied, onClearCopied } = setup({ mask: 1, known: true });
        await click(part(host, 'copy'));
        expect(writeText).toHaveBeenCalledWith(url);
        expect(onCopied).toHaveBeenCalledOnce();
        expect(host.textContent).not.toContain(nb['friends.public_copied']);
        writeText.mockRejectedValueOnce(new Error('Denied'));
        await click(part(host, 'copy'));
        expect(onCopied).toHaveBeenCalledOnce();
        expect(onClearCopied).toHaveBeenCalledOnce();
        expect(host.querySelector('[role="alert"]')?.textContent).toBe(nb['friends.public_manual']);
        expect(part(host, 'url').textContent).toBe(url);
    });

    it('ignores a clipboard answer arriving after the link was revoked', async () => {
        let finish!: () => void;
        const writeText = () => new Promise<void>((resolve) => (finish = resolve));
        vi.stubGlobal('navigator', { clipboard: { writeText } });
        const { host, onCopied } = setup({ mask: 1, known: true, friends: true });
        await click(part(host, 'copy'));
        settings(host).open = true;
        await click(part(host, 'revoke'));
        finish();
        await nextTick();
        expect(onCopied).not.toHaveBeenCalled();
        expect(host.textContent).not.toContain(url);
    });

    it.each([true, false])('revokes only the link when friends remain (friends present %s)', async (friends) => {
        const { host, live } = setup({ mask: 1, known: true, friends });
        settings(host).open = true;
        await click(route(host));
        await click(part(host, 'revoke'));
        if (friends) {
            expect(live.share.mock.calls[0][1]).toEqual({ public_mask: 0 });
            expect(live.stop).not.toHaveBeenCalled();
            expect(part(host, 'copy')).toBeNull();
            // Creating another link must start with fresh consent, even if a draft was checked before revocation.
            expect(route(host).checked).toBe(false);
        } else {
            expect(live.stop).toHaveBeenCalledOnce();
            expect(live.share).not.toHaveBeenCalled();
        }
    });
});

it('keeps the preview separate from the viewing code and requires a fresh choice after removing the path', async () => {
    const { host } = setup({ mask: 65, known: true });
    expect(part(host, 'url').textContent).toBe(location.origin + '/w/' + 'P'.repeat(24) + '#' + code);
    settings(host).open = true;
    const card = part<HTMLInputElement>(host, 'card');
    expect(card.checked).toBe(true);
    expect(host.textContent).toContain(nb['friends.public_card_note']);
    await click(part(host, 'path'));
    expect(card.disabled).toBe(true);
    expect(card.checked).toBe(false);
    await click(part(host, 'path'));
    expect(card.checked).toBe(false);
    await click(part(host, 'confirm'));
    expect(part(host, 'url').textContent).toBe(url);
});
