<script setup vapor lang="ts">
// The toolbar of the GPX tool. Before a trip is open it is the brand, the tool's name, the
// language and theme controls and "Help"; with a trip open the tool's name becomes the file menu (projects and files, new routes,
// the example, "Help"; below 920 px it is the "…" button at the end) and "Export" is the primary button. It is not the
// site header: the tool is a workspace and has no menu of pages.
//
// The tool is the same document for everyone (no session, no cookie), so the page cannot say who is visiting. The link
// to the profile follows the document's `data-account` hint, as the landing page's header does (partials/theme.html).
// "Help" opens what the site says about itself, with a way into the example trip: the address's `#example` would
// not do from this very page, so the button asks the page to open it (`example`).
//
// With a trip open that can be edited, the middle of the toolbar is the Overview/Edit switch (a segmented control of
// two buttons, `aria-pressed`: it is a choice of view, so "Edit" does not turn editing off by being pressed again). The editing
// tools themselves are the inspector's (`EditToolbar`); "Done" there and "Overview" here are the two ways back.
//
// The file menu is a dialog of plain rows. The file picker itself is the page's one file input, which stays in the page
// for its whole life (`GpxOpener`): "Open another trip" asks the page to press it (`pick`), so a file is chosen, dropped or
// opened from the desktop through the same input and the same live regions, with a trip open or not.
import { computed, nextTick, ref } from 'vue';
import type { Editing } from '../gpx/editing';
import { useI18n, type LanguageLink } from '../i18n';
import type { ProjectAction } from './ProjectMenu.vue';
import PublishRoute from './PublishRoute.vue';
import AppDialog from './ui/AppDialog.vue';
import AppIcon from './ui/AppIcon.vue';
import ReadingTools from './ReadingTools.vue';
import BrandMark from './ui/BrandMark.vue';
import AboutDialog from './ui/AboutDialog.vue';
import { BROWSER_MAP } from '../map-address';

// `trip`: a trip is open (or loading over one), so the toolbar has the file menu and the export. `exportable`: there is one
// to export. `editable`: it can be edited (a file of waypoints alone cannot), so the Overview/Edit switch is there.
const props = defineProps<{
    languages: LanguageLink[];
    trip: boolean;
    exportable: boolean;
    editable: boolean;
    editing?: Editing;
    saveable: boolean;
    project?: string;
    account?: boolean;
    amending?: boolean;
    dirty: boolean;
}>();
const emit = defineEmits<{
    example: [];
    draw: [];
    walks: [];
    pick: [];
    export: [];
    project: [action: ProjectAction];
    library: [action: 'library' | 'save' | 'submit'];
}>();

const { t, path } = useI18n();
const on = computed(() => props.editing?.on.value ?? false);
const helpOpen = ref(false);
const menuOpen = ref(false);

/**
 * What was asked, once the file menu has closed and given the focus back to its button. A dialog that opened before that would
 * give the focus back to a row that is gone.
 */
function afterMenu(run: () => void) {
    if (!menuOpen.value) return run();
    menuOpen.value = false;
    void nextTick(run);
}

/** A row of the file menu: the menu closes, then the page does what was asked. */
function choose(what: 'example' | 'draw' | 'pick' | 'walks') {
    afterMenu(() => {
        if (what === 'example') emit('example');
        else if (what === 'draw') emit('draw');
        else if (what === 'walks') emit('walks');
        else emit('pick');
    });
}

function library(action: 'library' | 'save' | 'submit') {
    afterMenu(() => emit('library', action));
}
function projectCommand(action: ProjectAction) {
    afterMenu(() => emit('project', action));
}

function help() {
    afterMenu(() => (helpOpen.value = true));
}

function tryExample() {
    helpOpen.value = false;
    emit('example');
}
</script>

