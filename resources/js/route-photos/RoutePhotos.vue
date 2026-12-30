<script setup lang="ts">
// One route, one active position. Neither the photo grid nor the full image loads with the map.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, useTemplateRef, watch } from 'vue';
import { loadCommunityTexts } from '../community';
import AppDialog from '../components/ui/AppDialog.vue';
import AppIcon from '../components/ui/AppIcon.vue';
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
import { PhotoError, positioner, prepare, type PhotoPlace, type PhotoRoute } from './prepare';
import '../../css/route-photos.css';

const props = defineProps<{
    target: PhotoTarget;
    route: PhotoRoute;
    title?: string;
    canLocate?: boolean;
    initialIds?: string[];
}>();
const emit = defineEmits<{
    close: [];
    changed: [];
    locate: [point: { lon: number; lat: number; id: string; thumbnail: string }];
}>();
const base = useI18n();
const words = shallowRef<I18n>();
const t: I18n['t'] = (key, params) => (words.value ?? base).t(key, params);
const panel = useTemplateRef<HTMLElement>('panel');
const body = useTemplateRef<HTMLElement>('body');
const picker = useTemplateRef<HTMLInputElement>('picker');
const noteId = useId();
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
    const group: Photo[] = [];
    for (const id of initial) {
        const photo = remaining.get(id);
        if (photo) {
            group.push(photo);
            remaining.delete(id);
        }
    }
    return [...group, ...remaining.values()];
});
const activeId = ref<string>();
// One-based, like the label and the button's place in the grid. Zero returns to the gallery.
const selected = computed(() => photos.value.findIndex((photo) => photo.id === activeId.value) + 1);
const active = computed(() => photos.value[selected.value - 1]);
const editable = computed(() => !!active.value && owned.value.has(active.value.id));
const mode = ref<'view' | 'edit' | 'delete'>('view');
const pending = shallowRef<File[]>([]);
const busy = ref(false);
const progress = ref('');
const problem = ref('');
const failedImage = ref(false);
const enlarged = ref(false);
const zoomLabel = computed(() =>
    enlarged.value ? t('community.editor.preview_zoom_out') : t('community.editor.preview_zoom_in'),
);
const position = shallowRef<Awaited<ReturnType<typeof positioner>>>();
const locating = ref(false);
const draft = shallowRef<PhotoPlace | null>(null);
const placed = computed(() => {
    if (mode.value === 'edit') return draft.value;
    const photo = active.value;
    if (!photo?.method) return null;
    const place = position.value?.nearest(photo);
    return place ? { ...place, method: photo.method } : null;
});
const drawing = computed(() => routeDrawing(props.route.lines, 128, 12));
const pin = computed(() => placed.value && drawing.value?.project(placed.value.lon, placed.value.lat));
const distance = computed(() => {
    const m = placed.value?.alongM ?? 0;
    return t('community.photos.distance', {
        distance: m < 1000 ? metresText(m, base.number) : distanceKmText(m, base.number),
    });
});

function close() {
    if (!open.value) return;
    life.abort();
    open.value = false;
    void nextTick(async () => {
        if (canMove(panel.value)) await settled(panel.value);
        emit('close');
    });
}
function retire() {
    mine.value = [];
    pending.value = [];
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
    } catch (error) {
        unavailable.value = true;
        problem.value = words.value ? reason(error) : t('photos.failed');
    } finally {
        loading.value = false;
    }
    const first = photos.value[0];
    if (!unavailable.value && first && initial.has(first.id)) void select(first);
}
onMounted(() => {
    window.addEventListener('storage', checkSession);
    window.addEventListener('pageshow', checkSession);
    void start();
});
onBeforeUnmount(() => {
    life.abort();
    window.removeEventListener('storage', checkSession);
    window.removeEventListener('pageshow', checkSession);
});
watch(() => [props.target.kind, props.target.id].join('/'), retire);

