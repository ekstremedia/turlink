// The settings as the page has them: what the person chose, what another tab or the account chose, and what is only shown for
// now. How they are written is `settings.ts` (the device) and `map-choices.ts` (the account).
import { shallowRef } from 'vue';
import type { Discovered } from './account';
import type { ControllerDeps, ControllerState, MapOverlay } from './controller-types';
import { createMapChoices } from './map-choices';
import { forgetSatellite } from './satellite';
import { deviceUpload, recordUploadMode } from './store';
import { restrictiveMode } from './sync';
import { DEFAULT_SETTINGS, type Settings, type UploadMode } from './types';

/** What the controller lends it. */
interface Host {
    state: ControllerState;
    deps: ControllerDeps;
    /** The upload is not live any more. */
    leftLive: () => void;
}

export function createPreferences(host: Host) {
    const { state, deps } = host;

    const choices = createMapChoices({
        account: () => state.account,
        unsent: deps.unsentChoices,
        save: (chosen) => deps.api.saveMapChoices(chosen),
    });
    /** What the person chose for My tracks while a saved walk shows them anyway (`showTracks`); else `undefined`. */
    let tracksChosen: boolean | undefined;
    /** Writes the settings to the device as the person chose them. */
    const keepSettings = (upload: UploadMode) =>
        deps.saveSettings({ ...state.settings, upload, tracks: tracksChosen ?? state.settings.tracks });

    /** A choice made in this tab that `localStorage` did not take. What was only read from the device is not one. */
    let unsavedMode: { version?: string | null } | undefined;
    const uploadDecision = shallowRef<Awaited<ReturnType<typeof deviceUpload>>>();
    let uploadRead = 0;

    // A handoff can restore permission without changing localStorage or firing a storage event.
    async function reconcileUpload() {
        if (!deps.storedMode) return;
        const read = ++uploadRead;
        // An in-flight write may set its version while this older read is still outstanding.
        const pending = unsavedMode;
        const version = pending?.version;
        const durable = await deviceUpload(deps.store).catch(() => undefined);
        if (read !== uploadRead) return;
        uploadDecision.value = durable;
        const stored = deps.storedMode();
        if (!durable || (pending && (version === undefined || !durable.version || durable.version === version))) {
            state.settings.upload = restrictiveMode(state.settings.upload, stored);
            return;
        }
        state.settings.upload = restrictiveMode(durable.mode, stored);
        unsavedMode = undefined;
    }

    function setViewOverlay(overlay: MapOverlay) {
        state.viewOverlay = { ...overlay };
    }

    function setSetting<K extends keyof Settings>(key: K, value: Settings[K]) {
        if (key in state.viewOverlay) {
            const { [key as keyof MapOverlay]: _, ...rest } = state.viewOverlay;
            state.viewOverlay = rest;
        }
        const leavingLive =
            key === 'upload' &&
            value !== 'live' &&
            (state.settings.upload === 'live' ||
                deps.storedMode?.() === 'live' ||
                state.trips.some((trip) => trip.running && trip.uploadOnce));
        state.settings = { ...state.settings, [key]: value };
        if (key === 'tracks') tracksChosen = undefined;
        choices.chose(key, value);
        if (key !== 'upload' && deps.storedMode) {
            const stored = deps.storedMode();
            const upload = restrictiveMode(state.settings.upload, stored);
            // A restriction another tab made holds here until it is lifted, but it is not this tab's to save.
            state.settings.upload = upload;
            keepSettings(unsavedMode ? upload : stored);
            void reconcileUpload();
            return;
        }
        keepSettings(state.settings.upload);
        if (key === 'upload') {
            uploadRead++;
            uploadDecision.value = undefined;
            const pending: typeof unsavedMode =
                deps.storedMode && deps.storedMode() !== state.settings.upload ? {} : undefined;
            unsavedMode = pending;
            void recordUploadMode(
                deps.store,
                state.settings.upload,
                pending
                    ? (version) => {
                          pending.version = version;
                      }
                    : undefined,
            ).catch(() => {
                // The in-page setting and localStorage still restrict dispatch.
            });
            if (leavingLive) host.leftLive();
        }
    }

    /** `next` is the page's account now. */
    function adopt(next: Discovered) {
        // What the person chose on any device is what the map shows here, from now on without the server too.
        const chosen = choices.adopt(next);
        if (Object.keys(chosen).length) {
            state.settings = { ...state.settings, ...chosen };
            if ('tracks' in chosen) tracksChosen = undefined;
            keepSettings(unsavedMode ? state.settings.upload : (deps.storedMode?.() ?? state.settings.upload));
        }
        void choices.flush();
    }

    /** Everything was removed from this device. */
    function startOver() {
        forgetSatellite(state);
        tracksChosen = undefined;
        // The account is not on this device: what was chosen there is still what the person wants.
        state.settings = { ...DEFAULT_SETTINGS, ...choices.forget() };
        keepSettings(state.settings.upload);
    }

    function showTracks() {
        if (state.settings.tracks) return;
        tracksChosen = false;
        state.settings = { ...state.settings, tracks: true };
    }

    return {
        uploadDecision,
        reconcileUpload,
        /** Tells the account what it has not been told of yet. */
        flush: () => void choices.flush(),
        setViewOverlay,
        setSetting,
        adopt,
        startOver,
        showTracks,
    };
}
