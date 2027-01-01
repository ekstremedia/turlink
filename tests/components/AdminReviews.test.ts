// The queue of submitted routes, photos and reports in `/admin/turforslag`, in jsdom: what a decision sends and what the dialog does with each
// answer, or with none. The log of `/admin/logg` reads the same submissions. The server is a stubbed `fetch`; its own side is `tests/admin_reviews.rs`, and the whole walk in a real
// browser `tests/browser/admin-reviews.spec.ts`.
import { dismissDialog } from './dialog';
import { h, nextTick, shallowRef, type Component } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import Actions from '../../resources/js/pages/admin/Actions.vue';
import Reviews from '../../resources/js/pages/admin/Reviews.vue';
import nb from '../../lang/nb.json';
import { inertia } from './inertia-stub';
import { easing, mountPage, unmountPages } from './mount';

vi.mock('@inertiajs/vue3', async () => (await import('./inertia-stub')).inertiaModule);

const listen = vi.hoisted(() => vi.fn<typeof import('../../resources/js/record/updates').listen>());
vi.mock('../../resources/js/record/updates', () => ({ listen }));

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
const PHOTO = { ...ROUTE, id: -1, photo: '00000000-0000-4000-8000-000000000001', revision: null, reviewed: false };
const PLACEMENT = {
    lines: [
        [
            [10, 60],
            [10.01, 60],
        ],
    ],
    lon: 10,
    lat: 60,
    revision: '31',
};
const SUBMITTED = {
    owner: 7,
    reason: null,
    reviewed_at: null,
    route: {
        title: ROUTE.title,
        description: 'Laget til testen.',
        segments: [
            [
                [10, 60, null],
                [10.01, 60.01, null],
            ],
        ],
        places: [],
        months: [],
        suitable: [],
        checks: [],
    },
    previous: null,
    published: 9,
    terms: 'v1',
    agreed: ROUTE.created_at,
};

/** The requests sent with `fetch`, oldest first, each waiting for the test to answer it or for the page to give it up. */
let requests: Array<{ url: string; body: any; signal?: AbortSignal | null; answer: (answer: Response) => void }>;

