<script setup lang="ts">
// Each suggestion is the most recent revision of a route, even with an earlier edition still public.
import { computed, nextTick, ref, shallowRef, watch } from 'vue';
import { closeWhenLeft } from '../components/map/dismiss';
import AppIcon from '../components/ui/AppIcon.vue';
import { holdFocus } from '../focus';
import { useI18n } from '../i18n';
import { BROWSER_MAP } from '../map-address';
import { useLeaving } from '../motion';
import { distanceKmText } from '../record/format';
import { routePath } from '../trips/geometry';
import '../../css/suggestions.css';

const statusIcons = {
    pending: 'clock-3',
    accepted: 'check',
    rejected: 'x',
    withdrawn: 'eye-off',
    removed: 'x',
} as const;
/** The owner's latest suggestion and its small drawing from the account list. */
export interface Listing {
    id: string;
    title: string;
    revision: number;
    updated_at: string;
    preview: [number, number][];
    distance_m: number;
    status: keyof typeof statusIcons;
    published: boolean;
    reason: string | null;
}

const props = defineProps<{ rows: Listing[]; open: boolean; busy: boolean }>();
const emit = defineEmits<{ choose: [action: 'withdraw' | 'delete', row: Listing]; edit: [row: Listing] }>();
const { t, date, path, number } = useI18n();

// A revision awaiting review or sent back for changes can still have a live edition.
const groups = computed(() => ({
    all: props.rows,
    pending: props.rows.filter((p) => p.status === 'pending'),
    published: props.rows.filter((p) => p.published),
    other: props.rows.filter((p) => p.status !== 'pending' && p.status !== 'accepted'),
}));
type Filter = keyof typeof groups.value;
const tabs = computed(
    () =>
        [
            { key: 'all', label: t('community.editor.filter_all') },
            { key: 'pending', label: t('community.editor.status.pending') },
            { key: 'published', label: t('community.editor.status.accepted') },
            { key: 'other', label: t('community.editor.filter_other') },
        ] as const,
);
const selected = ref<Filter>('all');
const results = computed(() => groups.value[selected.value]);
const start = ref(0);
const pageSize = 3;
const page = computed(() =>
    results.value.slice(start.value, start.value + pageSize).map((row) => ({
        row,
        drawing: routePath([row.preview ?? []]),
    })),
);

function show(filter: Filter, offset = 0) {
    menuOpen.value = false;
    selected.value = filter;
    start.value = offset;
}

// A decision can take the last row out of the page, or out of the filter, that is on show.
watch(results, ({ length }) => {
    void holdFocus(document.activeElement, nextTick(), ['.suggestion-tabs [aria-pressed="true"]']);
    if (!length) selected.value = 'all';
    if (start.value >= length) start.value = Math.max(0, Math.ceil(length / pageSize) - 1) * pageSize;
});

const menuOpen = ref(false);
const active = ref('');
const trigger = shallowRef<HTMLButtonElement>();
const focusOut = closeWhenLeft(
    computed(() => trigger.value?.parentElement ?? null),
    menuOpen,
);
// Only the current row has a menu. A template ref under v-for is always a list.
const menus = ref<HTMLElement[]>([]);
const { shown, leaving } = useLeaving(
    () => menuOpen.value && active.value,
    computed(() => menus.value[0] ?? null),
    () => trigger.value,
);

function toggle(event: MouseEvent, row: Listing) {
    trigger.value = event.currentTarget as HTMLButtonElement;
    menuOpen.value = !menuOpen.value || active.value !== row.id;
    active.value = row.id;
}
function escape(event: KeyboardEvent) {
    if (!menuOpen.value) return;
    event.preventDefault();
    event.stopPropagation();
    menuOpen.value = false;
    trigger.value?.focus();
}
</script>

