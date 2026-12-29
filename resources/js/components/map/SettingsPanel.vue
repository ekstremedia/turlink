<script setup vapor lang="ts">
// The device's settings (R25), a modal panel: upload (while recording, after the trip, never; for an account),
// the GPS interval, keeping the screen on, the map layer, the language (the URL: links to the other three, nothing is stored),
// the theme (the site's own button) and the hidden zones with their editor. All of it is kept on this device, in
// `localStorage` and IndexedDB. Only the map layer follows the account too (R25a), and a zone is never sent anywhere.
//
// A zone's circle is shown as the person drew it, never the shifted one the cut uses (R20); the explanation says the hidden
// area is up to 1.6 times as wide. Placing a zone closes this panel and shows the map under a crosshair (`ZonePlacing.vue`).
import { computed, useTemplateRef } from 'vue';
import { changeLanguage } from '../../language';
import { useI18n, type LanguageLink } from '../../i18n';
import { useLeavingRows } from '../../motion-places';
import type { Controller } from '../../record/controller';
import { chooseLayer, visibleLayer } from '../../record/satellite';
import { ZONE_MAX_M, ZONE_MIN_M } from '../../record/zones';
import AppDialog from '../ui/AppDialog.vue';
import AppIcon from '../ui/AppIcon.vue';
import ThemeSwitch from '../ui/ThemeSwitch.vue';
import SatellitePrivacy from './SatellitePrivacy.vue';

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

            <div class="map-appearance">
                <div class="map-field" data-testid="map-setting-language">
                    <span>{{ t('map.settings.language') }}</span>
                    <ul class="map-languages">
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
                        <label class="map-field">
                            <span>{{ t('map.zone.radius', { metres: number(zone.radius) }) }}</span>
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
                            :disabled="!!state.cleaning"
                            :data-testid="`map-zone-clean-${zone.id}`"
                            @click="props.ctl.cleanZone(zone.id)"
                        >
                            {{ t('map.zone.clean') }}
                        </button>
                        <p v-if="canClean" class="map-small">{{ cleanText(zone.id) }}</p>
                        <button
                            type="button"
                            class="btn"
                            :data-testid="`map-zone-remove-${zone.id}`"
                            @click="props.ctl.removeZone(zone.id)"
                        >
                            <AppIcon name="trash-2" />{{ t('map.zone.remove') }}
                        </button>
                    </li>
                </ul>
                <button type="button" class="btn outline" data-testid="map-zone-add" @click="props.ctl.startPlacing()">
                    <AppIcon name="plus" />{{ t('map.zone.add') }}
                </button>
            </section>

            <button
                type="button"
                class="btn plain remove"
                data-testid="map-remove-all"
                @click="props.ctl.requestRemoveAll()"
            >
                <AppIcon name="trash-2" />{{ t('map.settings.remove_all') }}
            </button>
        </div>
    </AppDialog>
</template>
