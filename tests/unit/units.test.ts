// The one module that writes units: boundaries, the language's own numbers and words, and the
// seam for another system.
import { describe, expect, it } from 'vite-plus/test';
import { createI18n } from '../../resources/js/i18n';
import { figureParts, formattersFor, metric, type UnitSystem } from '../../resources/js/units';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';

const units = (locale: string, messages: Record<string, string>) =>
    formattersFor(createI18n(() => ({ locale, messages })));

describe('metric formatters in Bokmål', () => {
    const { distance, height, duration } = units('nb', nb);

    it('writes distances in metres below a kilometre and in kilometres from it', () => {
        expect(distance(0)).toBe('0 m');
        expect(distance(850.4)).toBe('850 m');
        expect(distance(999.4)).toBe('999 m');
        // 999.6 m is 1000 m once rounded, and reads as a kilometre, not "1000 m".
        expect(distance(999.6)).toBe('1 km');
        expect(distance(1000)).toBe('1 km');
    });

    it('keeps two decimals under ten kilometres and one above, with no trailing zero', () => {
        expect(distance(9520)).toBe('9,52 km');
        expect(distance(5000)).toBe('5 km');
        expect(distance(13009.3)).toBe('13 km');
        expect(distance(13060)).toBe('13,1 km');
        expect(distance(140_040)).toBe('140 km');
    });

    it('writes whole metres of height, with the language’s grouping', () => {
        expect(height(984.4)).toBe('984 m');
        expect(height(1650.6)).toBe('1\u00a0651 m');
        // Intl writes a real minus sign.
        expect(height(-12.4)).toBe('\u221212 m');
    });

    it('writes a change with its sign, a true minus for less, and no sign for nothing', () => {
        const { distanceChange, heightChange } = units('nb', nb);

        expect(distanceChange(-3000)).toBe('\u22123 km');
        expect(distanceChange(+850.4)).toBe('+850 m');
        expect(distanceChange(-12.4)).toBe('\u221212 m');
        expect(heightChange(-85.2)).toBe('\u221285 m');
        expect(heightChange(+1650.6)).toBe('+1\u00a0651 m');
        // A change that rounds to nothing is not "+0" or "−0": there is nothing to say a direction of.
        expect(heightChange(0)).toBe('0 m');
        expect(heightChange(-0.3)).toBe('0 m');
        expect(distanceChange(0.2)).toBe('0 m');
        expect(units('en', en).distanceChange(-3000)).toBe('\u22123 km');
        expect(units('es', es).heightChange(12)).toBe('+12 m');
    });

    it('writes a change in a duration as it does the others', () => {
        const { durationChange } = units('nb', nb);

        expect(durationChange(-1000)).toBe('\u221217 min');
        expect(durationChange(9056)).toBe('+2 t 31 min');
        expect(durationChange(-0.3)).toBe('0 s');
    });

    it('writes durations as seconds, minutes, or hours and minutes', () => {
        expect(duration(0)).toBe('0 s');
        expect(duration(45)).toBe('45 s');
        // 59.6 s is a minute once rounded.
        expect(duration(59.6)).toBe('1 min');
        expect(duration(60)).toBe('1 min');
        expect(duration(12 * 60 + 29)).toBe('12 min');
        expect(duration(3599)).toBe('1 t 0 min');
        expect(duration(9056)).toBe('2 t 31 min');
        expect(duration(100 * 3600)).toBe('100 t 0 min');
    });
});

describe('speed, pace and the sensors in Bokmål', () => {
    const { speed, pace, count, heartRate, cadence, temperature, measure } = units('nb', nb);

    it('writes a speed in kilometres an hour, with one decimal and no trailing zero', () => {
        // 1.4 m/s is 5.04 km/h; 2.5 m/s is exactly 9 km/h.
        expect(speed(1.4, 'speed')).toBe('5 km/t');
        expect(speed(1.5, 'speed')).toBe('5,4 km/t');
        expect(speed(2.5, 'speed')).toBe('9 km/t');
        expect(speed(0, 'speed')).toBe('0 km/t');
    });

    it('writes the same speed as a pace in minutes and seconds a kilometre', () => {
        // 1000 / 60 / 3 m/s = 5:33; 1 m/s is 16:40.
        expect(speed(3, 'pace')).toBe('5:33 min/km');
        expect(speed(1, 'pace')).toBe('16:40 min/km');
        expect(pace(5.5)).toBe('5:30 min/km');
    });

    it('names the unit alone for a choice’s label, the same unit the figures are written in', () => {
        const { speedUnit } = units('nb', nb);

        expect([speedUnit('speed'), speedUnit('pace')]).toEqual(['km/t', 'min/km']);
        expect(units('en', en).speedUnit('speed')).toBe('km/h');
        expect(units('nn', nn).speedUnit('speed')).toBe('km/t');
        expect(speed(1.5, 'speed').endsWith(speedUnit('speed'))).toBe(true);
        expect(speed(3, 'pace').endsWith(speedUnit('pace'))).toBe(true);
    });

    it('never writes 5:60: a pace is rounded to whole seconds before it is split', () => {
        // 5 min 59.7 s a kilometre.
        expect(pace(5 + 59.7 / 60)).toBe('6:00 min/km');
        expect(pace(5 + 59.4 / 60)).toBe('5:59 min/km');
    });

    it('has no pace for standing still, and says so in words', () => {
        expect(speed(0, 'pace')).toBe('står stille');
        expect(speed(-1, 'pace')).toBe('står stille');
    });

    it('writes counts with the language’s grouping, and sensors in whole numbers or one decimal', () => {
        expect(count(2820)).toBe('2\u00a0820');
        expect(count(0)).toBe('0');
        expect(heartRate(141.6)).toBe('142 slag/min');
        expect(cadence(81.4)).toBe('81 per min');
        expect(temperature(9.44)).toBe('9,4 °C');
        expect(temperature(-3)).toBe('\u22123 °C');
    });

    it('writes a graph’s value by its kind, so a graph needs no unit of its own', () => {
        expect(measure('height', 1650.6)).toBe('1\u00a0651 m');
        expect(measure('speed', 1.5)).toBe('5,4 km/t');
        expect(measure('pace', 5.5)).toBe('5:30 min/km');
        expect(measure('heartRate', 120)).toBe('120 slag/min');
        expect(measure('cadence', 80)).toBe('80 per min');
        expect(measure('temperature', 12.25)).toBe('12,3 °C');
    });
});