<template>
    <header class="toolbar">
        <div class="bar-start">
            <BrandMark :href="path('/')" :label="t('nav.home_label')" />
            <span class="divider"></span>
            <strong v-if="!trip">{{ t('gpx.title') }}</strong>
            <button
                v-else
                type="button"
                class="file-menu"
                data-tool="files"
                aria-haspopup="dialog"
                @click="menuOpen = true"
            >
                <span>{{ project || t('gpx.title') }}</span><AppIcon name="chevron-down" :size="16" />
            </button>
        </div>
        <div v-if="trip && editable" class="mode pills" role="group" :aria-label="t('gpx.mode.group')">
            <button
                type="button"
                :aria-pressed="!on"
                data-mode="overview"
                :disabled="!exportable || !editing"
                @click="editing?.setOn(false)"
            >
                <AppIcon name="chart-spline" :size="18" /><span>{{ t('gpx.mode.overview') }}</span>
            </button>
            <button
                type="button"
                :aria-pressed="on"
                data-edit="toggle"
                :disabled="!exportable || !editing"
                @click="editing?.setOn(true)"
            >
                <AppIcon name="pencil" :size="17" /><span>{{ t('gpx.edit.toggle') }}</span>
            </button>
        </div>
        <div class="bar-end">
            <a
                class="square when-account"
                :href="path('/profil')"
                :aria-label="t('nav.profile')"
                :title="t('nav.profile')"
            >
                <AppIcon name="circle-user-round" :size="21" />
            </a>
            <button v-if="!trip" type="button" class="btn outline" data-tool="help" @click="helpOpen = true">
                <AppIcon name="circle-help" :size="18" />{{ t('gpx.help') }}
            </button>
            <template v-else>
                <button
                    v-if="!amending"
                    type="button"
                    class="btn outline project-save"
                    data-tool="save"
                    :disabled="!saveable"
                    :aria-label="t('gpx.menu.save')"
                    :class="{ dirty }"
                    @click="projectCommand('save')"
                >
                    {{ t('gpx.menu.save') }}
                </button>
                <PublishRoute
                    data-tool="submit"
                    :amending="amending"
                    :disabled="!saveable"
                    @click="library('submit')"
                />
                <button
                    type="button"
                    class="btn primary export"
                    :aria-label="t('gpx.export.open')"
                    :disabled="!exportable"
                    data-tool="export"
                    @click="emit('export')"
                >
                    <AppIcon name="download" :size="18" /><span>{{ t('gpx.export.open') }}</span>
                </button>
                <button
                    type="button"
                    class="square more-files"
                    :class="{ dirty }"
                    :aria-label="t('gpx.menu.more')"
                    :title="t('gpx.menu.more')"
                    aria-haspopup="dialog"
                    data-tool="files-more"
                    @click="menuOpen = true"
                >
                    <AppIcon name="ellipsis" />
                </button>
            </template>
            <ReadingTools :languages="languages" />
        </div>
    </header>

    <AppDialog v-if="trip" :open="menuOpen" :title="project || t('gpx.title')" @close="menuOpen = false">
        <div class="stack">
            <button type="button" data-menu="library" @click="library('library')">
                <AppIcon name="lock-keyhole" />{{ t('gpx.picture.library') }}
            </button>
            <button v-if="!account" type="button" data-menu="cloud-save" :disabled="!saveable" @click="library('save')">
                <AppIcon name="check" />{{ t('gpx.community.save') }}
            </button>
            <button type="button" data-menu="open" @click="projectCommand('open')">
                <AppIcon name="history" />{{ t('gpx.menu.open') }}
            </button>
            <button type="button" data-menu="pick" @click="choose('pick')">
                <AppIcon name="file-up" />{{ t('gpx.menu.open_other') }}
            </button>
            <button type="button" data-menu="walks" @click="choose('walks')">
                <AppIcon name="route" />{{ t('gpx.open.walks') }}
            </button>
            <template v-if="!amending">
                <button type="button" data-menu="save" :disabled="!saveable" @click="projectCommand('save')">
                    <AppIcon name="check" />{{ t('gpx.menu.save') }}
                </button>
                <button type="button" data-menu="save-as" :disabled="!saveable" @click="projectCommand('save-as')">
                    <AppIcon name="pencil" />{{ t('gpx.menu.save_as') }}
                </button>
                <button type="button" data-menu="copy" :disabled="!saveable" @click="projectCommand('copy')">
                    <AppIcon name="route" />{{ t('gpx.menu.copy') }}
                </button>
            </template>
            <button type="button" data-menu="draw" @click="choose('draw')">
                <AppIcon name="pen-line" />{{ t('gpx.open.draw') }}
            </button>
            <button type="button" data-menu="example" @click="choose('example')">
                <AppIcon name="circle-play" />{{ t('gpx.open.example') }}
            </button>
            <button type="button" data-menu="help" @click="help">
                <AppIcon name="circle-help" />{{ t('gpx.help') }}
            </button>
            <!-- The toolbar has no room for the profile link on a phone once the Overview/Edit
                 switch is there (below 920 px). -->
            <a class="when-account" :href="path('/profil')" data-menu="profile">
                <AppIcon name="circle-user-round" />{{ t('nav.profile') }}
            </a>
        </div>
    </AppDialog>

    <AboutDialog :open="helpOpen" @close="helpOpen = false">
        <button type="button" class="btn primary full" data-tool="help-example" @click="tryExample">
            <AppIcon name="circle-play" />{{ t('gpx.open.example') }}
        </button>
        <a class="btn plain" :href="path(BROWSER_MAP)" target="_blank" rel="noopener noreferrer">
            {{ t('gpx.open.map') }}
        </a>
    </AboutDialog>
</template>
