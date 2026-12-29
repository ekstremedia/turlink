// The speed/pace choice: two native radios in a labelled group, one on, and a change that says which.
import { describe, expect, it, vi } from 'vite-plus/test';
import SpeedSwitch from '../../resources/js/components/SpeedSwitch.vue';
import en from '../../lang/en.json';
import { mountVapor, nextTick } from './mount';

const radios = (host: HTMLElement) => [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')];

describe('SpeedSwitch', () => {
    it('is a group named in the page’s language, with the two ways to read a speed', () => {
        const host = mountVapor(SpeedSwitch, { current: 'speed' });

        expect(host.querySelector('fieldset legend')!.textContent).toBe('Vis fart som');
        expect([...host.querySelectorAll('label')].map((label) => label.textContent!.trim())).toEqual([
            'Fart (km/t)',
            'Tempo (min/km)',
        ]);
        // Native radios of one name: Tab reaches the group and the arrows choose, with no script.
        expect(new Set(radios(host).map((radio) => radio.name)).size).toBe(1);
    });

    it('has the current choice on, and only it', () => {
        expect(radios(mountVapor(SpeedSwitch, { current: 'speed' })).map((radio) => radio.checked)).toEqual([
            true,
            false,
        ]);
        expect(radios(mountVapor(SpeedSwitch, { current: 'pace' })).map((radio) => radio.checked)).toEqual([
            false,
            true,
        ]);
    });

    it('says which was chosen when the visitor changes it', async () => {
        const choose = vi.fn();
        const host = mountVapor(SpeedSwitch, { current: 'speed', onChoose: choose });

        const pace = radios(host)[1]!;
        pace.checked = true;
        pace.dispatchEvent(new Event('change', { bubbles: true }));
        await nextTick();

        expect(choose).toHaveBeenCalledExactlyOnceWith('pace');
    });

    it('is not shorter than a finger: each choice is a label of the segmented control, 44 px tall by its rule (measured in the browser tests)', () => {
        const host = mountVapor(SpeedSwitch, { current: 'speed' });

        // jsdom has no stylesheet: the size is `.segmented label` in studio.css, and tests/browser/accessibility.spec.ts
        // measures every target of the tool, these included.
        expect(host.querySelectorAll('.segmented > label')).toHaveLength(2);
        for (const label of host.querySelectorAll('label'))
            expect(label.querySelector('input[type="radio"]')).not.toBeNull();
    });

    it('speaks the language of the page', () => {
        const host = mountVapor(SpeedSwitch, { current: 'speed' }, { locale: 'en', messages: en });

        expect([...host.querySelectorAll('label')].map((label) => label.textContent!.trim())).toEqual([
            'Speed (km/h)',
            'Pace (min/km)',
        ]);
    });
});
