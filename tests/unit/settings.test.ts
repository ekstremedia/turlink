// The settings that stay on the device (R25): what is read back after a reload, and what a bad or missing value falls
// back to. Storage may be refused (private browsing): the defaults stand and nothing throws.
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
    loadSettings,
    saveSettings,
    SETTINGS_KEY,
    UNSENT_KEY,
    unsentChoices,
} from '../../resources/js/record/settings';
import { DEFAULT_SETTINGS } from '../../resources/js/record/types';

beforeEach(() => localStorage.clear());

describe('the settings', () => {
    it('are the contract’s defaults before anything is chosen: live upload, a fix every 5 s, the screen kept on, Outdoor, My tracks on, all details on', () => {
        expect(loadSettings()).toEqual({
            upload: 'live',
            interval: 5,
            screen: true,
            layer: 'outdoor',
            heat: false,
            heatFriends: false,
            tracks: true,
            routes: true,
            contours: true,
            huts: true,
            peaks: true,
            avalanche: false,
            flood: false,
            landslide: false,
            pad: false,
            creditsRead: false,
        });
        expect(DEFAULT_SETTINGS.interval).toBe(5);
    });

    it('come back as they were saved', () => {
        const chosen = {
            upload: 'after',
            interval: 2,
            screen: false,
            layer: 'satellite',
            heat: true,
            heatFriends: true,
            tracks: false,
            routes: false,
            contours: false,
            huts: false,
            peaks: false,
            avalanche: true,
            flood: true,
            landslide: true,
            pad: true,
            creditsRead: true,
        } as const;
        saveSettings(chosen);
        expect(loadSettings()).toEqual(chosen);
    });

    it('take a value that is not one of the choices for the default, one at a time', () => {
        localStorage.setItem(
            SETTINGS_KEY,
            JSON.stringify({
                upload: 'sometimes',
                interval: 3,
                screen: 'yes',
                layer: 'terrain',
                heat: 1,
                paths: true, // A previous version allowed paths.
                routes: 'no',
                huts: 0,
            }),
        );
        expect(loadSettings()).toEqual(DEFAULT_SETTINGS);

        localStorage.setItem(SETTINGS_KEY, JSON.stringify({ upload: 'never', interval: 10, screen: 'yes' }));
        expect(loadSettings()).toEqual({ ...DEFAULT_SETTINGS, upload: 'never', interval: 10 });
    });

    it('take text that is not JSON, or JSON that is not an object, for the defaults', () => {
        localStorage.setItem(SETTINGS_KEY, '{not json');
        expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
        localStorage.setItem(SETTINGS_KEY, '"text"');
        expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
        localStorage.setItem(SETTINGS_KEY, 'null');
        expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    });

    it('survive a browser that refuses storage', () => {
        const refuse = () => {
            throw new DOMException('denied', 'SecurityError');
        };
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse);
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);
        try {
            expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
            expect(() => saveSettings(DEFAULT_SETTINGS)).not.toThrow();
        } finally {
            vi.restoreAllMocks();
        }
    });

    it('never hold anything but the settings: no zone, no place', () => {
        saveSettings({ ...DEFAULT_SETTINGS, layer: 'satellite' });
        expect(Object.keys(JSON.parse(localStorage.getItem(SETTINGS_KEY)!)).sort()).toEqual([
            'avalanche',
            'contours',
            'creditsRead',
            'flood',
            'heat',
            'heatFriends',
            'huts',
            'interval',
            'landslide',
            'layer',
            'pad',
            'peaks',
            'routes',
            'screen',
            'tracks',
            'upload',
        ]);
    });
});

describe('the map choices an account has not been told of', () => {
    it('leaves retired path choices out of the next sync without dropping other offline changes', () => {
        localStorage.setItem(
            UNSENT_KEY,
            JSON.stringify({ a7: { paths: true, contours: false }, a8: { paths: false } }),
        );
        expect(unsentChoices.get('a7')).toEqual({ contours: false });
        expect(unsentChoices.get('a8')).toEqual({});
    });

    it('are kept for each account by itself, and leave no trace once sent', () => {
        unsentChoices.set('a7', { peaks: false });
        unsentChoices.set('a8', { huts: false });
        expect(unsentChoices.get('a7')).toEqual({ peaks: false });
        unsentChoices.set('a7', {});
        expect(unsentChoices.get('a7')).toEqual({});
        expect(unsentChoices.get('a8')).toEqual({ huts: false });
        unsentChoices.clear();
        expect(localStorage.getItem(UNSENT_KEY)).toBeNull();
    });

    it('are none when the entry cannot be read', () => {
        localStorage.setItem(UNSENT_KEY, '{');
        expect(unsentChoices.get('a7')).toEqual({});
    });

    it('live as long as the page in a browser that refuses storage', () => {
        const refused = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
            throw new Error('refused');
        });
        unsentChoices.set('a7', { peaks: false });
        expect(unsentChoices.get('a7')).toEqual({ peaks: false });
        refused.mockRestore();
        unsentChoices.set('a7', {});
        expect(unsentChoices.get('a7')).toEqual({});
    });
});
