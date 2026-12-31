// The host of the map's share sheet (`components/map/ShareHost.vue`): the sheet's code and its texts are fetched when the sheet is
// first asked for, not carried by the map's page, so a guest never downloads either. What it must do is bring both, give the sheet
// the texts (the page's own stay), say once when it cannot, and never open a sheet for a question that was withdrawn.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { h, provide, ref } from 'vue';
import { createI18n, I18N_KEY } from '../../resources/js/i18n';
import ShareHost from '../../resources/js/components/map/ShareHost.vue';
import { askedTexts, shareSheetSource } from '../../resources/js/components/map/share-sheet-source';
import type { Reply } from '../../resources/js/record/sync';
import type { ShareApi } from '../../resources/js/trips/shares';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';
import { mountPage, nextTick, unmountPages } from './mount';

const fakeApi = (): ShareApi => ({
    shares: vi.fn(async (): Promise<Reply> => ({ status: 200, body: { shares: [] } })),
    makeShare: vi.fn(async (): Promise<Reply> => ({ status: 500 })),
    changeShare: vi.fn(async (): Promise<Reply> => ({ status: 500 })),
    withdrawShare: vi.fn(async (): Promise<Reply> => ({ status: 204 })),
    me: vi.fn(async (): Promise<Reply> => ({ status: 200, body: { settings: {} } })),
    friends: vi.fn(async (): Promise<Reply> => ({ status: 200, body: { friendships: [] } })),
});

/** The texts the server sends for the sheet: the keys under `share.sheet.`, as `/map/share-texts` answers. */
const sheetTexts = (language: Record<string, string>) =>
    Object.fromEntries(Object.entries(language).filter(([key]) => key.startsWith('share.sheet.')));

/** The page's own texts, as the map's document sends them: none of the sheet's. */
const pageTexts = (language: Record<string, string>) =>
    Object.fromEntries(
        Object.entries(language).filter(([key]) => key.startsWith('nav.close') || key.startsWith('map.')),
    );

const original = { ...shareSheetSource };
beforeEach(() => {
    askedTexts.clear();
    HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
        this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
        this.removeAttribute('open');
        this.dispatchEvent(new Event('close'));
    };
});
afterEach(() => Object.assign(shareSheetSource, original));

const settled = (check: () => unknown) => vi.waitFor(check, { timeout: 5000 });
const q = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

function mount(props: Record<string, unknown>, language: Record<string, string> = nb, locale = 'nb') {
    return mountPage(ShareHost, { uuid: 'u1', api: fakeApi(), ...props }, { locale, messages: pageTexts(language) });
}

