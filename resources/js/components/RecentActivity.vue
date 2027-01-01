<script lang="ts">
/**
 * What one viewer has had listed: the ids, and the number the last read was cut off at (`null` before the first, `0` when
 * it reached the end). Ids are handed out before their rows commit, so a row never listed above the cut has arrived,
 * whatever its number. One below it is older history that a removal brought onto the page. The page keeps this, since
 * the list comes and goes.
 */
export interface Listed {
    ids: Set<number>;
    floor: number | null;
}
</script>

<script setup lang="ts">
// Each page is rechecked against today's friendship and grant before it can be read or acknowledged.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from '../i18n';
import type { ActivityApi } from '../record/api';
import AppIcon from './ui/AppIcon.vue';
import SaidLine from './ui/SaidLine.vue';

const props = defineProps<{ api: ActivityApi; version: number; listed?: Listed; compact?: boolean }>();
const emit = defineEmits<{ emptyFocus: []; depth: [pages: number] }>();
const { t, has } = useI18n();
const listed = props.listed ?? { ids: new Set<number>(), floor: null };
interface Item {
    id: number;
    name: string;
    username: string;
    kind: 'request' | 'accepted' | 'share';
    read: boolean;
}
const items = ref<Item[]>([]);
const next = ref<number>();
const failed = ref(false);
const busy = ref(false);

/** The newest of the last arrivals, and how many came with it. */
const announced = ref<{ item: Item; count: number }>();

const section = ref<HTMLElement>();
let pages = 1;
let pending = false;
let gone = false;
const visible = () => !document.hidden && document.visibilityState !== 'hidden';
function resume() {
    if (pending && visible() && !busy.value) void load();
}
onMounted(() => document.addEventListener('visibilitychange', resume));

async function load(before?: number) {
    if (gone) return;
    if (busy.value || !visible()) {
        pending = true;
        return;
    }

    pending = false;
    busy.value = true;
    // Bound passive work across tabs. Discard excess older pages until More explicitly reloads them.
    const rows = before ? [...items.value] : [];
    let cursor = before;
    let fetched = before ? pages : 0;
    const depth = before ? pages + 1 : Math.min(pages, 4);
    do {
        const reply = await props.api.activity(cursor);
        if (gone) return;
        if (pending || !visible()) {
            // Resume from the first page so the previously visible rows are reauthorized.
            pending = true;
            busy.value = false;
            resume();
            return;
        }
        const batch = reply.body?.items;
        failed.value = reply.status !== 200 || !Array.isArray(batch);
        if (failed.value) break;
        fetched++;
        rows.push(...(batch as Item[]));
        cursor = typeof reply.body?.next === 'number' ? reply.body.next : undefined;
    } while (cursor && fetched < depth);
    pages = Math.max(1, fetched);
    emit('depth', Math.min(pages, 4));
    next.value = failed.value ? undefined : cursor;
    const focusedId = (document.activeElement as HTMLElement | null)?.dataset.read;
    items.value = failed.value ? [] : rows;
    if (section.value?.contains(document.activeElement)) {
        void nextTick(() => {
            if (document.activeElement === document.body) {
                const row = section.value?.querySelector<HTMLElement>(`[data-read="${focusedId}"]`);
                if (section.value) (row ?? section.value).focus();
                else emit('emptyFocus');
            }
        });
    }
    busy.value = false;
    const arrived = failed.value ? [] : arrivals(rows, cursor);
    const [newest] = arrived;
    if (newest) announced.value = { item: newest, count: arrived.length };
    // Retired or read since: it is no longer said.
    else if (!items.value.some((row) => row.id === announced.value?.item.id && !row.read)) announced.value = undefined;
}
/** The unread rows this read is the first to list, newest first. It records everything it lists. */
function arrivals(rows: Item[], cursor: number | undefined) {
    const { ids, floor } = listed;
    const found = rows.filter((row) => !row.read && !ids.has(row.id) && (floor === null || row.id > floor));
    for (const row of rows) ids.add(row.id);
    listed.floor = cursor ? rows[rows.length - 1]!.id : 0;
    return found;
}
async function mark(item: Item, event: MouseEvent) {
    if (busy.value || item.read) return;
    busy.value = true;
    const move = document.activeElement === event.currentTarget;
    const reply = await props.api.readActivity(item.id);
    if (gone) return;
    busy.value = false;
    if (reply.status === 204) {
        item.read = true;
        if (announced.value?.item.id === item.id) announced.value = undefined;
    }
    if (reply.status !== 204 && reply.status !== 404) {
        failed.value = true;
        items.value = [];
        announced.value = undefined;
        next.value = undefined;
        // Continue through the same focus restoration even without a queued read.
    }
    if (pending || reply.status === 404) {
        pending = false;
        await load();
    }
    await nextTick();
    if (move && document.activeElement === document.body) {
        const target = section.value?.querySelector<HTMLElement>(`[data-read="${item.id}"]`);
        if (section.value)
            (target ?? ((failed.value && section.value.querySelector('button')) || section.value)).focus();
        else emit('emptyFocus');
    }
}
function message(item: Item) {
    const name = item.name + ' (@' + item.username + ')';
    if (item.kind === 'request') return t('friends.activity_request', { name });
    if (item.kind === 'accepted') return t('friends.activity_accepted', { name });
    return t('friends.activity_share', { name });
}
const announcement = computed(() => {
    if (!announced.value) return '';
    const { item, count } = announced.value;
    const latest = message(item);
    // An older server's catalogue has no count: the newest is then said alone.
    return count > 1 && has('friends.activity_new') ? t('friends.activity_new', { count, message: latest }) : latest;
});
function recover() {
    void load();
}
watch(() => props.version, recover, { immediate: true });
onBeforeUnmount(() => {
    gone = true;
    document.removeEventListener('visibilitychange', resume);
});
</script>

