// "Show the whole route" in the editor (`trip-editor/WholeButton.vue`): the camera for everything a file holds, its line, its
// other routes and its places, clear of the tools that lie over the map just then. The map keeps its turn and its tilt. Like
// `trip-map.ts` this file knows no MapLibre code, so a test can run it with a fake map.
import type { LngLatBoundsLike, Map as MapLibreMap } from 'maplibre-gl';
import type { Track } from '../gpx/track';
import { reducedMotion, SCREEN_MS } from '../motion';
import { freeGround, placeOf, type Place } from './room';
import type { Padding } from './trim-layers';

/** Between a tool and the nearest place: room for its marker and for the name under it. */
const MARGIN_PX = 28;
/** No framing comes in closer: one place, or a few steps of a line, keeps its surroundings. */
const MAX_ZOOM = 16;

/** West, south, east and north of all that the file holds, or `null` with nothing in it. */
export function wholeBounds({ lon, lat, routes, waypoints }: Track): [number, number, number, number] | null {
    let [west, south, east, north] = [Infinity, Infinity, -Infinity, -Infinity];
    const take = (x: number, y: number) => {
        west = Math.min(west, x);
        south = Math.min(south, y);
        east = Math.max(east, x);
        north = Math.max(north, y);
    };
    for (let i = 0; i < lon.length; i++) take(lon[i]!, lat[i]!);
    for (const { lonlat } of routes) for (let i = 0; i < lonlat.length; i += 2) take(lonlat[i]!, lonlat[i + 1]!);
    for (const place of waypoints) take(place.lon, place.lat);
    return west <= east ? [west, south, east, north] : null;
}

/**
 * The padding that keeps clear of what lies over the map: the tools at both sides, the dock at the foot, and the bar of
 * buttons at the top. A tool that is away just now takes nothing.
 */
export function roomInEditor(host: HTMLElement): Padding {
    const map = placeOf(host);
    const over = (selector: string) => {
        const element = host.querySelector<HTMLElement>(selector);
        return element?.offsetWidth ? placeOf(element) : null;
    };
    const side = over('.point-dock:not([inert])');
    const column = Math.min(
        map.right,
        over('.kart3d-rail')?.left ?? map.right,
        over('.trip-pad .map-pad')?.left ?? map.right,
    );
    const margin = {
        top: MARGIN_PX,
        bottom: MARGIN_PX,
        left: MARGIN_PX + (side ? side.right - map.left : 0),
        right: MARGIN_PX + map.right - column,
    };
    const bar = over('.map-history');
    const back = over('.panels-back');
    // The button that brings the panels back stands across from the bar: with it there the top is taken from side to side.
    const card: Place | null = back
        ? { ...back, left: map.left, bottom: Math.max(back.bottom, bar?.bottom ?? 0) }
        : bar;
    const foot = over('.drawing-dock');
    return freeGround(map, card, foot && { ...foot, left: map.left, right: map.right }, margin);
}

/** Moves `map` so that all of `track` stands in the free part of it. Nothing happens with nothing to show. */
export function showWhole(map: MapLibreMap, host: HTMLElement, track: Track): void {
    const bounds = wholeBounds(track) as LngLatBoundsLike | null;
    if (!bounds) return;
    const options = {
        padding: roomInEditor(host),
        maxZoom: MAX_ZOOM,
        bearing: map.getBearing(),
        duration: reducedMotion() ? 0 : SCREEN_MS,
    };
    // The person's own move: a flyover lets go of the camera, and a position that arrives late leaves the view alone.
    const theirs = { originalEvent: new Event('click') };
    const pitch = map.getPitch();
    // `fitBounds` reckons as if the map lay flat. Tilted, its near half is drawn larger, and a corner would fall outside: the
    // camera then stands as much farther out as the near edge is larger (`route-layer.ts`).
    const flat = pitch ? map.cameraForBounds(bounds, options) : undefined;
    if (flat?.zoom === undefined) return void map.fitBounds(bounds, options, theirs);
    const zoom = Math.min(MAX_ZOOM, flat.zoom - Math.log2(1 + Math.sin((pitch * Math.PI) / 180) / 3));
    map.easeTo({ ...flat, zoom, duration: options.duration }, theirs);
}
