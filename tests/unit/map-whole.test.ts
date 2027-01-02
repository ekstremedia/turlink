// "Show the whole route" in the editor (`map/whole.ts`): what is framed, and clear of what, over a fake map and made-up tools.
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { roomInEditor, showWhole, wholeBounds } from '../../resources/js/map/whole';
import { openDrawn, trackFromGpx } from './support';

/** A line, a planned route to the east of it and places to the north and the west: each one widens the box. */
const everything = await trackFromGpx(
    `<gpx version="1.1"><wpt lat="61.60" lon="8.80"/><wpt lat="61.51" lon="8.70"/>
     <rte><rtept lat="61.50" lon="8.95"/><rtept lat="61.45" lon="8.90"/></rte>
     <trk><trkseg><trkpt lat="61.50" lon="8.80"/><trkpt lat="61.52" lon="8.85"/></trkseg></trk></gpx>`,
);
const placesOnly = await trackFromGpx(`<gpx version="1.1"><wpt lat="61.60" lon="8.80"/></gpx>`);
const nothing = (await openDrawn()).track();

/** An element that the layout puts at `left`, `top` with a size, as `room.ts` reads it. */
function laid(element: HTMLElement, left: number, top: number, width: number, height: number) {
    for (const [key, value] of Object.entries({
        offsetLeft: left,
        offsetTop: top,
        offsetWidth: width,
        offsetHeight: height,
        offsetParent: null,
    }))
        Object.defineProperty(element, key, { configurable: true, value });
    return element;
}

/** A desktop's map of 1000 by 600 px with the dock at its foot and a column of tools at each side. */
function host() {
    const map = laid(document.createElement('div'), 0, 0, 1000, 600);
    const put = (html: string, left: number, top: number, width: number, height: number) => {
        const holder = document.createElement('div');
        holder.innerHTML = html;
        map.append(laid(holder.firstElementChild as HTMLElement, left, top, width, height));
    };
    put('<div class="drawing-dock"></div>', 150, 500, 700, 60);
    put('<div class="point-dock"></div>', 10, 40, 56, 420);
    put('<div class="kart3d-rail"></div>', 934, 60, 56, 400);
    return { map, put };
}

function fakeMap({ pitch = 0, bearing = 30 } = {}) {
    return {
        getPitch: () => pitch,
        getBearing: () => bearing,
        cameraForBounds: vi.fn(() => ({ center: [8.8, 61.5] as [number, number], zoom: 12, bearing })),
        fitBounds: vi.fn(),
        easeTo: vi.fn(),
    };
}

const still = (reduced: boolean) => vi.stubGlobal('matchMedia', () => ({ matches: reduced }));
afterEach(() => void vi.unstubAllGlobals());

describe('what the whole route is', () => {
    it('holds the line, the other routes of the file and every place', () => {
        expect(wholeBounds(everything)).toEqual([8.7, 61.45, 8.95, 61.6]);
    });

    it('is the places of a file with no line, and nothing of an empty drawing', () => {
        expect(wholeBounds(placesOnly)).toEqual([8.8, 61.6, 8.8, 61.6]);
        expect(wholeBounds(nothing)).toBeNull();
    });
});

describe('the room for it', () => {
    it('keeps clear of the dock and of the tools at both sides', () => {
        const { left, right, top, bottom } = roomInEditor(host().map);

        expect(left).toBe(66 + 28);
        expect(right).toBe(1000 - 934 + 28);
        expect(top).toBe(28);
        expect(bottom).toBe(100 + 28);
    });

    it('leaves out the tools that are away, and clears the bar and the button for the panels at the top', () => {
        const { map, put } = host();
        map.querySelector('.point-dock')!.setAttribute('inert', '');
        put('<div class="map-history"></div>', 54, 12, 200, 50);
        put('<button class="panels-back"></button>', 880, 12, 108, 44);

        const room = roomInEditor(map);

        expect(room.left).toBe(28);
        expect(room.top).toBe(62 + 28);
    });
});

describe('the camera', () => {
    it('fits the flat map at the turn it has, as the person’s own move', () => {
        still(false);
        const map = fakeMap();

        showWhole(map as never, host().map, everything);

        expect(map.fitBounds).toHaveBeenCalledExactlyOnceWith(
            [8.7, 61.45, 8.95, 61.6],
            expect.objectContaining({ bearing: 30, maxZoom: 16, duration: 320 }),
            { originalEvent: expect.any(Event) },
        );
        expect(map.easeTo).not.toHaveBeenCalled();
    });

    it('stands farther out over a tilted map, and does not move it for somebody who asked for no motion', () => {
        still(true);
        const map = fakeMap({ pitch: 60 });

        showWhole(map as never, host().map, everything);

        expect(map.cameraForBounds).toHaveBeenCalledWith(
            [8.7, 61.45, 8.95, 61.6],
            expect.objectContaining({ bearing: 30 }),
        );
        const [camera, about] = map.easeTo.mock.calls[0]!;
        expect(camera.zoom).toBeCloseTo(12 - Math.log2(1 + Math.sin(Math.PI / 3) / 3), 10);
        expect(camera).toMatchObject({ bearing: 30, duration: 0 });
        expect(camera).not.toHaveProperty('pitch');
        expect(about).toEqual({ originalEvent: expect.any(Event) });
        expect(map.fitBounds).not.toHaveBeenCalled();
    });

    it('stays with nothing to show', () => {
        const map = fakeMap();

        showWhole(map as never, host().map, nothing);

        expect(map.fitBounds).not.toHaveBeenCalled();
        expect(map.easeTo).not.toHaveBeenCalled();
    });
});
