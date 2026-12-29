import { describe, expect, it } from 'vite-plus/test';
import { clearOf, freeGround, type Place } from '../../resources/js/map/room';

const margin = { left: 20, top: 20, right: 72, bottom: 20 };
const place = (left: number, top: number, right: number, bottom: number): Place => ({ left, top, right, bottom });

/** The box a line is put in, in the window. */
function box(host: Place, card: Place | null, pane: Place | null) {
    const room = freeGround(host, card, pane, margin);
    return place(host.left + room.left, host.top + room.top, host.right - room.right, host.bottom - room.bottom);
}

describe('the ground that no pane lies over (R38)', () => {
    it('is between the card and the controller on a phone and on a wide window', () => {
        const phone = box(place(0, 52, 390, 844), place(12, 64, 324, 178), place(12, 598, 378, 780));
        expect(phone).toEqual(place(20, 198, 318, 578));
        const wide = box(place(0, 56, 1440, 900), place(12, 68, 332, 182), place(448, 630, 993, 836));
        expect(wide).toEqual(place(20, 202, 1368, 610));
    });

    it('is beside the card and over a high pane: the trimmer on an iPad mini on its side', () => {
        const free = box(place(0, 56, 1133, 744), place(12, 68, 332, 134), place(294, 322, 839, 680));
        expect(free).toEqual(place(352, 76, 1061, 302));
    });

    it('is beside the panes in a low window, where they stand over each other at the left', () => {
        const free = box(place(0, 56, 800, 360), place(12, 68, 332, 130), place(12, 156, 412, 348));
        expect(free).toEqual(place(432, 76, 728, 304));
    });

    it('is the whole map but for the bar of a followed route', () => {
        expect(box(place(0, 52, 390, 844), null, place(12, 700, 378, 780))).toEqual(place(20, 72, 318, 680));
    });

    it('is beside the forecast and over the bar of a followed route', () => {
        const [host, forecast] = [place(0, 56, 1440, 900), place(12, 68, 432, 609)];
        expect(box(host, forecast, place(448, 760, 993, 836))).toEqual(place(452, 76, 1368, 740));
        // With no bar, over the credits’ line.
        expect(box(host, forecast, null)).toEqual(place(452, 76, 1368, 844));
    });

    it('gives the line more than half of a low map, whatever the margins', () => {
        // Over a phone's sheet: 130 px are free above the bar, and an outing's margins would take 88.
        const room = freeGround(place(0, 52, 390, 304), null, place(12, 182, 324, 240), {
            left: 64,
            top: 48,
            right: 120,
            bottom: 40,
        });
        expect(252 - room.top - room.bottom).toBeCloseTo(65);
        expect(room).toMatchObject({ left: 64, right: 120 });
    });

    it('leaves the forecast out of account where it leaves too little', () => {
        const pane = place(12, 320, 412, 378);
        const low = { host: place(0, 56, 844, 390), card: null, pane };
        expect(clearOf({ ...low, forecast: place(12, 68, 772, 308) }, margin)).toEqual(
            clearOf({ ...low, forecast: null }, margin),
        );
        const wide = { host: place(0, 56, 1440, 900), card: null, pane: place(448, 760, 993, 836) };
        expect(clearOf({ ...wide, forecast: place(12, 68, 432, 609) }, margin).left).toBe(452);
    });

    it('leaves something for the line however little there is', () => {
        const free = box(place(0, 52, 320, 300), place(12, 64, 254, 180), place(12, 150, 308, 280));
        expect(free.bottom - free.top).toBeCloseTo(24);
    });
});
