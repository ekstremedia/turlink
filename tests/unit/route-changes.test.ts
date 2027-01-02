// The server derives what a suggestion changes, and the dialog shows it while somebody is still editing. Both must pair
// the same places, so both run these cases (`src/support/route_changes.rs`).
import { describe, expect, it } from 'vite-plus/test';
import { changedPlaces } from '../../resources/js/route-library/revision-diff';
import type { Place } from '../../resources/js/route-library/route';
import cases from '../fixtures/route-changes.json';

describe('pairing the places of two versions', () => {
    it.each(cases.derive)('$name', ({ before, after, changes }) => {
        const found = changedPlaces(before as Place[], after as Place[]).map(({ before, after }) => ({
            place: { before: before?.place ?? null, after: after?.place ?? null },
        }));
        expect(found).toEqual(changes);
    });
});
