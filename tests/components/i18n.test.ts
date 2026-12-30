// Component-level tests for the client's translation helpers (`resources/js/i18n.ts`): texts with
// placeholders, the missing-key rule, and numbers and dates written the way each language writes them.
import { describe, expect, it, vi } from 'vite-plus/test';
import { createI18n, withMessages, type Messages } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import nb from '../../lang/nb.json';

function i18nFor(locale: string, messages: Messages) {
    return createI18n(() => ({ locale, messages }));
}

describe('t', () => {
    it('returns the text of the key', () => {
        expect(i18nFor('en', en).t('gpx.title')).toBe('GPX tool');
        expect(i18nFor('nb', nb).t('gpx.title')).toBe('GPX-verktøy');
    });

    it('fills each placeholder, also when it appears twice', () => {
        const i18n = i18nFor('en', { greeting: 'Hi {name}, {name}!' });

        expect(i18n.t('greeting', { name: 'Kari' })).toBe('Hi Kari, Kari!');
    });

    it('accepts numbers as values, zero included', () => {
        expect(i18nFor('en', en).t('gpx.status.ready', { name: 'a.gpx', count: 0 })).toBe('Opened a.gpx: 0 points.');
    });

    it('leaves a placeholder without a value as written, so the gap is visible', () => {
        expect(i18nFor('en', en).t('gpx.status.ready', {})).toBe('Opened {name}: {count} points.');
        expect(i18nFor('en', en).t('gpx.status.ready')).toBe('Opened {name}: {count} points.');
    });

    it('shows the key itself for a key it does not have', () => {
        expect(i18nFor('en', en).t('no.such.key')).toBe('no.such.key');
        expect(createI18n(() => ({})).t('gpx.title')).toBe('gpx.title');
    });
});

describe('path', () => {
    it('is the address the server makes (`Locale::path`): Bokmål at the root, the others under their code', () => {
        const bokmal = i18nFor('nb', nb);
        expect(bokmal.path('/')).toBe('/');
        expect(bokmal.path('/login')).toBe('/login');

        for (const code of ['nn', 'en', 'es']) {
            const i18n = i18nFor(code, {});
            expect(i18n.path('/')).toBe(`/${code}`);
            expect(i18n.path('/profile/edit')).toBe(`/${code}/profile/edit`);
        }
    });

    it('follows the page when Inertia swaps its props', () => {
        let locale = 'nb';
        const i18n = createI18n(() => ({ locale }));
        expect(i18n.path('/gpx')).toBe('/gpx');

        locale = 'es';
        expect(i18n.path('/gpx')).toBe('/es/gpx');
    });
});

describe('number and date', () => {
    it('writes numbers the way the language does', () => {
        // Norwegian groups with a no-break space and uses a decimal comma.
        expect(i18nFor('nb', nb).number(1234.5)).toBe('1\u00a0234,5');
        expect(i18nFor('en', en).number(1234.5)).toBe('1,234.5');
        expect(i18nFor('es', {}).number(12345.5)).toBe('12.345,5');
    });

    it('takes Intl options', () => {
        expect(i18nFor('en', en).number(0.256, { style: 'percent' })).toBe('26%');
    });

    it('writes dates the way the language does', () => {
        const day = new Date(Date.UTC(2026, 11, 24, 12));

        expect(i18nFor('en', en).date(day, { dateStyle: 'long', timeZone: 'UTC' })).toBe('December 24, 2026');
        expect(i18nFor('nb', nb).date(day, { dateStyle: 'long', timeZone: 'UTC' })).toBe('24. desember 2026');
        expect(i18nFor('es', {}).date(day, { dateStyle: 'long', timeZone: 'UTC' })).toBe('24 de diciembre de 2026');
    });

    // Some browsers have no Nynorsk data (the headless Chromium of the browser tests is one) and take their own default,
    // English, for it. Simulated here: `nn` is not among the locales they know.
    it('writes Nynorsk as Bokmål does, not as English, in a browser that does not know Nynorsk', () => {
        const [Numbers, Dates] = [Intl.NumberFormat, Intl.DateTimeFormat];
        const known = (locales: string | string[]) => {
            const found = [locales].flat().filter((locale) => locale !== 'nn');
            return found.length > 0 ? found : 'en-US';
        };
        vi.spyOn(Intl, 'NumberFormat').mockImplementation(function (locales, options) {
            return new Numbers(known(locales as string), options);
        });
        vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locales, options) {
            return new Dates(known(locales as string), options);
        });
        const nynorsk = i18nFor('nn', {});

        // Options no test before has used for Nynorsk: the formatters are kept.
        expect(nynorsk.number(12345.25, { maximumFractionDigits: 2 })).toBe('12\u00a0345,25');
        const day = new Date(Date.UTC(2026, 11, 24, 12));
        expect(nynorsk.date(day, { dateStyle: 'long', timeZone: 'UTC' })).toBe('24. desember 2026');
        vi.restoreAllMocks();
    });

    it('reads the language on every call, so a page swap changes the output', () => {
        let locale = 'en';
        const i18n = createI18n(() => ({ locale }));

        expect(i18n.number(1234.5)).toBe('1,234.5');
        locale = 'nb';
        expect(i18n.number(1234.5)).toBe('1\u00a0234,5');
        expect(i18n.locale).toBe('nb');
    });

    it('falls back to Bokmål formatting when the page has no language', () => {
        expect(createI18n(() => ({})).locale).toBe('nb');
    });
});

describe('withMessages', () => {
    it("adds a component's own texts to the page's, which stay as they were, and fills their placeholders", () => {
        let extra: Messages = {};
        const page = i18nFor('en', { 'page.title': 'Map', 'both.text': 'from the page' });
        const own = withMessages(page, () => extra);

        // The texts come later (fetched): what is read before them is the key, as for any missing text, and then the text.
        expect(own.t('sheet.title')).toBe('sheet.title');
        expect(own.has('sheet.title')).toBe(false);
        extra = { 'sheet.title': 'Share {name}', 'both.text': 'from the sheet' };

        expect(own.t('sheet.title', { name: 'trip' })).toBe('Share trip');
        expect(own.has('sheet.title')).toBe(true);
        expect(own.t('page.title')).toBe('Map');
        expect(own.has('page.title')).toBe(true);
        expect(own.t('both.text')).toBe('from the sheet');
    });

    it('keeps the language, the addresses and the way numbers and dates are written', () => {
        const own = withMessages(i18nFor('nb', {}), () => ({}));

        expect(own.locale).toBe('nb');
        expect(own.path('/kart')).toBe('/kart');
        expect(withMessages(i18nFor('en', {}), () => ({})).path('/kart')).toBe('/en/kart');
        expect(own.number(1234.5)).toBe('1\u00a0234,5');
    });
});