// A control that opened a different step has left the screen. Give the keyboard a place in that step.
function focus(selector: string) {
    void nextTick(() => {
        if (open.value) panel.value?.querySelector<HTMLElement>(selector)?.focus();
    });
}
watch(mode, (next, previous) => {
    if (next === 'edit') focus('input[type=range]');
    else if (next === 'delete') focus('.photo-question');
    else if (active.value) focus(previous === 'delete' ? '.photo-actions .square' : '.photo-nav strong');
});
function browse(event: KeyboardEvent) {
    if (!active.value || mode.value !== 'view' || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape' && enlarged.value) {
        event.preventDefault();
        event.stopPropagation();
        enlarged.value = false;
        focus('.photo-frame');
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
        if (error.status === 422) return t('community.photos.invalid');
    }
    return t('community.editor.failed');
}
function src(photo: Photo, size: 'thumbnail' | 'image') {
    // Owners can still edit an older upload that is no longer on the published line.
    const path = owned.value.has(photo.id) ? '/account/route-photos' : '/api/routes/photos';
    return `${path}/${photo.id}/${size}`;
}
function label(number: number) {
    return t('community.photos.photo', { number, total: photos.value.length });
}
async function select(photo?: Photo, before = selected.value) {
    if (body.value) body.value.scrollTop = 0;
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
function locate() {
    const photo = active.value;
    if (!placed.value || !photo) return;
    const { lat, lon } = placed.value;
    emit('locate', { lat, lon, id: photo.id, thumbnail: src(photo, 'thumbnail') });
    close();
}
function choose() {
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
    pending.value = files;
    if (isPublic.value) focus('.photo-question');
    else void upload();
}
async function upload() {
    const account = session.value;
    if (!account?.current() || busy.value) return;
    const files = pending.value;
    pending.value = [];
    busy.value = true;
    let skipped = 0;
    let added: Photo | undefined;
    // Decode one file at a time. Several full-resolution phone photos at once can exhaust browser memory.
    for (const [i, file] of files.entries()) {
        if (!account.current()) break;
        progress.value = t('community.photos.uploading', { number: i + 1, total: files.length });
        try {
            const prepared = await prepare(file, props.route);
            if (!account.current()) break;
            const photo = await savePhoto(account, props.target, prepared, prepared.place, prepared.check);
            if (!account.current()) break;
            mine.value = [photo, ...mine.value];
            added = photo;
        } catch (error) {
            skipped++;
            problem.value = reason(error);
            // Keep going after a bad file, but don't repeat a refused request for every remaining photo.
            if (!(error instanceof PhotoError)) {
                skipped += files.length - i - 1;
                break;
            }
        }
    }
    progress.value = skipped && files.length > 1 ? t('community.photos.skipped', { count: skipped }) : '';
    busy.value = false;
    if (added && account.current()) {
        emit('changed');
        if (files.length === 1) await select(added);
    }
}
function edit() {
    draft.value = placed.value ?? position.value!.at(0);
    mode.value = 'edit';
    problem.value = '';
}
function slide(event: Event) {
    draft.value = position.value!.at((event.target as HTMLInputElement).valueAsNumber);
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
            const updated = await savePhoto(account, props.target, photo, draft.value, position.value!.check);
            if (!account.current()) return;
            mine.value = mine.value.map((row) => (row.id === photo.id ? updated : row));
            mode.value = 'view';
            emit('changed');
        }
    } catch (error) {
        problem.value = reason(error);
    } finally {
        busy.value = false;
    }
}
</script>