describe('the share sheet on demand', () => {
    it("asks for the texts at the page's own language address and shows the sheet in them, the page's texts kept", async () => {
        const asked: string[] = [];
        shareSheetSource.texts = async (url) => (asked.push(url), sheetTexts(en));

        const host = mount({}, en, 'en');
        await settled(() => expect(q(host, 'share-sheet')).not.toBeNull());

        expect(asked).toEqual(['/en/map/share-texts']);
        // The sheet's own words, from what was fetched; the dialog's close button is the page's `nav.close`.
        expect(host.textContent).toContain(en['share.sheet.lead']);
        expect(host.textContent).not.toContain('share.sheet.');
        expect(host.querySelector('dialog h2')!.textContent).toBe(en['share.sheet.title']);
        expect(host.querySelector('dialog button.square')!.getAttribute('aria-label')).toBe(en['nav.close']);
    });

    it('changes the words of an open sheet without reopening it or asking about the account again', async () => {
        const locale = ref('nb');
        const shares = vi.fn(async (): Promise<Reply> => ({ status: 200, body: { shares: [] } }));
        const api = { ...fakeApi(), shares };
        let release!: (texts: Record<string, string>) => void;
        const asked: string[] = [];
        shareSheetSource.texts = async (url) => {
            asked.push(url);
            if (url.startsWith('/es/')) return new Promise((resolve) => (release = resolve));
            return sheetTexts(url.startsWith('/en/') ? en : nb);
        };
        const host = mountPage({
            setup() {
                provide(
                    I18N_KEY,
                    createI18n(() => ({
                        locale: locale.value,
                        messages: pageTexts(locale.value === 'nb' ? nb : en),
                    })),
                );
                return () => h(ShareHost as never, { uuid: 'u1', api });
            },
        });
        await settled(() => expect(host.textContent).toContain(nb['share.sheet.lead']));
        const dialog = host.querySelector('dialog');
        locale.value = 'es';
        await nextTick();
        locale.value = 'en';
        await settled(() => expect(host.textContent).toContain(en['share.sheet.lead']));
        // A late Spanish response cannot replace the English words.
        release({ 'share.sheet.lead': 'Tarde' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(host.textContent).toContain(en['share.sheet.lead']);
        expect(host.querySelector('dialog')).toBe(dialog);
        expect(shares).toHaveBeenCalledTimes(1);
        expect(asked).toEqual(['/map/share-texts', '/es/map/share-texts', '/en/map/share-texts']);
    });

    it('asks the sheet about the trip it was made for, with the account api it was given', async () => {
        shareSheetSource.texts = async () => sheetTexts(nb);
        const listShares = vi.fn(async (): Promise<Reply> => ({ status: 200, body: { shares: [] } }));
        const api = { ...fakeApi(), shares: listShares };

        const host = mount({ uuid: 'trip-7', api });
        await settled(() => expect(q(host, 'share-sheet')).not.toBeNull());

        await settled(() => expect(listShares).toHaveBeenCalledWith('trip-7'));
    });

    it('keeps unsent choices per walk and sends only to the walk on display', async () => {
        shareSheetSource.texts = async () => sheetTexts(nb);
        const api = fakeApi();
        const make = vi.spyOn(api, 'makeShare');
        const read = vi.spyOn(api, 'shares');
        const uuid = ref('a');
        const open = ref(true);
        const host = mountPage({ render: () => h(ShareHost as never, { uuid: uuid.value, open: open.value, api }) });
        const hide = () => q(host, 'share-hide') as HTMLSelectElement;
        async function editAndSwitch(value: string, next: string) {
            hide().value = value;
            hide().dispatchEvent(new Event('change'));
            open.value = false;
            await nextTick();
            uuid.value = next;
            open.value = true;
            await nextTick();
            await settled(() => expect(hide()).toBeTruthy());
        }
        await settled(() => expect(hide()).toBeTruthy());
        await editAndSwitch('500', 'b');
        expect(hide().value).toBe('200');
        q(host, 'share-make')!.click();
        await settled(() => expect(make).toHaveBeenCalledWith('b', expect.objectContaining({ hide_ends_m: 200 })));
        await editAndSwitch('1000', 'a');
        expect(hide().value).toBe('500');
        await editAndSwitch('0', 'b');
        expect(hide().value).toBe('1000');
        expect(read.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'a', 'b']);
    });

    it('asks for the texts once, however often the sheet is opened', async () => {
        const texts = (shareSheetSource.texts = vi.fn(async () => sheetTexts(nb)));

        for (const uuid of ['first', 'second']) {
            const host = mount({ uuid });
            await settled(() => expect(q(host, 'share-sheet')).not.toBeNull());
            unmountPages();
        }

        expect(texts.mock.calls).toEqual([['/map/share-texts']]);
    });

    it('draws nothing until both the code and the texts are there', async () => {
        let release: (texts: Record<string, string>) => void = () => {};
        shareSheetSource.texts = () => new Promise((resolve) => (release = resolve));

        const host = mount({});
        await nextTick();
        await nextTick();
        expect(q(host, 'share-sheet')).toBeNull();

        release(sheetTexts(nb));
        await settled(() => expect(q(host, 'share-sheet')).not.toBeNull());
    });

    it('says once that it could not, when the texts cannot be fetched (tried twice first), and draws nothing', async () => {
        const attempts = vi.fn(async (): Promise<Record<string, string>> => {
            throw new Error('offline');
        });
        shareSheetSource.texts = attempts;
        const failed = vi.fn();

        const host = mountPage(
            ShareHost,
            { uuid: 'u1', api: fakeApi(), onFailed: failed },
            { locale: 'nb', messages: pageTexts(nb) },
        );
        await settled(() => expect(failed).toHaveBeenCalledTimes(1));

        expect(attempts).toHaveBeenCalledTimes(2);
        expect(q(host, 'share-sheet')).toBeNull();
    });

    it('says it could not when the code of the sheet cannot be fetched', async () => {
        shareSheetSource.texts = async () => sheetTexts(nb);
        shareSheetSource.component = async () => {
            throw new Error('chunk failed');
        };
        const failed = vi.fn();

        mountPage(
            ShareHost,
            { uuid: 'u1', api: fakeApi(), onFailed: failed },
            { locale: 'nb', messages: pageTexts(nb) },
        );

        await settled(() => expect(failed).toHaveBeenCalledTimes(1));
    });

    it("says close when the sheet's own close button is pressed", async () => {
        shareSheetSource.texts = async () => sheetTexts(nb);
        const closed = vi.fn();
        const host = mountPage(
            ShareHost,
            { uuid: 'u1', api: fakeApi(), onClose: closed },
            { locale: 'nb', messages: pageTexts(nb) },
        );
        await settled(() => expect(q(host, 'share-sheet')).not.toBeNull());

        host.querySelector<HTMLElement>('dialog button.square')!.click();
        await nextTick();

        expect(closed).toHaveBeenCalledTimes(1);
    });

    it('opens no sheet and says nothing when it is taken away before the answer comes', async () => {
        let release: (texts: Record<string, string>) => void = () => {};
        shareSheetSource.texts = () => new Promise((resolve) => (release = resolve));
        const failed = vi.fn();
        const host = mountPage(
            ShareHost,
            { uuid: 'u1', api: fakeApi(), onFailed: failed },
            { locale: 'nb', messages: pageTexts(nb) },
        );
        await nextTick();
        unmountPages();

        release(sheetTexts(nb));
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(host.querySelector('dialog')).toBeNull();
        expect(failed).not.toHaveBeenCalled();
    });
});
