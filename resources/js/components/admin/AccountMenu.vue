<script setup lang="ts">
// The cog of a row in the users table: a button that opens a short list with the account's page and what can be done to
// the account (`useAccountActions`; only the page for a protected one). It closes on a choice, on a press or the focus going
// elsewhere, and on Escape, which gives the focus back to the cog. So does a choice, before the action opens its dialog:
// the dialog then returns there when it closes.
import '../../admin-icons';
import { Link } from '@inertiajs/vue3';
import { nextTick, onBeforeUnmount, ref, useId, useTemplateRef, watch } from 'vue';
import { useAccountActions, type Account, type AccountAction } from '../../admin';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import AppIcon from '../ui/AppIcon.vue';

defineProps<{ account: Account }>();
const emit = defineEmits<{ choose: [action: AccountAction] }>();

const { t, path } = useI18n();
const actionsOf = useAccountActions();
const id = useId();
const open = ref(false);
const root = useTemplateRef<HTMLElement>('root');
const cog = useTemplateRef<HTMLButtonElement>('cog');
const list = useTemplateRef<HTMLElement>('list');
const { shown, leaving } = useLeaving(() => open.value, list);

// As the map's menus do (`map/dismiss.ts`), and written here again on purpose: shared, those lines became a file of their
// own that every visitor of `/kart` had to fetch.
const leave = (to: EventTarget | null) => {
    if (to && !root.value?.contains(to as Node)) open.value = false;
};
const pressed = (event: Event) => leave(event.target);
const unlisten = () => document.removeEventListener('pointerdown', pressed);
watch(open, (open) => (open ? document.addEventListener('pointerdown', pressed) : unlisten()));
onBeforeUnmount(unlisten);

async function toggle() {
    open.value = !open.value;
    await nextTick();
    // The last rows open their list below the screen. Its place has the full size from the start, while the list in it still
    // grows (`from-button`): the page could not scroll far enough for one that is not there yet. (jsdom has no scrolling.)
    list.value?.parentElement?.scrollIntoView?.({ block: 'nearest' });
}

function close() {
    open.value = false;
    cog.value?.focus();
}

function choose(action: AccountAction) {
    close();
    emit('choose', action);
}
</script>

<template>
    <div ref="root" class="admin-menu" @keydown.esc="open && close()" @focusout="leave($event.relatedTarget)">
        <button
            ref="cog"
            type="button"
            class="square"
            data-action="menu"
            :aria-label="t('admin.users.options', { username: `@${account.username}` })"
            :aria-expanded="open"
            :aria-controls="open ? id : undefined"
            @click="toggle"
        >
            <AppIcon name="settings" :size="20" />
        </button>
        <div v-if="shown" class="admin-menu-place">
            <ul :id="id" ref="list" class="comes from-button" :inert="leaving">
                <li>
                    <Link :href="path(`/admin/brukere/${account.id}`)">
                        <AppIcon name="user-round" :size="18" />{{ t('admin.user.view') }}
                    </Link>
                </li>
                <li v-for="{ action, label, icon, danger } in actionsOf(account)" :key="action">
                    <button
                        type="button"
                        :data-action="action"
                        :data-danger="danger || undefined"
                        @click="choose(action)"
                    >
                        <AppIcon :name="icon" :size="18" />{{ label }}
                    </button>
                </li>
            </ul>
        </div>
    </div>
</template>
