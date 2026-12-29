// How an answer of `GET /api/weather` is read (`resources/js/weather/model.ts`): the current hour by the clock, what a
// missing key means, and MET's symbol codes in the four languages' words.
import { describe, expect, it } from 'vite-plus/test';
import { createI18n } from '../../resources/js/i18n';
import { currentHour, nextHourAt, parseAnswer, symbolWords } from '../../resources/js/weather/model';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { answer, NOON } from './weather-support';

const HOUR = 60 * 60 * 1000;

describe('the current hour', () => {
    it('is the last one that has begun, and `now` for a clock that is behind', () => {
        const kept = answer();
        expect(currentHour(kept, NOON - HOUR).t).toBe(3.4);
        expect(currentHour(kept, NOON + HOUR - 1).t).toBe(3.4);
        expect(currentHour(kept, NOON + HOUR).t).toBe(4.4);
        expect(currentHour(kept, NOON + 90 * HOUR).t).toBe(6.4);
        expect(nextHourAt(kept, NOON)).toBe(NOON + HOUR);
        expect(nextHourAt(kept, NOON + 90 * HOUR)).toBe(Infinity);
    });
});

describe('a body', () => {
    it('is an answer only with its hours and times', () => {
        expect(parseAnswer(answer())).not.toBeNull();
        for (const body of [null, {}, { message: 'api.error.weather_unavailable' }, { ...answer(), expires: 'soon' }])
            expect(parseAnswer(body)).toBeNull();
    });
});

/** Every code of MET's icon set, spelling mistakes included (`laravel-yr`'s `Symbol::KNOWN`). */
function codes() {
    const lit = [
        'clearsky',
        'fair',
        'partlycloudy',
        ...['light', '', 'heavy'].flatMap((strength) =>
            ['rain', 'sleet', 'snow'].flatMap((kind) => [`${strength}${kind}showers`]),
        ),
        'lightrainshowersandthunder',
        'rainshowersandthunder',
        'heavyrainshowersandthunder',
        'lightssleetshowersandthunder',
        'sleetshowersandthunder',
        'heavysleetshowersandthunder',
        'lightssnowshowersandthunder',
        'snowshowersandthunder',
        'heavysnowshowersandthunder',
    ];
    const plain = ['light', '', 'heavy'].flatMap((strength) =>
        ['rain', 'sleet', 'snow'].flatMap((kind) => [`${strength}${kind}`, `${strength}${kind}andthunder`]),
    );
    return [
        ...lit.flatMap((code) => ['day', 'night', 'polartwilight'].map((light) => `${code}_${light}`)),
        ...plain,
        'cloudy',
        'fog',
    ];
}

describe('the words of a symbol', () => {
    for (const [locale, messages] of [
        ['nb', nb],
        ['nn', nn],
        ['en', en],
        ['es', es],
    ] as const) {
        it(`are there for each of MET’s codes in ${locale}`, () => {
            const i18n = createI18n(() => ({ locale, messages }));
            expect(codes()).toHaveLength(83);
            for (const code of codes()) expect(symbolWords(i18n, code), code).toMatch(/^[^{}.]+$/);
        });
    }

    it('are one text for the weather and one for thunder', () => {
        const i18n = createI18n(() => ({ locale: 'nb', messages: nb }));
        expect(symbolWords(i18n, 'partlycloudy_night')).toBe('Delvis skyet');
        expect(symbolWords(i18n, 'lightssleetshowersandthunder_day')).toBe('Lette sluddbyger og torden');
        expect(symbolWords(i18n, 'heavysnow')).toBe('Kraftig snø');
        expect(symbolWords(i18n, 'meteorshower')).toBeNull();
        expect(symbolWords(i18n, undefined)).toBeNull();
    });
});
