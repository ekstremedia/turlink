<script setup lang="ts">
// The favourites' group of "Mine and shared" (`routes/RouteFavourites.vue`), with the finder's texts. It and they come with
// the route views, by the one load `RouteHost.vue` makes, so the group is there when its presses have something to open
// them. A virtual-DOM component for the reason that one is.
import { provide } from 'vue';
import { I18N_KEY, useI18n, withMessages } from '../../i18n';
import type { Controller } from '../../record/controller';
import type { PanelFavourites } from './panel-head';
import type { FavouritesGroup } from './route-finder-source';
import type { ScreenUi } from './screen';

const props = defineProps<{ group: FavouritesGroup; ctl: Controller; ui: ScreenUi; query: string }>();
const emit = defineEmits<{ told: [told: PanelFavourites] }>();

const page = useI18n();
provide(
    I18N_KEY,
    withMessages(page, () => props.group.texts),
);
</script>

<template>
    <!-- Another one for another account, so that no row of the last one's eases out on the next one's page. -->
    <component
        :is="props.group.view"
        :key="props.ctl.state.account.owner"
        :ctl="props.ctl"
        :ui="props.ui"
        :query="props.query"
        @told="(told: PanelFavourites) => emit('told', told)"
    />
</template>
