<script lang="ts">
// Keep the map and placement calculator in the same lazy gallery entry for the admin preview.
export { default as ReportDialog } from '../components/routes/ReportDialog.vue';
export { default as PlacementMap } from './PhotoMap.vue';
export { positioner as measurePlacement } from './prepare';

/** A photo that is ready to send, and what its walker says it shows. */
interface Ready {
    image: Awaited<ReturnType<typeof prepare>>;
    description: string;
}
/** One pending upload per destination, and a separate edit for each owned photo. Without `place` its pin was not moved. */
export interface PhotoDraft {
    upload?: { files: File[]; images: Ready[]; current: number };
    edits: Map<
        string,
        { photo: Pick<Photo, 'lon' | 'lat' | 'method' | 'description'>; place?: PhotoPlace | null; description: string }
    >;
}
</script>

<script setup lang="ts">
// One route, one active position. Neither the photo grid nor the full image loads with the map.
import type { useDialogDraft } from '../dialog-draft';
import { atMarker } from './place';
import { DESCRIPTION_LENGTH, oneLine, photoWords } from './words';
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, useTemplateRef, watch } from 'vue';
import PhotoMap from './PhotoMap.vue';
import { loadCommunityTexts } from '../community';
import PlaceIcon from '../components/PlaceIcon.vue';
import AppDialog from '../components/ui/AppDialog.vue';
import AppIcon from '../components/ui/AppIcon.vue';
import SaidLine from '../components/ui/SaidLine.vue';
import { giveFocus, holdFocus } from '../focus';
import { useI18n, type I18n } from '../i18n';
import { canMove, settled } from '../motion';
import { distanceKmText, metresText } from '../record/format';
import { libraryAccount } from '../route-library/account';
import { routeDrawing } from '../trips/geometry';
import {
    deletePhoto,
    MAX_PHOTOS,
    ownPhotos,
    PhotoRequestError,
    publicPhotos,
    savePhoto,
    type Account,
    type Photo,
    type PhotoTarget,
} from './client';
import type { Mark } from './marks';
import { PhotoError, positioner, prepare, type PhotoPlace, type PhotoRoute } from './prepare';
import '../../css/route-photos.css';

const props = defineProps<{
    target: PhotoTarget;
    drafts?: ReturnType<typeof useDialogDraft<PhotoDraft>>;
    route: PhotoRoute;
    title?: string;
    canLocate?: boolean;
    amending?: boolean;
    initialIds?: string[];
    selectedId?: string;
    reviews?: Photo[];
    /** What the route shows, and which of it was approved a moment ago. */
    album?: Photo[];
    marks?: ReadonlyMap<string, Mark>;
    /** Counts the decisions of reviewers about this route while it is open. */
    decided?: number;
}>();
const emit = defineEmits<{
    close: [];
    changed: [added?: Photo[]];
    locate: [point: { lon: number; lat: number; id: string; thumbnail: string; place_kind?: string }];
}>();
const base = useI18n();
const words = shallowRef<I18n>();
const t: I18n['t'] = (key, params) => (words.value ?? base).t(key, params);
const panel = useTemplateRef<HTMLElement>('panel');
const body = useTemplateRef<HTMLElement>('body');
const picker = useTemplateRef<HTMLInputElement>('picker');
const noteId = useId();
const describeId = useId();
const life = new AbortController();
const open = ref(true);
const loading = ref(true);
const unavailable = ref(false);
const session = shallowRef<Account>();
const isPublic = computed(() => props.target.kind === 'route');
const mine = shallowRef<Photo[]>([]);
const gallery = shallowRef<Photo[]>([]);
const owned = computed(() => new Map(mine.value.map((photo) => [photo.id, photo])));
// Keep the group that was pressed together even if the map regroups while the gallery is open.
const initial = new Set(props.initialIds);
const photos = computed(() => {
    const remaining = new Map(owned.value);
    for (const item of gallery.value) if (!remaining.has(item.id)) remaining.set(item.id, item);
    for (const item of props.reviews ?? []) {
        if (!remaining.has(item.id)) remaining.set(item.id, item);
    }
    // One that was just approved has left the queue, and may not be in the public list that was read before.
    for (const item of props.album ?? []) {
        if (props.marks?.has(item.id) && !remaining.has(item.id)) remaining.set(item.id, item);
    }
    const group: Photo[] = [];
    for (const id of initial) {
        const photo = remaining.get(id);
        if (photo) {
            group.push(photo);
            remaining.delete(id);
        }
    }
    const all = [...group, ...remaining.values()];
    const place = props.target.place;
    return place ? all.filter((photo) => atMarker(photo, place)) : all;
});
const activeId = ref<string>();
// One-based, like the label and the button's place in the grid. Zero returns to the gallery.
const selected = computed(() => photos.value.findIndex((photo) => photo.id === activeId.value) + 1);
const active = computed(() => photos.value[selected.value - 1]);
const placeOf = (photo?: Photo) =>
    props.target.place ??
    (photo?.place_kind ? props.target.places?.find((place) => atMarker(photo, place)) : undefined);
