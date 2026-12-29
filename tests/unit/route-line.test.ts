// The line under the finder's field (`routes/line.ts`): the count of what is on show or the state's sentence, and where the
// state's button stands.
import { describe, expect, it } from 'vite-plus/test';
import { lineOf, type Line, type Said } from '../../resources/js/routes/line';

const AT: Said = { status: 'ready', rows: 7, late: false, action: false };
const BEFORE: Line = { words: 'state', button: 'below' };
const said = (more: Partial<Said>) => {
    const { words, button } = lineOf({ ...AT, ...more }, BEFORE);
    return [words, button];
};

describe('the line under the field', () => {
    it.each<[string, Partial<Said>, string, string | null]>([
        ['a list', {}, 'count', null],
        ['a list whose rest stopped', { action: true }, 'count', null],
        ['a search that is long about it, over a list', { status: 'loading', late: true }, 'state', null],
        ['the first search, long about it', { status: 'loading', rows: 0, late: true }, 'state', null],
        ['an answer with no routes', { rows: 0 }, 'state', null],
        ['an answer with no routes, and a wider area to ask', { rows: 0, action: true }, 'state', 'below'],
        ['a map that is waited for', { status: 'waiting', rows: 0 }, 'state', null],
        ['a failure over a kept list', { status: 'no_network', action: true }, 'state', 'line'],
        ['a failure with no list', { status: 'unavailable', rows: 0, action: true }, 'state', 'below'],
        ['too many, over a kept list', { status: 'too_broad' }, 'state', null],
        ['a walk', { status: 'recording', rows: 0 }, 'state', null],
        ['a list of another area than is on show, held back', { held: true, action: true }, 'state', null],
        ['no routes of another area than is on show, held back', { held: true, rows: 0 }, 'state', null],
    ])('of %s', (_, more, words, button) => expect(said(more)).toEqual([words, button]));

    it('goes on saying what it said while an answer is on its way, and not for long', () => {
        for (const before of [BEFORE, { words: 'count', button: null }] as Line[])
            expect(lineOf({ ...AT, status: 'loading', rows: 0 }, before)).toBe(before);
    });

    it('never counts the rows while there is no answer for them', () => {
        for (const status of ['loading', 'no_network', 'too_wide', 'throttled', 'bad_answer', 'ended'] as const)
            expect(said({ status, late: true })[0], status).toBe('state');
    });
});
