// What the radar's next two hours are said to hold (`resources/js/weather/rain.ts`, R46): where rain begins, what one
// step alone counts for, and that time with no step is never called dry. The cases are `weather-rain-cases.json`, which
// the Android app is held to as well: a new one goes there.
import { describe, expect, it } from 'vite-plus/test';
import { createI18n, type Messages } from '../../resources/js/i18n';
import {
    bars,
    chipSentence,
    outlook,
    panelSentence,
    parseRain,
    startWait,
    type Level,
    type Rain,
} from '../../resources/js/weather/rain';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { readCases } from './cases';

interface Case {
    name: string;
    rain: Rain | null;
    now: string;
}
const cases = readCases<{
    outlook: Array<Case & { expect: unknown }>;
    startWait: Array<Case & { expect: unknown }>;
    bars: Array<Case & { rain: Rain; levels?: Level[]; bars?: Array<{ at: number; [key: string]: number }> }>;
    parseRain: Array<{ name: string; body: unknown; expect: 'read' | 'refused' }>;
    sentences: Array<Case & { locale: string; panel: string; chip?: string | null }>;
}>('tests/unit/weather-rain-cases.json');

const LANGUAGES = { en, es, nb, nn } as Record<string, Messages>;
const i18n = (locale: string) => createI18n(() => ({ locale, messages: LANGUAGES[locale]! }));

describe('what the next two hours hold', () => {
    for (const one of cases.outlook) {
        it(one.name, () => expect(outlook(one.rain, Date.parse(one.now))).toEqual(one.expect));
    }
});

describe('whether to wait before setting out', () => {
    for (const one of cases.startWait) {
        it(one.name, () => expect(startWait(one.rain, Date.parse(one.now))).toEqual(one.expect));
    }
});

describe('the bar', () => {
    for (const one of cases.bars) {
        it(one.name, () => {
            const drawn = bars(one.rain, Date.parse(one.now));
            if (one.levels) expect(drawn.map((bar) => bar.level)).toEqual(one.levels);
            for (const { at, ...expected } of one.bars ?? []) {
                const bar = drawn.at(at)!;
                const inMinutes = { from: bar.from * 120, to: bar.to * 120, level: bar.level };
                for (const [key, value] of Object.entries(expected)) {
                    expect(inMinutes[key as keyof typeof inMinutes], `bar ${at} ${key}`).toBeCloseTo(value);
                }
            }
        });
    }
});

describe('the answer as the contract has it', () => {
    for (const one of cases.parseRain) {
        it(`is ${one.expect}: ${one.name}`, () => {
            expect(parseRain(one.body)).toEqual(one.expect === 'read' ? one.body : null);
        });
    }
});

describe('the sentences', () => {
    for (const one of cases.sentences) {
        it(`says it: ${one.name}`, () => {
            const now = Date.parse(one.now);
            expect(panelSentence(i18n(one.locale), one.rain, now)).toBe(one.panel);
            if (one.chip !== undefined) expect(chipSentence(i18n(one.locale), one.rain!, now)).toBe(one.chip);
        });
    }

    it('has words for every case in the four languages', () => {
        for (const locale of Object.keys(LANGUAGES)) {
            for (const { name, rain, now } of cases.sentences) {
                const at = Date.parse(now);
                const words = [panelSentence(i18n(locale), rain, at), rain && chipSentence(i18n(locale), rain, at)];
                for (const sentence of words.filter(Boolean)) {
                    expect(sentence, `${locale} ${name}`).not.toMatch(/weather\.|\{|\}/);
                }
            }
        }
    });
});