const photoPlace = computed(() => placeOf(active.value));
const editable = computed(() => !!active.value && owned.value.has(active.value.id));
const mode = ref<'view' | 'edit' | 'delete'>('view');
const pending = shallowRef<File[]>([]);
const previews = shallowRef<(Ready & { url: string })[]>([]);
const missing = computed(() => previews.value.findIndex(({ image }) => !image.place));
const current = ref(0);
const preview = computed(() => previews.value[current.value]);
const preparing = ref(false);
const uploading = ref(false);
const completed = ref(0);
function discard() {
    for (const item of previews.value) URL.revokeObjectURL(item.url);
    previews.value = [];
    pending.value = [];
    current.value = 0;
}
function review(index: number) {
    current.value = index;
    draft.value = preview.value?.image.place ?? null;
    description.value = preview.value?.description ?? '';
    if (body.value) body.value.scrollTop = 0;
}

const busy = ref(false);
const progress = ref('');
const problem = ref('');
const failedImage = ref(false);
const enlarged = ref(false);
const mapping = ref(false);
let original: PhotoPlace | null;
function expandMap() {
    original = draft.value;
    mapping.value = true;
    focus('input[type=range]');
}
function leaveMap(keep = false) {
    if (!keep) setPlace(original);
    mapping.value = false;
    focus('.photo-expand');
}
function pick(point: { lon: number; lat: number }) {
    const snapped = position.value?.nearest(point);
    if (snapped) setPlace({ ...snapped, method: 'manual' });
}
const zoomLabel = computed(() =>
    enlarged.value ? t('community.editor.preview_zoom_out') : t('community.editor.preview_zoom_in'),
);
const position = shallowRef<Awaited<ReturnType<typeof positioner>>>();
const locating = ref(false);
const draft = shallowRef<PhotoPlace | null>(null);
/** The pin as it was when the edit began. Another object in `draft` is a pin that was moved. */
let pinned: PhotoPlace | null = null;
const moved = () => (draft.value === pinned ? undefined : draft.value);
/** Whether the pin can be moved here. A photo of a place stays where the place is. */
const movable = computed(
    () => !props.target.place && !!position.value?.lengthM && (!!preview.value || !active.value?.place_kind),
);
/** What the open photo shows, as it is being written. */
const description = ref('');
function describe(event: Event) {
    description.value = (event.target as HTMLInputElement).value;
    if (preview.value) preview.value.description = description.value;
}
/** A new text on a photo that others see sends it back to the reviewers. */
const rereviewed = computed(
    () => isPublic.value && !!active.value && (!active.value.review || active.value.review === 'accepted'),
);
const placed = computed(() => {
    if (preview.value || mode.value === 'edit') return draft.value;
    const photo = active.value;
    if (!photo?.method) return null;
    const place = position.value?.nearest(photo);
    if (photo.place_kind) return { ...photo, alongM: place?.alongM ?? NaN };
    return place ? { ...place, method: photo.method } : null;
});
const drawing = computed(() => routeDrawing(props.route.lines, 128, 12));
const pin = computed(() => placed.value && drawing.value?.project(placed.value.lon, placed.value.lat));
const distance = computed(() => {
    const m = placed.value?.alongM ?? 0;
    if (!Number.isFinite(m)) return '';
    return t('community.photos.distance', {
        distance: m < 1000 ? metresText(m, base.number) : distanceKmText(m, base.number),
    });
});

// The same gallery also opens from individual place pins. Each is its own publication target.
function draftKey() {
    const { kind, id, revision, place } = props.target;
    return JSON.stringify([session.value?.id, kind, id, revision, place?.place_kind, place?.lon, place?.lat]);
}
function dismiss() {
    if (mapping.value) return leaveMap();
    if (busy.value || preparing.value) return;
    const photo = active.value;
    if (props.drafts && session.value?.current() && (pending.value.length || mode.value === 'edit')) {
        const key = draftKey();
        const saved: PhotoDraft = props.drafts.get(key) ?? { edits: new Map() };
        if (pending.value.length) {
            saved.upload = {
                files: pending.value,
                images: previews.value.map(({ image, description }) => ({ image, description })),
                current: current.value,
            };
        } else if (photo) {
            saved.edits.set(photo.id, { photo, place: moved(), description: description.value });
        }
        props.drafts.keep(key, saved);
    }
    close();
}
async function restore(account: Account) {
    const saved = props.drafts?.get(draftKey());
    if (!saved || !account.current()) return false;
    // The carousel and map name a photo. A generic gallery opening resumes the latest edit.
    const selected = props.selectedId ?? props.initialIds?.[0];
    const upload = saved.upload;
    if (upload && (!selected || !saved.edits.has(selected))) {
        if (upload.images.length) position.value = await positioner(props.route);
        if (!open.value || !account.current()) return false;
        pending.value = upload.files;
        previews.value = upload.images.map((one) => ({ ...one, url: URL.createObjectURL(one.image.blob) }));
        review(upload.current);
        if (!isPublic.value) progress.value = t('community.photos.skipped', { count: upload.files.length });
        delete saved.upload;
        return true;
    }
    const id = selected ?? [...saved.edits.keys()].at(-1);
    if (!id || !saved.edits.has(id)) return false;
    const row = owned.value.get(id);
    const kept = row && savedEdit(row);
    if (!kept) {
        saved.edits.delete(id);
        return false;
    }
    await select(row);
    // The placement helper can fail or arrive after another dismissal. Keep the edit for a retry.
    if (open.value && account.current() && (position.value || kept.place === undefined)) edit();
    return true;
}
function savedEdit(row: Photo) {
    const saved = props.drafts?.get(draftKey())?.edits.get(row.id);
    if (!saved) return;
    const { lat, lon, method, description } = saved.photo;
    if (row.lat === lat && row.lon === lon && row.method === method && row.description === description) return saved;
}

