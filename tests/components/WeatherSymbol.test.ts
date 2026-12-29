// One weather symbol on screen (`components/map/WeatherSymbol.vue`). The drawings themselves are
// `tests/unit/weather-symbol.test.ts`.
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { defineComponent, h, ref, type Component } from 'vue';
import WeatherSymbol from '../../resources/js/components/map/WeatherSymbol.vue';
import { easing, mountPage, nextTick, unmountPages } from './mount';

afterEach(unmountPages);

describe('a weather symbol', () => {
    it('is decoration of the asked size, and nothing for a code without a drawing', () => {
        const svg = mountPage(WeatherSymbol, { code: 'rain', size: 30 }).querySelector('svg')!;
        expect([svg.getAttribute('width'), svg.getAttribute('height')]).toEqual(['30', '30']);
        expect(svg.closest('[aria-hidden="true"]')).not.toBeNull();
        expect(svg.querySelectorAll('.wx-drop')).toHaveLength(2);
        expect(mountPage(WeatherSymbol, { code: 'somethingnew', size: 30 }).querySelector('svg')).toBeNull();
    });

    it('says what it means in a tooltip, and nothing where there are no words for it', () => {
        const messages = {
            'weather.sym.fog': 'Tåke',
            'weather.sym.rain': 'Regn',
            'weather.sym.thunder': '{weather} og torden',
        };
        const said = (code: string) =>
            mountPage(WeatherSymbol, { code, size: 30 }, { messages }).querySelector<HTMLElement>('.wx-symbol')!.title;
        expect(['fog', 'rainandthunder', 'snow'].map(said)).toEqual(['Tåke', 'Regn og torden', '']);
    });

    it('lets the old drawing go as another comes, and nothing where the drawing is the same', async () => {
        const motion = easing();
        try {
            const code = ref('cloudy');
            const Page = defineComponent(
                () => () => h(WeatherSymbol as unknown as Component, { code: code.value, size: 30 }),
            );
            const host = mountPage(Page, {});
            const gone = () => host.querySelector('.wx-gone');
            expect([gone(), host.querySelector('.wx-came')]).toEqual([null, null]);
            code.value = 'cloudy_night';
            await nextTick();
            expect(gone()).toBeNull();
            code.value = 'fog';
            await nextTick();
            expect(gone()!.querySelector('.wx-cloud')).not.toBeNull();
            expect(host.querySelector('.wx-came .wx-fog')).not.toBeNull();
            gone()!.dispatchEvent(new Event('transitionend'));
            await nextTick();
            expect(gone()).toBeNull();
            expect(host.querySelectorAll('.wx-fog')).toHaveLength(1);
        } finally {
            motion.stop();
        }
    });

    // A mask found by its name in a drawing that is not displayed does not work, so no two drawings share one.
    it('cuts with a mask of its own, however often the same code is drawn and also later', async () => {
        // The shared `.vue` typing for tests says Vapor, which `h` does not take; the app has the interop.
        const symbol = () => h(WeatherSymbol as unknown as Component, { code: 'fair_day', size: 30 });
        const count = ref(2);
        const Page = defineComponent(() => () => Array.from({ length: count.value }, symbol));
        const host = mountPage(Page, {});
        count.value = 3;
        await nextTick();
        const symbols = [...host.querySelectorAll('svg')];
        const ids = symbols.map((svg) => svg.querySelector('mask')!.id);
        expect(new Set(ids).size).toBe(3);
        for (const [i, svg] of symbols.entries()) {
            expect(svg.querySelector('g[mask]')!.getAttribute('mask')).toBe(`url(#${ids[i]})`);
        }
    });
});
