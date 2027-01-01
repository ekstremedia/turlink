<script setup vapor lang="ts">
// The device's settings (R25), a modal panel: upload (while recording, after the trip, never; for an account),
// the GPS interval, keeping the screen on, the map layer, the language (the URL: links to the other three, nothing is stored),
// the theme (the site's own button) and the hidden zones with their editor. All of it is kept on this device, in
// `localStorage` and IndexedDB. Only the map layer follows the account too (R25a), and a zone is never sent anywhere.
//
// A zone's circle is shown as the person drew it, never the shifted one the cut uses (R20); the explanation says the hidden
// area is up to 1.6 times as wide. Placing a zone closes this panel and shows the map under a crosshair (`ZonePlacing.vue`).
// Removing one, or its points from the account, cannot be undone and is asked about first (WCAG 3.3.4). The panel is modal, so
// it has a live region of its own for what happens to the zones: the notes on the map are out of reach behind it.
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue';
import { focusFirst, giveFocus, holdFocus } from '../../focus';
import { changeLanguage } from '../../language';
import { useI18n, type LanguageLink } from '../../i18n';
import { useLeaving } from '../../motion';
import { useLeavingRows } from '../../motion-places';
import type { Controller } from '../../record/controller';
import { chooseLayer, visibleLayer } from '../../record/satellite';
import type { Zone } from '../../record/types';
import { ZONE_MAX_M, ZONE_MIN_M } from '../../record/zones';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import SaidLine from '../ui/SaidLine.vue';
import ThemeSwitch from '../ui/ThemeSwitch.vue';
import SatellitePrivacy from './SatellitePrivacy.vue';
import { cleanedText } from './screen';

const props = defineProps<{ ctl: Controller; languages: LanguageLink[] }>();
const i18n = useI18n();
const { t, number } = i18n;

const state = props.ctl.state;
/** A hidden zone that is removed eases out of the list, and the others close up after it. */
const zones = useLeavingRows(
    () => state.zones,
    (zone) => zone.id,
    useTemplateRef<HTMLElement>('zoneList'),
);
const open = computed(() => state.panel === 'settings');
const signedIn = computed(() => state.account.kind === 'account' || state.account.kind === 'offline');
const canClean = computed(() => state.account.kind === 'account');

/** Under the button: what it does, or how far it is with this zone. With many trips that takes minutes. */
function cleanText(id: number) {
    const run = state.cleaning;
    if (run?.id !== id || !run.total) return t('map.zone.clean_explain');
    return t('map.zone.clean_progress', { looked: number(run.looked), total: number(run.total) });
}

/** Its number is its own for as long as it is there, whichever of the others go. */
const nameOf = (zone: Zone) => zone.name || t('map.zone.name', { number: zone.id });
/** What is heard of the zones: how a removal goes, in four steps at most, and how it ended. */
const said = ref('');
watch(
    () => (state.cleaning?.total ? Math.floor((4 * state.cleaning.looked) / state.cleaning.total) : null),
    (step) => {
        if (step !== null) said.value = cleanText(state.cleaning!.id);
    },
);
watch(
    () => state.notes.cleaned,
    (done) => {
        if (done) said.value = cleanedText(i18n, done);
    },
);

/** What is asked before it is done. */
const question = ref<{ what: 'remove' | 'clean'; id: number; name: string } | null>(null);
const { shown: asked } = useLeaving(() => question.value, useTemplateRef<HTMLElement>('ask'));
function ask(what: 'remove' | 'clean', zone: Zone) {
    if (what === 'clean' && state.cleaning) return;
    question.value = { what, id: zone.id, name: nameOf(zone) };
}
async function yes() {
    if (!question.value) return;
    const { what, id, name } = question.value;
    question.value = null;
    said.value = '';
    if (what === 'clean') return void props.ctl.cleanZone(id);
    const at = state.zones.findIndex((zone) => zone.id === id);
    const next = state.zones[at + 1] ?? state.zones[at - 1];
    // The question gives the focus back to the button that goes with the zone.
    await nextTick();
    await holdFocus(
        document.activeElement,
        props.ctl.removeZone(id),
        [next && `[data-testid="map-zone-remove-${next.id}"]`, ADD].filter((place) => place !== undefined),
    );
    said.value = t('map.zone.removed', { name });
}