let published: Photo[] | undefined;
function close() {
    if (!open.value) return;
    life.abort();
    open.value = false;
    void nextTick(async () => {
        if (canMove(panel.value)) await settled(panel.value);
        discard();
        if (published) emit('changed', published);
        emit('close');
    });
}
function retire() {
    props.drafts?.reset();
    discard();
    mine.value = [];
    session.value = undefined;
    close();
}
function checkSession() {
    if (session.value && !session.value.current()) retire();
}
async function start() {
    loading.value = true;
    unavailable.value = false;
    problem.value = '';
    try {
        words.value ??= await loadCommunityTexts(base);
        if (!open.value) return;
        const [account, shared] = await Promise.all([
            libraryAccount(life.signal, retire),
            isPublic.value ? publicPhotos(props.target, life.signal) : [],
        ]);
        if (!open.value) return;
        session.value = account ?? undefined;
        const rows = account ? await ownPhotos(account, props.target) : [];
        if (!open.value) return;
        checkSession();
        if (!open.value) return;
        mine.value = rows;
        gallery.value = shared;
        if (account && (await restore(account))) return;
    } catch (error) {
        unavailable.value = true;
        problem.value = words.value ? reason(error) : t('photos.failed');
    } finally {
        loading.value = false;
    }
    const first = props.selectedId ? photos.value.find((item) => item.id === props.selectedId) : photos.value[0];
    if (!unavailable.value && first && initial.has(first.id)) void select(first);
}
/** A reviewer decided something while the gallery is open. Nothing that is being edited or sent is disturbed. */
async function reread() {
    const account = session.value;
    const still = () => open.value && !busy.value && !loading.value && mode.value === 'view' && !pending.value.length;
    if (!still()) return;
    try {
        const [shared, rows] = await Promise.all([
            publicPhotos(props.target, life.signal),
            account ? ownPhotos(account, props.target) : [],
        ]);
        checkSession();
        if (!still() || session.value !== account) return;
        mine.value = rows;
        gallery.value = shared;
    } catch {
        // What is shown was right a moment ago, and an action on it is checked by the server.
    }
}
watch(
    () => props.decided,
    () => isPublic.value && void reread(),
);
onMounted(() => {
    window.addEventListener('storage', checkSession);
    window.addEventListener('pageshow', checkSession);
    void start();
});
onBeforeUnmount(() => {
    discard();
    life.abort();
    window.removeEventListener('storage', checkSession);
    window.removeEventListener('pageshow', checkSession);
});
watch(() => [props.target.kind, props.target.id].join('/'), retire);

