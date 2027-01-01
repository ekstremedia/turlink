// Where the map has detail (Norway, with Svalbard and Jan Mayen) and the words of kart3d's controls in
// the four languages. Both are plain data and functions, so no map is needed.
import { nb as kartNb, en as kartEn } from 'kart3d/route';
import { describe, expect, it } from 'vite-plus/test';
import { inNorway, mostlyOutsideNorway } from '../../resources/js/map/coverage';
import { kartStrings, nameMap, translated, tripStrings } from '../../resources/js/map/strings';
import { builtTrack, fixtureTrack, trackFromGpx, trackOf } from './support';

describe('inNorway', () => {
    it.each([
        ['Gjende, Jotunheimen', 8.79, 61.5],
        ['Oslo', 10.75, 59.91],
        ['Bergen', 5.32, 60.39],
        ['Trondheim', 10.4, 63.43],
        ['Tromsø', 18.96, 69.65],
        ['Kirkenes', 30.05, 69.73],
        ['Lindesnes', 7.05, 57.98],
        ['Longyearbyen, Svalbard', 15.63, 78.22],
        ['Jan Mayen', -8.5, 71.0],
        // Places by the eastern border, where the line bulges furthest into Sweden.
        ['Lierne', 13.6, 64.45],
        ['Sørli', 13.73, 64.24],
        ['eastern Børgefjell', 13.6, 65.3],
        ['the border near 65.1 N', 14.1, 65.1],
        ['Røros', 11.39, 62.57],
        ['Storlien side of the border, at Sylan', 12.2, 63.0],
        ['Narvik', 17.43, 68.44],
        ['Treriksrøysa, the three-country cairn', 20.54, 69.06],
        ['Pasvik', 29.5, 69.4],
    ])('%s is in', (_name, lon, lat) => {
        expect(inNorway(lon, lat)).toBe(true);
    });

    it.each([
        ['Madrid', -3.7, 40.42],
        ['Sierra de Guadarrama', -3.95, 40.85],
        ['Stockholm', 18.07, 59.33],
        ['Copenhagen', 12.57, 55.68],
        ['Helsinki', 24.94, 60.17],
        ['Aberdeen', -2.1, 57.15],
        ['Reykjavik', -21.9, 64.15],
        ['the North Sea, off Bergen', 0.0, 60.4],
        ['Murmansk', 33.1, 68.97],
        ['Östersund', 14.64, 63.18],
        ['Storuman, Sweden', 17.1, 65.1],
        ['Kiruna', 20.23, 67.86],
        ['Umeå', 20.26, 63.83],
        ['Rovaniemi', 25.73, 66.5],
        ['Tallinn', 24.75, 59.44],
        ['Lund', 13.19, 55.7],
    ])('%s is out', (_name, lon, lat) => {
        expect(inNorway(lon, lat)).toBe(false);
    });
});

describe('mostlyOutsideNorway', () => {
    /** A trip of `inside` points in Norway (Jotunheimen) followed by `outside` points in Sweden (Dalarna). */
    const mixed = (inside: number, outside: number): ReturnType<typeof trackOf> =>
        trackOf([
            [
                ...Array.from({ length: inside }, (_, i): [number, number, number] => [8.79 + i * 1e-4, 61.5, 1000]),
                ...Array.from({ length: outside }, (_, i): [number, number, number] => [14.0 + i * 1e-4, 61.0, 400]),
            ],
        ]);

    it('is true for a trip in Spain and false for the example trips in Norway', async () => {
        expect(mostlyOutsideNorway(await fixtureTrack('spain'))).toBe(true);
        for (const name of ['jotunheimen', 'meridian-line', 'loop', 'out-and-back', 'two-segments']) {
            expect(mostlyOutsideNorway(await fixtureTrack(name)), name).toBe(false);
        }
    });

    it('is decided by the larger part of the trip: outside only when more than half the points are', async () => {
        expect(mostlyOutsideNorway(await mixed(60, 40))).toBe(false);
        expect(mostlyOutsideNorway(await mixed(50, 50))).toBe(false);
        expect(mostlyOutsideNorway(await mixed(49, 51))).toBe(true);
        expect(mostlyOutsideNorway(await mixed(0, 100))).toBe(true);
    });

    it('looks at no more than 200 places, evenly spread, so a long track costs no more', async () => {
        // 10,000 points, the first 6,000 in Norway: the share is the same whatever the sampling does with the count.
        expect(mostlyOutsideNorway(await mixed(6000, 4000))).toBe(false);
        expect(mostlyOutsideNorway(await mixed(4000, 6000))).toBe(true);
    });

    it('does not mistake a trip with no points for one outside Norway', () => {
        expect(mostlyOutsideNorway(builtTrack([[]]))).toBe(false);
    });

    it('looks at the waypoints of a file that has no line, since they are all it shows', async () => {
        const places = (lon: number, lat: number) =>
            `<?xml version="1.0"?><gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">` +
            `<wpt lat="${lat}" lon="${lon}"/><wpt lat="${lat + 0.01}" lon="${lon}"/></gpx>`;

        expect(mostlyOutsideNorway(await trackFromGpx(places(8.79, 61.5)))).toBe(false);
        expect(mostlyOutsideNorway(await trackFromGpx(places(-3.95, 40.85)))).toBe(true);
        // And the committed file of waypoints only, which is in Jotunheimen.
        expect(mostlyOutsideNorway(await fixtureTrack('waypoints-only'))).toBe(false);
    });
});

