// One device fix, independent of the map engine so Draw can ask while its code and style are loading.
import type { Place } from './here';

/** `AskPosition` over the browser's own. For a first view a position some minutes old, or a rough one, is near enough. */
export function devicePosition(
    exact: boolean,
    geolocation: Geolocation | undefined = navigator.geolocation,
): Promise<Place | null> {
    return new Promise<Place | null>((resolve) => {
        if (!geolocation) return resolve(null);
        geolocation.getCurrentPosition(
            ({ coords }) => resolve({ lon: coords.longitude, lat: coords.latitude }),
            () => resolve(null),
            { enableHighAccuracy: exact, maximumAge: exact ? 10_000 : 300_000, timeout: 15_000 },
        );
    }).catch(() => null);
}
