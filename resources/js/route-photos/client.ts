// Account-bound gallery requests. Camera GPS and capture time travel alongside the processed JPEG and the chosen pin.
import { dispatch } from '../record/dispatch';
import type { Metres } from '../record/types';
import type { Reply } from '../record/sync';
import type { libraryAccount } from '../route-library/account';
import { publicId } from '../routes/contract';
import type { PhotoGps, PhotoPlace } from './prepare';

/** A public place in the version being viewed. */
export interface PhotoMarker {
    place_kind: string;
    lon: number;
    lat: number;
    name: string;
}

/** A place that a version in review adds to the route, or puts somewhere new. */
export interface Suggested {
    kind: string;
    name: string | null;
    note: string | null;
    lon: number;
    lat: number;
}

/** What waits for a reviewer on one route, as far as this person may see it. */
export interface Album {
    photos: Photo[];
    places: Suggested[];
}

/** Uploads belong to a saved plan, the selected catalogue route, or an owned walk. */
export interface PhotoTarget {
    /** Available captions for photos opened from the whole route, without filtering that album. */
    places?: readonly PhotoMarker[];
    place?: PhotoMarker;
    kind: 'plan' | 'route' | 'trip';
    id: string;
    revision: string | number;
}

/** A photo in the private or public gallery. */
export type Photo = {
    /** Set only on private queue results from the admin guard. */
    forReview?: boolean;
    /** Published work that opens the sender’s public page for a reviewer. */
    profile?: string;
    /** The private marker UUID on an owned walk. Never send it in a route suggestion. */
    place_id?: string;
    place_kind?: string;
    review?: 'pending' | 'accepted' | 'rejected';
    /** What the photo shows, in the walker's words. Absent when nobody has said it. */
    description?: string;
    id: string;
    gps?: PhotoGps;
    taken_at_ms?: number;
    photographer?: string;
} & (Pick<PhotoPlace, 'lat' | 'lon' | 'method'> | { lat: null; lon: null; method: null });

/** A gallery is bound to the person who opened it, including during a CSRF retry. */
export type Account = NonNullable<Awaited<ReturnType<typeof libraryAccount>>>;

/** Limit each selection to the remaining spaces before doing any decoding. */
export const MAX_PHOTOS = 30;

function collection(target: PhotoTarget) {
    if (!publicId(target.id)) throw new Error('Invalid route');
    return `route-photos/for/${target.kind}/${target.id}` as const;
}

function isPhoto(value: unknown): value is Photo {
    if (!value || typeof value !== 'object') return false;
    const { id, lat, lon, method, gps, taken_at_ms, photographer, description } = value as Partial<Photo>;
    if (
        gps !== undefined &&
        (!gps ||
            typeof gps.lat !== 'number' ||
            !(Math.abs(gps.lat) <= 90) ||
            typeof gps.lon !== 'number' ||
            !(Math.abs(gps.lon) <= 180))
    )
        return false;
    if (photographer !== undefined && (typeof photographer !== 'string' || !/^[a-z0-9_]{3,24}$/.test(photographer)))
        return false;
    if (taken_at_ms !== undefined && (!Number.isSafeInteger(taken_at_ms) || Math.abs(taken_at_ms) > 8640000000000000))
        return false;
    if (description !== undefined && typeof description !== 'string') return false;
    const { review, place_id, place_kind } = value as Partial<Photo>;
    if (place_id !== undefined && (!publicId(place_id) || !place_kind)) return false;
    if (place_kind !== undefined && (typeof place_kind !== 'string' || !place_kind || method !== 'manual'))
        return false;
    if (review !== undefined && !['accepted', 'pending', 'rejected'].includes(review)) return false;
    if (!publicId(id)) return false;
    if (method === null) return lat === null && lon === null;
    return (
        (method === 'gps' || method === 'time' || method === 'manual') &&
        typeof lat === 'number' &&
        Math.abs(lat) <= 90 &&
        typeof lon === 'number' &&
        Math.abs(lon) <= 180
    );
}

function photos({ status, body }: Reply, max: number): Photo[] {
    const list = body?.photos;
    if (status !== 200 || !Array.isArray(list) || list.length > max || !list.every(isPhoto))
        throw new PhotoRequestError(status);
    return list;
}

const isText = (value: unknown) => value === null || typeof value === 'string';
/** They come along with the photos. A list that is not understood is left out, and the photos stay. */
function suggestions(body: Reply['body']): Suggested[] {
    const list: unknown = body?.places;
    if (!Array.isArray(list) || list.length > 50) return [];
    return list.every(
        (place: Partial<Suggested> | null) =>
            !!place &&
            typeof place.kind === 'string' &&
            isText(place.name) &&
            isText(place.note) &&
            typeof place.lon === 'number' &&
            Math.abs(place.lon) <= 180 &&
            typeof place.lat === 'number' &&
            Math.abs(place.lat) <= 90,
    )
        ? list
        : [];
}

/** Only the private response decides which rows can be edited, including older uploads outside the public list. */
export async function ownPhotos(account: Account, target: PhotoTarget): Promise<Photo[]> {
    return (await ownAlbum(account, target)).photos;
}
/** The same answer, with the places the person has suggested on a public route. */
export async function ownAlbum(account: Account, target: PhotoTarget): Promise<Album> {
    const reply = await account.api.routes('GET', collection(target));
    return { photos: photos(reply, MAX_PHOTOS), places: suggestions(reply.body) };
}