describe('a map of our own', () => {
    it('has its name and that of its credits in the page’s language, and again when the language changes', () => {
        const host = document.createElement('div');
        // What MapLibre makes, with the names it gives in every language.
        host.innerHTML =
            '<canvas class="maplibregl-canvas" aria-label="Map"></canvas><details><summary class="maplibregl-ctrl-attrib-button" title="Toggle attribution" aria-label="Toggle attribution"></summary></details>';
        const credits = host.querySelector('summary')!;
        for (const [locale, map, button] of [
            ['nb', 'Kart', 'Kartdata'],
            ['nn', 'Kart', 'Kartdata'],
            ['en', 'Map', 'Map data'],
            ['es', 'Mapa', 'Datos del mapa'],
        ]) {
            nameMap(host, locale!);
            expect(host.querySelector('canvas')!.getAttribute('aria-label')).toBe(map);
            expect([credits.title, credits.getAttribute('aria-label')]).toEqual([button, button]);
        }
    });

    it('needs no credits button: satellite pictures have their credits written out', () => {
        const host = document.createElement('div');
        host.innerHTML = '<canvas class="maplibregl-canvas"></canvas>';
        nameMap(host, 'es');
        expect(host.querySelector('canvas')!.getAttribute('aria-label')).toBe('Mapa');
    });
});

describe('the words of the controls', () => {
    it('hold every key kart3d’s Bokmål does, in Nynorsk and in Spanish, none of them empty', () => {
        for (const [language, strings] of Object.entries(translated)) {
            expect(Object.keys(strings).sort(), language).toEqual(Object.keys(kartNb).sort());
            for (const [key, value] of Object.entries(strings)) expect(value, `${language}.${key}`).not.toBe('');
        }
    });

    it('are kart3d’s own for Bokmål and English, ours for Nynorsk and Spanish, Bokmål for anything else', () => {
        expect(kartStrings('nb')).toEqual(kartNb);
        expect(kartStrings('en')).toEqual(kartEn);
        expect(kartStrings('nn').play).toBe('Spel av');
        expect(kartStrings('es').play).toBe('Reproducir');
        expect(kartStrings('de')).toEqual(kartNb);
    });

    // WCAG 3.3.2: on a trip's map one finger and the plain wheel scroll the page (`cooperateWithPage`).
    it('say of a trip’s map that it takes two fingers, or Ctrl with the wheel', () => {
        for (const locale of ['nb', 'nn', 'en', 'es']) {
            const [trip, kart] = [tripStrings(locale), kartStrings(locale)];
            const changed = Object.keys(kart).filter(
                (key) => trip[key as keyof typeof trip] !== kart[key as keyof typeof kart],
            );
            expect(changed.sort(), locale).toEqual(['helpMouseWheel', 'helpTouchDrag', 'helpTouchTilt']);
            expect(trip.helpMouseWheel, locale).toMatch(/Ctrl.*⌘/);
        }
        expect(tripStrings('nb').helpTouchDrag).toContain('to fingre');
        expect(tripStrings('de')).toEqual(tripStrings('nb'));
    });

    it('are copies: changing one language does not change the next call', () => {
        kartStrings('nb').play = 'changed';
        expect(kartStrings('nb').play).toBe(kartNb.play);
    });
});
