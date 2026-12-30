// A protected link can unlock this tab alone. Neither its address nor storage can carry the extra credential.
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import nb from '../../lang/nb.json';
import PublicWalk from '../../resources/js/pages/PublicWalk.vue';
import { mountPage, nextTick, unmountPages } from './mount';

const send = vi.fn<typeof fetch>();
const code = 'q'.repeat(22);
const token = 'Z'.repeat(64);
const password = 'example phrase';
const refused = (status: number) => new Response(null, { status });
const snapshot = () =>
    Response.json({
        version: 12,
        reset: true,
        server_ms: 42,
        valid_until_ms: 15_042,
        name: 'Test walker',
        chunks: [],
    });

beforeEach(() => {
    vi.stubGlobal('fetch', send.mockReset());
    history.replaceState(null, '', '/w#' + code);
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    history.replaceState(null, '', '/');
});

async function locked() {
    send.mockResolvedValueOnce(refused(401));
    const host = mountPage(PublicWalk, { languages: [], tilesUrl: '/tiles', satelliteEnabled: false });
    await vi.waitFor(() => expect(host.querySelector('input[type=password]')).toBeTruthy());
    const field = host.querySelector<HTMLInputElement>('input[type=password]')!;
    const submit = () => {
        field.value = password;
        field.form!.requestSubmit();
        expect(field.value).toBe('');
    };
    return { host, field, submit };
}

it('uses the password once, polls with the access token and discards the walk immediately on a new challenge', async () => {
    vi.useFakeTimers();
    const { host, submit } = await locked();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce(Response.json({ access_token: token }))
        .mockResolvedValueOnce(snapshot())
        .mockResolvedValueOnce(refused(401));
    submit();
    await vi.advanceTimersByTimeAsync(1);
    expect(host.textContent).toContain('Test walker');
    expect(host.querySelector('input')).toBeNull();
    const [, unlock, first] = send.mock.calls;
    expect(unlock![0]).toBe('/api/public-walk/unlock');
    expect(unlock![1]).toMatchObject({ method: 'POST', body: JSON.stringify({ password }) });
    expect(first![0]).toBe('/api/public-walk');
    expect(first![1]?.body).toBeUndefined();
    expect(new Headers(first![1]?.headers).get('X-Live-Access')).toBe(token);
    expect(location.hash).toBe('#' + code);
    expect(JSON.stringify([localStorage, sessionStorage, history.state])).toBe('[{},{},null]');
    await vi.advanceTimersByTimeAsync(5000);
    expect(send.mock.calls[3]![0]).toBe('/api/public-walk?since=12');
    expect(host.textContent).not.toContain('Test walker');
    expect(host.querySelector('input[type=password]')).toBeTruthy();
    for (const [, init] of send.mock.calls) {
        expect(init).toMatchObject({ credentials: 'omit', cache: 'no-store', redirect: 'error' });
        expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer ' + code);
    }
});

it('allows an explicit retry after a wrong password or a refusal and retires a closed link', async () => {
    const { host, submit } = await locked();
    for (const [status, key] of [
        [401, 'walk.password_wrong'],
        [422, 'walk.password_wrong'],
        [429, 'account.error.throttled'],
        [503, 'walk.unlock_failed'],
    ] as const) {
        send.mockResolvedValueOnce(refused(status));
        submit();
        await vi.waitFor(() => expect(host.textContent).toContain(nb[key]));
    }
    send.mockResolvedValueOnce(refused(404));
    submit();
    await vi.waitFor(() => expect(host.textContent).toContain(nb['share.page.unavailable']));
    expect(host.querySelector('input')).toBeNull();
});

it('never polls with a malformed credential or an answer that arrived after leaving', async () => {
    const { host, field, submit } = await locked();
    send.mockResolvedValueOnce(Response.json({ access_token: 'unexpected' }));
    submit();
    await vi.waitFor(() => expect(host.textContent).toContain(nb['walk.unlock_failed']));
    const reply = Promise.withResolvers<Response>();
    send.mockReturnValueOnce(reply.promise);
    submit();
    field.form!.requestSubmit();
    unmountPages();
    expect(send.mock.calls[2]![1]?.signal?.aborted).toBe(true);
    reply.resolve(Response.json({ access_token: token }));
    await nextTick();
    expect(send).toHaveBeenCalledTimes(3);
});

it('says when contact with the phone was lost, keeps the walk and goes on without a reload', async () => {
    vi.useFakeTimers();
    const reading = (extra: object) =>
        Response.json({
            version: 12,
            reset: true,
            server_ms: 42,
            valid_until_ms: 15_042,
            name: 'Test walker',
            chunks: [],
            ...extra,
        });
    send.mockResolvedValueOnce(reading({}))
        .mockResolvedValueOnce(reading({ silent_since_ms: Date.UTC(2026, 11, 30, 12, 0) }))
        .mockResolvedValueOnce(reading({}));
    const host = mountPage(PublicWalk, { languages: [], tilesUrl: '/tiles', satelliteEnabled: false });
    const told = nb['walk.silent'].split('{time}')[0]!;
    await vi.advanceTimersByTimeAsync(1);
    expect(host.textContent).not.toContain(told);
    await vi.advanceTimersByTimeAsync(5000);
    expect(host.textContent).toContain(told);
    expect(host.textContent).toContain('Test walker');
    expect(host.querySelector('.walk-state')?.classList.contains('active')).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(host.textContent).not.toContain(told);
    expect(host.textContent).toContain('Test walker');
});
