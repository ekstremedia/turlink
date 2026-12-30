// Texts and number/date formatting for the language of the page, with no i18n library.
//
// The server decides the language from the URL and sends the page only the texts it shows, in
// that language, as the `messages` prop (see `src/support/locale.rs`): the browser never holds
// the other three. Bokmål fills any gap before the texts get here, so a missing key shows as
// the key itself, which is a bug to fix and not a case to handle.
import { inject, type InjectionKey } from 'vue';

/** Texts by key, as the server sends them: `{name}` marks a value filled in by `t`. */
export type Messages = Record<string, string>;

/** One entry of the language switcher, as the server builds it. */
export interface LanguageLink {
    code: string;
    name: string;
    href: string;
}

/** What the server adds to every page that shows text. */
export interface I18nProps {
    locale: string;
    messages: Messages;
}

export interface I18n {
    /** The language code of the page: `nb`, `nn`, `en` or `es`. */
    locale: string;
    /** Whether the page has a text for `key` (`t` would answer with the key itself). */
    has: (key: string) => boolean;
    /** The text for `key`, with each `{name}` replaced by `params.name`. */
    t: (key: string, params?: Record<string, string | number>) => string;
    /** The address of `page` (`/` or a path such as `/logg-inn`) in the page's language, as `Locale::path` makes it. */
    path: (page: string) => string;
    /** A number written the way the language writes it (`1 234,5` or `1,234.5`). */
    number: (value: number, options?: Intl.NumberFormatOptions) => string;
    /** A date written the way the language writes it; a medium date unless told otherwise. */
    date: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
}

export const I18N_KEY: InjectionKey<I18n> = Symbol('i18n');

const PLACEHOLDER = /\{(\w+)\}/g;

/** `Intl` formatters are costly to build and cheap to reuse, so each is made once. */
const formatters = new Map<string, Intl.NumberFormat | Intl.DateTimeFormat>();

function formatter<T extends Intl.NumberFormat | Intl.DateTimeFormat>(
    kind: 'number' | 'date',
    locale: string,
    options: object | undefined,
    create: () => T,
): T {
    const key = `${kind}|${locale}|${JSON.stringify(options ?? {})}`;
    let found = formatters.get(key) as T | undefined;
    if (!found) {
        found = create();
        formatters.set(key, found);
    }
    return found;
}

/**
 * Builds the helpers over `source`, which is read on every call. Passing a function (and not
 * the values) keeps a template that calls `t` up to date when Inertia swaps the page props.
 */
export function createI18n(source: () => Partial<I18nProps>): I18n {
    const locale = () => source().locale ?? 'nb';
    // Numbers and dates: a browser without data for the language (Nynorsk, in some) writes them as Bokmål does, which is
    // how Nynorsk does, and not in its own default, English.
    const formatting = () => [locale(), 'nb'];

    return {
        get locale() {
            return locale();
        },
        has(key) {
            return key in (source().messages ?? {});
        },
        t(key, params) {
            const text = source().messages?.[key] ?? key;
            return params ? text.replace(PLACEHOLDER, (match, name: string) => String(params[name] ?? match)) : text;
        },
        path(page) {
            // Bokmål is at the root; the other languages sit under their code (`/en`, `/en/logg-inn`).
            const prefix = locale() === 'nb' ? '' : `/${locale()}`;
            return page === '/' ? prefix || '/' : `${prefix}${page}`;
        },
        number(value, options) {
            return formatter('number', locale(), options, () => new Intl.NumberFormat(formatting(), options)).format(
                value,
            );
        },
        date(value, options = { dateStyle: 'medium' }) {
            return formatter('date', locale(), options, () => new Intl.DateTimeFormat(formatting(), options)).format(
                new Date(value),
            );
        },
    };
}

/**
 * `base` with more texts, read when they are asked for: a piece of the page that brings its own words (the map's share sheet,
 * whose texts are fetched when it is first opened, not carried by the document) provides this to what it renders. The page's
 * texts stay; an added text with the same key wins. Everything else is the page's own (language, addresses, numbers, dates).
 */
export function withMessages(base: I18n, extra: () => Messages): I18n {
    const own = createI18n(() => ({ locale: base.locale, messages: extra() }));
    return {
        get locale() {
            return base.locale;
        },
        has: (key) => key in extra() || base.has(key),
        t: (key, params) => (key in extra() ? own.t(key, params) : base.t(key, params)),
        path: base.path,
        number: base.number,
        date: base.date,
    };
}

/** The helpers of the current page. Call it in `<script setup>`; `app.ts` installs them. */
export function useI18n(): I18n {
    const i18n = inject(I18N_KEY);
    if (!i18n) {
        throw new Error('i18n is not installed: provide I18N_KEY (resources/js/app.ts does)');
    }
    return i18n;
}