describe('in the other languages', () => {
    it('uses their own decimal mark, grouping and hour word', () => {
        expect(units('en', en).distance(9520)).toBe('9.52 km');
        expect(units('en', en).height(1650.6)).toBe('1,651 m');
        expect(units('en', en).duration(9056)).toBe('2 h 31 min');
        expect(units('nn', nn).distance(9520)).toBe('9,52 km');
        expect(units('nn', nn).duration(9056)).toBe('2 t 31 min');
        expect(units('es', es).distance(9520)).toBe('9,52 km');
        expect(units('es', es).duration(9056)).toBe('2 h 31 min');
    });

    it('writes speed, pace and sensors with their own words', () => {
        expect(units('en', en).speed(1.5, 'speed')).toBe('5.4 km/h');
        expect(units('en', en).speed(0, 'pace')).toBe('standing still');
        expect(units('en', en).heartRate(120)).toBe('120 bpm');
        expect(units('nn', nn).speed(1.5, 'speed')).toBe('5,4 km/t');
        expect(units('nn', nn).heartRate(120)).toBe('120 slag/min');
        expect(units('es', es).speed(1.5, 'speed')).toBe('5,4 km/h');
        expect(units('es', es).heartRate(120)).toBe('120 ppm');
        expect(units('es', es).speed(3, 'pace')).toBe('5:33 min/km');
    });
});

describe('another system', () => {
    it('is chosen in one place: a unit system is all a component would need to change', () => {
        const english = metric.formatters(createI18n(() => ({ locale: 'en', messages: en })));
        const miles: UnitSystem = {
            name: 'imperial',
            formatters: () => ({
                ...english,
                distance: (m) => `${(m / 1609.344).toFixed(1)} mi`,
                height: (m) => `${Math.round(m * 3.28084)} ft`,
                speedUnit: (style) => (style === 'pace' ? 'min/mi' : 'mph'),
            }),
        };
        const formatters = formattersFor(
            createI18n(() => ({ locale: 'en', messages: en })),
            miles,
        );

        expect(formatters.distance(16093.44)).toBe('10.0 mi');
        expect(formatters.height(100)).toBe('328 ft');
        // The unit of a speed choice is the system's, with no text of the languages to change.
        expect([formatters.speedUnit('speed'), formatters.speedUnit('pace')]).toEqual(['mph', 'min/mi']);
    });
});

describe('figureParts', () => {
    it('splits a figure into its numbers and its units, so the page can set the unit small', () => {
        const parts = (figure: string) => figureParts(figure).map((part) => [part.text, part.unit]);

        expect(parts('14,5 km')).toEqual([
            ['14,5 ', false],
            ['km', true],
        ]);
        expect(parts('6 t 12 min')).toEqual([
            ['6 ', false],
            ['t', true],
            [' 12 ', false],
            ['min', true],
        ]);
        expect(parts('5:30 min/km')).toEqual([
            ['5:30 ', false],
            ['min/km', true],
        ]);
        expect(parts('1 414 m')).toEqual([
            ['1 414 ', false],
            ['m', true],
        ]);
    });

    it('gives back the same text however it is split, and a figure with no unit as one number', () => {
        for (const figure of ['14,5 km', '6 t 12 min', '5:30 min/km', '0 m', '12']) {
            expect(
                figureParts(figure)
                    .map((part) => part.text)
                    .join(''),
            ).toBe(figure);
        }
        expect(figureParts('12')).toEqual([{ text: '12', unit: false }]);
    });
});
