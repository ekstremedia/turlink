// A separate Vue root under the map's foot keeps all preview-only controls and styles out of the normal screen.
import { createVaporApp } from 'vue';
import type { Map } from 'maplibre-gl';
import type { Controller } from '../record/controller';
import type { Messages } from '../i18n';
import Controls from './Controls.vue';

declare const __MARK_TEXTS__: Record<string, Messages>;

/** Use the existing review selection and leave both the recorder and the normal review controls in place. */
export function mount(map: Map, ctl: Controller, locale: string) {
    const foot = map.getContainer().closest('.map-terrain')?.querySelector('.map-foot');
    if (!foot) return;
    const host = document.createElement('div');
    host.className = 'mark-panel';
    foot.prepend(host);
    const app = createVaporApp(Controls, { map, ctl, locale, messages: __MARK_TEXTS__[locale] });
    try {
        app.mount(host);
    } catch (error) {
        host.remove();
        throw error;
    }
    return () => {
        app.unmount();
        host.remove();
    };
}
