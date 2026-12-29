// The source's credit as data (`routes/credit.ts`): the name, the day, the two links only when they are the known ones, and
// that TurLink has processed the data.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { creditOf, DATASET_URL, LICENCE_URL } from '../../resources/js/routes/credit';

const notice = {
    attribution: '© Kartverket',
    licence_url: LICENCE_URL,
    source_url: DATASET_URL,
    source_updated: '2026-12-15T06:00:00Z',
};

describe('the credit of an answer', () => {
    it('names the source, its day, the licence and the dataset, and that the data is processed', () => {
        expect(creditOf(notice)).toEqual({
            attribution: '© Kartverket',
            sourceDate: '2026-12-15',
            licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
            datasetUrl: 'https://data.norge.no/nb/datasets/7872ef3d-f9b7-3743-9efe-42fff216133d/turrutebasen',
            processed: true,
        });
    });

    it('knows the links the server sends', () => {
        const source = readFileSync('src/support/route_catalogue/mod.rs', 'utf8');
        expect(source).toContain(`pub const LICENCE_URL: &str = "${LICENCE_URL}";`);
        expect(source).toContain(`pub const SOURCE_URL: &str = "${DATASET_URL}";`);
    });

    it.each([
        'javascript:alert(1)',
        'https://example.test/licence',
        `${LICENCE_URL}?x`,
        LICENCE_URL.replace('https:', 'http:'),
        '',
    ])('shows no link for %s', (url) => {
        const credit = creditOf({ ...notice, licence_url: url, source_url: url });
        expect(credit).not.toHaveProperty('licenceUrl');
        expect(credit).not.toHaveProperty('datasetUrl');
        expect(credit.attribution).toBe('© Kartverket');
    });

    it.each([undefined, '', 'last week', '2026-13-40', '2026-02-30', '15.12.2026'])(
        'has no day when the source said %s',
        (source_updated) => {
            expect(creditOf({ ...notice, source_updated })).not.toHaveProperty('sourceDate');
        },
    );
});