<template>
    <p class="sr-only" role="status" tabindex="-1" data-testid="activity-announcement">
        <!-- A node of its own for each arrival, so that the same words are read out again. -->
        <span v-if="announced" :key="announced.item.id">{{ announcement }}</span>
    </p>
    <section
        ref="section"
        tabindex="-1"
        v-if="items.length || failed"
        class="friends-section"
        data-testid="friends-activity"
        aria-labelledby="friends-activity-title"
    >
        <h2 id="friends-activity-title">{{ t('friends.activity') }}</h2>
        <!-- An alert: with nothing read yet the whole section comes with it, and a status born with its words is not read. -->
        <SaidLine :text="failed && t('friends.activity_failed')" role="alert" />
        <button v-if="failed" class="btn outline" type="button" :aria-disabled="busy" @click="!busy && recover()">
            {{ t('friends.retry') }}
        </button>
        <ul>
            <li v-for="item in items" :key="item.id">
                <div class="friend-text">{{ message(item) }}</div>
                <span v-if="item.read" tabindex="-1" :data-read="item.id" class="case-note">{{
                    t('friends.activity_read')
                }}</span>
                <button
                    v-else
                    type="button"
                    class="btn outline"
                    :data-testid="'activity-read-' + item.id"
                    :data-read="item.id"
                    :aria-disabled="busy"
                    :title="compact ? t('friends.activity_mark') : undefined"
                    @click="mark(item, $event)"
                >
                    <AppIcon v-if="compact" name="check" :size="18" />
                    <span :class="{ 'sr-only': compact }">{{ t('friends.activity_mark') }}</span>
                    <span class="sr-only"> {{ message(item) }}</span>
                </button>
            </li>
        </ul>
        <button v-if="next" class="btn outline" type="button" :aria-disabled="busy" @click="!busy && load(next)">
            {{ t('friends.activity_more') }}
        </button>
    </section>
</template>
