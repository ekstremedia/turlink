// The source's credit, as data for a view (`docs/app-api.md`, "The route catalogue": `notice`). Every screen that shows
// anything of the catalogue (the list, a preview, the map, Follow) shows this beside it, whatever the map's style is.
// The words around the values ("data from", "processed by TurLink") are the view's own text keys.
import type { Notice } from './contract';

/** The licence the data is under and the dataset's own page. A link is shown only when the answer names exactly these. */
export const LICENCE_URL = 'https://creativecommons.org/licenses/by/4.0/';
export const DATASET_URL = 'https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen';

export interface Credit {
    community?: boolean;
    /** As the source asks to be named, "© Kartverket". Text, never markup. */
    attribution: string;
    /** The day the source says its publication was made, `YYYY-MM-DD`; absent when it did not say one. */
    sourceDate?: string;
    /** Open only when pressed, without a referrer (`rel="noreferrer"`). */
    licenceUrl?: typeof LICENCE_URL;
    datasetUrl?: typeof DATASET_URL;
    /** TurLink has processed the data: CC BY 4.0 asks that a change is told, so a view says it with the name. */
    processed: true;
}

/**
 * The credit as the map's own credits show it (`MapCredits.vue`), given to whatever is drawn of the catalogue: the paths and the
 * outing that is followed. The licence asks for the source, the licence and that the data has been processed (`processed`,
 * the page's words). One text for all, so that MapLibre shows it once. It is markup, so nothing of an answer is in it.
 */
export const mapCredit = (processed: string): string =>
    `© Kartverket (Turrutebasen, <a href="${LICENCE_URL}" target="_blank" rel="noreferrer">CC BY 4.0</a>, ${processed})`;

/** The day a source's time begins with, if it is one that is in the calendar. */
export function catalogueDay(updated: string | undefined): string | undefined {
    const written = /^\d{4}-\d{2}-\d{2}/.exec(updated ?? '')?.[0];
    if (!written) return undefined;
    const read = new Date(`${written}T00:00:00Z`);
    return Number.isNaN(read.getTime()) || read.toISOString().slice(0, 10) !== written ? undefined : written;
}

export function creditOf({ attribution, licence_url, source_url, source_updated }: Notice): Credit {
    const sourceDate = catalogueDay(source_updated);
    return {
        attribution,
        ...(source_url === '' ? { community: true } : {}),
        ...(sourceDate ? { sourceDate } : {}),
        ...(licence_url === LICENCE_URL ? { licenceUrl: LICENCE_URL } : {}),
        ...(source_url === DATASET_URL ? { datasetUrl: DATASET_URL } : {}),
        processed: true,
    };
}
