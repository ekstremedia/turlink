// The lists of what a file holds besides its line: waypoints and, beside a track, planned routes.
import { describe, expect, it, vi } from 'vite-plus/test';
import TripInspector from '../../resources/js/components/TripInspector.vue';
import TripPlaces from '../../resources/js/components/TripPlaces.vue';
import type { KeyPlace } from '../../resources/js/gpx/places';
import type { PlannedRoute, Waypoint } from '../../resources/js/gpx/track';
import type { Messages } from '../../resources/js/i18n';
import en from '../../lang/en.json';
import es from '../../lang/es.json';
import nb from '../../lang/nb.json';
import nn from '../../lang/nn.json';
import { fixtureTrack } from '../unit/support';
import { mountPage, mountVapor, nextTick } from './mount';

const place = (index: number, extra: Partial<Waypoint> = {}): Waypoint => ({
    lon: 8,
    lat: 61 + index / 1000,
    ele: null,
    name: `Punkt ${index}`,
    desc: null,
    sym: null,
    ...extra,
});
/** The component with no key places unless the test gives some. */
const mountPlaces = (props: Record<string, unknown>, options?: Parameters<typeof mountVapor>[2]) =>
    mountVapor(TripPlaces, { along: [], ...props }, options);
const items = (host: HTMLElement, list: string) =>
    // An entry is its icon, its name and what the file says about it, side by side: its text is those, one space apart.
    [...host.querySelectorAll(`[data-places="${list}"] li`)].map((item) =>
        [...item.children]
            .map((part) => part.textContent!.trim())
            .filter(Boolean)
            .join(' '),
    );

