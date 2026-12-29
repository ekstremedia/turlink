// The tiles of the marked routes' paths for a stand-in catalogue: a Mapbox Vector Tile is a protocol buffer of one layer, written out
// here so that no tool and no file is needed. The server's own are `tests/route_map.rs`'s.

/** A route with a path: its name as the source writes it. */
export interface Drawn {
    id: string;
    name: string;
    line: Array<[number, number]>;
}

const varint = (value: number): number[] => {
    const bytes: number[] = [];
    for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
    bytes.push(value);
    return bytes;
};
const whole = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const nested = (field: number, bytes: number[]) => [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
const words = (field: number, text: string) => nested(field, [...Buffer.from(text, 'utf8')]);
const zigzag = (value: number) => (value << 1) ^ (value >> 31);

/**
 * The line's places in the tile's own steps, 4096 a side: only those in the tile and the server's 64 steps round it. A line that
 * leaves a tile and comes back is drawn straight between the two, which none here does.
 */
function inTile(line: Array<[number, number]>, z: number, x: number, y: number): Array<[number, number]> {
    const each = Math.ceil(400 / (line.length - 1));
    const places = line.slice(1).flatMap((to, leg) => {
        const from = line[leg]!;
        return Array.from({ length: each }, (_, at): [number, number] => [
            from[0] + ((to[0] - from[0]) * at) / each,
            from[1] + ((to[1] - from[1]) * at) / each,
        ]);
    });
    const world = 2 ** z * 4096;
    return [...places, line.at(-1)!]
        .map(([lon, lat]): [number, number] => [
            Math.round(((lon + 180) / 360) * world) - x * 4096,
            Math.round(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * world) - y * 4096,
        ])
        .filter(([across, down]) => across >= -64 && across <= 4160 && down >= -64 && down <= 4160);
}

/** The tile as the server builds one of named routes: layer `routes`, with `route`, `activity` and `name`. */
export function pathTile(routes: readonly Drawn[], z: number, x: number, y: number): Buffer | null {
    const keys = ['route', 'activity', 'name'];
    const values: number[][] = [];
    const features = routes.flatMap((route) => {
        const places = inTile(route.line, z, x, y);
        if (places.length < 2) return [];
        const tags = [route.id, 'walking', route.name].flatMap((value, key) => {
            values.push(words(1, value));
            return [key, values.length - 1];
        });
        const geometry = [9, zigzag(places[0]![0]), zigzag(places[0]![1]), (places.length - 1) * 8 + 2];
        for (let at = 1; at < places.length; at++)
            geometry.push(zigzag(places[at]![0] - places[at - 1]![0]), zigzag(places[at]![1] - places[at - 1]![1]));
        return [
            nested(2, [...nested(2, tags.flatMap(varint)), ...whole(3, 2), ...nested(4, geometry.flatMap(varint))]),
        ];
    });
    if (!features.length) return null;
    const layer = [
        ...whole(15, 2),
        ...words(1, 'routes'),
        ...features.flat(),
        ...keys.flatMap((key) => words(3, key)),
        ...values.flatMap((value) => nested(4, value)),
        ...whole(5, 4096),
    ];
    return Buffer.from(nested(3, layer));
}
