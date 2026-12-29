<script setup lang="ts">
// The same toolbar button can be at the foot of the map, in the top row on phones or in a walk's details.
import { nextTick, useTemplateRef, watch } from 'vue';
import { useI18n } from '../../i18n';
import { useLeaving } from '../../motion';
import PlaceIcon from '../PlaceIcon.vue';
import { useMapPopover } from './map-popover';
import { kinds } from './place-changes';
import SaidLine from '../ui/SaidLine.vue';

const props = defineProps<{ anchor: HTMLElement | null; limited?: boolean; problem?: string; selected?: string }>();
const emit = defineEmits<{ choose: [kind: string]; close: [] }>();
const { t } = useI18n();
const surface = useTemplateRef<HTMLElement>('surface');
const menu = useTemplateRef<HTMLElement>('menu');
const { shown, leaving } = useLeaving(() => props.anchor, menu);

const open = useMapPopover(() => !!shown.value);

function dismiss() {
    const button = props.anchor;
    emit('close');
    void nextTick(() => button?.focus({ preventScroll: true }));
}

watch(
    () => props.anchor,
    (button, _, cleanup) => {
        const popup = menu.value;
        if (!button || !popup || !surface.value) return;
        // Use viewport coordinates in the top layer, outside the inspector's scrolling and clipping.
        const align = () => {
            const rect = button.getBoundingClientRect();
            if (!rect.width || rect.bottom <= 0 || rect.top >= innerHeight) return emit('close');
            const above = rect.top > innerHeight - rect.bottom;
            const gap = (above ? rect.top : innerHeight - rect.bottom) - 12;
            const middle = rect.left + rect.width / 2;
            const left = Math.max(8, Math.min(middle - popup.offsetWidth / 2, innerWidth - popup.offsetWidth - 8));
            popup.style.left = left + 'px';
            popup.style.top = above ? 'auto' : rect.bottom + 12 + 'px';
            popup.style.bottom = above ? innerHeight - rect.top + 12 + 'px' : 'auto';
            popup.style.setProperty('--room', gap - 8 + 'px');
            popup.style.setProperty('--tip', middle - left + 'px');
            popup.classList.toggle('below', !above);
        };
        button.setAttribute('aria-expanded', 'true');
        open(surface.value);
        align();
        (
            popup.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ??
            popup.querySelector('button') ??
            popup
        ).focus({ preventScroll: true });
        window.addEventListener('resize', align);
        window.addEventListener('scroll', align, true);
        cleanup(() => {
            button.setAttribute('aria-expanded', 'false');
            window.removeEventListener('resize', align);
            window.removeEventListener('scroll', align, true);
        });
    },
    { flush: 'post' },
);

function key(event: KeyboardEvent) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') event.preventDefault();
    if (event.key === 'Escape') {
        event.preventDefault();
        dismiss();
        return;
    }
    const steps: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -3, ArrowDown: 3 };
    const step = steps[event.key];
    if (!step || !menu.value) return;
    event.preventDefault();
    const buttons = Array.from(menu.value.querySelectorAll('button'));
    buttons[buttons.indexOf(event.target as HTMLButtonElement) + step]?.focus();
}
function leave(event: FocusEvent) {
    if (props.anchor && event.relatedTarget instanceof Node && !surface.value?.contains(event.relatedTarget))
        emit('close');
}
</script>

<template>
    <div
        v-if="shown"
        ref="surface"
        class="place-surface"
        popover="manual"
        :inert="leaving"
        @mousedown.prevent
        @click.self="dismiss"
        @focusout="leave"
        @keydown.stop="key"
    >
        <div
            ref="menu"
            role="group"
            tabindex="-1"
            class="place-picker comes from-button"
            data-testid="place-picker"
            :aria-label="selected ? t('trip.page.icon') : t('trip.page.add')"
            :inert="leaving"
        >
            <p v-if="limited">{{ t('trip.page.limit') }}</p>
            <div v-else class="walk-kinds">
                <button
                    v-for="kind in kinds"
                    :key="kind"
                    type="button"
                    :aria-pressed="selected ? selected === kind : undefined"
                    :data-testid="'kind-' + kind"
                    @click="emit('choose', kind)"
                >
                    <PlaceIcon :kind="kind" badge /> {{ t(`trip.story.${kind}`) }}
                </button>
            </div>
            <SaidLine :text="problem" role="alert" />
        </div>
    </div>
</template>
