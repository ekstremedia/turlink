<script setup vapor lang="ts">
// "More" in the trip panel's head (`route-more-menu`): what one does with a route now and then, out of the way of what one reads.
// A signed-in walker can propose changes to this route, save a separate copy or report a route. An administrator opens it in the review, and the
// author can be asked to be a friend, where that is offered. A guest has the one way in. It is the screen's small pane
// (`AppDialog`), under the button that opened it (`at`).
//
// Saving a copy leaves the page when it is there. Until then the menu stays, and says why where it could not be saved, also to
// somebody who had closed it: that stands there the next time it opens, once.
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { contributor, refusalOf } from '../../routes/contribute';
import PhotoIcon from '../../route-photos/PhotoIcon.vue';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';

const props = defineProps<{
    /** Where the button stands; none while the menu is closed. */
    at: DOMRect | null;
    id: string;
    revision: string;
    /** A walker's own walk, which can be copied, and not a marked route. */
    walk: boolean;
    viewer?: number;
    admin?: boolean;
    friend: string | null;
    may: () => Promise<boolean>;
}>();
const emit = defineEmits<{ close: []; photos: []; report: []; friend: [username: string] }>();
const i18n = useI18n();
const { t, path } = i18n;

/** It eases out from where it stood. */
const place = shallowRef<Record<string, string>>({});
const pending = ref(false);
const error = ref('');
watch(
    () => props.at,
    (at) => {
        if (!at) return void (error.value = '');
        const top = `${at.bottom + 2}px`;
        place.value = { top, right: `${innerWidth - at.right}px`, maxHeight: `calc(100dvh - ${top} - 8px)` };
    },
);
const lifetime = new AbortController();
/** Its place is that of the button, which a turned phone or another width moves. */
const moved = () => props.at && emit('close');
onMounted(() => addEventListener('resize', moved));
onBeforeUnmount(() => {
    lifetime.abort();
    removeEventListener('resize', moved);
});

async function copy() {
    if (pending.value) return;
    pending.value = true;
    error.value = '';
    try {
        const session = await contributor(props.viewer, props.may, lifetime);
        if (!session.current() || lifetime.signal.aborted) return;
        const { status, body } = await session.api.routes('POST', 'route-plans', {
            copy_id: props.id,
            copy_revision: props.revision,
        });
        if (!session.current() || lifetime.signal.aborted) return;
        if ((status === 200 || status === 201) && typeof body?.id === 'string')
            window.location.assign(path('/rediger-kart') + '#plan=' + encodeURIComponent(body.id));
        else error.value = refusalOf(status, i18n);
    } catch {
        error.value = t('routes.community.failed');
    } finally {
        pending.value = false;
    }
}
const review = computed(() => path('/admin/turforslag') + '?route=' + encodeURIComponent(props.id));
// Keep both ids in the fragment. Opening the editor writes nothing and never silently switches to a newer line.
const amend = computed(
    () => path('/rediger-kart') + '#amend=' + encodeURIComponent(props.id) + '.' + encodeURIComponent(props.revision),
);
</script>

<template>
    <AppDialog
        pane
        :open="!!props.at"
        :title="t('nav.more')"
        class="route-more-pane"
        :style="place"
        @close="emit('close')"
    >
        <div data-testid="route-more-menu">
            <template v-if="props.viewer">
                <a
                    v-if="props.walk"
                    class="map-menu-row"
                    data-testid="route-amend"
                    :href="amend"
                    @click="emit('close')"
                >
                    <AppIcon name="pencil" :size="19" />{{ t('routes.community.amend') }}
                </a>
                <button
                    type="button"
                    class="map-menu-row"
                    data-testid="open-route-photos"
                    aria-haspopup="dialog"
                    @click="emit('photos')"
                >
                    <PhotoIcon />{{ t('photos.add') }}
                </button>
                <button
                    v-if="props.walk"
                    type="button"
                    class="map-menu-row"
                    data-testid="route-copy"
                    :aria-disabled="pending"
                    @click="copy"
                >
                    <AppIcon name="copy" :size="19" />{{ t('routes.community.copy') }}
                </button>
                <button type="button" class="map-menu-row" data-testid="route-more-report" @click="emit('report')">
                    <AppIcon name="message-square" :size="19" />{{ t('routes.community.report') }}
                </button>
                <button
                    v-if="props.friend"
                    type="button"
                    class="map-menu-row"
                    data-testid="route-friend"
                    aria-haspopup="dialog"
                    @click="emit('friend', props.friend)"
                >
                    <AppIcon name="user-plus" :size="19" />{{ t('routes.community.add_friend') }}
                </button>
                <a
                    v-if="props.admin && props.walk"
                    class="map-menu-row"
                    data-testid="route-admin"
                    :href="review"
                    target="_blank"
                    rel="noopener"
                    @click="emit('close')"
                >
                    <AppIcon name="shield-check" :size="19" />{{ t('routes.community.admin') }}
                </a>
            </template>
            <a v-else class="map-menu-row" data-testid="route-more-login" :href="path('/logg-inn')">
                <AppIcon name="log-in" :size="19" />{{
                    props.walk ? t('routes.community.login') : t('routes.community.signin')
                }}
            </a>
            <SaidLine :text="error" role="alert" />
        </div>
    </AppDialog>
</template>
