<script setup vapor lang="ts">
// A public route's approved editions. Neither a preview nor a collapsed row asks for history.
import { onBeforeUnmount, ref, shallowRef } from 'vue';
import { holdFocus } from '../../focus';
import { useI18n } from '../../i18n';
import { readRoutePage } from '../../routes/client';
import { historyAnswer, type RouteRevision } from '../../routes/contract';
import { langOf } from '../../routes/describe';
import SaidLine from '../ui/SaidLine.vue';
import RouteFold from './RouteFold.vue';

const props = defineProps<{
    id: string;
    revision?: number;
    editor?: string | null;
    may: () => Promise<boolean>;
}>();
const i18n = useI18n();
const { t, date, number } = i18n;
const entries = shallowRef<RouteRevision[]>([]);
const more = ref(false);
const failed = ref(false);
const pending = ref(false);
/** Tried again after a failure: the button keeps its place and its word meanwhile. */
const again = ref(false);
let request: AbortController | undefined;
onBeforeUnmount(() => request?.abort());

async function read() {
    if (pending.value) return;
    pending.value = true;
    failed.value = false;
    const before = entries.value.at(-1)?.revision;
    const controller = (request = new AbortController());
    const body = await readRoutePage(props.id, { part: 'history', before }, props.may, controller, historyAnswer);
    pending.value = false;
    if (!body) {
        failed.value = true;
        return;
    }
    // Do not splice a newer route's history into the current preview or repeat the last page.
    const revisions = body.revisions;
    if (
        (!before && props.revision && revisions[0]!.revision !== props.revision) ||
        revisions.some(
            (item, i) => !item.revision || item.revision >= (i ? revisions[i - 1]!.revision : (before ?? Infinity)),
        )
    ) {
        failed.value = true;
        return;
    }
    entries.value = entries.value.concat(revisions);
    more.value = body.more;
}

/** The button goes with the last of them: the focus is then on the first that came. */
function press(event: Event) {
    if (pending.value) return;
    again.value = failed.value;
    const shown = entries.value.length;
    const first = () => document.querySelector<HTMLElement>(`[data-testid="route-version-${shown}"]`);
    void holdFocus(
        event.target,
        read().finally(() => (again.value = false)),
        [first],
    );
}
</script>

<template>
    <RouteFold
        icon="history"
        testid="route-history"
        :title="t('routes.community.history')"
        :line="editor && revision !== 1 ? t('routes.community.edited', { name: editor }) : undefined"
        @turned="(open: boolean) => open && !entries.length && read()"
    >
        <div
            v-for="(entry, index) in entries"
            :key="entry.revision"
            class="walker-note"
            :data-testid="`route-version-${index}`"
        >
            <strong
                >{{ t('routes.community.edition', { revision: number(entry.revision) }) }} ·
                {{ entry.editor ?? t('routes.community.anonymous') }}</strong
            >
            <time :datetime="entry.published_at">{{ date(entry.published_at) }}</time>
            <p v-if="entry.changes" class="whitespace-pre-line" :lang="langOf(entry.locale, i18n)">
                {{ entry.changes }}
            </p>
        </div>
        <SaidLine :text="pending && `${t('routes.community.history')} …`" role="status" />
        <p v-if="failed" role="alert">{{ t('routes.community.history_error') }}</p>
        <button
            v-if="more || failed || again"
            type="button"
            class="route-action"
            data-testid="route-history-more"
            :aria-disabled="pending || undefined"
            @click="press"
        >
            {{ failed || again ? t('routes.retry') : t('routes.community.older') }}
        </button>
    </RouteFold>
</template>