<template>
    <AppDialog :open="open" :title="t('photos.button')" @close="close">
        <div
            ref="panel"
            class="route-photos"
            :class="{ 'photo-enlarged': enlarged }"
            data-testid="route-photo-gallery"
            @keydown="browse"
        >
            <div ref="body" class="photo-body" :aria-busy="loading || busy">
                <strong v-if="title && !enlarged" class="photo-title">{{ title }}</strong>
                <p v-if="loading" role="status">{{ words ? t('community.photos.loading') : '…' }}</p>
                <template v-else-if="!unavailable && words">
                    <!-- Keep thumbnails mounted so returning to a long gallery doesn't fetch them all over again. -->
                    <div v-if="photos.length" v-show="!active && !pending.length" class="photo-grid">
                        <button
                            v-for="(photo, i) in photos"
                            :key="photo.id"
                            type="button"
                            :aria-label="label(i + 1)"
                            :disabled="busy"
                            @click="select(photo)"
                        >
                            <img :src="src(photo, 'thumbnail')" :alt="label(i + 1)" loading="lazy" decoding="async" />
                        </button>
                    </div>
                    <template v-if="active">
                        <div v-if="mode === 'view'" class="photo-nav">
                            <button
                                type="button"
                                class="square"
                                :disabled="selected === 1"
                                :aria-label="t('community.photos.previous')"
                                :title="t('community.photos.previous')"
                                @click="select(photos[selected - 2])"
                            >
                                <AppIcon name="chevron-right" class="photo-prev" />
                            </button>
                            <strong aria-live="polite" tabindex="-1">{{ label(selected) }}</strong>
                            <button
                                type="button"
                                class="square"
                                :disabled="selected === photos.length"
                                :aria-label="t('community.photos.next')"
                                :title="t('community.photos.next')"
                                @click="select(photos[selected])"
                            >
                                <AppIcon name="chevron-right" />
                            </button>
                        </div>
                        <div v-if="failedImage" class="photo-error">
                            <p>{{ t('community.photos.failed') }}</p>
                            <button type="button" class="btn outline" @click="failedImage = false">
                                {{ t('community.photos.retry') }}
                            </button>
                        </div>
                        <button
                            v-else
                            type="button"
                            class="photo-frame"
                            :aria-label="zoomLabel"
                            :title="zoomLabel"
                            :aria-expanded="enlarged"
                            :disabled="mode !== 'view'"
                            @click="enlarged = !enlarged"
                        >
                            <img
                                :key="active.id"
                                :src="src(active, 'image')"
                                :alt="label(selected)"
                                class="photo-large"
                                decoding="async"
                                @error="
                                    failedImage = true;
                                    enlarged = false;
                                "
                            />
                        </button>
                        <p v-if="mode === 'delete'" :id="noteId" class="photo-question" tabindex="-1">
                            {{ isPublic ? t('community.photos.delete_public') : t('community.photos.delete') }}
                        </p>
                        <template v-else-if="!enlarged">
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
                                <div>
                                    <span v-if="locating" role="status">{{ t('community.photos.loading') }}</span>
                                    <strong v-else>{{
                                        placed ? t(`community.photos.${placed.method}`) : t('community.photos.unplaced')
                                    }}</strong>
                                    <p v-if="placed">{{ distance }}</p>
                                    <button
                                        v-if="mode === 'view' && placed && canLocate"
                                        type="button"
                                        class="btn plain"
                                        @click="locate"
                                    >
                                        <AppIcon name="map-pin" />{{ t('community.editor.map') }}
                                    </button>
                                </div>
                            </div>
                            <template v-if="mode === 'edit' && position">
                                <input
                                    type="range"
                                    :value="draft?.alongM ?? 0"
                                    :max="position.lengthM"
                                    min="0"
                                    step="any"
                                    :aria-label="t('community.photos.edit')"
                                    :aria-valuetext="draft ? distance : t('community.photos.unplaced')"
                                    :disabled="busy"
                                    @input="slide"
                                />
                                <button
                                    type="button"
                                    class="btn outline"
                                    :disabled="!draft || busy"
                                    @click="draft = null"
                                >
                                    {{ t('community.photos.clear') }}
                                </button>
                                <p class="photo-note">{{ t('community.photos.details') }}</p>
                            </template>
                        </template>
                    </template>
                    <template v-else-if="pending.length">
                        <strong>{{ t('community.photos.selection', { count: pending.length }) }}</strong>
                        <p :id="noteId" class="photo-question" tabindex="-1">
                            {{ t('community.photos.confirm_note') }}
                        </p>
                        <ul>
                            <li v-for="(file, i) in pending" :key="i">{{ file.name }}</li>
                        </ul>
                    </template>
                    <template v-else>
                        <p v-if="!photos.length && (session || isPublic)">{{ t('community.photos.empty') }}</p>
                        <p v-if="!session">{{ t('community.photos.login') }}</p>
                        <p v-else-if="mine.length === MAX_PHOTOS">{{ t('community.photos.limit') }}</p>
                        <template v-else>
                            <p v-if="!photos.length" class="photo-note">{{ t('community.photos.placement') }}</p>
                            <p>{{ isPublic ? t('community.photos.public') : t('community.photos.private') }}</p>
                            <p :id="noteId" class="photo-note">{{ t('community.photos.details') }}</p>
                        </template>
                    </template>
                </template>
            </div>
            <p v-if="progress" role="status">{{ progress }}</p>
            <p v-if="problem" role="alert">{{ problem }}</p>
            <div v-if="!loading && words && !enlarged" class="photo-actions">
                <button v-if="unavailable" type="button" class="btn primary" @click="start">
                    {{ t('community.photos.retry') }}
                </button>
                <template v-else-if="active && mode === 'view'">
                    <button type="button" class="btn outline" @click="select()">
                        {{ t('community.photos.gallery') }}
                    </button>
                    <template v-if="editable">
                        <button v-if="position?.lengthM" type="button" class="btn outline" @click="edit">
                            {{ t('community.photos.edit') }}
                        </button>
                        <button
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
                        type="button"
                        class="btn"
                        :class="mode === 'delete' ? 'danger' : 'primary'"
                        :disabled="busy"
                        :aria-describedby="mode === 'delete' ? noteId : undefined"
                        @click="apply"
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
                            pending = [];
                            focus('.photo-actions .primary');
                        "
                    >
                        {{ t('community.editor.back') }}
                    </button>
                    <button type="button" class="btn primary" :aria-describedby="noteId" @click="upload">
                        {{ t('community.photos.publish') }}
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
                        :disabled="busy"
                        @click="picker?.click()"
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
