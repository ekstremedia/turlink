// What the opened warning makes of NVE's fields (`resources/js/warnings/fields.ts`, R52): the language of each text, which NVE
// does not say, and which of the listed rows are in NVE's words.
import { describe, expect, it } from 'vite-plus/test';
import { filled, languageOf } from '../../resources/js/warnings/fields';
import landslides from '../fixtures/warnings/landslide-en.json';

describe('the language of a text in NVE’s English answer', () => {
    it.each([
        ['Stor Elvdal er nedgradert til gult farenivå.', 'nb'],
        ['Det er løs snø på toppen, og den ligger på et lag av skare.', 'nb'],
        ['Be especially cautious in areas with fresh wind-drifted snow.', 'en'],
        // Norwegian names do not make it Norwegian.
        ['Landslide warning for Tromsø, Målselv and Sør-Varanger, to be updated in the morning.', 'en'],
        // Nor is a word or two enough to tell: then it is as NVE says.
        ['Not given', 'en'],
        ['Hallingdal', 'en'],
        ['', 'en'],
    ] as const)('"%s" is %s', (text, language) => expect(languageOf(text, 'en')).toBe(language));

    it('is Norwegian in the Norwegian one, whatever it says', () => {
        expect(languageOf('The snow is of no danger to the public.', 'nb')).toBe('nb');
    });

    it('is told of every text of a real one', () => {
        const red = landslides.find((one) => one.Id === '525914')!;
        for (const text of [red.WarningText, red.AdviceText, red.ConsequenceText])
            expect(languageOf(text, 'en'), text.slice(0, 60)).toBe('en');
    });
});

it('a row in NVE’s words has their language; our own words, a number and a code have none', () => {
    const rows = filled(
        [
            ['Author', 'Author', 'Written by the forecaster of the day'],
            ['Update', 'Update', 'Varselet er nedgradert, og det er ikke ventet mer regn.'],
            ['IsTendency', 'Tendency', 'No', true],
            ['RegId', 'Number', 525914],
            ['UtmZone', 'Place', '33 12 7'],
            ['Nothing', 'Nothing', null],
        ],
        'en',
    );
    expect(rows.map(({ field, lang }) => [field, lang])).toEqual([
        ['Author', 'en'],
        ['Update', 'nb'],
        ['IsTendency', undefined],
        ['RegId', undefined],
        ['UtmZone', undefined],
    ]);
});
