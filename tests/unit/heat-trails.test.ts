// What is drawn and what is hit are the same lines, including on a walk with gaps.
import { expect, it } from 'vite-plus/test';
import { parseHeat } from '../../resources/js/trips/api';
import { heatTrails } from '../../resources/js/trips/heat-trails';
import { heatAnswer } from './browse-fakes';

it('draws each part once without snapping or bridging nearby ends and keeps every walk available locally', () => {
    const answer = heatAnswer(2, [
        [10, 60],
        [10.002, 60.001],
        [10.004, 60],
    ]);
    const other = heatAnswer(1, [[10.0041, 60]]);
    other.trails[0]!.walks[0]!.uuid = 'visit';
    const parts = answer.trails[0]!.parts;
    parts.push({
        n: 3,
        line: [
            [10.0042, 60],
            [10.005, 60.01],
        ],
    });
    const drawing = heatTrails(parseHeat({ trails: [...answer.trails, ...other.trails] })!);
    expect(drawing.features.map((f) => f.geometry)).toEqual([
        { type: 'LineString', coordinates: parts[0]!.line },
        { type: 'LineString', coordinates: parts[1]!.line },
        { type: 'Point', coordinates: [10.0041, 60] },
    ]);
    expect(drawing.features.map((f) => f.properties)).toEqual([{ n: 2 }, { n: 3 }, { n: 1 }]);
    expect(drawing.owners).toEqual(['walk-0', 'walk-0', 'visit']);
    expect(drawing.groups.get('walk-0')?.map((w) => w.uuid)).toEqual(['walk-0', 'walk-1']);
    expect(drawing.groups.get('walk-0')?.[1]?.lines).toEqual(parts.map((p) => p.line));
    expect(heatTrails([]).features).toEqual([]);
});
