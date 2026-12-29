// The words and numbers of the map screen that are not a sentence, written as the contract says (R36: time, distance, ascent,
// height, the profile's samples; R37: the typed name; R39: the finder's search), the date name of a walk and the badge's "9+".
import { describe, expect, it } from 'vite-plus/test';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import {
    badgeText,
    dateName,
    distanceKmText,
    fileSafe,
    listDistanceText,
    matchesSearch,
    metresText,
    numbersText,
    profileSamples,
    profileState,
    runningTimeText,
    tidyName,
    wayText,
    wholeMetres,
} from '../../resources/js/record/format';

describe('searching the finder by name (R39)', () => {
    const rows = ['Askjem, 3 km', 'Ørnåsen rundt', 'Bøverdalen – Æ', 'Café Éire'];
    const found = (query: string) => rows.filter((row) => matchesSearch(query, row));

    it('finds a row when every word is in it, in any order', () => {
        expect(found('askjem 3')).toEqual(['Askjem, 3 km']);
        expect(found('rundt ørn')).toEqual(['Ørnåsen rundt']);
    });

    it('ignores case, accents and the letters that have no decomposition: ø finds o, å finds a, æ finds ae', () => {
        expect(found('ORNASEN')).toEqual(['Ørnåsen rundt']);
        expect(found('boverdalen ae')).toEqual(['Bøverdalen – Æ']);
        expect(found('cafe eire')).toEqual(['Café Éire']);
        expect(found('ø')).toEqual(['Ørnåsen rundt', 'Bøverdalen – Æ']);
    });

    it('shows every row for an empty or blank search, and none for a word nothing has', () => {
        expect(found('')).toEqual(rows);
        expect(found('   ')).toEqual(rows);
        expect(found('zzz')).toEqual([]);
    });
});

describe('the name of a walk with no name from the server (a guest’s)', () => {
    /** The page's `t` over a language file, as `useI18n` makes it. */
    const speak = (words: Record<string, string>) => (key: string, params?: Record<string, string | number>) =>
        Object.entries(params ?? {}).reduce(
            (text, [name, value]) => text.replace(`{${name}}`, String(value)),
            words[key]!,
        );
    const start = Date.UTC(2026, 11, 18, 23, 30); // 18 December, 23:30 UTC

    it('is the day and the month in the page’s language', () => {
        expect(dateName(start, 0, speak(nb))).toBe('18. des.');
        expect(dateName(start, 0, speak(nn))).toBe(
            speak(nn)('trip.name.day_month', { day: 18, month: speak(nn)('trip.name.months').split('|')[11]! }),
        );
        expect(dateName(start, 0, speak(en))).toBe('18 Dec');
        expect(dateName(start, 0, speak(es))).toContain('18');
        expect(dateName(start, 0, speak(es))).not.toBe(dateName(start, 0, speak(nb)));
    });

    it('is the day in the walk’s own time zone: 23:30 UTC is already the 19th in Oslo', () => {
        expect(dateName(start, 3600, speak(nb))).toBe('19. des.');
    });

    it('is exactly what the server writes for the same trip (one shape, `trip.name.*`)', () => {
        for (const words of [nb, nn, en, es]) {
            const months = words['trip.name.months']!.split('|');
            expect(months).toHaveLength(12);
            expect(words['trip.name.day_month']).toContain('{day}');
            expect(words['trip.name.day_month']).toContain('{month}');
        }
    });
});

describe('the badge', () => {
    it('is absent at zero, the number to nine, and 9+ above', () => {
        expect(badgeText(0)).toBeNull();
        expect(badgeText(1)).toBe('1');
        expect(badgeText(9)).toBe('9');
        expect(badgeText(10)).toBe('9+');
        expect(badgeText(250)).toBe('9+');
    });
});

// ---------------------------------------------------------------------------------------------------------------------
// R36: the numbers of the bar, the finish dialog and the review

/** The page's number formatter in a language: the decimal separator is the language's. */
const writing = (locale: string) => (value: number, options?: Intl.NumberFormatOptions) =>
    new Intl.NumberFormat(locale, options).format(value);
const nbNumber = writing('nb-NO');
const enNumber = writing('en');
const NBSP = '\u00a0';

describe('the running time (R36)', () => {
    it('is hh:mm:ss, whole seconds floored, hours at least two digits, no locale', () => {
        expect(runningTimeText(0)).toBe('00:00:00');
        expect(runningTimeText(59_999)).toBe('00:00:59');
        expect(runningTimeText(3_599_000)).toBe('00:59:59');
        expect(runningTimeText(3_600_000)).toBe('01:00:00');
        expect(runningTimeText(363_600_000)).toBe('101:00:00');
    });

    it('is never negative, and a time that is not a number is nothing', () => {
        expect(runningTimeText(-5_000)).toBe('00:00:00');
        expect(runningTimeText(Number.NaN)).toBe('00:00:00');
    });
});

