// The forecast and rain use the same two-decimal map cell in and out of hidden zones. Nothing in the
// request identifies a zone. A route preview can ask about a different place and Yr is a different
// recipient, so both still require the entire cell to clear every zone (R46).
import { inNorway } from '../map/coverage';
import { zonesReach } from '../record/zones';
import type { Zone } from '../record/types';
import { MIN_ZOOM } from '../components/map/weather-source';

/** Where the map has stopped: its middle and its zoom. */
export interface Looked {
    lat: number;
    lon: number;
    zoom: number;
}

/** A place as it is sent: two decimals each. */
export interface WeatherPlace {
    lat: string;
    lon: string;
}

/** Name used to compare locations while the map moves, also outside forecast coverage. */
export const cellOf = ({ lat, lon }: Looked) => `${Math.round(lat * 100)},${Math.round(lon * 100)}`;

/** Whether even part of the rounded cell falls in a protected area. */
export function reachesWeatherCell(zones: readonly Zone[], at: Looked): boolean {
    const lat = Math.round(at.lat * 100);
    const lon = Math.round(at.lon * 100);
    return zonesReach(zones, {
        south: (lat - 0.5) / 100,
        north: (lat + 0.5) / 100,
        west: (lon - 0.5) / 100,
        east: (lon + 0.5) / 100,
    });
}

/** The map's weather cell, including inside a saved zone. An unreadable store still fails closed. */
export function mapWeatherPlace(at: Looked, zones: readonly Zone[] | null): WeatherPlace | null {
    if (!zones || !(at.zoom >= MIN_ZOOM) || !inNorway(at.lon, at.lat)) return null;
    const decimal = (value: number) => (Math.round(value * 100) / 100).toFixed(2);
    return { lat: decimal(at.lat), lon: decimal(at.lon) };
}

/** A reviewed outing's start can be off the map. Only ask about it outside hidden zones. */
export function outingWeatherPlace(at: Looked, zones: readonly Zone[] | null): WeatherPlace | null {
    const place = mapWeatherPlace(at, zones);
    return place && zones && !reachesWeatherCell(zones, at) ? place : null;
}