beforeEach(() => {
    vi.useFakeTimers();
    inertia.reset();
    listen.mockReset();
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
    return mountPage(Reviews, queueProps([row]));
}

function queueProps(rows: Record<string, unknown>[]) {
    return {
        languages: [{ code: 'nb', name: 'Norsk bokmål', href: '/admin/turforslag' }],
        rows,
        total: rows.length,
        page: 1,
        pages: 1,
        filters: {
            q: '',
            status: 'pending',
            sort: 'created_at',
            dir: 'asc',
        },
        tilesUrl: '/tiles',
    };
}

const button = (dialog: HTMLElement, key: keyof typeof nb, values?: Record<string, string | number>) =>
    [...dialog.querySelectorAll('button')].find((one) => one.textContent!.trim() === text(key, values))!;
/** Whether a button waits for its answer. It keeps the focus meanwhile, which one that is `disabled` loses. */
function resting(button: HTMLButtonElement) {
    expect(button.disabled).toBe(false);
    return button.getAttribute('aria-disabled') === 'true';
}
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

it('keeps a report reply and expiry together for that report alone until accepted', async () => {
    const host = mountPage(Reviews, queueProps([REPORT, { ...REPORT, report: 'second', id: 4 }]));
    const open = async (index = 0) => {
        host.querySelectorAll<HTMLButtonElement>('.review-open')[index]!.click();
        await pass();
        requests.at(-1)!.answer(Response.json(REPORTED));
        await pass();
        return host.querySelector<HTMLDialogElement>('dialog[open]')!;
    };
    await pass();
    const dialog = await open();
    const reply = () => dialog.querySelector<HTMLTextAreaElement>('#report-reply')!;
    const date = () => dialog.querySelector<HTMLInputElement>('[type="date"]')!;
    reply().value = 'Takk!';
    date().value = '2028-01-01';
    for (const field of [reply(), date()]) field.dispatchEvent(new Event('input'));
    await pass();
    for (const way of ['close', 'escape', 'backdrop'] as const) {
        dismissDialog(dialog, way);
        await pass();
        await open(1);
        expect([reply().value, date().value]).toEqual(['', '']);
        cross(dialog).click();
        await pass();
        await open();
        expect([reply().value, date().value]).toEqual(['Takk!', '2028-01-01']);
    }
    button(dialog, 'admin.reviews.resolve').click();
    await pass();
    requests.at(-1)!.answer(Response.json({ done: 1 }));
    await pass();
    await open();
    expect([reply().value, date().value]).toEqual(['', '']);
});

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
        expect(resting(button(dialog, 'admin.reviews.resolve'))).toBe(true);
        expect(said(dialog)).toBe('');

        await pass(10_000);
        expect(said(dialog)).toBe(nb['admin.reviews.failed']);
        expect(resting(button(dialog, 'admin.reviews.resolve'))).toBe(false);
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

describe('reading what was submitted, which can be a line of some megabytes', () => {
    const reading = {
        'the queue': () => queue(ROUTE),
        'the log': () =>
            mountPage(Actions, {
                languages: [{ code: 'nb', name: 'Norsk bokmål', href: '/admin/logg' }],
                rows: [
                    {
                        id: 5,
                        created_at: ROUTE.created_at,
                        action: 'approve_route',
                        admin_id: 1,
                        admin: 'mari',
                        user_id: 7,
                        account: 'ola',
                        fields: [],
                        route_title: ROUTE.title,
                        revision: 1,
                    },
                ],
                total: 1,
                page: 1,
                pages: 1,
                tilesUrl: '/tiles',
            }),
    };
    const open = async (host: HTMLElement) => {
        await pass();
        host.querySelector<HTMLButtonElement>('.review-open')!.click();
        await pass();
        return host.querySelector<HTMLDialogElement>('dialog.admin-review')!;
    };

    it.each(Object.entries(reading))('waits for it on a slow network: %s', async (_, page) => {
        const dialog = await open(page());
        await pass(45_000);
        expect(said(dialog)).toBe('');
        requests[0]!.answer(Response.json(SUBMITTED));
        await vi.waitFor(() => expect(dialog.textContent).toContain('Laget til testen.'));
        expect(said(dialog)).toBe('');
    });

    it.each(Object.entries(reading))('says so when it never comes: %s', async (_, page) => {
        const dialog = await open(page());
        await pass(65_000);
        expect(dialog.textContent).toContain(nb['admin.reviews.failed']);
        expect(requests).toHaveLength(1);
    });
});

/** A text of the page with its numbers in it. */
const text = (key: keyof typeof nb, values: Record<string, string | number> = {}) =>
    Object.entries(values).reduce((all, [name, value]) => all.replace(`{${name}}`, String(value)), nb[key]);

describe('a report on a line that the route no longer has', () => {
    const pending = [nb['admin.reviews.reject'], nb['admin.reviews.resolve']];
    const versions = text('admin.reviews.line_versions', { seen: 1, shown: 3 });
    const words = (dialog: HTMLElement) => dialog.querySelector('.review-warning')?.textContent ?? '';
    const actions = (dialog: HTMLElement) =>
        [...dialog.querySelectorAll('.review-actions button')].map((one) => one.textContent!.trim());

    it.each([
        ['the two versions of a walker’s route', { seen: 1, shown: 3, gone: false }, versions],
        ['a marked route', { seen: null, shown: null, gone: false }, nb['admin.reviews.line_changed']],
        ['a version that is no longer kept', { seen: null, shown: 3, gone: false }, nb['admin.reviews.line_changed']],
    ])('says which it was made for and what to do: %s', async (_, line, told) => {
        const dialog = await opened(REPORT, { ...REPORTED, line });
        expect(words(dialog)).toContain(told);
        expect(words(dialog)).toContain(nb['admin.reviews.line_waiting']);
        expect(dialog.querySelector('input[type="date"]')).toBeNull();
        expect(actions(dialog)).toEqual(pending);
    });

    it('says that the route is gone', async () => {
        const dialog = await opened(REPORT, { ...REPORTED, line: { seen: 1, shown: null, gone: true } });
        expect(words(dialog).trim()).toBe(nb['admin.reviews.line_gone']);
        expect(actions(dialog)).toEqual(pending);
    });

    it('says that a published one is not shown, and can still be closed', async () => {
        const line = { seen: 1, shown: 3, gone: false };
        const dialog = await opened({ ...REPORT, status: 'accepted' }, { ...REPORTED, line });
        expect(words(dialog)).toContain(versions);
        expect(words(dialog)).toContain(nb['admin.reviews.line_hidden']);
        expect(words(dialog)).not.toContain(nb['admin.reviews.line_waiting']);
        expect(actions(dialog)).toEqual([nb['admin.reviews.close_report']]);
    });

    it('shows a private attachment only behind the review guard and replies without publishing', async () => {
        const dialog = await opened(REPORT, {
            ...REPORTED,
            report: { ...REPORTED.report, private: true, photo_ids: [REPORT.report] },
        });
        expect(actions(dialog)).toEqual(pending);
        expect(dialog.textContent).toContain(nb['admin.reviews.private']);
        const thumb = dialog.querySelector<HTMLImageElement>('.report-photos img')!;
        expect(thumb.getAttribute('src')).toBe('/admin/reviews/report-photos/' + REPORT.report + '/thumbnail');
        thumb.click();
        await pass();
        expect(dialog.querySelector('.report-photos > img')?.getAttribute('src')).toContain('/image');
        const reply = dialog.querySelector<HTMLTextAreaElement>('#report-reply')!;
        reply.value = 'Treet er fjernet';
        reply.dispatchEvent(new Event('input'));
        button(dialog, 'admin.reviews.resolve').click();
        await pass();
        expect(requests[1]!.body).toMatchObject({ action: 'resolve', reason: 'Treet er fjernet' });
    });

    it('says nothing of a report on the line that is shown, and publishes it', async () => {
        const dialog = await opened();
        expect(words(dialog)).toBe('');
        button(dialog, 'admin.reviews.approve').click();
        await pass();
        expect(requests[1]!.body).toMatchObject({ id: REPORT.report, action: 'approve' });
    });
});

describe('a new version that takes published reports off its route', () => {
    const lost = text('admin.reviews.reports_lost', { count: 2 });
    /** The approval of the queue's one row, picked in the list. */
    async function picked(row: Record<string, unknown>) {
        const host = queue(row);
        await pass();
        host.querySelector<HTMLInputElement>('tbody input[type="checkbox"]')!.click();
        await pass();
        host.querySelector<HTMLButtonElement>('.review-selection .primary')!.click();
        await pass();
        return host.querySelector('.review-picks')!;
    }

    it('says so before it is approved from the list', async () => {
        expect((await picked({ ...ROUTE, reports_lost: 2 })).textContent).toContain(lost);
        document.body.replaceChildren();
        expect((await picked(ROUTE)).querySelector('.review-warning')).toBeNull();
    });

    it('says so where the version is read', async () => {
        const dialog = await opened({ ...ROUTE, reports_lost: 2 }, SUBMITTED);
        expect(dialog.querySelector('.review-warning')?.textContent).toBe(lost);
    });
});

it('identifies the upload with a thumbnail and links the sender to their own public byline', async () => {
    const host = queue({
        ...PHOTO,
        profile: '/ruter/' + REPORT.route_id + '/forfatter',
    });
    await pass();
    expect(host.querySelector('.review-open img')?.getAttribute('alt')).toBe(nb['admin.reviews.photo']);
    expect(host.querySelector('tbody')!.textContent).not.toContain(nb['admin.reviews.photo']);
    expect(host.querySelector('tbody a')?.getAttribute('href')).toBe('/ruter/' + REPORT.route_id + '/forfatter');
});

vi.mock('../../resources/js/route-photos/RoutePhotos.vue', async () => {
    const { h } = await import('vue');
    return {
        PlacementMap: {
            emits: ['pick'],
            setup(_: unknown, { emit }: { emit: (name: string, point: object) => void }) {
                return () => h('button', { class: 'miss', onClick: () => emit('pick', { lon: 11, lat: 61 }) });
            },
        },
        measurePlacement: async () => ({
            lengthM: 500,
            nearest: ({ lon }: { lon: number }) => (lon === 10 ? { alongM: 10 } : null),
            at: (alongM: number) => ({ alongM }),
        }),
    };
});

it('rechecks a moved photo when the same decision opens again during the fade', async () => {
    const dialog = await opened(PHOTO, PLACEMENT);
    await vi.dynamicImportSettled();
    await pass();
    const slider = dialog.querySelector<HTMLInputElement>('input[type=range]')!;
    slider.value = '130';
    slider.dispatchEvent(new Event('input'));
    await pass();
    const motion = easing();
    try {
        cross(dialog).click();
        await pass();
        document.querySelector<HTMLButtonElement>('.review-open')!.click();
        await pass();
        expect(requests).toHaveLength(2);
        expect(button(dialog, 'admin.reviews.approve').disabled).toBe(true);
        requests[1]!.answer(Response.json(PLACEMENT));
        await vi.dynamicImportSettled();
        await pass();
        expect(button(dialog, 'admin.reviews.save_pin').disabled).toBe(false);
        expect(dialog.querySelector<HTMLInputElement>('input[type=range]')!.value).toBe('130');
    } finally {
        await motion.end();
        motion.stop();
    }
});

it('resumes the corrected photo position only while the inspected revision is current', async () => {
    const dialog = await opened(PHOTO, PLACEMENT);
    await vi.dynamicImportSettled();
    await pass();
    const slider = () => dialog.querySelector<HTMLInputElement>('input[type=range]')!;
    slider().value = '140';
    slider().dispatchEvent(new Event('input'));
    await pass();
    // Dismiss again while the pin is still loading. The pending move belongs to this photo.
    cross(dialog).click();
    await pass();
    document.querySelector<HTMLButtonElement>('.review-open')!.click();
    await pass();
    const pending = requests.at(-1)!;
    for (const [revision, expected] of [
        ['31', '140'],
        ['32', '10'],
        ['31', '10'],
    ]) {
        cross(dialog).click();
        await pass();
        document.querySelector<HTMLButtonElement>('.review-open')!.click();
        await pass();
        requests.at(-1)!.answer(Response.json({ ...PLACEMENT, revision }));
        await vi.dynamicImportSettled();
        await pass();
        expect(slider().value).toBe(expected);
        if (revision === '32') {
            pending.answer(Response.json(PLACEMENT));
            await vi.dynamicImportSettled();
            await pass();
            expect(button(dialog, 'admin.reviews.approve')).toBeTruthy();
        }
    }
});

it('restores a rejection by photo and drops the reason on Cancel', async () => {
    const dialog = await opened(PHOTO, PLACEMENT);
    button(dialog, 'admin.reviews.reject').click();
    await pass();
    const reason = () => dialog.querySelector<HTMLTextAreaElement>('#photo-reason')!;
    reason().value = 'Uskarpt';
    reason().dispatchEvent(new Event('input'));
    await pass();
    dismissDialog(dialog, 'escape');
    await pass();
    document.querySelector<HTMLButtonElement>('.review-open')!.click();
    await pass();
    expect(reason().value).toBe('Uskarpt');
    button(dialog, 'admin.reviews.cancel').click();
    await pass();
    button(dialog, 'admin.reviews.reject').click();
    await pass();
    expect(reason().value).toBe('');
});

it('keeps the corrected pin on a missed click and sends the inspected revision', async () => {
    const dialog = await opened(PHOTO, PLACEMENT);
    await vi.dynamicImportSettled();
    await pass();
    const slider = dialog.querySelector<HTMLInputElement>('input[type=range]')!;
    slider.value = '120';
    slider.dispatchEvent(new Event('input'));
    await pass();
    dialog.querySelector<HTMLButtonElement>('.miss')!.click();
    await pass();
    expect(slider.value).toBe('120');
    button(dialog, 'admin.reviews.save_pin').click();
    await pass();
    expect(requests.at(-1)?.body).toMatchObject({ action: 'approve', along_m: 120, revision: '31' });
});

describe('moderating a pending photo', () => {
    it.each([
        [404, 'admin.reviews.stale'],
        [409, 'admin.reviews.stale'],
        [422, 'admin.reviews.invalid'],
        [500, 'admin.reviews.failed'],
    ] as const)('keeps the reason and the same photo after a %i refusal', async (status, message) => {
        const dialog = await opened(PHOTO, {});
        expect(dialog.querySelector('.review-photo-pair [role=status]')?.textContent).toBe(
            nb['admin.reviews.position_failed'],
        );
        const reject = button(dialog, 'admin.reviews.reject');
        reject.click();
        await pass();
        const reason = dialog.querySelector<HTMLTextAreaElement>('#photo-reason')!;
        const submit = dialog.querySelector<HTMLButtonElement>('.review-decision .danger')!;
        expect(document.activeElement).toBe(reason);
        expect(submit.disabled).toBe(true);
        reason.value = '  Velg et klarere bilde.  ';
        reason.dispatchEvent(new Event('input'));
        await pass();
        submit.click();
        await pass();
        expect(requests[1]).toMatchObject({
            url: '/admin/reviews/photos',
            body: { id: PHOTO.photo, action: 'reject', reason: reason.value.trim() },
        });
        expect(resting(submit)).toBe(true);
        requests[1]!.answer(Response.json({}, { status }));
        await pass();
        expect(said(dialog)).toBe(nb[message]);
        expect(dialog.open).toBe(true);
        expect(dialog.querySelector<HTMLTextAreaElement>('#photo-reason')!.value).toBe('  Velg et klarere bilde.  ');
        expect(resting(submit)).toBe(false);
        expect(inertia.visits).toHaveLength(0);
        button(dialog, 'admin.reviews.cancel').click();
        await pass();
        expect(said(dialog)).toBe('');
        expect(document.activeElement).toBe(reject);
    });

    it('shows what the photos sent in with a route are said to show, for they are published with it', async () => {
        const dialog = await opened(ROUTE, { ...SUBMITTED, photo_texts: ['En bro', 'En foss'] });
        for (const words of ['En bro', 'En foss']) expect(dialog.textContent).toContain(words);
    });

    it('keeps a place fixed and refreshes the queue and pending count only after approval succeeds', async () => {
        const description = 'En kilde under en stein';
        const dialog = await opened(
            { ...PHOTO, place_kind: 'water', description },
            { ...PLACEMENT, place: 'Testkilden' },
        );
        await vi.dynamicImportSettled();
        await pass();
        expect(dialog.textContent).toContain(description);
        expect(dialog.querySelector('.review-marker')?.textContent).toContain('Testkilden');
        expect(dialog.querySelector('input[type=range]')).toBeNull();
        button(dialog, 'admin.reviews.approve').click();
        await pass();
        expect(requests[1]!.body).toEqual({ id: PHOTO.photo, action: 'approve', reason: null, description });
        expect(inertia.visits).toHaveLength(0);
        requests[1]!.answer(Response.json({ status: 'accepted' }));
        await pass();
        expect(dialog.open).toBe(false);
        expect(inertia.visits).toMatchObject([
            { method: 'reload', data: { only: expect.arrayContaining(['rows', 'pending_reviews']) } },
        ]);
    });
});

it('goes on to the choice of what to see when the submission it was opened from is decided and gone', async () => {
    const rows = shallowRef<Record<string, unknown>[]>([REPORT]);
    const host = mountPage({ render: () => h(Reviews as Component, queueProps(rows.value)) });
    await pass();
    const opener = host.querySelector<HTMLButtonElement>('.review-open')!;
    opener.focus();
    opener.click();
    await pass();
    requests[0]!.answer(Response.json(REPORTED));
    await pass();
    button(host, 'admin.reviews.resolve').click();
    await pass();
    requests[1]!.answer(Response.json({ done: 1 }));
    await pass();
    rows.value = [];
    await pass();
    inertia.visits[0]!.accept();
    await pass();
    expect(document.activeElement).toBe(host.querySelector('select'));
});

it('names each box so that the versions and photos of one route are told apart', async () => {
    const host = mountPage(
        Reviews,
        queueProps([
            ROUTE,
            { ...ROUTE, id: 12, revision: 2 },
            { ...PHOTO, username: 'kari' },
            { ...PHOTO, id: -2, username: 'kari', place_kind: 'parking' },
            { ...PHOTO, id: -3, username: 'kari', place_kind: 'water' },
            { ...PHOTO, id: -4, username: 'kari', description: 'Bom ved parkeringen' },
        ]),
    );
    await pass();
    const names = [...host.querySelectorAll('tbody input[type=checkbox]')].map((box) =>
        box.getAttribute('aria-label')!,
    );
    expect(new Set(names).size).toBe(6);
    for (const name of names) expect(name).toContain(text('admin.reviews.select', { title: ROUTE.title }));
    expect(names[2]).toContain('@kari');
    expect(names[3]).toContain(text('trip.story.parking'));
    expect(names[5]).toContain('Bom ved parkeringen');
});

describe('refreshing the pending photo queue', () => {
    const incoming = { ...PHOTO, photo: '00000000-0000-4000-8000-000000000002' };
    const moved = { ...PHOTO, id: -2 };

    async function pending() {
        const rows = shallowRef<Array<typeof PHOTO & { description?: string }>>([PHOTO]);
        const stop = vi.fn();
        listen.mockReturnValue(stop);
        const host = mountPage({
            render: () => h(Reviews as Component, { ...queueProps(rows.value), reviewViewer: 7 }),
        });
        await vi.dynamicImportSettled();
        const refresh = listen.mock.calls[0]![2];
        return { host, rows, refresh, stop };
    }

    it('requires the individual review for routes with photo descriptions', async () => {
        const host = queue({ ...ROUTE, has_photo_texts: true });
        await pass();
        expect(host.querySelector('tbody input[type=checkbox]')).toBeNull();
        expect(host.querySelector('.review-open')).not.toBeNull();
        expect(host.querySelector('.review-status')?.textContent).toContain(nb['admin.reviews.checked']);
    });

    it('retires a bulk approval when the selected photo gets a different description', async () => {
        const { host, rows } = await pending();
        host.querySelector<HTMLInputElement>('tbody input[type=checkbox]')!.click();
        await pass();
        host.querySelector<HTMLButtonElement>('.review-selection .primary')!.click();
        await pass();
        const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!;
        dialog.querySelector<HTMLButtonElement>('.review-actions .primary')!.focus();
        rows.value = [{ ...PHOTO, description: 'En bro' }];
        await pass();
        expect(dialog.open).toBe(false);
        expect(host.querySelector('.review-result')?.textContent?.trim()).toBe(nb['admin.reviews.stale']);
        expect(host.querySelector<HTMLInputElement>('tbody input')!.checked).toBe(false);
        expect(requests).toEqual([]);
    });

    it('keeps a bulk reason for exactly the same photos until Cancel', async () => {
        const host = mountPage(Reviews, queueProps([PHOTO, { ...incoming, id: -2 }]));
        const boxes = host.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]');
        const open = async (index: number) => {
            boxes[index]!.click();
            await pass();
            button(host, 'admin.reviews.decline_selected', { count: 1 }).click();
            await pass();
            return host.querySelector<HTMLTextAreaElement>('dialog[open] #photo-reason')!;
        };
        const reason = await open(0);
        const dialog = reason.closest('dialog')!;
        reason.value = 'Uskarpt bilde';
        reason.dispatchEvent(new Event('input'));
        await pass();
        for (const [from, to] of [
            [0, 1],
            [1, 0],
        ] as const) {
            dismissDialog(dialog, 'backdrop');
            await pass();
            boxes[from]!.click();
            await pass();
            expect((await open(to)).value).toBe(to ? '' : 'Uskarpt bilde');
        }
        button(dialog, 'admin.reviews.cancel').click();
        await pass();
        boxes[0]!.click();
        await pass();
        expect((await open(0)).value).toBe('');
    });

    it('keeps the row that is opened before the browser has told that the list’s dialog is closed', async () => {
        const host = mountPage(Reviews, queueProps([PHOTO]));
        host.querySelector<HTMLInputElement>('tbody input[type=checkbox]')!.click();
        await pass();
        button(host, 'admin.reviews.decline_selected', { count: 1 }).click();
        await pass();
        const reason = host.querySelector<HTMLTextAreaElement>('dialog[open] #photo-reason')!;
        const dialog = reason.closest('dialog')!;
        reason.value = 'Uskarpt bilde';
        reason.dispatchEvent(new Event('input'));
        await pass();
        // Escape: the browser closes the dialog at once, and its event comes after the next key.
        dialog.removeAttribute('open');
        host.querySelector<HTMLButtonElement>('.review-open')!.click();
        await nextTick();
        dialog.dispatchEvent(new Event('close'));
        await pass();
        const opened = host.querySelector<HTMLDialogElement>('dialog[open]')!;
        expect(opened?.classList.contains('admin-review')).toBe(true);
        expect(opened).not.toBe(dialog);
        // What was typed for the list is still there, and not in the row's own dialog.
        dismissDialog(opened, 'close');
        await pass();
        button(host, 'admin.reviews.decline_selected', { count: 1 }).click();
        await pass();
        expect(host.querySelector<HTMLTextAreaElement>('dialog[open] #photo-reason')!.value).toBe('Uskarpt bilde');
    });

    it('follows the selected UUID to its new row and sends only that photo for rejection', async () => {
        const { host, rows, refresh, stop } = await pending();
        const boxes = () => [...host.querySelectorAll<HTMLInputElement>('tbody input[type=checkbox]')];
        boxes()[0]!.click();
        await pass();
        const reading = refresh(() => true);
        expect(inertia.visits).toMatchObject([
            {
                method: 'reload',
                options: {
                    showProgress: false,
                    only: expect.arrayContaining(['rows', 'pending_reviews']),
                },
            },
        ]);
        rows.value = [incoming, moved];
        inertia.visits[0]!.accept();
        await reading;
        await pass();
        expect(boxes().map((box) => box.checked)).toEqual([false, true]);
        button(host, 'admin.reviews.decline_selected', { count: 1 }).click();
        await pass();
        const dialog = host.querySelector('.review-picks')!.closest('dialog')!;
        const reason = dialog.querySelector<HTMLTextAreaElement>('#photo-reason')!;
        reason.value = 'Uskarpt bilde';
        reason.dispatchEvent(new Event('input'));
        await pass();
        button(dialog, 'admin.reviews.reject').click();
        await pass();
        expect(requests[0]).toMatchObject({
            url: '/admin/reviews/routes',
            body: {
                action: 'reject_selected',
                ids: [],
                photos: [PHOTO.photo],
                descriptions: [''],
                reason: reason.value,
            },
        });
        const duringDecision = refresh(() => true);
        expect(inertia.visits).toHaveLength(1);
        await duringDecision;
        requests[0]!.answer(Response.json({ done: 1 }));
        await pass();
        expect(boxes().map((box) => box.checked)).toEqual([false, false]);
        expect(document.activeElement).toBe(host.querySelector('select'));
        unmountPages();
        expect(stop).toHaveBeenCalledOnce();
    });

    it.each(['single', 'bulk'])(
        'closes a stale %s decision when a different photo takes the same row',
        async (mode) => {
            const { host, rows } = await pending();
            if (mode === 'single') {
                host.querySelector<HTMLButtonElement>('.review-open')!.click();
                await pass();
                requests[0]!.answer(Response.json({}));
            } else {
                host.querySelector<HTMLInputElement>('tbody input[type=checkbox]')!.click();
                await pass();
                host.querySelector<HTMLButtonElement>('.review-selection .primary')!.click();
            }
            await pass();
            const dialog = host.querySelector<HTMLDialogElement>('dialog[open]')!;
            rows.value = [incoming, moved];
            await pass();
            expect(dialog.open).toBe(true);
            expect(dialog.querySelector('img')?.getAttribute('src')).toContain(PHOTO.photo);
            rows.value = [incoming];
            await pass();
            expect(dialog.open).toBe(false);
            expect(host.querySelector('.review-result')?.textContent?.trim()).toBe(nb['admin.reviews.stale']);
            expect(host.querySelector('.review-selection')).toBeNull();
            expect(requests.map(({ url }) => url)).toEqual(mode === 'single' ? ['/admin/reviews/details'] : []);
        },
    );
});
