/** The words fetched on demand by a map panel, over the page's own words. */
import { provide, shallowRef, watch } from 'vue';
import { I18N_KEY, withMessages, type I18n, type Messages } from '../../i18n';

/** A language change refreshes only the groups already requested, leaving the panel and its data in place. */
export function usePanelTexts(page: I18n) {
    const texts = shallowRef<Messages>({});
    provide(
        I18N_KEY,
        withMessages(page, () => texts.value),
    );

    function source(request: (fresh: boolean) => Promise<Messages>) {
        let loaded = false;
        let attempt = 0;

        async function load(fresh = false): Promise<void> {
            const current = ++attempt;
            const locale = page.locale;
            const own = await request(fresh);
            if (current !== attempt) return;
            // The first load may have started before the language changed and before the watcher was active.
            if (locale !== page.locale) return load();
            texts.value = { ...texts.value, ...own };
            loaded = true;
        }

        watch(
            () => page.locale,
            () => {
                // On a failed refresh keep the previous words, just as we keep the map on screen offline.
                if (loaded) void load().catch(() => {});
            },
        );
        return load;
    }

    return { source, texts };
}