/** Check the camera GPS even if the pin moved, or the device gained a hidden zone after upload. */
export async function clearForPublication(photos: Photo[], ids: string[], distance: Metres) {
    const [{ idbStore }, { checkedCut, insideCut }] = await Promise.all([
        import('../record/store'),
        import('../record/zones'),
    ]);
    const zones = await (await idbStore()).zones();
    if (!zones.every(checkedCut)) return false;
    return ids.every((id) => {
        const photo = photos.find((row) => row.id === id);
        return (
            !!photo &&
            !zones.some(
                (zone) =>
                    (photo.gps && insideCut(zone, photo.gps, distance)) ||
                    (photo.method && insideCut(zone, photo, distance)),
            )
        );
    });
}

/** Guests can browse the public gallery without sending any sign-in cookie. */
export async function publicPhotos(target: PhotoTarget, signal: AbortSignal): Promise<Photo[]> {
    if (target.kind !== 'route' || !publicId(target.id)) throw new Error('Invalid route');
    const query = new URLSearchParams({ revision: String(target.revision) });
    const response = await fetch(`/api/routes/${target.id}/photos?${query}`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
    });
    return photos({ status: response.status, body: response.ok ? await response.json() : undefined }, 100);
}

/** A refused upload or a lost response. The gallery reports an error without exposing server text. */
export class PhotoRequestError extends Error {
    constructor(
        readonly status: number,
        readonly quota = false,
    ) {
        super('Photo request failed');
    }
}

/** Encode only the processed JPEG, ready before the final hidden-zone check. */
export function encoded(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve((reader.result as string).split(',')[1]!);
        reader.readAsDataURL(blob);
    });
}

/**
 * Upload a new photo, or change one. A change says only what is new: without `place` the pin stays as it is, and without
 * `description` the text does. Re-read zones just before dispatch, including any resend.
 */
export async function savePhoto(
    account: Account,
    target: PhotoTarget,
    photo: { blob: Blob; gps: PhotoGps | null; taken_at_ms?: number | null } | { id: string },
    { place, description }: { place?: PhotoPlace | null; description?: string },
    check: (place: PhotoPlace | null) => Promise<void>,
): Promise<Photo> {
    // The server takes an empty change for a pin to remove.
    if ('id' in photo && place === undefined && description === undefined) throw new Error('Nothing to save');
    const position = { lon: place?.lon ?? null, lat: place?.lat ?? null, method: place?.method ?? null };
    const body =
        'blob' in photo
            ? {
                  ...position,
                  description: description || undefined,
                  place_kind: target.place?.place_kind,
                  revision: String(target.revision),
                  image: await encoded(photo.blob),
                  gps: photo.gps,
                  taken_at_ms: photo.taken_at_ms,
                  ...(target.kind === 'route' ? { public: true, locale: document.documentElement.lang || 'nb' } : {}),
              }
            : {
                  ...(place !== undefined && position),
                  ...(description !== undefined && { description: description || null }),
              };
    let refused: unknown;
    const allowed = async () => {
        try {
            // The words alone say nothing of where the photo is.
            if ('blob' in photo || place !== undefined) await check(place ?? null);
            return account.current();
        } catch (error) {
            refused = error;
            return false;
        }
    };
    const send = (): Promise<Reply> =>
        'blob' in photo
            ? account.api.routes('POST', collection(target), body, allowed)
            : account.api.routes('PUT', `route-photos/${photo.id}`, body, allowed);
    const reply = await dispatch(allowed, send);
    if (refused) throw refused;
    if (
        reply?.status !== ('blob' in photo ? 201 : 200) ||
        !isPhoto(reply.body) ||
        ('id' in photo && reply.body.id !== photo.id)
    )
        throw new PhotoRequestError(
            reply?.status ?? 0,
            reply?.status === 422 && !!(reply.body?.errors as { photos?: unknown })?.photos,
        );
    return reply.body;
}

/** A delete is final only after the server acknowledges it. */
export async function deletePhoto(account: Account, photo: Photo) {
    const { status } = await account.api.routes('DELETE', `route-photos/${photo.id}`);
    if (status !== 204) throw new PhotoRequestError(status);
}

/** A locked panel must never redirect a walker away from a route during a background read. */
export async function reviewAlbum(target: PhotoTarget, signal: AbortSignal): Promise<Album | undefined> {
    if (target.kind !== 'route' || !publicId(target.id)) return;
    try {
        const response = await fetch(`/admin/reviews/routes/${target.id}/photos`, {
            signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
            headers: { Accept: 'application/json' },
            cache: 'no-store',
            redirect: 'error',
        });
        if (!response.ok) return;
        const reply = { status: response.status, body: await response.json() };
        return {
            photos: photos(reply, 100)
                .filter((photo) => photo.review === 'pending')
                .map((photo) => ({ ...photo, forReview: true })),
            places: suggestions(reply.body),
        };
    } catch {
        // The map does without.
    }
}

/** Pending images have no public rendition, even for their uploader. */
export function thumbnail(photo: Photo) {
    if (photo.forReview) return `/admin/reviews/photos/${photo.id}?size=thumbnail`;
    return photo.review === 'pending'
        ? `/account/route-photos/${photo.id}/thumbnail`
        : `/api/routes/photos/${photo.id}/thumbnail`;
}
