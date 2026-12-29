/**
 * Where the map's share sheet comes from, on demand (`ShareHost.vue`): its code (a chunk of its own: the sheet is only for
 * an account that shares a trip, so a guest never downloads it) and its texts (`/map/share-texts`, `handlers/map_texts.rs`:
 * the map's document is the same for everyone and does not carry them). One object, shared by the host and the tests, which
 * replace a field to make a fetch fail or wait. The literal import specifier is what gives the sheet a chunk of its own.
 */
import type { Component } from 'vue';
import type { Messages } from '../../i18n';

/** One more try at once: a network that dropped for a moment should not cost the person the piece they asked for. */
export async function twice<T>(load: () => Promise<T>): Promise<T> {
    try {
        return await load();
    } catch {
        return await load();
    }
}

export const shareSheetSource = {
    component: (): Promise<{ default: Component }> => import('../ShareSheet.vue') as Promise<{ default: Component }>,
    /** The sheet's texts in the page's language, as `{ key: text }`. */
    texts: async (url: string): Promise<Messages> => {
        const response = await fetch(url, { headers: { Accept: 'application/json' } });
        if (!response.ok) throw new Error(`${url}: ${response.status}`);
        return (await response.json()) as Messages;
    },
};

/** The texts asked for, by address: each once while the page lives. The tests empty it. */
export const askedTexts = new Map<string, Promise<Messages>>();

/**
 * The texts at `url`. A try that failed is not kept, and `fresh` drops one that is still out: a request that stalls is not
 * waited for again.
 */
export function textsOnce(url: string, fresh = false): Promise<Messages> {
    let texts = fresh ? undefined : askedTexts.get(url);
    if (!texts) {
        askedTexts.set(url, (texts = shareSheetSource.texts(url)));
        texts.catch(() => askedTexts.get(url) === texts && askedTexts.delete(url));
    }
    return texts;
}
