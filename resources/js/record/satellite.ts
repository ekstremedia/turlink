// Permission to contact Esri belongs to this browser. A saved layer or a link is only a preference.
import type { ControllerState } from './controller-types';
import type { Settings } from './types';

/** The recorder saves a layer choice. A visitor changes only the map in this tab. */
interface LayerPicker {
    state: Pick<ControllerState, 'satelliteAccess'>;
    setSetting(key: 'layer', value: Settings['layer']): void;
}

/** A separate key keeps another tab saving unrelated settings from restoring withdrawn permission. */
export const SATELLITE_KEY = 'turlink-esri-v1';

/** The service must allow imagery before this browser's choice has any effect. */
export function satelliteAccess(enabled: boolean): ControllerState['satelliteAccess'] {
    if (!enabled) return 'disabled';
    try {
        return localStorage.getItem(SATELLITE_KEY) === 'yes' ? 'allowed' : 'off';
    } catch {
        return 'off';
    }
}

/** Resolve the shared view, account and device settings at the same boundary for the renderer and its controls. */
export function visibleLayer(state: ControllerState): Settings['layer'] {
    return state.satelliteAccess === 'allowed' ? (state.viewOverlay.layer ?? state.settings.layer) : 'outdoor';
}

/** Switching to Outdoor or clearing device data also withdraws permission for future shared links. */
export function forgetSatellite(state: LayerPicker['state']) {
    if (state.satelliteAccess !== 'disabled') state.satelliteAccess = 'off';
    try {
        localStorage.removeItem(SATELLITE_KEY);
    } catch {
        // The page still switches to Outdoor if the browser refuses storage.
    }
}

/** A press can ask for permission. No preference is sent or saved while the question is open. */
export function chooseLayer(ctl: LayerPicker, layer: Settings['layer']) {
    const { state } = ctl;
    if (layer === 'satellite' && state.satelliteAccess !== 'allowed') {
        if (state.satelliteAccess === 'off') state.satelliteAccess = 'asking';
        return;
    }
    if (layer === 'outdoor') forgetSatellite(state);
    ctl.setSetting('layer', layer);
}

/** Only a direct answer to the notice can save permission on this browser. */
export function allowSatellite(ctl: LayerPicker) {
    if (ctl.state.satelliteAccess !== 'asking') return;
    try {
        localStorage.setItem(SATELLITE_KEY, 'yes');
    } catch {
        // The current page has permission. A later page will ask again.
    }
    ctl.state.satelliteAccess = 'allowed';
    ctl.setSetting('layer', 'satellite');
}
