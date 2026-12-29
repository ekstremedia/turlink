// The icons only the editing tools draw are a module of their own: they are not in the file every page carries, and
// they are in the registry once the module is imported (which the editing tools do, so they travel with the trip view).
import { describe, expect, it } from 'vite-plus/test';
import paths from '../../resources/icons.json';

describe('the editing tools’ icons', () => {
    it('are not in the shared icon file, and are registered when their module is imported', async () => {
        const { icons } = await import('../../resources/js/icons');
        expect(Object.keys(icons)).toEqual(Object.keys(paths));

        await import('../../resources/js/edit-icons');

        for (const name of [
            'chevron-left',
            'circle-plus',
            'merge',
            'mouse-pointer-2',
            'redo-2',
            'rotate-ccw',
            'scissors',
            'split',
            'undo-2',
        ]) {
            expect(paths, name).not.toHaveProperty(name);
            expect(icons[name as keyof typeof icons], name).toMatch(/^<(path|circle)\b/);
        }
        // The shared icons are still there, untouched.
        for (const [name, inner] of Object.entries(paths)) expect(icons[name as keyof typeof icons], name).toBe(inner);
    });

    it('can be added to by any part that is loaded on demand', async () => {
        const { icons, registerIcons } = await import('../../resources/js/icons');

        registerIcons({ probe: '<path d="M0 0"/>' });

        expect((icons as Record<string, string>).probe).toBe('<path d="M0 0"/>');
    });
});
