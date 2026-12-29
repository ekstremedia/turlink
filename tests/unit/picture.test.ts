// Privacy must be enforced in the artwork, even when an Android file marks its exact endpoints.
import { describe, expect, it } from 'vite-plus/test';
import { canPrint, lineSvg, visibleLine } from '../../resources/js/gpx/picture';
import { trackFromGpx } from './support';
import { haversine } from './record-support';

const point = (i: number) => `lat="${60 + i * 0.001}" lon="10"`;
const walk = async () =>
    trackFromGpx(`<gpx version="1.1">
    ${[0, 4, 5, 9].map((i) => `<wpt ${point(i)}><name>Secret${i}</name></wpt>`).join('')}
    <trk><trkseg>${Array.from({ length: 10 }, (_, i) => `<trkpt ${point(i)}><ele>${100 + i}</ele></trkpt>`).join('')}</trkseg></trk></gpx>`);
describe('picture export', () => {
    it('cuts both ends before projecting, omits private places and escapes the optional caption', async () => {
        const track = await walk();
        const cut = visibleLine(track, 200, haversine, new Set(['60.005,10']))!;
        expect(cut.runs).toEqual([[2, 3, 4, 5, 6, 7]]);
        expect(cut.stops).toHaveLength(1);
        const svg = lineSvg(track, cut, 'A < B & C');
        expect(svg).toContain('A &lt; B &amp; C');
        expect(svg).not.toContain('Secret');
        expect(svg.match(/<circle /g)).toHaveLength(1);
        expect(svg).not.toMatch(/(?:latitude|longitude|<metadata|<trkpt|<script)/);
        expect(lineSvg(track, cut, '')).not.toContain('<text');
        expect(visibleLine(track, 0, haversine)?.stops).toHaveLength(4);
        expect(visibleLine(track, 500, haversine)).toBeNull();
    });
    it('refuses an unknown or satellite background and accepts the ordinary outdoor style', () => {
        const style = (extra: Record<string, unknown>) =>
            ({ getStyle: () => ({ sources: { basemap: { type: 'vector' }, ...extra } }) }) as unknown as Parameters<
                typeof canPrint
            >[0];
        expect(canPrint(undefined)).toBe(false);
        expect(canPrint(style({ terrain: { type: 'raster-dem' } }))).toBe(true);
        expect(canPrint(style({ satellite: { type: 'raster' } }))).toBe(false);
        expect(canPrint(style({ other: { type: 'raster' } }))).toBe(false);
    });
});
