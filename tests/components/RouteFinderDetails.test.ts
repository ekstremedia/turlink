// The body of a route card. A marked route can gain a profile after it opens, without changing the current selection.
import { id, press, preview, settle, text } from './route-finder-support';
import { describe, expect, it, vi } from 'vite-plus/test';
import { reactive } from 'vue';
import RoutePreview from '../../resources/js/components/routes/RoutePreview.vue';
import { mountVapor, nextTick } from './mount';

const terrain = { heights: [104, 373, 338], climb: 270, estimate: '2 t 20 min' };
function open(route: object = {}, props: object = {}, sections?: object[]) {
    const state = reactive({
        preview: {
            ...preview({
                length_m: 7600,
                follow: true,
                follow_reason: undefined,
                restrictions: [],
                road_m: 90,
                ...route,
            }),
            sections,
        },
        part: null as number | null,
        selected: null,
        allowed: false,
        previewStatus: 'ready',
    });
    const choosePart = vi.fn((part: number) => (state.part = part));
    const host = mountVapor(RoutePreview, {
        embedded: true,
        model: { state, choosePart },
        position: null,
        sentence: '',
        followable: true,
        followed: false,
        said: '',
        visible: true,
        view: { live: () => null },
        may: async () => true,
        ...props,
    });
    host.className = 'route-panel';
    const title = document.createElement('h2');
    title.dataset.testid = 'route-preview-title';
    title.tabIndex = -1;
    host.prepend(title);
    return { host, choosePart, title };
}

describe('the opened route', () => {
    it('leaves the head to the card and puts More beside Follow and one report link beside messages', async () => {
        const { host } = open({}, terrain);
        await settle();
        expect(host.querySelectorAll('h2')).toHaveLength(1);
        expect(id(host, 'route-follow')!.nextElementSibling).toBe(id(host, 'route-more'));
        expect(id(id(host, 'route-messages')!, 'route-report-signin')!.getAttribute('href')).toBe('/logg-inn');
        expect(id(host, 'route-more-report')).toBeNull();
        expect(text(host, 'route-details-length')).toContain('7,6 km');
        expect(text(host, 'route-details-ascent')).toContain('270 m');
        expect(text(host, 'route-details-time')).toContain('2 t 20 min');
        expect(text(id(host, 'route-credit')!, 'route-details-road')).toContain('90 m');
        const order = ['details', 'profile', 'follow', 'messages', 'follow-note', 'credit'].map((part) =>
            id(host, 'route-' + part)!,
        );
        for (const [i, part] of order.slice(1).entries())
            expect(order[i]!.compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('labels the ends and peak and interpolates a distance and height at the cursor', async () => {
        const { host } = open({}, terrain);
        const graph = id(host, 'route-profile')!;
        expect(text(host, 'route-profile')).toContain('104 m');
        expect(text(host, 'route-profile')).toContain('338 m');
        expect(text(graph, 'route-profile-readout')).toBe('373 m');
        const handle = id(graph, 'route-profile-handle') as HTMLInputElement;
        handle.value = '250';
        handle.dispatchEvent(new Event('input'));
        await nextTick();
        expect(text(graph, 'route-profile-readout')).toBe('1,90 km · 239 m');
        expect(handle.getAttribute('aria-valuetext')?.replace(/\s+/g, ' ')).toBe('1,90 km · 239 m');
    });

    it.each([
        ['no terrain', {}, {}],
        ['unavailable heights', {}, { ...terrain, heights: [100, Number.NaN] }],
        ['a network', { shape: 'network', mapped_m: 7600 }, terrain],
    ])('omits the chart, climb and time for %s', (_, route, props) => {
        const { host } = open(route, props);
        expect(text(host, 'route-details-length')).toContain('7,6 km');
        expect(id(host, 'route-profile')).toBeNull();
        expect(id(host, 'route-details-ascent')).toBeNull();
        expect(id(host, 'route-details-time')).toBeNull();
    });

    it('orders parts by their label, keeping the section id for selection and returning focus to the card', async () => {
        const sections = [2, 1].map((position, section) => ({
            section,
            position,
            length_m: 300,
            follow: true,
            shape: 'line',
            lines: preview().preview.lines,
        }));
        const { host, choosePart, title } = open({ shape: 'sections', sections: 2 }, terrain, sections);
        const first = id(host, 'route-part-1')!;
        expect(text(host, 'route-part-1')).toContain('Del 1');
        expect(id(host, 'route-parts')!.firstElementChild!.contains(first)).toBe(true);
        await press(first);
        expect(choosePart).toHaveBeenCalledWith(1);
        expect(document.activeElement).toBe(title);
        expect(text(host, 'route-details-length')).toContain('300 m');
        expect(id(host, 'route-profile')).not.toBeNull();
    });
});
