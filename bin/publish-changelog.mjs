/** Assign each reviewed web bullet to the first production tag that ships it. */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const noteKey = /^changelog\.note\.[a-z0-9_]+$/;
const webTag = /^v\d{4}\.\d{2}\.\d{2}(?:\.\d+)?$/;

function validTag(tag) {
    if (typeof tag !== 'string' || !webTag.test(tag)) return false;
    const date = tag.slice(1, 11).replaceAll('.', '-');
    const day = new Date(date);
    return day.getUTCFullYear() > 0 && day.toISOString().slice(0, 10) === date;
}

/** The release script calls this only after recording or confirming the deployed commit. */
export function publish(tag, file = 'storage/app/changelog.json', source = 'resources/changelog.json') {
    if (!validTag(tag)) throw new Error('Expected a production web tag');
    const { web } = JSON.parse(readFileSync(source, 'utf8'));
    let assignments = {};
    try {
        assignments = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    if (
        !assignments ||
        Array.isArray(assignments) ||
        typeof assignments !== 'object' ||
        Object.entries(assignments).some(([key, value]) => !noteKey.test(key) || !validTag(value))
    ) {
        throw new Error('Check previous changelog assignments before publishing');
    }
    const fresh = web.filter((key) => !Object.hasOwn(assignments, key));
    if (!fresh.length) return [];
    for (const key of fresh) {
        if (!noteKey.test(key)) throw new Error('Expected a public note key');
        assignments[key] = tag;
    }
    const tmp = `${file}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(assignments, null, 2) + '\n');
    renameSync(tmp, file);
    return fresh;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    // Give the agent the exact list that went live, including when a deploy covers several merges.
    const messages = JSON.parse(readFileSync('lang/nb.json', 'utf8'));
    for (const key of publish(process.argv[2])) console.log(`- ${messages[key]}`);
}
