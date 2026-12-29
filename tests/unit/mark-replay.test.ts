// Synthetic coordinates and a linear test ruler make timestamp and distance errors visible independently.
import { describe, expect, it } from 'vite-plus/test';
import { localPreview } from '../../resources/js/mark/access';
import { selection, replay } from '../../resources/js/mark/replay';
import type { Metres } from '../../resources/js/record/types';

const trip = {
    access: 'friend',
    uuid: '2a99e611-abb4-4cf5-ba52-ef3279babb14',
    owner: { username: 'mark_skog' },
    cut: { start_m: 200, end_m: 200, empty: false },
    gpx: false,
    ended_at_ms: 200000,
};
const track = { count: 4, lon: [0, 1, 3, 14], lat: [0, 0, 0, 0], t: [0, 10000, 40000, 150000], starts: [] };
const row = selection(trip)!;
const ruler: Metres = (a, b) => Math.abs(a.lon - b.lon) * 14;
describe('Mark replay', () => {
    it('starts halfway by metres, shows all travelled ground and only the last simulated minute as the tail', () => {
        const path = replay({ mark_preview: true, trip, track }, row, ruler)!;
        expect(path.frame(0)).toEqual({
            pick: [7, 0],
            head: [],
            trail: [
                [
                    [0, 0],
                    [1, 0],
                    [3, 0],
                    [7, 0],
                ],
            ],
            tail: [
                [
                    [1 + 2 / 3, 0],
                    [3, 0],
                    [7, 0],
                ],
            ],
        });
        const later = path.frame(25000);
        expect(later.pick).toEqual([9.5, 0]);
        expect(later.tail).toEqual([
            [
                [3.5, 0],
                [9.5, 0],
            ],
        ]);
        expect((later.tail[0][1][0] - later.tail[0][0][0]) * 14).toBe(84);
        expect(path.frame(70000).pick).toEqual([14, 0]);
        expect(path.frame(80000).pick).toEqual([13, 0]);
        expect(path.frame(80000).tail).toEqual([
            [
                [9, 0],
                [14, 0],
            ],
        ]);
        expect(path.frame(225000).pick).toEqual([0.5, 0]);
    });
    it('never adds a gap to the length or bridges it in the trail, recent line or pick', () => {
        const path = replay(
            { mark_preview: true, trip, track: { ...track, lon: [1, 5, 70, 72], starts: [2] } },
            row,
            ruler,
        )!;
        expect(path.frame(0).pick).toEqual([4, 0]);
        expect(path.frame(10000).pick).toEqual([5, 0]);
        expect(path.frame(43500).head).toEqual([
            [
                [4, 0],
                [5, 0],
            ],
            [
                [70, 0],
                [70.2, 0],
            ],
        ]);
        expect(path.frame(43500).tail).toEqual([
            [
                [1, 0],
                [5, 0],
            ],
            [
                [70, 0],
                [70.2, 0],
            ],
        ]);
    });
    it('keeps the pick and the trail on the short crossing of the antimeridian', () => {
        const path = replay(
            { mark_preview: true, trip, track: { count: 2, lon: [179, -179], lat: [0, 0], t: [0, 10000], starts: [] } },
            row,
            ruler,
        )!;
        expect(Math.abs(path.frame(0).pick[0])).toBe(180);
        expect(path.frame(2500).head[0].at(-1)![0]).toBe(180.5);
    });
    it('fails closed on changed ownership, access, settings, timestamps, geometry or malformed breaks', () => {
        expect(replay({ trip, track }, row, ruler)).toBeUndefined();
        for (const patch of [
            { owner: { username: 'another' } },
            { uuid: 'other' },
            { access: 'link' },
            { access: 'owner' },
            { gpx: true },
            { cut: { ...trip.cut, empty: true } },
            { cut: { ...trip.cut, end_m: 300 } },
            { ended_at_ms: null },
            { next_seq: 4 },
        ]) {
            expect(replay({ mark_preview: true, trip: { ...trip, ...patch }, track }, row, ruler)).toBeUndefined();
        }
        for (const patch of [
            { count: 0 },
            { lat: [] },
            { lon: [0, 0, 0, 0] },
            { t: [0, 1, 1, 5] },
            { starts: [0] },
            { starts: [1, 4] },
            { starts: [2, 1] },
            { starts: null },
        ]) {
            expect(replay({ mark_preview: true, trip, track: { ...track, ...patch } }, row, ruler)).toBeUndefined();
        }
    });
    it('only enables explicit local origins', () => {
        expect(localPreview('http://localhost:8140')).toBe(true);
        expect(localPreview('http://127.0.0.1:15849')).toBe(true);
        for (const value of [
            'https://example.com',
            'http://localhost.example:8140',
            'http://192.168.0.1:8140',
            'http://127.0.0.1:8140.example',
        ])
            expect(localPreview(value)).toBe(false);
    });
});

it('reuses completed geometry, updating only a short extension and the most recent minute', () => {
    const t = Array.from({ length: 2300 }, (_, i) => i * 1000);
    const path = replay(
        {
            mark_preview: true,
            trip,
            track: { t, count: t.length, lon: t.map((ms) => ms / 100000), lat: t.map(() => 0), starts: [] },
        },
        row,
        ruler,
    )!;
    const first = path.frame(0);
    expect(first.trail[0].length).toBeGreaterThan(1100);
    expect(path.frame(1000).trail).toBe(first.trail);
    for (let tick = 1; tick < 2300; tick++) {
        const frame = path.frame(tick * 1000);
        expect(frame.head[0]?.length ?? 0).toBeLessThanOrEqual(130);
        expect(frame.tail[0]?.length ?? 0).toBeLessThanOrEqual(62);
    }
    const all = path.frame(2300000);
    expect(all.trail[0]).toHaveLength(t.length);
    expect(path.frame(2600000).trail).toBe(all.trail);
    expect(path.frame(0).trail).toEqual(first.trail);
});
