// Account-bound gallery requests. Only the camera GPS travels alongside the processed JPEG and the chosen pin.
import { dispatch } from '../record/dispatch';
import type { Metres } from '../record/types';
import type { Reply } from '../record/sync';
import type { libraryAccount } from '../route-library/account';
import { publicId } from '../routes/contract';
import type { PhotoGps, PhotoPlace } from './prepare';

/** Uploads belong to a saved plan, the selected catalogue route, or an owned walk. */
export interface PhotoTarget {
    kind: 'plan' | 'route' | 'trip';
    id: string;
    revision: string | number;
}

/** The API stores a position on the line, or an explicitly unplaced photograph. */
export type Photo = { id: string; gps?: PhotoGps } & (
    | Pick<PhotoPlace, 'lat' | 'lon' | 'method'>
    | { lat: null; lon: null; method: null }
);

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
    const { id, lat, lon, method, gps } = value as Partial<Photo>;
    if (
        gps !== undefined &&
        (!gps ||
            typeof gps.lat !== 'number' ||
            !(Math.abs(gps.lat) <= 90) ||
            typeof gps.lon !== 'number' ||
            !(Math.abs(gps.lon) <= 180))
    )
        return false;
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

/** Only the private response decides which rows can be edited, including older uploads outside the public list. */
export async function ownPhotos(account: Account, target: PhotoTarget): Promise<Photo[]> {
    return photos(await account.api.routes('GET', collection(target)), MAX_PHOTOS);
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
function encoded(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(reader.error);
        reader.onload = () => resolve((reader.result as string).split(',')[1]!);
        reader.readAsDataURL(blob);
    });
}

/** Update a position or upload a new photo. Re-read zones just before dispatch, including any resend. */
export async function savePhoto(
    account: Account,
    target: PhotoTarget,
    photo: { blob: Blob; gps: PhotoGps | null } | { id: string },
    place: PhotoPlace | null,
    check: (place: PhotoPlace | null) => Promise<void>,
): Promise<Photo> {
    const position = { lon: place?.lon ?? null, lat: place?.lat ?? null, method: place?.method ?? null };
    const body =
        'blob' in photo
            ? {
                  ...position,
                  revision: String(target.revision),
                  image: await encoded(photo.blob),
                  gps: photo.gps,
                  ...(target.kind === 'route' ? { public: true } : {}),
              }
            : position;
    let refused: unknown;
    const allowed = async () => {
        try {
            await check(place);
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
