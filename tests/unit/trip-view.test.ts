// The trip view's loader: one import shared by everything that asks, one retry at once, and a failure that is
// forgotten when the next file begins to open (Vue's own `defineAsyncComponent` keeps a rejected load for good).
import { describe, expect, it, vi } from 'vite-plus/test';
import { createTripViewLoader } from '../../resources/js/gpx/trip-view';

const view = { template: '<p>view</p>' };
const down = () => Promise.reject(new Error('Failed to fetch dynamically imported module'));

describe('the trip view loader', () => {
    it('imports the view once, however many ask while it is on its way and after', async () => {
        const load = vi.fn(async () => ({ default: view }));
        const loader = createTripViewLoader({ load });

        await Promise.all([loader.ensure(), loader.again(), loader.ensure()]);
        await loader.again();

        expect(load).toHaveBeenCalledTimes(1);
        expect(loader.component.value).toBe(view);
        expect(loader.failed.value).toBe(false);
    });

    it('tries a failed import once more at once, and is not failed if that works', async () => {
        const load = vi.fn().mockImplementationOnce(down).mockResolvedValue({ default: view });
        const loader = createTripViewLoader({ load });

        await loader.again();

        expect(load).toHaveBeenCalledTimes(2);
        expect(loader.component.value).toBe(view);
        expect(loader.failed.value).toBe(false);
    });

    it('is failed after two failures, stays failed for `ensure`, and imports again for the next file', async () => {
        const load = vi
            .fn()
            .mockImplementationOnce(down)
            .mockImplementationOnce(down)
            .mockResolvedValue({ default: view });
        const loader = createTripViewLoader({ load });

        await loader.again();
        expect(loader.failed.value).toBe(true);
        expect(loader.component.value).toBeNull();
        expect(load).toHaveBeenCalledTimes(2);

        // The same file turning `ready` asks again without saying it is new: no third try for it.
        await loader.ensure();
        expect(load).toHaveBeenCalledTimes(2);

        // The next file is new: the failure is forgotten at once, and the import is made again, not replayed.
        const next = loader.again();
        expect(loader.failed.value).toBe(false);
        await next;
        expect(load).toHaveBeenCalledTimes(3);
        expect(loader.component.value).toBe(view);
        expect(loader.failed.value).toBe(false);
    });
});