// A control that opened a different step has left the screen. Give the keyboard a place in that step.
const find = (selector: string) => panel.value?.querySelector<HTMLElement>(selector);
function focus(selector: string) {
    void nextTick(() => {
        if (open.value) find(selector)?.focus();
    });
}
/** The same after work that the walker waited for, and may have left meanwhile. */
function regain(...selectors: string[]) {
    void nextTick(() => {
        if (open.value) giveFocus(selectors.map((selector) => () => find(selector)));
    });
}
watch(mode, (next, previous) => {
    if (next === 'edit') focus('.photo-step-title');
    else if (next === 'delete') focus('.photo-question');
    else if (active.value) focus(previous === 'delete' ? '.photo-actions .square' : '.photo-nav strong');
});
function browse(event: KeyboardEvent) {
    if (mapping.value) {
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            leaveMap();
        }
        return;
    }
    if (!active.value || mode.value !== 'view' || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape' && enlarged.value) {
        event.preventDefault();
        event.stopPropagation();
        enlarged.value = false;
        focus('.photo-zoom');
        return;
    }
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const next = photos.value[selected.value - 1 + step];
    if (next) void select(next);
}
function reason(error: unknown) {
    if (error instanceof PhotoError) return t(`community.photos.${error.reason}`);
    if (error instanceof PhotoRequestError) {
        if (error.quota || error.status === 429) return t('community.editor.limit');
        if (error.status === 409 || error.status === 412) return t('community.photos.stale');
        if (error.status === 413) return t('community.photos.size');
        // A change holds no file to choose again.
        if (error.status === 422 && mode.value === 'view') return t('community.photos.invalid');
    }
    return t('community.editor.failed');
}
function src(photo: Photo, size: 'thumbnail' | 'image') {
    if (photo.forReview)
        return base.path('/admin/reviews/photos/' + photo.id) + (size === 'thumbnail' ? '?size=thumbnail' : '');
    // Owners can still edit an older upload that is no longer on the published line.
    const path = owned.value.has(photo.id) ? '/account/route-photos' : '/api/routes/photos';
    return `${path}/${photo.id}/${size}`;
}
/** Nothing is said of a photo that is public, but for the moment after its approval. */
function reviewLabel(photo: Photo) {
    if (props.marks?.has(photo.id)) return base.t('photos.approved');
    if (!photo.review || photo.review === 'accepted') return '';
    return photo.review === 'pending' ? base.t('photos.pending') : base.t('photos.rejected');
}
function label(number: number) {
    return t('community.photos.photo', { number, total: photos.value.length });
}
/** What the open photo is called, or the one that is about to be sent. */
const shownWords = computed(() => {
    const place = preview.value ? props.target.place : photoPlace.value;
    const known = [place?.name, placed.value && distance.value, props.title];
    return preview.value
        ? photoWords(t, { description: oneLine(description.value) }, current.value + 1, pending.value.length, known)
        : photoWords(t, active.value ?? {}, selected.value, photos.value.length, known);
});
/** What is read after the number of the photo that was moved to, for whoever does not see it change. */
const said = computed(() => active.value?.description || photoPlace.value?.name);
async function select(photo?: Photo, before = selected.value) {
    if (busy.value && mode.value === 'view') return;
    if (body.value) body.value.scrollTop = 0;
    loadedImage.value = undefined;
    activeId.value = photo?.id;
    if (!photo) {
        const next = Math.min(before, photos.value.length);
        focus(next ? `.photo-grid button:nth-child(${next})` : '.photo-actions .primary');
    } else if (!before || selected.value === 1 || selected.value === photos.value.length) focus('.photo-nav strong');
    mode.value = 'view';
    problem.value = progress.value = '';
    failedImage.value = false;
    if (photo && !position.value && !locating.value) {
        locating.value = true;
        try {
            position.value = await positioner(props.route);
        } catch (error) {
            problem.value = reason(error);
        } finally {
            locating.value = false;
        }
    }
}
const loadedImage = ref<string>();
/** The photo could not be fetched. The button that lay over it goes with it. */
function lose() {
    void holdFocus(document.activeElement, nextTick(), [() => find('.photo-error button')]);
    failedImage.value = true;
    enlarged.value = false;
}
const mayApprove = computed(() => props.reviews !== undefined && active.value?.review === 'pending');
// The owner's gallery takes precedence for editing. Only the guarded queue supplies a public profile.
const sender = computed(() =>
    mayApprove.value ? (props.reviews?.find((item) => item.id === activeId.value) ?? active.value) : undefined,
);
async function approve() {
    const photo = active.value;
    const account = session.value;
    if (!photo || !mayApprove.value || !account?.current() || busy.value || loadedImage.value !== photo.id) return;
    busy.value = true;
    problem.value = '';
    try {
        const { adminRequest } = await import('../admin-requests');
        if (!account.current()) return;
        const answer = await adminRequest('POST', base.path('/admin/reviews/photos'), {
            id: photo.id,
            action: 'approve',
            // Refused if the sender has written something else since.
            description: sender.value?.description,
        });
        if (answer.status !== 200 || answer.data.status !== 'accepted') {
            if (answer.status === 409) emit('changed');
            problem.value = t(answer.status === 409 ? 'community.photos.stale' : 'community.editor.failed');
            return;
        }
        emit('changed', [photo]);
        close();
    } catch {
        problem.value = t('community.editor.failed');
    } finally {
        busy.value = false;
    }
}
function locate() {
    const photo = active.value;
    if (!placed.value || !photo) return;
    const { lat, lon } = placed.value;
    emit('locate', { lat, lon, id: photo.id, thumbnail: src(photo, 'thumbnail'), place_kind: photo.place_kind });
    close();
}
async function choose() {
    const input = picker.value!;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    if (body.value) body.value.scrollTop = 0;
    problem.value = progress.value = '';
    if (files.length + mine.value.length > MAX_PHOTOS) {
        problem.value = t('community.photos.limit');
        return;
    }
    if (!isPublic.value) return upload(files);
    preparing.value = true;
    regain('.photo-working');
    try {
        // Prepare sequentially. Keep compressed blobs for publication, never full-size camera bitmaps.
        for (const file of files) {
            const image = await prepare(file, props.route);
            if (life.signal.aborted) return;
            const marker = props.target.place;
            if (marker) {
                image.place = {
                    lon: marker.lon,
                    lat: marker.lat,
                    method: 'manual',
                    alongM: image.nearest(marker)?.alongM ?? NaN,
                };
                await image.check(image.place);
                if (life.signal.aborted) return;
            }
            const url = URL.createObjectURL(image.blob);
            previews.value = [...previews.value, { image, description: '', url }];
        }
        pending.value = files;
        position.value = await positioner(props.route);
        review(0);
    } catch (error) {
        discard();
        problem.value = reason(error);
    } finally {
        preparing.value = false;
        if (preview.value) focus('.photo-nav strong');
        else regain('.photo-actions .primary');
    }
}
async function upload(files: File[]) {
    const account = session.value;
    if (!account?.current() || busy.value) return;
    if (isPublic.value && (missing.value >= 0 || files.length !== previews.value.length)) return;
    busy.value = uploading.value = true;
    completed.value = 0;
    regain('.photo-working');
    let skipped = 0;
    const finished = new Set<number>();
    const added: Photo[] = [];
    for (const [i, file] of files.entries()) {
        if (!account.current() || !open.value) break;
        progress.value = t('community.photos.uploading', { number: i + 1, total: files.length });
        try {
            const ready = previews.value[i];
            const prepared = ready?.image ?? (await prepare(file, props.route));
            if (!account.current() || !open.value) break;
            const change = { place: prepared.place, description: oneLine(ready?.description ?? '') };
            const photo = await savePhoto(account, props.target, prepared, change, prepared.check);
            if (!account.current()) break;
            mine.value = [photo, ...mine.value];
            finished.add(i);
            added.push(photo);
            completed.value++;
        } catch (error) {
            skipped++;
            problem.value = reason(error);
            if (!(error instanceof PhotoError)) {
                skipped += files.length - i - 1;
                break;
            }
            // Invalid or hidden private files were never ready to send.
            if (!isPublic.value) finished.add(i);
        }
    }
    progress.value =
        files.length > 1
            ? [
                  added.length && t('community.photos.added', { count: added.length }),
                  skipped && t('community.photos.skipped', { count: skipped }),
              ]
                  .filter(Boolean)
                  .join(' ')
            : '';
    busy.value = false;
    if (added.length && account.current()) {
        if (isPublic.value && added.length === files.length) {
            published = added;
            close();
            return;
        }
        emit('changed', added);
        if (!isPublic.value && files.length === 1) await select(added[0]);
    }
    uploading.value = false;
    if (!account.current() || !open.value) return;
    // A partial failure must not send an accepted picture again on retry.
    pending.value = files.filter((_, index) => !finished.has(index));
    previews.value = previews.value.filter(({ url }, index) => {
        if (!finished.has(index)) return true;
        URL.revokeObjectURL(url);
        return false;
    });
    review(Math.max(0, Math.min(current.value, pending.value.length - 1)));
    // To what could not be sent, to the one photo that was added, or to the first of them in the gallery.
    const arrived = photos.value.findIndex((photo) => added.includes(photo)) + 1;
    regain('.photo-nav strong', `.photo-grid button:nth-child(${arrived})`, '.photo-actions .primary');
}
function edit() {
    const row = active.value!;
    const saved = savedEdit(row);
    pinned = placed.value;
    draft.value = saved?.place === undefined ? pinned : saved.place;
    description.value = saved?.description ?? row.description ?? '';
    props.drafts?.get(draftKey())?.edits.delete(row.id);
    mode.value = 'edit';
    problem.value = '';
}
function setPlace(place: PhotoPlace | null) {
    draft.value = place;
    if (preview.value) {
        preview.value.image.place = place;
        previews.value = [...previews.value];
    }
}
/** Without a pin there is none to remove, and the button is off. The slider places it again. */
function clear(event: Event) {
    void holdFocus(event.target, nextTick(), [() => find('input[type=range]')]);
    setPlace(null);
}
function slide(event: Event) {
    setPlace(position.value!.at((event.target as HTMLInputElement).valueAsNumber));
}
async function apply() {
    const account = session.value;
    const photo = active.value;
    if (!account?.current() || busy.value || !photo || !editable.value) return;
    busy.value = true;
    problem.value = '';
    try {
        if (mode.value === 'delete') {
            await deletePhoto(account, photo);
            if (!account.current()) return;
            const before = selected.value;
            mine.value = mine.value.filter((row) => row.id !== photo.id);
            gallery.value = gallery.value.filter((row) => row.id !== photo.id);
            emit('changed');
            await select(undefined, before);
            progress.value = t('community.photos.deleted');
        } else if (mode.value === 'edit') {
            // Only what is new: a pin that stays needs no check, and a text that stays no review.
            const place = moved();
            const text = oneLine(description.value);
            const words = text === (photo.description ?? '') ? undefined : text;
            if (place !== undefined || words !== undefined) {
                const change = { place, description: words };
                const check = (place: PhotoPlace | null) => position.value!.check(place);
                const updated = await savePhoto(account, props.target, photo, change, check);
                if (!account.current()) return;
                mine.value = mine.value.map((row) => (row.id === photo.id ? updated : row));
                emit('changed');
            }
            mode.value = 'view';
        }
    } catch (error) {
        problem.value = reason(error);
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <AppDialog :open="open" :title="mapping ? t('community.photos.edit') : t('photos.button')" @close="dismiss">
        <div
            ref="panel"
            class="route-photos"
            :class="{ 'photo-enlarged': enlarged, 'photo-mapping': mapping }"
            data-testid="route-photo-gallery"
            @keydown="browse"
        >
            <!-- A region that says something is there before its words, or a screen reader passes over them. -->
            <div role="status" class="empty:absolute">
                <div v-if="uploading || preparing" class="photo-body photo-working" tabindex="-1">
                    <span>{{ preparing ? t('community.photos.loading') : progress }}</span>
                    <progress
                        :aria-label="preparing ? t('community.photos.loading') : progress"
                        :value="completed || undefined"
                        :max="pending.length || 1"
                    />
                </div>
            </div>
            <div v-if="!uploading && !preparing" ref="body" class="photo-body" :aria-busy="loading || busy">
                <strong
                    v-if="title && !enlarged && !mapping && !(active && target.place && mode === 'view')"
                    class="photo-title"
                    >{{ title }}</strong
                >
                <div role="status" class="empty:absolute">
                    <p v-if="loading">{{ words ? t('community.photos.loading') : '…' }}</p>
                </div>
                <template v-if="!loading && !unavailable && words">
                    <template v-if="mapping">
                        <PhotoMap :lines="route.lines" :point="placed" :t="t" @pick="pick" />
                        <div class="photo-reference">
                            <img
                                v-if="preview || active"
                                :src="preview?.url ?? src(active!, 'thumbnail')"
                                :alt="shownWords"
                            />
                            <div>
                                <strong>{{ placed ? distance : t('community.photos.unplaced') }}</strong>
                                <p class="photo-note">{{ t('community.photos.place_map') }}</p>
                            </div>
                        </div>
                    </template>
                    <template v-else>
                        <p v-if="amending && session && !enlarged" class="photo-note">
                            {{ t('community.photos.immediate') }}
                        </p>
                        <!-- Keep thumbnails mounted so returning to a long gallery doesn't fetch them all over again. -->
                        <div v-if="photos.length" v-show="!active && !pending.length" class="photo-grid">
                            <button
                                v-for="(photo, i) in photos"
                                :key="photo.id"
                                type="button"
                                :aria-disabled="busy || undefined"
                                @click="select(photo)"
                            >
                                <img
                                    :src="src(photo, 'thumbnail')"
                                    :alt="photoWords(t, photo, i + 1, photos.length, [placeOf(photo)?.name])"
                                    loading="lazy"
                                    decoding="async"
                                />
                                <span v-if="reviewLabel(photo)" class="photo-status" :class="marks?.get(photo.id)">{{
                                    reviewLabel(photo)
                                }}</span>
                            </button>
                        </div>
                        <template v-if="active">
                            <h3 v-if="mode === 'edit'" class="photo-step-title sr-only" tabindex="-1">
                                {{ t('community.photos.change') }}
                            </h3>
                            <div role="status" class="empty:absolute">
                                <strong
                                    v-if="reviewLabel(active)"
                                    class="photo-status"
                                    :class="marks?.get(active.id)"
                                    >{{ reviewLabel(active) }}</strong
                                >
                            </div>
                            <div v-if="mode === 'view'" class="photo-nav">
                                <button
                                    type="button"
                                    class="square"
                                    v-if="photos.length > 1"
                                    :disabled="selected === 1"
                                    :aria-label="t('community.photos.previous')"
                                    :title="t('community.photos.previous')"
                                    @click="select(photos[selected - 2])"
                                >
                                    <AppIcon name="chevron-right" class="photo-prev" />
                                </button>
                                <strong aria-live="polite" aria-atomic="true" tabindex="-1"
                                    >{{ label(selected) }}<span v-if="said" class="sr-only">: {{ said }}</span></strong
                                >
                                <button
                                    type="button"
                                    class="square"
                                    v-if="photos.length > 1"
                                    :disabled="selected === photos.length"
                                    :aria-label="t('community.photos.next')"
                                    :title="t('community.photos.next')"
                                    @click="select(photos[selected])"
                                >
                                    <AppIcon name="chevron-right" />
                                </button>
                            </div>
                            <div v-if="failedImage" class="photo-error">
                                <p role="alert">{{ t('community.photos.failed') }}</p>
                                <button
                                    type="button"
                                    class="btn outline"
                                    @click="
                                        failedImage = false;
                                        focus('.photo-zoom');
                                    "
                                >
                                    {{ t('community.photos.retry') }}
                                </button>
                            </div>
                            <!-- The button lies over the photo and not round it, so that the photo keeps its own words. -->
                            <div v-else class="photo-frame">
                                <img
                                    :key="active.id"
                                    :src="src(active, 'image')"
                                    :alt="shownWords"
                                    class="photo-large"
                                    @load="loadedImage = active.id"
                                    decoding="async"
                                    @error="lose"
                                />
                                <button
                                    v-if="mode === 'view'"
                                    type="button"
                                    class="photo-zoom"
                                    :aria-label="zoomLabel"
                                    :title="zoomLabel"
                                    :aria-expanded="enlarged"
                                    @click="enlarged = !enlarged"
                                ></button>
                            </div>
                            <p v-if="mode === 'delete'" :id="noteId" class="photo-question" tabindex="-1">
                                {{ isPublic ? t('community.photos.delete_public') : t('community.photos.delete') }}
                            </p>
                            <template v-else-if="!enlarged">
                                <!-- Approving the photo publishes these words too. -->
                                <p v-if="sender?.description">{{ sender.description }}</p>
                                <p
                                    v-if="sender?.photographer || active.photographer || active.taken_at_ms != null"
                                    class="photo-credit"
                                >
                                    <span
                                        v-if="
                                            active.photographer &&
                                            isPublic &&
                                            (!active.review || active.review === 'accepted')
                                        "
                                    >
                                        {{ t('community.photos.by') }}
                                        <a :href="base.path('/ruter/' + target.id + '/forfatter?photo=' + active.id)">{{
                                            active.photographer
                                        }}</a>
                                    </span>
                                    <span v-else-if="sender?.photographer">
                                        {{ t('community.photos.sender') }}
                                        <a
                                            v-if="sender.profile"
                                            :href="base.path(sender.profile)"
                                            target="_blank"
                                            rel="noopener"
                                            >@{{ sender.photographer }}</a
                                        >
                                        <strong v-else>@{{ sender.photographer }}</strong>
                                    </span>
                                    <time
                                        v-if="active.taken_at_ms != null"
                                        :datetime="new Date(active.taken_at_ms).toISOString()"
                                    >
                                        {{
                                            t('community.photos.taken', {
                                                date: base.date(active.taken_at_ms, {
                                                    dateStyle: 'medium',
                                                    timeStyle: 'short',
                                                }),
                                            })
                                        }}
                                    </time>
                                </p>
                            </template>
                        </template>
                        <template v-else-if="preview">
                            <div class="photo-nav">
                                <button
                                    v-if="pending.length > 1"
                                    type="button"
                                    class="square"
                                    :aria-disabled="!current || undefined"
                                    :aria-label="t('community.photos.previous')"
                                    @click="current && review(current - 1)"
                                >
                                    <AppIcon name="chevron-right" class="photo-prev" />
                                </button>
                                <strong aria-live="polite" tabindex="-1" :aria-describedby="noteId">{{
                                    t('community.photos.photo', { number: current + 1, total: pending.length })
                                }}</strong>
                                <button
                                    v-if="pending.length > 1"
                                    type="button"
                                    class="square"
                                    :aria-disabled="current + 1 === pending.length || undefined"
                                    :aria-label="t('community.photos.next')"
                                    @click="current + 1 < pending.length && review(current + 1)"
                                >
                                    <AppIcon name="chevron-right" />
                                </button>
                            </div>
                            <img class="photo-large" :src="preview.url" :alt="shownWords" />
                        </template>
                        <template v-else>
                            <p v-if="!photos.length && (session || isPublic)">{{ t('community.photos.empty') }}</p>
                            <p v-if="!session">{{ t('community.photos.login') }}</p>
                            <p v-else-if="mine.length === MAX_PHOTOS">{{ t('community.photos.limit') }}</p>
                            <template v-else>
                                <p v-if="!photos.length && !target.place" class="photo-note">
                                    {{ t('community.photos.placement') }}
                                </p>
                                <p>{{ isPublic ? t('community.photos.public') : t('community.photos.private') }}</p>
                                <p :id="noteId" class="photo-note">{{ t('community.photos.details') }}</p>
                            </template>
                        </template>
                        <div v-if="preview || (active && mode === 'edit')" class="photo-describe">
                            <label :for="describeId">{{ t('community.photos.describe') }}</label>
                            <input
                                :id="describeId"
                                type="text"
                                autocomplete="off"
                                data-testid="photo-description"
                                :value="description"
                                :maxlength="DESCRIPTION_LENGTH"
                                :aria-describedby="describeId + '-why'"
                                :readonly="busy"
                                @input="describe"
                            />
                            <p :id="describeId + '-why'" class="photo-note">
                                {{ t('community.photos.describe_why') }}
                                <template v-if="rereviewed">{{ t('community.photos.describe_review') }}</template>
                            </p>
                        </div>
                        <div
                            :class="{ 'photo-confirmation': preview }"
                            v-if="(active && mode !== 'delete' && !enlarged) || preview"
                        >
                            <p v-if="preview" :id="noteId" class="photo-question">
                                {{ t('community.photos.confirm_note') }}
                            </p>
                            <div class="photo-spot">
                                <svg v-if="drawing" viewBox="0 0 128 128" aria-hidden="true">
                                    <path
                                        :d="drawing.path"
                                        fill="none"
                                        stroke="currentColor"
                                        stroke-width="3"
                                        stroke-linecap="round"
                                        stroke-linejoin="round"
                                    />
                                    <circle v-if="pin" :cx="pin.x" :cy="pin.y" r="7" />
                                </svg>
                                <button
                                    v-if="movable && drawing && (preview || mode === 'edit')"
                                    class="photo-expand"
                                    type="button"
                                    :aria-label="t('community.photos.expand')"
                                    :title="t('community.photos.expand')"
                                    @click="expandMap"
                                >
                                    <AppIcon name="scan" :size="18" />
                                </button>
                                <div>
                                    <span role="status">{{ locating ? t('community.photos.loading') : '' }}</span>
                                    <strong v-if="!locating && photoPlace" class="photo-place-name">
                                        <PlaceIcon :kind="photoPlace.place_kind" badge />
                                        <span>{{ photoPlace.name }}</span>
                                    </strong>
                                    <strong v-else-if="!locating">{{
                                        placed ? t(`community.photos.${placed.method}`) : t('community.photos.unplaced')
                                    }}</strong>
                                    <p v-if="placed">{{ distance }}</p>
                                    <button
                                        v-if="active && mode === 'view' && placed && canLocate"
                                        type="button"
                                        class="btn plain"
                                        @click="locate"
                                    >
                                        <AppIcon name="map-pin" />{{ t('community.editor.map') }}
                                    </button>
                                </div>
                            </div>
                        </div>
                    </template>
                    <template v-if="movable && (mapping || mode === 'edit' || (preview && draft?.method !== 'gps'))">
                        <input
                            type="range"
                            :value="draft?.alongM ?? 0"
                            :max="position!.lengthM"
                            min="0"
                            step="any"
                            :aria-label="t('community.photos.edit')"
                            :aria-valuetext="draft ? distance : t('community.photos.unplaced')"
                            :disabled="busy"
                            @input="slide"
                        />
                        <p v-if="active && !mapping" class="photo-note">{{ t('community.photos.details') }}</p>
                    </template>
                </template>
            </div>
            <SaidLine :text="!uploading && progress" role="status" />
            <SaidLine :text="problem" role="alert" />
            <SaidLine
                :text="
                    pending.length > 0 &&
                    missing >= 0 &&
                    !uploading &&
                    !mapping &&
                    t('community.photos.required', { number: missing + 1 })
                "
                role="status"
            />
            <div
                v-if="!loading && words && !enlarged && !uploading && !preparing"
                class="photo-actions"
                :class="{ 'photo-review': preview || mode === 'edit', 'photo-approval': mayApprove && mode === 'view' }"
            >
                <template v-if="mapping">
                    <button type="button" class="btn outline" @click="leaveMap()">
                        {{ t('community.editor.back') }}
                    </button>
                    <button type="button" class="btn primary" :disabled="!placed" @click="leaveMap(true)">
                        {{ t('community.editor.done') }}
                    </button>
                </template>
                <button
                    v-else-if="unavailable"
                    type="button"
                    class="btn primary"
                    @click="
                        holdFocus($event.target, start(), [
                            () => find('.photo-grid button'),
                            () => find('.photo-actions .primary'),
                        ])
                    "
                >
                    {{ t('community.photos.retry') }}
                </button>
                <template v-else-if="active && mode === 'view'">
                    <button type="button" class="btn outline" @click="select()">
                        {{ t('community.photos.gallery') }}
                    </button>
                    <!-- The pin has to be known before it can be left alone or moved. -->
                    <button v-if="editable && !locating" type="button" class="btn outline" @click="edit">
                        {{ t('community.photos.change') }}
                    </button>
                    <button
                        v-if="mayApprove"
                        type="button"
                        class="btn primary"
                        :disabled="busy || failedImage || loadedImage !== active.id"
                        @click="holdFocus($event.target, approve())"
                    >
                        {{ t('community.photos.approve') }}
                    </button>
                    <button
                        v-if="editable"
                        type="button"
                        class="square"
                        :title="t('community.editor.delete')"
                        :aria-label="t('community.editor.delete')"
                        @click="
                            mode = 'delete';
                            problem = '';
                        "
                    >
                        <AppIcon name="trash-2" />
                    </button>
                </template>
                <template v-else-if="active">
                    <button
                        type="button"
                        class="btn outline"
                        :disabled="busy"
                        @click="
                            mode = 'view';
                            problem = '';
                        "
                    >
                        {{ t('community.editor.back') }}
                    </button>
                    <button
                        v-if="mode === 'edit' && !isPublic && movable"
                        type="button"
                        class="btn outline"
                        :disabled="!draft || busy"
                        @click="clear"
                    >
                        {{ t('community.photos.clear') }}
                    </button>
                    <button
                        type="button"
                        class="btn"
                        :class="mode === 'delete' ? 'danger' : 'primary'"
                        :disabled="busy"
                        :aria-describedby="mode === 'delete' ? noteId : undefined"
                        @click="holdFocus($event.target, apply())"
                    >
                        {{ mode === 'delete' ? t('community.editor.delete') : t('community.photos.save') }}
                    </button>
                </template>
                <a v-else-if="!session" class="btn primary" :href="base.path('/logg-inn')">{{
                    t('community.editor.login')
                }}</a>
                <template v-else-if="pending.length">
                    <button
                        type="button"
                        class="btn outline"
                        @click="
                            discard();
                            progress = problem = '';
                            focus('.photo-actions .primary');
                        "
                    >
                        {{ t('community.editor.back') }}
                    </button>
                    <button
                        v-if="preview && movable && draft?.method !== 'gps'"
                        type="button"
                        class="btn outline photo-clear"
                        :disabled="!draft || busy"
                        :title="t('community.photos.clear')"
                        :aria-label="t('community.photos.clear')"
                        @click="clear"
                    >
                        <span>{{ t('community.photos.clear') }}</span>
                        <svg
                            aria-hidden="true"
                            width="20"
                            height="20"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            stroke-width="1.8"
                            fill="none"
                            stroke-linecap="round"
                        >
                            <path d="M3 3l18 18M5 6a8 8 0 0 0-1 4c0 5 8 12 8 12l4-4M9 3a8 8 0 0 1 10 11" />
                        </svg>
                    </button>
                    <button
                        type="button"
                        class="btn primary"
                        :disabled="missing >= 0"
                        :aria-describedby="noteId"
                        @click="upload(pending)"
                    >
                        {{ isPublic ? t('community.photos.publish') : t('community.photos.retry') }}
                    </button>
                </template>
                <template v-else-if="mine.length < MAX_PHOTOS">
                    <input
                        ref="picker"
                        type="file"
                        hidden
                        multiple
                        accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
                        @change="choose"
                    />
                    <button
                        type="button"
                        class="btn primary"
                        :aria-describedby="noteId"
                        :aria-disabled="busy || undefined"
                        @click="busy || picker?.click()"
                    >
                        <AppIcon name="file-up" />{{
                            isPublic ? t('community.photos.choose') : t('community.photos.add')
                        }}
                    </button>
                </template>
            </div>
        </div>
    </AppDialog>
</template>
