/**
 * What a screen reader reads by itself is a live region, and many pass over one that is put in the page with its words
 * already in it. So the region stands there before it has anything to say, and only what is inside it comes and goes. That
 * cannot be seen on the screen, and a test of the words finds them either way, so it is held here, in the source.
 *
 * `components/ui/SaidLine.vue` is the way to do it for a line that shows. A `role="alert"` is read as it is added.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'vue/compiler-sfc';

const pages = resolve(fileURLToPath(new URL('../resources/js', import.meta.url)));
const ELEMENT = 1;
const ATTRIBUTE = 6;
const DIRECTIVE = 7;

/** The places where a region may come and go by a condition of its own, and why nothing is missed. One for each line. */
const ALLOWED = {
    'components/ui/SaidLine.vue': 'the condition is which role the line has, which never changes: the box itself stays',
    'components/FileOutputHost.vue': 'the line is there from the start of the wait, and has the focus if it fails',
    'pages/PublicWalk.vue':
        'the box of the map: the wait is its first word, and that the map failed is said in the same box',
    'pages/RouteAuthor.vue':
        'the box comes with the page and its button, and is there when the button has been pressed',
};

/** What an attribute says, written out or bound (`role="status"`, `:role="quiet ? undefined : 'status'"`). */
const said = (element, name) =>
    element.props
        .map((prop) => {
            if (prop.type === ATTRIBUTE && prop.name === name) return prop.value?.content;
            if (prop.type === DIRECTIVE && prop.name === 'bind' && prop.arg?.content === name)
                return prop.exp?.loc.source;
        })
        .find(Boolean) ?? '';

/** The live regions of a component that have a condition (or a loop) on themselves, as "line: what it is". */
function conditional(source) {
    const found = [];
    const look = (node) => {
        if (node.type === ELEMENT) {
            const live =
                /\b(status|log)\b/.test(said(node, 'role')) || /polite|assertive/.test(said(node, 'aria-live'));
            const turns = node.props.find(
                (prop) => prop.type === DIRECTIVE && ['if', 'else-if', 'else', 'for'].includes(prop.name),
            );
            if (live && turns) found.push(`${node.loc.start.line}: <${node.tag} ${turns.loc.source}>`);
        }
        node.children?.forEach(look);
    };
    const { template } = parse(source).descriptor;
    if (template) look(template.ast);
    return found;
}

test('a live region is in the page before its words', () => {
    const faults = [];
    const unused = new Set(Object.keys(ALLOWED));
    for (const file of readdirSync(pages, { recursive: true, encoding: 'utf8' }).filter((file) =>
        file.endsWith('.vue'),
    )) {
        const found = conditional(readFileSync(join(pages, file), 'utf8'));
        if (ALLOWED[file] && found.length === 1) unused.delete(file);
        else faults.push(...found.map((fault) => `${file}:${fault}`));
    }
    assert.deepEqual(faults, [], 'use SaidLine.vue, or keep the element and put the condition on what is inside it');
    assert.deepEqual([...unused], [], 'these no longer need to be allowed');
});

test('a region with a condition of its own is found however it is written', () => {
    const faulty = [
        '<p v-if="sent" role="status">Sent</p>',
        '<main><p v-if="a">a</p><p v-else role="status">b</p></main>',
        '<div v-else-if="b" aria-live="polite">b</div>',
        '<SaidLine v-if="text" :text="text" role="status" />',
        `<p v-if="sent" :role="quiet ? undefined : 'status'">Sent</p>`,
    ];
    for (const template of faulty) {
        assert.equal(conditional(`<template><i v-if="b" />${template}</template>`).length, 1, template);
    }
    const sound = [
        '<div role="status"><p v-if="sent">Sent</p></div>',
        '<section v-if="open"><p role="status">{{ said }}</p></section>',
        '<p v-if="failed" role="alert">Failed</p>',
        '<SaidLine :text="sent && words" role="status" />',
    ];
    for (const template of sound) assert.deepEqual(conditional(`<template>${template}</template>`), [], template);
});