describe('the distance in kilometres (R36)', () => {
    it('has two decimals, the language’s separator, a no-break space and km, also under a kilometre', () => {
        expect(distanceKmText(0, nbNumber)).toBe(`0,00${NBSP}km`);
        expect(distanceKmText(4, nbNumber)).toBe(`0,00${NBSP}km`);
        expect(distanceKmText(99, nbNumber)).toBe(`0,10${NBSP}km`);
        expect(distanceKmText(1_496, nbNumber)).toBe(`1,50${NBSP}km`);
        expect(distanceKmText(12_344, nbNumber)).toBe(`12,34${NBSP}km`);
        expect(distanceKmText(1_496, enNumber)).toBe(`1.50${NBSP}km`);
    });

    it('groups a thousand or more as the language does (Intl): a no-break space in nb and nn, a comma in en, none for four digits in es', () => {
        // The page's own locales: `nb`, `nn`, `en` and `es`. 1 234 500 m is 1 234,5 km; 12 345 678 m is 12 345,68 km.
        const rows: Array<[string, string, string]> = [
            ['nb', `1${NBSP}234,50${NBSP}km`, `12${NBSP}345,68${NBSP}km`],
            ['nn', `1${NBSP}234,50${NBSP}km`, `12${NBSP}345,68${NBSP}km`],
            ['en', `1,234.50${NBSP}km`, `12,345.68${NBSP}km`],
            ['es', `1234,50${NBSP}km`, `12.345,68${NBSP}km`],
        ];
        for (const [locale, thousand, tenThousand] of rows) {
            expect(distanceKmText(1_234_500, writing(locale))).toBe(thousand);
            expect(distanceKmText(12_345_678, writing(locale))).toBe(tenThousand);
        }
    });

    it('is at most one decimal in a list, a trailing zero dropped', () => {
        expect(listDistanceText(2_960, nbNumber)).toBe(`3${NBSP}km`);
        expect(listDistanceText(2_200, nbNumber)).toBe(`2,2${NBSP}km`);
        expect(listDistanceText(2_200, enNumber)).toBe(`2.2${NBSP}km`);
        expect(listDistanceText(940, nbNumber)).toBe(`0,9${NBSP}km`);
        expect(listDistanceText(960, nbNumber)).toBe(`1${NBSP}km`);
    });
});

describe('how far it is to the route or a goal (R27)', () => {
    it('is in steps no finer than one can walk by, and in kilometres with one decimal from 1,000 m', () => {
        const said = [-3, 0, 7.4, 99.4, 99.6, 104, 105, 994, 995, 1049, 1050, 12_345].map((m) => wayText(m, nbNumber));
        expect(said.map((text) => text.replaceAll(NBSP, ' '))).toEqual([
            '0 m',
            '0 m',
            '7 m',
            '99 m',
            '100 m',
            '100 m',
            '110 m',
            '990 m',
            '1,0 km',
            '1,0 km',
            '1,1 km',
            '12,3 km',
        ]);
    });

    it('is written as the language writes numbers', () => {
        expect(['nn', 'en', 'es'].map((language) => wayText(1530, writing(language as 'nn')))).toEqual([
            `1,5${NBSP}km`,
            `1.5${NBSP}km`,
            `1,5${NBSP}km`,
        ]);
    });
});

describe('ascent and height (R36)', () => {
    it('are whole metres, rounded half up, with a no-break space and m', () => {
        expect(metresText(20.6, nbNumber)).toBe(`21${NBSP}m`);
        expect(metresText(3.5, nbNumber)).toBe(`4${NBSP}m`);
        expect(metresText(3.4, nbNumber)).toBe(`3${NBSP}m`);
        expect(metresText(0, nbNumber)).toBe(`0${NBSP}m`);
        expect(metresText(74.4, nbNumber)).toBe(`74${NBSP}m`);
    });

    it('group a thousand metres or more as the language does', () => {
        expect(metresText(1_234, writing('nb'))).toBe(`1${NBSP}234${NBSP}m`);
        expect(metresText(1_234, writing('nn'))).toBe(`1${NBSP}234${NBSP}m`);
        expect(metresText(1_234, writing('en'))).toBe(`1,234${NBSP}m`);
        expect(metresText(1_234, writing('es'))).toBe(`1234${NBSP}m`);
        expect(metresText(12_345, writing('es'))).toBe(`12.345${NBSP}m`);
    });

    it('are an en dash where there is none', () => {
        expect(metresText(null, nbNumber)).toBe('–');
        expect(metresText(Number.NaN, nbNumber)).toBe('–');
    });

    it('round half up, also below zero (a place under the sea’s level), and never write minus zero', () => {
        expect(wholeMetres(3.5)).toBe(4);
        expect(wholeMetres(-0.5)).toBe(0);
        expect(Object.is(wholeMetres(-0.2), 0)).toBe(true);
        expect(wholeMetres(-1.5)).toBe(-1);
    });
});

