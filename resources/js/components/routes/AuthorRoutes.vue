<script setup vapor lang="ts">
// A byline previews the latest named routes. Rows stay on this map, and the full list has its own page.
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { metresText } from '../../record/format';
import { readRoutePage } from '../../routes/client';
import { authorAnswer, type AuthorRoute } from '../../routes/contract';
import { lengthText, pathOf } from '../../routes/describe';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import RouteRow from './RouteRow.vue';

const LIMIT = 4;
const props = defineProps<{ open: boolean; id: string; author: string; may: () => Promise<boolean> }>();
const emit = defineEmits<{ close: []; select: [id: string, title: string]; point: [id: string | null] }>();
const i18n = useI18n();
const { t, date, number, path } = i18n;
const entries = shallowRef<AuthorRoute[]>([]);
const list = useTemplateRef<HTMLElement>('list');
const pending = ref(false);
const failed = ref(false);
/** Tried again after a failure: the button keeps its place, and the focus, meanwhile. */
const again = ref(false);
const rows = computed(() =>
    entries.value.map((route) => ({
        id: route.id,
        title: route.title,
        source: [
            date(route.published_at, { dateStyle: 'medium' }),
            route.licence.replaceAll('-', ' '),
            route.id === props.id ? t('routes.author.current') : '',
        ]
            .filter(Boolean)
            .join(' · '),
        path: pathOf(route.drawing),
        facts: [
            { text: t(`routes.activity.${route.activity}`) },
            { text: t(`routes.grade.${route.grade}`), grade: route.grade },
            { text: lengthText(route.distance_m, undefined, i18n) },
            ...(route.ascent_m === null ? [] : [{ text: '↑ ' + metresText(route.ascent_m, number) }]),
        ],
    })),
);
let request: AbortController | undefined;
onBeforeUnmount(() => request?.abort());
watch(
    () => props.open,
    (open) => {
        request?.abort();
        request = undefined;
        if (!open) return emit('point', null);
        entries.value = [];
        pending.value = again.value = false;
        void read();
    },
);
async function read(retry = false) {
    if (pending.value) return;
    pending.value = true;
    again.value = retry;
    failed.value = false;
    const controller = (request = new AbortController());
    const body = await readRoutePage(props.id, { part: 'author', limit: LIMIT }, props.may, controller, authorAnswer);
    if (request !== controller || !props.open) return;
    pending.value = again.value = false;
    if (!body || body.author !== props.author) {
        failed.value = true;
        return;
    }
    entries.value = body.routes.slice(0, LIMIT);
    if (retry) {
        await nextTick();
        list.value?.querySelector('button')?.focus();
    }
}
</script>

<template>
    <AppDialog
        :open="open"
        :title="t('routes.author.title', { name: author })"
        class="route-author-dialog"
        data-testid="route-author-dialog"
        @close="emit('close')"
    >
        <ol v-if="rows.length" ref="list" class="author-routes">
            <RouteRow
                v-for="row in rows"
                :key="row.id"
                :row="row"
                testid="author-route"
                @point="(on: boolean) => emit('point', on ? row.id : null)"
                :current="row.id === id"
                @press="emit('select', row.id, row.title)"
            />
        </ol>
        <SaidLine :text="pending && t('routes.author.loading')" role="status" />
        <p v-if="failed" role="alert">{{ t('routes.author.failed') }}</p>
        <button
            v-if="failed || again"
            type="button"
            class="btn outline"
            data-testid="author-routes-retry"
            :aria-disabled="pending || undefined"
            @click="read(true)"
        >
            {{ t('routes.retry') }}
        </button>
        <a
            v-if="rows.length"
            class="btn primary"
            :href="path('/ruter/' + encodeURIComponent(id) + '/forfatter')"
            data-testid="author-routes-all"
        >
            {{ t('routes.author.all') }} <AppIcon name="chevron-right" :size="18" />
        </a>
    </AppDialog>
</template>
