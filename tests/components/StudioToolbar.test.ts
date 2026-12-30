// The toolbar's Overview/Edit switch: a segmented control of two buttons that is only there for a trip that can be edited,
// says which view is chosen, switches by the page's own editing state, and is named in each language. The rest of the
// toolbar (the file menu, "Export", the theme) is covered with the page in Gpx.test.ts.
import { describe, expect, it, vi } from 'vite-plus/test';
import PublishRoute from '../../resources/js/components/PublishRoute.vue';
import StudioToolbar from '../../resources/js/components/StudioToolbar.vue';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { fixtureText, openForEditing } from '../unit/support';
import { mountVapor, nextTick } from './mount';

const part = (host: HTMLElement, selector: string) => host.querySelector<HTMLButtonElement>(selector);
const overview = (host: HTMLElement) => part(host, '[data-mode="overview"]')!;
const edit = (host: HTMLElement) => part(host, '[data-edit="toggle"]')!;

async function open(
    { trip = true, exportable = true, editable = true } = {},
    messages: Record<string, string> = nb,
    locale = 'nb',
) {
    const stack = await openForEditing(fixtureText('loop'), messages);
    const host = mountVapor(
        StudioToolbar,
        { languages: [], trip, exportable, editable, saveable: false, dirty: false, editing: stack.editing },
        { messages, locale },
    );
    return { ...stack, host };
}

it('offers publishing in the toolbar once a draft can be saved, separate from the file menu', async () => {
    const onLibrary = vi.fn();
    const host = mountVapor(StudioToolbar, {
        languages: [],
        trip: true,
        exportable: true,
        editable: true,
        saveable: true,
        dirty: false,
        onLibrary,
    });
    const button = part(host, 'header [data-tool="submit"]')!;
    expect(button.getAttribute('aria-label')).toBe(nb['gpx.picture.submit']);
    button.click();
    expect(onLibrary).toHaveBeenCalledWith('submit');
    const empty = (await open()).host;
    expect(part(empty, '[data-tool="submit"]')!.disabled).toBe(true);
});

it('names the private save on both sizes of the publish button for a walk with corrections', () => {
    const host = mountVapor(PublishRoute, { save: true });
    expect(part(host, 'button')!.getAttribute('aria-label')).toBe(nb['gpx.picture.save_submit']);
    expect(part(host, '.publish-short')!.textContent).toBe(nb['gpx.picture.save_publish_short']);
    expect(part(host, '.publish-long')!.textContent).toBe(nb['gpx.picture.save_submit']);
});

it('keeps the proposal separate from private saves on phones and desktops', async () => {
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
    };
    const onLibrary = vi.fn();
    const host = mountVapor(StudioToolbar, {
        languages: [],
        trip: true,
        exportable: true,
        editable: true,
        saveable: true,
        account: true,
        amending: true,
        dirty: true,
        onLibrary,
    });
    const submit = part(host, '[data-tool="submit"]')!;
    expect(submit.getAttribute('aria-label')).toBe(nb['gpx.picture.amend']);
    expect(submit.querySelector('.publish-short')!.textContent).toBe(nb['gpx.picture.amend_short']);
    expect(submit.querySelector('.publish-long')!.textContent).toBe(nb['gpx.picture.amend']);
    submit.click();
    expect(onLibrary).toHaveBeenCalledWith('submit');
    expect(part(host, '[data-tool="save"]')).toBeNull();
    part(host, '[data-tool="files-more"]')!.click();
    await nextTick();
    expect(part(host, '[data-menu="library"]')).not.toBeNull();
    for (const action of ['copy', 'cloud-save', 'save', 'save-as'])
        expect(part(host, `[data-menu="${action}"]`)).toBeNull();
});

describe('the Overview/Edit switch', () => {
    it('is a group of two buttons that says which view is chosen: the overview first', async () => {
        const { host } = await open();

        const group = host.querySelector('.mode')!;
        expect(group.getAttribute('role')).toBe('group');
        expect(group.getAttribute('aria-label')).toBe('Oversikt eller redigering');
        expect(overview(host).getAttribute('aria-pressed')).toBe('true');
        expect(edit(host).getAttribute('aria-pressed')).toBe('false');
        // Words and an icon: the words are what names the button (no aria-label to disagree with them).
        expect(overview(host).textContent!.trim()).toBe('Oversikt');
        expect(edit(host).textContent!.trim()).toBe('Rediger');
        expect(overview(host).hasAttribute('aria-label')).toBe(false);
    });

    it('turns editing on with "Edit" and off with "Overview", and pressing the chosen one again changes nothing', async () => {
        const { host, editing } = await open();

        edit(host).click();
        await nextTick();
        expect(editing.on.value).toBe(true);
        expect(edit(host).getAttribute('aria-pressed')).toBe('true');
        expect(overview(host).getAttribute('aria-pressed')).toBe('false');

        // A choice of view, not a toggle: "Edit" pressed again leaves editing on (and says nothing more).
        edit(host).click();
        await nextTick();
        expect(editing.on.value).toBe(true);

        overview(host).click();
        await nextTick();
        expect(editing.on.value).toBe(false);
        expect(overview(host).getAttribute('aria-pressed')).toBe('true');
    });

    it('follows editing turned on or off elsewhere: the keys, "Done", another file', async () => {
        const { host, editing } = await open();

        editing.setOn(true);
        await nextTick();
        expect(edit(host).getAttribute('aria-pressed')).toBe('true');

        editing.toggle();
        await nextTick();
        expect(edit(host).getAttribute('aria-pressed')).toBe('false');
    });

    it('is not there before a trip is open, nor for a trip with nothing to edit', async () => {
        for (const options of [{ trip: false }, { editable: false }]) {
            const { host } = await open(options);
            expect(host.querySelector('.mode'), JSON.stringify(options)).toBeNull();
            expect(host.querySelector('[data-edit="toggle"]')).toBeNull();
        }
    });

    it('waits, disabled, while there is nothing to export yet (the trip is loading)', async () => {
        const { host, editing } = await open({ exportable: false });

        expect(overview(host).disabled).toBe(true);
        expect(edit(host).disabled).toBe(true);
        expect(editing.on.value).toBe(false);
    });

    for (const [code, messages] of [
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ] as const) {
        it(`${code}: names the group and both views in the visitor's language`, async () => {
            const { host } = await open({}, messages, code);

            expect(host.querySelector('.mode')!.getAttribute('aria-label')).toBe(messages['gpx.mode.group']);
            expect(overview(host).textContent!.trim()).toBe(messages['gpx.mode.overview']);
            expect(edit(host).textContent!.trim()).toBe(messages['gpx.edit.toggle']);
        });
    }
});
