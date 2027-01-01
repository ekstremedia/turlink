// What a photo is called where it is shown, for whoever does not see it.
import type { I18n } from '../i18n';
import { distanceKmText, metresText } from '../record/format';
import type { Photo } from './client';

/** The longest text the server keeps with a photo. */
export const DESCRIPTION_LENGTH = 300;

/** What was typed, as the server takes it: one line without spaces around it. A field keeps a pasted tab. */
export const oneLine = (text: string) => text.replace(/\p{Cc}+/gu, ' ').trim();

/** How far along the route it is, in words, or nothing where that is not known. */
export function alongText(t: I18n['t'], number: I18n['number'], metres: number | null | undefined) {
    if (metres == null || !Number.isFinite(metres)) return '';
    const distance = metres < 1000 ? metresText(metres, number) : distanceKmText(metres, number);
    return t('community.photos.distance', { distance });
}

/**
 * The walker's own words. Without them it is which photo it is and what is `known` of it: the place it is from, how far along
 * the route, which route. What is missing or said twice is left out.
 */
export function photoWords(
    t: I18n['t'],
    { description }: Pick<Photo, 'description'>,
    number: number,
    total: number,
    known: (string | null | undefined | false)[] = [],
) {
    if (description) return description;
    const facts = [...new Set(known)].filter(Boolean).join(', ');
    return t('community.photos.photo', { number, total }) + (facts && `: ${facts}`);
}
