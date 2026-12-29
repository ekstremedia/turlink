// The two public starts and a one-use copy from a walk. The plan fragment alone carries no file. That the page
// then takes the start out of the address is a browser test (`viewer.spec.ts`): Inertia owns the history entry.
import { describe, expect, it } from 'vite-plus/test';
import { offerPlan, takePlan } from '../../resources/js/gpx/plan-copy';
import { startFrom } from '../../resources/js/gpx/start';

describe('startFrom', () => {
    it('reads only the starts the tool knows', () => {
        expect(startFrom('#example')).toBe('example');
        expect(startFrom('#draw')).toBe('draw');
        expect(startFrom('#plan')).toBe('plan');
    });

    it('is nothing for an empty, unknown or differently cased fragment', () => {
        for (const hash of ['', '#', '#Example', '#example2', 'example', '#draw/1', '#map=1/2/3']) {
            expect(startFrom(hash), hash).toBeNull();
        }
    });
});

it('the private route copy is single-use and cannot cross a cancellation, page hide or account change', () => {
    const file = new File(['line'], 'Lake.gpx');
    const cancel = offerPlan(file, () => true);
    offerPlan(file, () => true);
    cancel();
    expect(takePlan()).toBe(file);
    expect(takePlan()).toBeUndefined();
    offerPlan(file, () => false);
    expect(takePlan()).toBeUndefined();
    offerPlan(file, () => true)();
    expect(takePlan()).toBeUndefined();
    offerPlan(file, () => true);
    window.dispatchEvent(new Event('pagehide'));
    expect(takePlan()).toBeUndefined();
});
