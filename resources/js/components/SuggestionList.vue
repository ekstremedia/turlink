<script setup vapor lang="ts">
// Suggested fixes for GPS spikes: the runs of points that the core found to jump away from the track and straight
// back (`crates/turlink-core/src/spikes.rs`), each with what removing it would change, and a button to remove it
// or to keep it. The list is offered in Edit only. Removing one run or all of them takes one step of undo.
// The fixes only remove points. They never move or smooth the track.
//
// Hovering or focusing a suggestion draws its points stronger on the map and the graphs (`editing.focusedSuggestion`),
// and every button works from the keyboard. What an action did is said in the live region of the edit toolbar,
// which the page shows with this list. The state and the actions are the editor's (`gpx/editing.ts`); this shows them.
import { computed, nextTick, ref } from 'vue';
import type { Editing } from '../gpx/editing';
import { pointsOf } from '../gpx/suggestions';
import type { Suggestion } from '../gpx/track';
import { useI18n } from '../i18n';
import { formattersFor } from '../units';

// `more`: the core found more spikes than it offers at once; the next ones appear as these are dealt with.
const props = defineProps<{ suggestions: Suggestion[]; more: boolean; editing: Editing }>();

const i18n = useI18n();
const { t, number } = i18n;
const units = formattersFor({ t, number });

const { busy, focusedSuggestion } = props.editing;

const panel = ref<HTMLElement>();

// What is drawn stronger on the map and the graphs follows the pointer while it is over an item, and otherwise the
// item that holds the keyboard focus: leaving an item with the mouse must not blank the one the keyboard is on.
const hovered = ref<number | null>(null);

/** The `first` of the item the keyboard focus is in, or null. */
function heldByKeyboard(): number | null {
    const item = document.activeElement?.closest<HTMLElement>('[data-suggest="item"]');
    return item ? Number(item.dataset.first) : null;
}
function hover(first: number | null) {
    hovered.value = first;
    props.editing.focusSuggestion(first ?? heldByKeyboard());
}
function focusIn(first: number) {
    props.editing.focusSuggestion(hovered.value ?? first);
}
function focusOut() {
    props.editing.focusSuggestion(hovered.value);
}

/**
 * Runs an action and, if the button that was pressed went with its suggestion, puts the keyboard focus on the panel, so
 * it is not lost to the top of the page: the next Tab goes on from here. When that was the last suggestion the panel is
 * gone too, and the focus goes to the Edit button of the toolbar.
 */
async function act(action: Promise<boolean>) {
    await action;
    await nextTick();
    if (document.activeElement && document.activeElement !== document.body) return;
    const target = panel.value?.isConnected ? panel.value : document.querySelector<HTMLElement>('[data-edit="toggle"]');
    target?.focus();
}

/** Each suggestion in words: where it is, how far from the track, and what removing it changes. */
const items = computed(() =>
    props.suggestions.map((suggestion) => {
        const distance = units.distanceChange(suggestion.distanceChangeM);
        const offset = units.distance(suggestion.offsetM);
        const { ascentChangeM, descentChangeM } = suggestion;
        return {
            suggestion,
            points: pointsOf(suggestion, i18n),
            what:
                suggestion.count === 1
                    ? t('gpx.suggest.item_one', { first: number(suggestion.first + 1), offset })
                    : t('gpx.suggest.item_many', {
                          first: number(suggestion.first + 1),
                          last: number(suggestion.first + suggestion.count),
                          offset,
                      }),
            // A trip without heights has no climb to change: the sentence is about the distance alone.
            effect:
                ascentChangeM !== null && descentChangeM !== null
                    ? t('gpx.suggest.effect', {
                          distance,
                          ascent: units.heightChange(ascentChangeM),
                          descent: units.heightChange(descentChangeM),
                      })
                    : t('gpx.suggest.effect_distance', { distance }),
        };
    }),
);
</script>

<template>
    <section
        ref="panel"
        tabindex="-1"
        aria-labelledby="gpx-suggest-heading"
        class="focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-focus"
        data-suggest="panel"
    >
        <h2 id="gpx-suggest-heading" class="panel-h">
            {{ t('gpx.suggest.heading', { count: number(suggestions.length) }) }}
        </h2>
        <p class="mb-3 text-sm text-muted">{{ t('gpx.suggest.intro') }}</p>

        <ul class="flex flex-col gap-2" :aria-label="t('gpx.suggest.list')">
            <!-- The focus events bubble from the buttons, so a keyboard visitor sees the same highlight a pointer gives. -->
            <li
                v-for="item in items"
                :key="item.suggestion.first"
                class="flex flex-col gap-2 rounded-lg border p-3"
                :class="focusedSuggestion === item.suggestion.first ? 'border-accent bg-selected' : 'border-line'"
                data-suggest="item"
                :data-first="item.suggestion.first"
                @mouseenter="hover(item.suggestion.first)"
                @mouseleave="hover(null)"
                @focusin="focusIn(item.suggestion.first)"
                @focusout="focusOut()"
            >
                <p class="text-sm font-medium" data-suggest="what">{{ item.what }}</p>
                <p class="text-sm text-muted" data-suggest="effect">{{ item.effect }}</p>
                <div class="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        class="btn outline"
                        :disabled="busy > 0"
                        :aria-label="t('gpx.suggest.accept_label', { points: item.points })"
                        data-suggest="accept"
                        @click="act(editing.acceptSuggestion(item.suggestion))"
                    >
                        {{ t('gpx.suggest.accept') }}
                    </button>
                    <button
                        type="button"
                        class="btn outline"
                        :disabled="busy > 0"
                        :aria-label="t('gpx.suggest.reject_label', { points: item.points })"
                        data-suggest="reject"
                        @click="act(editing.rejectSuggestion(item.suggestion))"
                    >
                        {{ t('gpx.suggest.reject') }}
                    </button>
                </div>
            </li>
        </ul>

        <p v-if="more" class="mt-3 text-sm text-muted" data-suggest="more">{{ t('gpx.suggest.more') }}</p>

        <button
            v-if="suggestions.length > 1"
            type="button"
            class="btn outline mt-3"
            :disabled="busy > 0"
            data-suggest="accept-all"
            @click="act(editing.acceptAllSuggestions())"
        >
            {{ t('gpx.suggest.accept_all') }}
        </button>
    </section>
</template>