describe('TripPlaces', () => {
    it('reveals the map and puts focus back on the phone’s sheet handle for a file without a line', async () => {
        const track = await fixtureTrack('waypoints-only');
        const map = { focusPlace: vi.fn(() => true) };
        const onToggle = vi.fn();
        const host = mountPage(TripInspector, {
            name: 'Stops',
            track,
            map,
            suggestions: [],
            moreSuggestions: false,
            speedStyle: 'speed',
            open: true,
            onToggle,
        });
        host.querySelector<HTMLButtonElement>('[data-places="waypoints"] button')!.click();
        await nextTick();
        expect(map.focusPlace).toHaveBeenCalledExactlyOnceWith(track.waypoints[0], expect.any(MouseEvent));
        expect(onToggle).toHaveBeenCalledOnce();
        expect(document.activeElement).toBe(host.querySelector('[data-trip="details"]'));
    });

    it('shows the waypoint at its own location, independent of distance along a track', () => {
        const waypoint = place(4);
        const onWaypoint = vi.fn();
        const host = mountPlaces({ waypoints: [waypoint], routes: [], canShow: true, onWaypoint });
        const button = host.querySelector<HTMLButtonElement>('[data-places="waypoints"] button')!;
        expect(button.getAttribute('title')).toBe(nb['gpx.places.show']);
        button.click();
        expect(onWaypoint).toHaveBeenCalledExactlyOnceWith(waypoint, expect.any(MouseEvent));
        const waiting = mountPlaces({ waypoints: [waypoint], routes: [], canShow: false, onWaypoint });
        expect(waiting.querySelector<HTMLButtonElement>('[data-places="waypoints"] button')!.disabled).toBe(true);
    });

    it('lists the waypoints with their height and description where they have them', () => {
        const host = mountPlaces({
            waypoints: [place(1, { ele: 1200.4, desc: 'Open' }), place(2)],
            routes: [],
        });

        expect(host.querySelector('h2')!.textContent).toBe('Veipunkter');
        const [first, second] = items(host, 'waypoints');
        expect(first).toContain('Punkt 1');
        expect(first).toContain('1\u00a0200 m');
        expect(first).toContain('Open');
        expect(second).toBe('Punkt 2');
        expect(host.querySelector('[data-places="routes"]')).toBeNull();
    });

    it('gives a place with no name a name of its own, and writes a name as text, never as markup', () => {
        const host = mountPlaces({
            waypoints: [place(1, { name: null }), place(2, { name: '<b>Bru</b> & <i>ny</i>' })],
            routes: [],
        });

        expect(items(host, 'waypoints')).toEqual(['Veipunkt uten navn', '<b>Bru</b> & <i>ny</i>']);
        expect(host.querySelector('b, i')).toBeNull();
    });

    it('lists the planned routes beside a track with their length', () => {
        const routes: PlannedRoute[] = [
            { name: 'Plan A', distanceM: 4200, lonlat: new Float64Array() },
            { name: null, distanceM: 800, lonlat: new Float64Array() },
        ];
        const host = mountPlaces({ waypoints: [], routes });

        expect(host.querySelector('h2')!.textContent).toBe('Planlagte ruter');
        expect(items(host, 'routes')).toEqual(['Plan A 4,2 km', 'Rute uten navn 800 m']);
        expect(host.querySelector('[data-places="waypoints"]')).toBeNull();
    });

    it('writes at most 100 waypoints and says how many more the map shows', () => {
        const many = Array.from({ length: 2503 }, (_, i) => place(i));
        const host = mountPlaces({ waypoints: many, routes: [] });

        expect(items(host, 'waypoints')).toHaveLength(100);
        expect(host.querySelector('[data-places="waypoints"] p')!.textContent!.trim()).toBe(
            '… og 2\u00a0403 til. Alle vises på kartet.',
        );
    });

    it('says nothing about more at exactly 100', () => {
        const host = mountPlaces({ waypoints: Array.from({ length: 100 }, (_, i) => place(i)), routes: [] });

        expect(items(host, 'waypoints')).toHaveLength(100);
        expect(host.querySelector('[data-places="waypoints"] p')).toBeNull();
    });

    it('has nothing in the page when there is nothing to list', () => {
        const host = mountPlaces({ waypoints: [], routes: [] });

        expect(host.querySelector('section')).toBeNull();
    });

    describe('the key places along the trip', () => {
        const along: KeyPlace[] = [
            { kind: 'start', index: 0, distanceM: 0 },
            { kind: 'peak', index: 40, distanceM: 6300 },
            { kind: 'finish', index: 90, distanceM: 12400 },
        ];

        it('has a row for the start, the highest point and the finish, each with its distance', () => {
            const host = mountPlaces({ waypoints: [], routes: [], along });

            expect(host.querySelector('[data-places="along"] h2')!.textContent).toBe(nb['gpx.places.along']);
            const rows = [...host.querySelectorAll<HTMLButtonElement>('[data-places="along"] button')];
            expect(rows.map((row) => row.dataset.place)).toEqual(['start', 'peak', 'finish']);
            expect(rows.map((row) => row.type)).toEqual(['button', 'button', 'button']);
            // The name and the distance are two elements side by side: their text is those, one space apart.
            expect(
                rows.map((row) =>
                    [...row.querySelectorAll('span, small')].map((part) => part.textContent!.trim()).join(' '),
                ),
            ).toEqual(['Start 0 m', 'Høyeste punkt 6,3 km', 'Slutt 12,4 km']);
        });

        it('says where a row goes when it is pressed, in metres from the start', () => {
            const go = vi.fn();
            const host = mountPlaces({ waypoints: [], routes: [], along, onGo: go });

            host.querySelector<HTMLButtonElement>('[data-place="peak"]')!.click();
            host.querySelector<HTMLButtonElement>('[data-place="finish"]')!.click();

            expect(go.mock.calls).toEqual([[6300], [12400]]);
        });

        it('has no row for the highest point when the trip has no heights', () => {
            const host = mountPlaces({ waypoints: [], routes: [], along: [along[0]!, along[2]!] });

            expect([...host.querySelectorAll<HTMLElement>('[data-place]')].map((row) => row.dataset.place)).toEqual([
                'start',
                'finish',
            ]);
            expect(host.textContent).not.toContain(nb['gpx.totals.highest']);
        });

        it('is written in all four languages', () => {
            for (const messages of [nb, nn, en, es]) {
                const host = mountPlaces({ waypoints: [], routes: [], along }, { messages: messages as Messages });
                expect(host.querySelector('[data-places="along"] h2')!.textContent).toBe(messages['gpx.places.along']);
                expect([...host.querySelectorAll('[data-place] span')].map((part) => part.textContent!.trim())).toEqual(
                    [messages['gpx.places.start'], messages['gpx.totals.highest'], messages['gpx.places.finish']],
                );
            }
        });
    });

    it('lists the waypoints the core read from a file, and speaks the page’s language', async () => {
        const { waypoints, routes } = await fixtureTrack('waypoints');
        const host = mountPlaces({ waypoints, routes }, { locale: 'en', messages: en });

        expect(host.querySelector('h2')!.textContent).toBe('Waypoints');
        expect(items(host, 'waypoints')).toHaveLength(5);
        // The names that needed escaping in the file arrive as the text they are.
        expect(items(host, 'waypoints').some((text) => text.includes('Rast & mat'))).toBe(true);
        expect(items(host, 'waypoints').some((text) => text.includes('Bru <ny>'))).toBe(true);
    });
});
