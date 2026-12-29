/**
 * House rules for the editing texts (`gpx.edit.*`) that the key tests cannot see, because they are about
 * what the words say and not which keys exist:
 *   - a count is never followed by a noun, because the noun's plural (1 point, 2 points) is not decided
 *     here: "Punkter fjernet: {count}" reads right for one and for many;
 *   - Spanish says "traza" for a recorded track, as every other Spanish text of the page does, not "track";
 *   - the shortcut help names Ctrl/Cmd and gives Ctrl+Y for redo, so a Mac and a Windows reader both find theirs;
 *   - a place is written with the language's own number format by the page, so the text around it must not
 *     be a bare comma-separated pair that a decimal comma would make unreadable.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const languages = ['nb', 'nn', 'en', 'es'];
const texts = Object.fromEntries(
    languages.map((code) => [code, JSON.parse(readFileSync(new URL(`../lang/${code}.json`, import.meta.url), 'utf8'))]),
);
const editKeys = Object.keys(texts.nb).filter((key) => key.startsWith('gpx.edit.'));

test('no edit text puts a noun after a count', () => {
    // `{number}` is a point's number ("Punkt {number} flyttet"), where the word before it names the thing: only
    // the counts of what was removed and of the steps left are checked.
    const problems = [];
    for (const code of languages) {
        for (const key of editKeys.filter((key) => key.startsWith('gpx.edit.done.'))) {
            if (/\{(count|steps)\}\s+\p{L}/u.test(texts[code][key]))
                problems.push(`${code} ${key}: ${texts[code][key]}`);
        }
    }
    assert.deepEqual(problems, []);
});

test('the Spanish edit texts say traza, not track', () => {
    const problems = editKeys.filter((key) => /\btrack\b/i.test(texts.es[key]));
    assert.deepEqual(problems, []);
});

test('the shortcut help names Ctrl/Cmd and gives Ctrl+Y for redo in every language', () => {
    for (const code of languages) {
        assert.match(texts[code]['gpx.edit.keys'], /Ctrl\/Cmd\+Z/, code);
        assert.match(texts[code]['gpx.edit.keys'], /Ctrl\+Y/, code);
    }
});

test('a point is written with its latitude and longitude named, so a decimal comma cannot be mistaken for the separator', () => {
    for (const code of languages) {
        assert.match(texts[code]['gpx.edit.point'], /\{lat\}.*\{lon\}/, code);
        assert.doesNotMatch(texts[code]['gpx.edit.point'], /\{lat\}, \{lon\}/, code);
    }
});

test('refusing to delete the last point says that it is the only one left', () => {
    const only = { nb: /bare ett punkt/, nn: /berre eitt punkt/, en: /Only one point/, es: /Solo queda un punto/ };
    for (const code of languages) assert.match(texts[code]['gpx.edit.refused.last_point'], only[code], code);
});
