/**
 * What tells somebody what to do names it by its words, never by its colour, shape or place alone (WCAG 1.3.3), and the words
 * are those on the button: a button that gets a new name takes the sentences about it along, in all four languages.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const COLOURS = /oransj|orange|naranja|\brød|\braud|\bred\b|\broj|grøn|\bgreen|\bverde/i;

for (const locale of ['nb', 'nn', 'en', 'es']) {
    const texts = JSON.parse(readFileSync(new URL(`../lang/${locale}.json`, import.meta.url), 'utf8'));
    const text = (key) => texts[key] ?? assert.fail(`no text ${key} in ${locale}`);

    test(`${locale}: an instruction has the name of the button it is about`, () => {
        // The button counts the gaps after these words: "Show gap 1 of 2".
        const gap = text('community.editor.inspect_gap').split(' {')[0];
        assert.match(text('community.editor.bridges'), new RegExp(`[«“]${gap}[»”]`));
        assert.doesNotMatch(text('community.editor.bridges'), COLOURS);
        assert.match(text('routes.favourite.empty'), new RegExp(`[«“]${text('routes.favourite.add')}[»”]`));
    });

    test(`${locale}: the page about accessibility promises no climb in the list of routes`, () => {
        // A row has the name, the length and the grade (`factsOf`). The climb is on the route's own card.
        const [list] = text('accessibility.map').split('. ');
        assert.doesNotMatch(list, /stigning|stiging|climb|desnivel/i);
    });
}
