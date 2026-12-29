import { it, expect } from 'vite-plus/test';
import { mergeBlocks, pathLines, plot, totals, type Block, type Snapshot } from '../../resources/js/trips/public-walk';
const initial: Block = {
    path: {
        join: false,
        segments: [
            [
                [1, 2],
                [2, 3],
            ],
        ],
    },
    stats: { distance: 120, duration: 90, up: 10 },
};
const final: Block = {
    path: {
        join: false,
        segments: [
            [
                [5, 6],
                [6, 7],
            ],
        ],
    },
    stats: { distance: 60, duration: 30 },
};
const change: Snapshot = {
    server_ms: 1,
    valid_until_ms: 1000,
    version: 3,
    reset: false,
    replace_last: true,
    chunks: [final],
};
it('does not bridge a hidden gap or count a replaced tail twice', () => {
    const chunks = mergeBlocks([initial, initial], change);
    expect(pathLines(chunks)).toEqual([
        [
            [1, 2],
            [2, 3],
        ],
        [
            [5, 6],
            [6, 7],
        ],
    ]);
    expect(totals(chunks)).toMatchObject({ distance: 180, duration: 120, up: 10 });
    expect(pathLines([initial, { path: { join: true, segments: [[[3, 4]]] } }])).toEqual([
        [
            [1, 2],
            [2, 3],
            [3, 4],
        ],
    ]);
});
it('discards previously visible fields on a settings change', () => {
    const blocks = mergeBlocks([initial, final], {
        ...change,
        reset: true,
        chunks: [
            {
                graphs: [
                    [
                        [0, null, null],
                        [10, 3, 1],
                    ],
                    [
                        [0, 4, null],
                        [20, 5, 2],
                    ],
                ],
            },
        ],
    });
    expect(pathLines(blocks)).toEqual([]);
    expect(totals(blocks)).toBeUndefined();
    expect(plot(blocks, 1)?.path.match(/M/g)).toHaveLength(2);
    expect(plot(blocks, 2)?.max).toBe(2);
});

it('waits for a second speed and centres level profiles', () => {
    const blocks: Block[] = [
        {
            graphs: [
                [
                    [0, 100, null],
                    [20, 100, 2],
                ],
            ],
        },
    ];
    expect(plot(blocks, 2)).toBeUndefined();
    expect(plot(blocks, 1)?.path).toBe('M2.0 34.0 L318.0 34.0');
});
