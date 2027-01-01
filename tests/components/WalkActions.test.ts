// Only a refused save may put walk text on the device. Ordinary dismissal belongs to this page.
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { h, provide, ref, shallowRef } from 'vue';
import WalkActions from '../../resources/js/components/trip-editor/WalkActions.vue';
import { walkOwner } from '../../resources/js/components/trip-editor/owner';
import { storyKey, type WalkPlace } from '../../resources/js/trips/story';
import nb from '../../lang/nb.json';
import { easing, mountPage, nextTick } from './mount';
import { dismissDialog } from './dialog';

const store = { meta: vi.fn(), putMeta: vi.fn(), deleteMeta: vi.fn() };
vi.mock('../../resources/js/record/store', () => ({ idbStore: () => store, ownerKey: (key: string) => key }));

beforeEach(() => {
    vi.clearAllMocks();
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});

function setup() {
    const trip = shallowRef({ name: 'Lake', description: 'Shore' });
    const review = vi.fn().mockResolvedValue({ status: 200 });
    const draft = ref(false);
    const manage = shallowRef<(place: WalkPlace) => void>();
    const host = mountPage({
        setup() {
            provide(walkOwner, {
                id: 1,
                uuid: 'walk',
                hideEndsM: 200,
                api: { review },
                current: () => true,
                done: vi.fn(),
                editWalk: vi.fn(),
                shown: vi.fn(),
                draft,
            });
            provide(storyKey, {
                trip,
                map: shallowRef(null),
                cursor: { distance: ref(0) },
                manage,
                loadPanel: vi.fn(),
            } as never);
            return () => h(WalkActions as never, { track: { pointCount: 0 } });
        },
    });
    const field = (selector: string) => host.querySelector<HTMLInputElement>(selector)!;
    const press = async (selector: string) => {
        field(selector).click();
        await nextTick();
    };
    const open = () => press('[data-testid="write-walk"]');
    const close = async (way: 'close' | 'escape' | 'backdrop' = 'close') => {
        dismissDialog(host.querySelector<HTMLDialogElement>('dialog[open]')!, way);
        await nextTick();
        expect(host.querySelector('dialog[open]')).toBeNull();
    };
    const save = () => press('[data-testid="save-walk"]');
    const type = (value: string) => {
        const input = field('[data-testid="walk-name"]');
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const name = () => field('[data-testid="walk-name"]').value;
    return { trip, review, draft, field, press, open, close, save, type, name, manage };
}

it('retains only in memory until save, then starts again with the saved walk', async () => {
    const { trip, review, field, open, close, save, type, name } = setup();
    await open();
    type('Unsent');
    for (const way of ['close', 'escape', 'backdrop'] as const) {
        await close(way);
        trip.value = { ...trip.value, description: 'New shore' };
        await open();
        expect(name()).toBe('Unsent');
    }
    expect(field('dialog[open] textarea').value).toBe('New shore');
    expect(store.putMeta).not.toHaveBeenCalled();
    await save();
    expect(review).toHaveBeenCalledExactlyOnceWith('PATCH', 'walk', '', { name: 'Unsent' });
    trip.value = { ...trip.value, name: 'Latest' };
    await open();
    expect(name()).toBe('Latest');
});

it('answers a walk without a name at the field, and keeps the focus through a save that fails', async () => {
    const { review, open, field, type, save } = setup();
    await open();
    const done = field('[data-testid="save-walk"]');
    const name = field('[data-testid="walk-name"]');
    type('  ');
    await nextTick();
    done.focus();
    await save();
    await nextTick();
    expect(review).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(name);
    const error = () => document.getElementById(name.getAttribute('aria-describedby') ?? '');
    expect([name.getAttribute('aria-invalid'), error()?.textContent?.trim()]).toEqual(['true', 'Skriv et navn.']);
    // It is read with the field. Only where the focus was there already is it said by itself.
    expect(error()?.getAttribute('role')).toBeNull();
    type('Shore');
    await nextTick();
    expect(name.getAttribute('aria-invalid')).toBeNull();
    review.mockResolvedValueOnce({ status: 503 });
    done.focus();
    await save();
    expect(done.disabled).toBe(true);
    await vi.waitFor(() => expect(done.disabled).toBe(false));
    expect(document.activeElement).toBe(done);
});

it('preserves the device draft on failure and discards it with newer edits on Cancel', async () => {
    const { review, draft, press, open, close, save, type, name } = setup();
    await open();
    review.mockResolvedValueOnce({ status: 503 });
    type('First edit');
    await save();
    await vi.waitFor(() => expect(store.putMeta).toHaveBeenCalledOnce());
    type('Second edit');
    await close();
    await open();
    expect(name()).toBe('Second edit');
    expect(draft.value).toBe(true);
    type('Lake');
    await close();
    await open();
    expect(name()).toBe('Lake');
    await press('dialog[open] .walk-buttons .outline');
    await vi.waitFor(() => expect(store.deleteMeta).toHaveBeenCalledOnce());
    expect(draft.value).toBe(false);
    await open();
    expect(name()).toBe('Lake');
});

it('restores only changed place fields and drops a sharing exception after a move', async () => {
    const { manage, close, field, press } = setup();
    const place = { uuid: 'a', lat: 1, lon: 1, kind: 'bench', name: 'Seat', note: 'Old', edge_m: 100, along_m: 100 };
    manage.value!(place);
    await nextTick();
    const note = field('dialog[open] textarea');
    note.value = 'Unsent';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    const exception = 'dialog[open] .walk-check:last-of-type input';
    await press(exception);
    expect(field(exception).checked).toBe(true);
    await close();
    manage.value!({ ...place, lat: 2, name: 'New name', note: 'Another note' });
    await nextTick();
    expect(field('dialog[open] input').value).toBe('New name');
    expect(field('dialog[open] textarea').value).toBe('Unsent');
    expect(field('dialog[open] [role=alert]').textContent).toBe(nb['trip.page.draft_changed']);
    expect(field(exception).checked).toBe(false);
});

it('keeps the device draft controls in place until the successful retry has faded', async () => {
    store.meta.mockResolvedValueOnce({ name: 'Retry', description: 'Shore' });
    const { open, save, field, draft, name } = setup();
    await vi.waitFor(() => expect(draft.value).toBe(true));
    await open();
    expect(name()).toBe('Retry');
    const motion = easing();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    try {
        await save();
        await vi.waitFor(() => expect(field('dialog[open]')).toBeNull());
        const form = field('[data-testid="walk-text"]');
        expect(form.textContent).toContain(nb['trip.page.discard']);
        expect(form.textContent).toContain(nb['trip.page.draft_note']);
        await motion.end();
        expect(form.textContent).not.toContain(nb['trip.page.discard']);
        expect(form.textContent).not.toContain(nb['trip.page.draft_note']);
    } finally {
        motion.stop();
        vi.unstubAllGlobals();
    }
});
