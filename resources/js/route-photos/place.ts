import type { Photo, PhotoMarker } from './client';

/** Exact public place, including its type so that a second place at the same point stays distinct. */
export function atMarker(photo: Photo, place: PhotoMarker) {
    return photo.place_kind === place.place_kind && photo.lat === place.lat && photo.lon === place.lon;
}
