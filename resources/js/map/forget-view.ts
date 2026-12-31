// Account pages can clear the tab's view without downloading the map's link parser.

/** Only the tab that left the map can return to this view. */
export const VIEW_KEY = 'turlink-map-view';

/** A map still on screen when its data was removed must not put the view back on departure. */
export let viewReset = 0;

/** Drop the last view on sign-out or removal of device data, even if storage is unavailable. */
export function forgetMapView() {
    viewReset++;
    try {
        sessionStorage.removeItem(VIEW_KEY);
    } catch {
        // The browser refuses storage.
    }
}