const ADD = '[data-testid="map-zone-add"]';
/** The zones there were when another began to be placed. */
let before: number[] = [];
// Back from the map: to the zone that was made, or to the button that began it.
watch(
    () => state.placing !== null,
    async (placing) => {
        if (placing) return void (before = state.zones.map((zone) => zone.id));
        if (!open.value) return;
        const made = state.zones.find((zone) => !before.includes(zone.id));
        await nextTick();
        focusFirst([made ? `[data-testid="map-zone-radius-${made.id}"]` : ADD, ADD]);
    },
);
watch(open, async (now) => {
    if (now) {
        said.value = '';
        state.notes.removedAll = false;
        return;
    }
    question.value = null;
    // What opened the panel may be gone: it has been to the map and back.
    await nextTick();
    if (!state.placing) giveFocus(['[data-testid="map-menu"]']);
});

const INTERVALS = [10, 5, 2] as const;

function onUpload(event: Event) {
    props.ctl.setSetting('upload', (event.target as HTMLSelectElement).value as 'live' | 'after' | 'never');
}
function onInterval(event: Event) {
    props.ctl.setSetting('interval', Number((event.target as HTMLSelectElement).value) as 10 | 5 | 2);
}
function onLayer(event: Event) {
    const select = event.target as HTMLSelectElement;
    chooseLayer(props.ctl, select.value as 'outdoor' | 'satellite');
    select.value = visibleLayer(state);
}
function onRadius(id: number, event: Event) {
    void props.ctl.resizeZone(id, Number((event.target as HTMLInputElement).value));
}
</script>

