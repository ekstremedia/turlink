/** Compare the inputs to hand-written MCP advice with the last review, even without Git history. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

/** The CLI is the only writer. MCP clients and tests only read this file. */
export const reviewFile = 'bin/agent/reviewed.json';

/** Fingerprint text without depending on the checkout's line endings. */
export function digest(text) {
    return createHash('sha256').update(text.replaceAll('\r\n', '\n')).digest('hex').slice(0, 24);
}

function read(path) {
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/** Match a unique heading prefix, including subheadings and skipping fenced examples. */
export function section(reference) {
    const [path, prefix] = reference.split('#');
    const source = read(path);
    if (source === undefined) return { path, missingFile: true };
    const lines = source.split(/\r?\n/);
    let fence;
    let start;
    let level;
    let end;
    for (const [i, line] of lines.entries()) {
        if (fence) {
            if (line.trimEnd().startsWith(fence)) fence = undefined;
            continue;
        }
        fence = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
        const match = /^(#{1,6}) +(.+)$/.exec(line);
        if (!match) continue;
        if (match[1].length <= level) end ??= i;
        if (!match[2].startsWith(prefix)) continue;
        if (start !== undefined) return { path, ambiguousHeading: prefix };
        start = i;
        level = match[1].length;
    }
    if (start === undefined) return { path, missingHeading: prefix };
    return {
        path,
        line: start + 1,
        heading: lines[start].replace(/^#+ +/, ''),
        fingerprint: digest(lines.slice(start, end).join('\n').trimEnd()),
    };
}

function fingerprint(path) {
    if (path.includes('#')) return section(path).fingerprint;
    const source = read(path);
    if (source === undefined) return undefined;
    // Commands inform the planner. Dependency bumps and live translation edits do not change its advice.
    if (path === 'package.json') return digest(JSON.stringify(JSON.parse(source).scripts));
    if (path.startsWith('lang/')) return digest(path);
    return digest(source);
}

/** Compare only declared references. A removed area or reference also needs a review. */
export function inspectGuide(areas, only) {
    const reviewed = JSON.parse(read(reviewFile) ?? '{}');
    const current = {};
    const changed = {};
    const broken = [];
    const seen = new Map();
    const names = only ? [only] : new Set([...Object.keys(areas), ...Object.keys(reviewed)]);
    for (const name of names) {
        const area = areas[name];
        const before = reviewed[name] ?? {};
        const after = {};
        if (area) {
            current[name] = after;
            for (const ref of [...area.code, ...area.tests, ...area.docs]) {
                if (!seen.has(ref)) seen.set(ref, fingerprint(ref));
                after[ref] = seen.get(ref);
                if (!after[ref]) broken.push(name + ' — ' + ref);
            }
        }
        const refs = new Set([...Object.keys(after), ...Object.keys(before)]);
        const edits = [...refs].filter((ref) => !after[ref] || after[ref] !== before[ref]);
        if (edits.length) changed[name] = edits;
    }
    return { reviewed, current, changed, broken };
}