<template>
    <div class="suggestions">
        <div class="suggestion-tabs" data-testid="suggestion-tabs">
            <template v-for="tab in tabs" :key="tab.key">
                <button
                    v-if="tab.key !== 'other' || groups.other.length"
                    type="button"
                    :data-testid="'suggestion-filter-' + tab.key"
                    :aria-pressed="selected === tab.key"
                    :disabled="busy || !groups[tab.key].length"
                    @click="show(tab.key)"
                >
                    {{ tab.label }}
                    <span>{{ number(groups[tab.key].length) }}</span>
                </button>
            </template>
        </div>
        <article
            v-for="{ row: p, drawing } in page"
            class="suggestion-row"
            :key="p.id"
            :aria-label="p.title"
            :data-row="p.id"
        >
            <div class="suggestion-thumb" aria-hidden="true">
                <svg v-if="drawing" class="suggestion-trace" data-testid="suggestion-trace" viewBox="0 0 48 48">
                    <path :d="drawing" />
                </svg>
                <AppIcon v-else name="route" :size="28" />
            </div>
            <div class="suggestion-summary">
                <div>
                    <h3>{{ p.title }}</h3>
                    <small>
                        <template v-if="Number.isFinite(p.distance_m)"
                            >{{ distanceKmText(p.distance_m, number) }} ·
                        </template>
                        <time :datetime="p.updated_at">{{ date(p.updated_at) }}</time>
                    </small>
                </div>
                <span class="plan-status" :data-status="p.status">
                    <AppIcon :name="statusIcons[p.status]" :size="15" />
                    {{ t(`community.editor.status.${p.status}`) }}
                </span>
            </div>
            <p v-if="p.published && p.status !== 'accepted'" class="muted-line">{{ t('community.editor.live') }}</p>
            <p v-if="p.reason" class="route-prose">{{ p.reason }}</p>
            <div class="suggestion-controls">
                <button
                    v-if="open && p.status !== 'removed'"
                    class="btn"
                    :class="p.published ? 'outline' : 'primary'"
                    type="button"
                    :disabled="busy"
                    @click="emit('edit', p)"
                >
                    <AppIcon name="pen-line" :size="17" />
                    {{ t('community.editor.edit') }}
                </button>
                <a
                    v-if="p.published"
                    class="btn primary"
                    :href="path(BROWSER_MAP) + '?r=' + encodeURIComponent(p.id)"
                    :title="t('community.editor.map')"
                    :aria-label="t('community.editor.map')"
                >
                    <AppIcon name="map-pinned" :size="17" />
                    <span>{{ t('community.editor.map') }}</span>
                </a>
                <div class="suggestion-more" @focusout="focusOut" @keydown.esc="escape">
                    <button
                        type="button"
                        class="square"
                        data-testid="suggestion-actions"
                        :aria-expanded="menuOpen && active === p.id"
                        :aria-label="t('community.editor.actions', { title: p.title })"
                        :title="t('community.editor.actions', { title: p.title })"
                        :disabled="busy"
                        @click="toggle($event, p)"
                    >
                        <AppIcon name="ellipsis" />
                    </button>
                    <div v-if="shown === p.id" ref="menus" class="suggestion-menu comes from-button" :inert="leaving">
                        <button
                            v-if="p.published || p.status === 'pending'"
                            class="btn plain"
                            type="button"
                            :disabled="busy"
                            @click="emit('choose', 'withdraw', p)"
                        >
                            <AppIcon name="eye-off" :size="17" />
                            {{ t('community.editor.withdraw') }}
                        </button>
                        <button
                            type="button"
                            class="btn plain plan-danger"
                            :disabled="busy"
                            @click="emit('choose', 'delete', p)"
                        >
                            <AppIcon name="trash-2" :size="17" />
                            {{ t('community.editor.delete') }}
                        </button>
                    </div>
                </div>
            </div>
        </article>
        <div v-if="results.length > pageSize" class="suggestion-pages">
            <button
                type="button"
                class="square"
                :disabled="busy"
                :aria-disabled="!start || undefined"
                :aria-label="t('community.editor.newer')"
                :title="t('community.editor.newer')"
                data-testid="suggestion-newer"
                @click="start && show(selected, start - pageSize)"
            >
                <AppIcon name="chevron-right" :size="18" />
            </button>
            <span aria-live="polite"
                >{{ number(start + 1) }}–{{ number(start + page.length) }} / {{ number(results.length) }}</span
            >
            <button
                type="button"
                class="square"
                :disabled="busy"
                :aria-disabled="start + pageSize >= results.length || undefined"
                :aria-label="t('community.editor.older')"
                :title="t('community.editor.older')"
                data-testid="suggestion-older"
                @click="start + pageSize < results.length && show(selected, start + pageSize)"
            >
                <AppIcon name="chevron-right" :size="18" />
            </button>
        </div>
    </div>
</template>
