<script setup lang="ts">
// The finder's route views, brought when the finder opens: their code and their texts at once (most often fetched ahead,
// `route-finder-source.ts`), then drawn with what the finder hands this (`routes/RouteFinder.vue`, whose props these are, one by
// one: `v-bind="$attrs"` would add a helper to the runtime that every page loads). If either cannot be had, one sentence and Try
// again stand in their place and `failed` is said, so that the finder shows its own view meanwhile. What came with them for that
// view, the favourites' group, is handed back as `brought`, and taken back as this goes: the group is drawn only while the
// route views are, which its presses open (`FavouritesHost.vue`). A virtual-DOM component for
// the reason `ShareHost.vue` is one: a Vapor `<component :is>` for a lazy piece costs every page's first file.
import { onBeforeUnmount, onMounted, ref, shallowRef, type Component } from 'vue';
import { useI18n } from '../../i18n';
import { usePanelTexts } from './panel-texts';
import type { MapView } from '../../map/view';
import type { Controller } from '../../record/controller';
import type { LinkedRoute } from './screen';
import { routeFinderSource, type FavouritesGroup } from './route-finder-source';

const props = defineProps<{
    ctl: Controller;
    view: MapView;
    open: boolean;
    tab: import('../../routes/selection').RouteTab;
    linkRoute?: LinkedRoute | null;
}>();
const emit = defineEmits<{
    failed: [failed: boolean];
    brought: [group: FavouritesGroup | null];
    preview: [id: string | null];
}>();

const page = useI18n();
const { source, texts } = usePanelTexts(page);
const loadTexts = source((again) => {
    const request = routeFinderSource.texts(page.path, again);
    // Retry can replace a stalled read. Let the map join this one before the old answer can arrive.
    props.view.ensureRoutes();
    return request;
});
const View = shallowRef<Component | null>(null);
const failed = ref(false);

/** A stalled chunk or text request must leave a way to try again. */
async function load() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = failed.value;
    failed.value = false;
    try {
        const [view] = await Promise.race([
            new Promise<never>((_, reject) => (timer = setTimeout(reject, 15_000))),
            Promise.all([routeFinderSource.component(), loadTexts(again)]),
        ]);
        View.value = view.default;
        emit('brought', {
            view: view.Favourites,
            get texts() {
                return texts.value;
            },
        });
    } catch {
        failed.value = true;
    } finally {
        clearTimeout(timer);
    }
    emit('failed', failed.value);
}
onMounted(load);
onBeforeUnmount(() => emit('brought', null));

/** The button goes while the try is on: the focus goes to the finder's close button first, which stays. */
function retry({ target }: Event) {
    (target as Element).closest('.map-finder')?.querySelector<HTMLElement>('.map-finder-title .square')?.focus();
    void load();
}
</script>

<template>
    <component
        :is="View"
        v-if="View"
        :ctl="props.ctl"
        :view="props.view"
        :open="props.open"
        :tab="props.tab"
        :link-route="props.linkRoute"
        @preview="(id: string | null) => emit('preview', id)"
    />
    <div v-else-if="failed" class="map-ask" data-testid="map-finder-routes-failed">
        <p role="alert">{{ page.t('map.finder.routes_failed') }}</p>
        <button type="button" class="btn outline" data-testid="map-finder-routes-retry" @click="retry">
            {{ page.t('map.note.tiles_retry') }}
        </button>
    </div>
</template>