describe('the profile’s samples (R36)', () => {
    it('are all of them up to 300, and 300 above, the first and the last always in', () => {
        const heights = (n: number) => Array.from({ length: n }, (_, i) => i);
        expect(profileSamples(heights(2))).toEqual([0, 1]);
        expect(profileSamples(heights(300))).toHaveLength(300);
        const of301 = profileSamples(heights(301));
        expect(of301).toHaveLength(300);
        expect(of301[0]).toBe(0);
        expect(of301.at(-1)).toBe(300);
        const of1000 = profileSamples(heights(1000));
        expect(of1000.slice(0, 4)).toEqual([0, 3, 7, 10]);
        expect(of1000.at(-1)).toBe(999);
    });
});

describe('the four numbers of a walk, as texts (R36)', () => {
    it('writes the time, distance, ascent and height as the contract says, a dash for what is not known', () => {
        expect(numbersText({ timeMs: 83_999, distanceM: 1_496, ascentM: 20.6, heightM: 74.4 }, nbNumber)).toEqual({
            time: '00:01:23',
            distance: `1,50${NBSP}km`,
            ascent: `21${NBSP}m`,
            height: `74${NBSP}m`,
        });
        expect(numbersText({ timeMs: 0, distanceM: 0, ascentM: null, heightM: null }, enNumber)).toEqual({
            time: '00:00:00',
            distance: `0.00${NBSP}km`,
            ascent: '–',
            height: '–',
        });
    });
});

describe('the name a person types for a trip (R37)', () => {
    it('is trimmed, with control characters taken out for a space, and nothing when nothing is left', () => {
        expect(tidyName('  Tur til toppen ')).toBe('Tur til toppen');
        expect(tidyName('Tur\u0007til\ntoppen')).toBe('Tur til toppen');
        expect(tidyName('\t\n  ')).toBe('');
        expect(tidyName('')).toBe('');
    });

    it('replaces a lone surrogate (half of an emoji, cut or pasted badly) with a space: it is not text, and JSON cannot carry it', () => {
        expect(tidyName('Tur\ud83dtil')).toBe('Tur til');
        expect(tidyName('Tur\ude00til')).toBe('Tur til');
        expect(tidyName('Tur\ud83d\u0007\ude00til')).toBe('Tur til');
        expect(tidyName('\ud83d')).toBe('');
        // A whole pair is an emoji and stays.
        expect(tidyName('Tur \ud83d\ude00')).toBe('Tur \ud83d\ude00');
        expect(tidyName('Tur \ud83d\ude00 \ud83d')).toBe('Tur \ud83d\ude00');
        expect(JSON.parse(JSON.stringify(tidyName('x\ud83d')))).toBe('x');
    });

    it('is at most 120 characters, counted as the server counts them: a character is one, however it is written', () => {
        expect(Array.from(tidyName('å'.repeat(200)))).toHaveLength(120);
        expect(Array.from(tidyName('😀'.repeat(130)))).toHaveLength(120);
        expect(tidyName('x'.repeat(119) + ' y')).toBe('x'.repeat(119));
    });
});

describe('the file of a walk (R37)', () => {
    it('is named after the text with what a file name cannot hold taken out and spaces made hyphens', () => {
        expect(fileSafe('Tur til: toppen')).toBe('Tur-til-toppen');
        expect(fileSafe('a/b\\c*d?')).toBe('a-b-c-d');
        expect(fileSafe('2026-12-18')).toBe('2026-12-18');
        expect(fileSafe('???')).toBe('');
    });
});

describe('the profile’s state (R36)', () => {
    it('waits for elevation until two samples have a height', () => {
        expect(profileState([])).toEqual({ state: 'waiting' });
        expect(profileState([100])).toEqual({ state: 'waiting' });
        expect(profileState([100, 102])).toEqual({ state: 'drawn', samples: [100, 102] });
    });
});
