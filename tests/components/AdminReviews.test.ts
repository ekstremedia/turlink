// The queue of submitted routes and reports in `/admin/reviews`, in jsdom: what a decision sends and what the dialog does with each
// answer, or with none. The server is a stubbed `fetch`; its own side is `tests/admin_reviews.rs`, and the whole walk in a real
// browser `tests/browser/admin-reviews.spec.ts`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import Reviews from '../../resources/js/pages/admin/Reviews.vue';
import nb from '../../lang/nb.json';
import { inertia } from './inertia-stub';
import { mountPage } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const REPORT = {
    id: 3,
    report: '0b6f6c2e-6a3b-4a43-9a53-6f3b2a1c9d10',
    route_id: '0b6f6c2e-6a3b-4a43-9a53-6f3b2a1c9d11',
    revision: null,
    title: 'danger',
    username: 'ola',
    created_at: '2026-10-25T23:30:00Z',
    status: 'pending',
    reviewed: false,
};
const REPORTED = {
    owner: 7,
    reason: null,
    reviewed_at: null,
    report: { message: 'Et tre ligger over stien', observed_on: '2026-10-25', lon: null, lat: null, expires_on: null },
};
const ROUTE = { ...REPORT, id: 11, report: null, revision: 1, title: 'Eksempelrunden', reviewed: true };

/** The requests sent with `fetch`, oldest first, each waiting for the test to answer it or for the page to give it up. */
let requests: Array<{ url: string; body: any; signal?: AbortSignal | null; answer: (answer: Response) => void }>;

beforeEach(() => {
    vi.useFakeTimers();
    inertia.reset();
    requests = [];
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
    // jsdom draws nothing to scroll.
    HTMLElement.prototype.scrollIntoView = () => {};
    vi.stubGlobal(
        'fetch',
        (url: string, { body, signal }: RequestInit) =>
            new Promise<Response>((answer, reject) => {
                requests.push({ url, body: JSON.parse(body as string), signal, answer });
                signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
            }),
    );
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function queue(row: Record<string, unknown>) {
    return mountPage(Reviews, {
        languages: [{ code: 'nb', name: 'Norsk bokmål', href: '/admin/reviews' }],
        rows: [row],
        total: 1,
        page: 1,
        pages: 1,
        filters: {
            q: '',
            kind: row.report ? 'reports' : 'routes',
            status: 'pending',
            sort: 'created_at',
            dir: 'asc',
        },
        tilesUrl: '/tiles',
    });
}

const button = (dialog: HTMLElement, key: keyof typeof nb) =>
    [...dialog.querySelectorAll('button')].find((one) => one.textContent!.trim() === nb[key])!;
const said = (dialog: HTMLElement) => dialog.querySelector('[role="alert"]')?.textContent?.trim() ?? '';
const cross = (dialog: HTMLElement) => dialog.querySelector<HTMLButtonElement>('.modal-head button')!;

/** The dialog of the queue's one row, opened and with its answer. */
async function opened(row: Record<string, unknown> = REPORT, detail: object = REPORTED) {
    const host = queue(row);
    await pass();
    host.querySelector<HTMLButtonElement>('.review-open')!.click();
    await pass();
    requests[0]!.answer(Response.json(detail));
    await pass();
    return host.querySelector<HTMLDialogElement>('dialog.admin-review')!;
}

/** An answer whose status and headers arrive and whose body never does, unless whoever asked gives up. */
function stalled(signal?: AbortSignal | null) {
    return new Response(
        new ReadableStream({
            start: (stream) =>
                signal?.addEventListener('abort', () => stream.error(new DOMException('Aborted', 'AbortError'))),
        }),
    );
}

describe('a decision on a network that hangs', () => {
    it.each([
        ['nothing comes', () => {}],
        ['the answer stops halfway', () => requests[1]!.answer(stalled(requests[1]!.signal))],
    ])('gives the dialog back when %s', async (_, reach) => {
        const dialog = await opened();
        button(dialog, 'admin.reviews.resolve').click();
        await pass();
        reach();
        await pass(10_000);
        expect(button(dialog, 'admin.reviews.resolve').disabled).toBe(true);
        expect(said(dialog)).toBe('');

        await pass(10_000);
        expect(said(dialog)).toBe(nb['admin.reviews.failed']);
        expect(button(dialog, 'admin.reviews.resolve').disabled).toBe(false);
        cross(dialog).click();
        await pass(1000);
        expect(dialog.hasAttribute('open')).toBe(false);
        expect(requests.map(({ url }) => url)).toEqual(['/admin/reviews/details', '/admin/reviews/reports']);
    });

    it('keeps the reason that was written, and sends it again', async () => {
        const dialog = await opened();
        button(dialog, 'admin.reviews.reject').click();
        await pass();
        const reason = dialog.querySelector<HTMLTextAreaElement>('#review-reason')!;
        reason.value = 'Treet er ryddet bort.';
        reason.dispatchEvent(new Event('input'));
        await pass();
        const decline = () => dialog.querySelector<HTMLButtonElement>('.btn.danger')!.click();
        decline();
        // A second press before the answer is not a second decision.
        decline();
        await pass(20_000);
        expect(dialog.querySelector<HTMLTextAreaElement>('#review-reason')!.value).toBe('Treet er ryddet bort.');

        decline();
        await pass();
        const [, first, second] = requests;
        expect(requests).toHaveLength(3);
        expect(first!.body).toMatchObject({ id: REPORT.report, action: 'reject', reason: 'Treet er ryddet bort.' });
        expect(second!.body).toEqual(first!.body);
        // The first one had reached the server after all.
        second!.answer(Response.json({ message: 'Conflict' }, { status: 409 }));
        await pass();
        expect(said(dialog)).toBe(nb['admin.reviews.stale']);
    });

    it('waits for an answer that is only slow', async () => {
        const dialog = await opened();
        button(dialog, 'admin.reviews.resolve').click();
        await pass(12_000);
        requests[1]!.answer(Response.json({ done: 1 }));
        await pass(1000);

        expect(dialog.hasAttribute('open')).toBe(false);
        // Nothing is left that could still end a request.
        await pass(20_000);
        expect(requests[1]!.signal?.aborted).toBeFalsy();
        expect(inertia.visits.map(({ method }) => method)).toEqual(['reload']);
    });

    it('gives the dialog for several routes back as well', async () => {
        const host = queue(ROUTE);
        await pass();
        host.querySelector<HTMLInputElement>('tbody input[type="checkbox"]')!.click();
        await pass();
        host.querySelector<HTMLButtonElement>('.review-selection .primary')!.click();
        await pass();
        const dialog = host.querySelector('.review-picks')!.closest('dialog')!;
        button(dialog, 'admin.reviews.approve').click();
        await pass(20_000);
        expect(requests.map(({ body }) => body)).toMatchObject([{ ids: [ROUTE.id], action: 'approve_selected' }]);
        expect(said(dialog)).toBe(nb['admin.reviews.failed']);

        cross(dialog).click();
        await pass(1000);
        expect(dialog.hasAttribute('open')).toBe(false);
    });
});

it('says so when what a row holds never comes', async () => {
    const host = queue(REPORT);
    await pass();
    host.querySelector<HTMLButtonElement>('.review-open')!.click();
    await pass(20_000);

    expect(said(host.querySelector('dialog.admin-review')!)).toBe(nb['admin.reviews.failed']);
});
