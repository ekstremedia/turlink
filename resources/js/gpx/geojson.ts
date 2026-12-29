// The open trip as GeoJSON (RFC 7946), written in the page from the columns it already holds.
//
// What a map tool can use and no more: the geometry, with the height as the third number of a position where the file has
// one (an unknown height is left out, never `null`), and names. No times and no sensors: the GPX file is the one that
// carries them. The segments stay apart, one line each, as the planned routes beside a track and the waypoints do.
// Loaded when the button is pressed (`export.ts`), so a visitor who never asks for it downloads none of it.
import type { Track } from './track';

type Position = [number, number] | [number, number, number];

const position = (lon: number, lat: number, ele: number | null): Position =>
    ele === null || Number.isNaN(ele) ? [lon, lat] : [lon, lat, ele];

const feature = (properties: Record<string, string>, type: string, coordinates: Position | Position[]) => ({
    type: 'Feature',
    properties,
    geometry: { type, coordinates },
});

/** A line, or a point where there is only one place: a `LineString` needs two. */
const line = (name: string | null, places: Position[], desc?: string | null) => {
    const properties: Record<string, string> = {};
    if (name) properties.name = name;
    if (desc) properties.desc = desc;
    return places.length === 1 ? feature(properties, 'Point', places[0]!) : feature(properties, 'LineString', places);
};

/** The trip as the text of a `FeatureCollection`: its segments, then its planned routes, then its waypoints. */
export function geojson(track: Track): string {
    const segments = track.starts.map((start, i) => {
        const places: Position[] = [];
        for (let at = start; at < (track.starts[i + 1] ?? track.pointCount); at++) {
            places.push(position(track.lon[at]!, track.lat[at]!, track.ele[at]!));
        }
        return line(track.title, places, track.description);
    });
    const routes = track.routes.map(({ name, lonlat }) => {
        const places: Position[] = [];
        for (let at = 0; at < lonlat.length; at += 2) places.push([lonlat[at]!, lonlat[at + 1]!]);
        return line(name, places);
    });
    const waypoints = track.waypoints.map(({ lon, lat, ele, name, desc, sym }) => {
        const said = Object.entries({ name, desc, sym }).filter((entry): entry is [string, string] => !!entry[1]);
        return feature(Object.fromEntries(said), 'Point', position(lon, lat, ele));
    });
    return JSON.stringify({ type: 'FeatureCollection', features: [...segments, ...routes, ...waypoints] });
}
