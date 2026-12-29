// The tile watch (`map/tile-watch.ts`): "the map could not be loaded" only when a view's worth of tiles failed and none came.
import { describe, expect, it } from 'vite-plus/test';
import { TILES_LOST_MIN, createTileWatch } from '../../resources/js/map/tile-watch';

function watch() {
    const reports: boolean[] = [];
    const tiles = createTileWatch((failed) => void reports.push(failed));
    /** `n` tiles that did not arrive. */
    const lose = (n: number) => {
        for (let i = 0; i < n; i++) tiles.lost();
    };
    return { reports, tiles, lose };
}

describe('the tile watch', () => {
    it('says every tile failed when a view’s worth were asked for and none came, once', () => {
        const { tiles, reports, lose } = watch();
        lose(TILES_LOST_MIN);
        tiles.idle();
        lose(TILES_LOST_MIN);
        tiles.idle();
        expect(reports).toEqual([true]);
    });

    it('says nothing for one failed tile after a small pan: the others were on the screen already, and the map asks again', () => {
        const { tiles, reports, lose } = watch();
        // A small pan asks for one or two new tiles, and the network drops them: the map is not "failed".
        lose(1);
        tiles.idle();
        lose(TILES_LOST_MIN - 1);
        tiles.idle();
        expect(reports).toEqual([]);
    });

    it('counts the lost tiles of one round, not of all the rounds together', () => {
        const { tiles, reports, lose } = watch();
        for (let round = 0; round < TILES_LOST_MIN + 2; round++) {
            lose(1);
            tiles.idle();
        }
        expect(reports).toEqual([]);
    });

    it('says nothing for a lost tile among tiles that came: the map asks for it again', () => {
        const { tiles, reports, lose } = watch();
        tiles.loaded();
        lose(TILES_LOST_MIN + 4);
        tiles.idle();
        expect(reports).toEqual([]);
    });

    it('takes the note away when tiles arrive again', () => {
        const { tiles, reports, lose } = watch();
        lose(TILES_LOST_MIN);
        tiles.idle();
        tiles.loaded();
        tiles.idle();
        expect(reports).toEqual([true, false]);
    });

    it('changes nothing when the map goes idle without having asked for a tile', () => {
        const { tiles, reports, lose } = watch();
        lose(TILES_LOST_MIN);
        tiles.idle();
        tiles.idle();
        expect(reports).toEqual([true]);
    });

    it('takes the note away on a view that has all its tiles, though none came to say so', () => {
        const { tiles, reports, lose } = watch();
        lose(TILES_LOST_MIN);
        tiles.idle(false);
        // The map is moved back to where its tiles are kept: it asks for nothing.
        tiles.idle(true);
        expect(reports).toEqual([true, false]);
    });

    it('is "not failed" at once when the person asks again, until the next idle says otherwise', () => {
        const { tiles, reports, lose } = watch();
        lose(TILES_LOST_MIN);
        tiles.idle();
        tiles.reset();
        lose(TILES_LOST_MIN);
        tiles.idle();
        expect(reports).toEqual([true, false, true]);
    });
});