<template>
    <AppDialog :open="open" :title="t('map.settings.title')" @close="props.ctl.openPanel('none')">
        <div class="map-settings" data-testid="map-settings">
            <h3>{{ t('map.settings.device') }}</h3>

            <label v-if="signedIn" class="map-field">
                <span>{{ t('map.settings.upload') }}</span>
                <select data-testid="map-setting-upload" :value="state.settings.upload" @change="onUpload">
                    <option value="live">{{ t('map.settings.upload_live') }}</option>
                    <option value="after">{{ t('map.settings.upload_after') }}</option>
                    <option value="never">{{ t('map.settings.upload_never') }}</option>
                </select>
            </label>

            <label class="map-field">
                <span>{{ t('map.settings.interval') }}</span>
                <select data-testid="map-setting-interval" :value="state.settings.interval" @change="onInterval">
                    <option v-for="seconds in INTERVALS" :key="seconds" :value="seconds">
                        {{ t('map.settings.interval_option', { seconds }) }}
                    </option>
                </select>
            </label>

            <label v-if="state.satelliteAccess !== 'disabled'" class="map-field">
                <span>{{ t('map.settings.layer') }}</span>
                <select
                    data-testid="map-setting-layer"
                    aria-describedby="map-setting-satellite-notice"
                    :value="visibleLayer(state)"
                    @change="onLayer"
                >
                    <option value="outdoor">{{ t('map.layers.outdoor') }}</option>
                    <option value="satellite">{{ t('map.layers.satellite') }}</option>
                </select>
            </label>
            <SatellitePrivacy
                v-if="state.satelliteAccess !== 'disabled'"
                id="map-setting-satellite-notice"
                :class="{ 'map-layer-note': signedIn }"
            />

            <label class="map-field map-check">
                <input
                    type="checkbox"
                    data-testid="map-setting-screen"
                    :checked="state.settings.screen"
                    @change="props.ctl.setSetting('screen', ($event.target as HTMLInputElement).checked)"
                />
                <span>{{ t('map.settings.screen_on') }}</span>
            </label>
            <!-- For whoever cannot drag or use two fingers (`MapPad.vue`). -->
            <label class="map-field map-check">
                <input
                    type="checkbox"
                    data-testid="map-setting-pad"
                    :checked="state.settings.pad"
                    @change="props.ctl.setSetting('pad', ($event.target as HTMLInputElement).checked)"
                />
                <span>{{ t('map.pad.switch') }}</span>
            </label>

            <div class="map-appearance">
                <div class="map-field" data-testid="map-setting-language">
                    <span id="map-languages-title">{{ t('map.settings.language') }}</span>
                    <ul class="map-languages" aria-labelledby="map-languages-title">
                        <li v-for="language in languages" :key="language.code">
                            <a
                                class="btn"
                                :href="language.href"
                                :hreflang="language.code"
                                @click="changeLanguage($event)"
                                :lang="language.code"
                                :aria-current="language.code === i18n.locale ? 'page' : undefined"
                                >{{ language.name }}</a
                            >
                        </li>
                    </ul>
                </div>
                <div class="map-field map-theme-choice" data-testid="map-setting-theme">
                    <span>{{ t('map.settings.theme') }}</span>
                    <ThemeSwitch />
                </div>
            </div>

            <section class="map-zones" data-testid="map-zones" aria-labelledby="map-zones-title">
                <h3 id="map-zones-title">{{ t('map.zone.title') }}</h3>
                <p>{{ t('map.zone.explain') }}</p>
                <p class="map-small">{{ t('map.zone.wider') }}</p>
                <ul ref="zoneList" class="map-zone-list">
                    <li
                        v-for="{ row: zone, leaving } in zones"
                        :key="zone.id"
                        class="map-zone comes"
                        :inert="leaving"
                        :data-row="zone.id"
                        :data-testid="`map-zone-${zone.id}`"
                    >
                        <h4>{{ nameOf(zone) }}</h4>
                        <label class="map-field">
                            <span
                                >{{ t('map.zone.radius', { metres: number(zone.radius) })
                                }}<span class="sr-only">, {{ nameOf(zone) }}</span></span
                            >
                            <input
                                type="range"
                                :min="ZONE_MIN_M"
                                :max="ZONE_MAX_M"
                                step="50"
                                :value="zone.radius"
                                :data-testid="`map-zone-radius-${zone.id}`"
                                @change="onRadius(zone.id, $event)"
                            />
                        </label>
                        <button
                            v-if="canClean"
                            type="button"
                            class="btn"
                            :aria-disabled="state.cleaning ? 'true' : undefined"
                            :data-testid="`map-zone-clean-${zone.id}`"
                            @click="ask('clean', zone)"
                        >
                            <span>{{ t('map.zone.clean') }}<span class="sr-only">, {{ nameOf(zone) }}</span></span>
                        </button>
                        <p v-if="canClean" class="map-small">{{ cleanText(zone.id) }}</p>
                        <button
                            type="button"
                            class="btn"
                            :data-testid="`map-zone-remove-${zone.id}`"
                            @click="ask('remove', zone)"
                        >
                            <AppIcon name="trash-2" /><span
                                >{{ t('map.zone.remove') }}<span class="sr-only">, {{ nameOf(zone) }}</span></span
                            >
                        </button>
                    </li>
                </ul>
                <button type="button" class="btn outline" data-testid="map-zone-add" @click="props.ctl.startPlacing()">
                    <AppIcon name="plus" />{{ t('map.zone.add') }}
                </button>
                <p class="sr-only" role="status">{{ said }}</p>
            </section>

            <button
                type="button"
                class="btn plain remove"
                data-testid="map-remove-all"
                @click="props.ctl.requestRemoveAll()"
            >
                <AppIcon name="trash-2" />{{ t('map.settings.remove_all') }}
            </button>
            <SaidLine :text="state.notes.removedAll && t('map.settings.removed_all')" role="status" />
        </div>
    </AppDialog>
    <AppDialog
        :open="question !== null"
        :title="asked?.what === 'clean' ? t('map.zone.clean') : t('map.zone.remove')"
        @close="question = null"
    >
        <div ref="ask">
            <div v-if="asked" class="map-dialog" data-testid="map-zone-question">
                <p>
                    {{
                        asked.what === 'clean'
                            ? t('map.zone.clean_ask', { name: asked.name })
                            : t('map.zone.remove_ask', { name: asked.name })
                    }}
                </p>
                <button type="button" class="btn danger" data-testid="map-zone-question-yes" @click="yes">
                    {{ asked.what === 'clean' ? t('map.zone.clean') : t('map.zone.remove') }}
                </button>
            </div>
        </div>
    </AppDialog>
</template>
