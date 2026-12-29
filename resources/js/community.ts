/** Public, cacheable words for the account's routes and the form that suggests one to everybody. Never cache account data here. */
import { withMessages, type I18n, type Messages } from './i18n';

const pending = new Map<string, Promise<Messages>>();

/** Share an in-flight request per language. A flaky connection must allow a retry. */
export async function loadCommunityTexts(i18n: I18n): Promise<I18n> {
    const url = i18n.path('/community-texts');
    let words = pending.get(url);
    if (!words) {
        words = fetch(url, { credentials: 'omit' }).then(async (response) => {
            if (!response.ok) throw new Error('Community texts unavailable');
            return (await response.json()) as Messages;
        });
        pending.set(url, words);
        words.catch(() => pending.delete(url));
    }
    const messages = await words;
    return withMessages(i18n, () => messages);
}
