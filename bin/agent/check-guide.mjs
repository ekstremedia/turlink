/** Check reviewed inputs, or explicitly record the named areas after inspecting their changes. */
import { writeFileSync } from 'node:fs';
import { areas } from './guide.mjs';
import { inspectGuide, reviewFile } from './review.mjs';

const { reviewed, current, changed, broken } = inspectGuide(areas);
const [flag, ...names] = process.argv.slice(2);
if (
    flag !== undefined &&
    (flag !== '--reviewed' || !names.length || names.some((name) => !Object.hasOwn(changed, name)))
) {
    console.error('Pass only changed areas to npm run mcp:review -- <area> ...');
    process.exitCode = 1;
} else if (broken.length) {
    console.error('Fix missing or ambiguous references in bin/agent/guide.mjs before review.\n' + broken.join('\n'));
    process.exitCode = 1;
} else if (names.length) {
    for (const name of names) {
        if (current[name]) reviewed[name] = current[name];
        else delete reviewed[name];
        delete changed[name];
    }
    writeFileSync(reviewFile, JSON.stringify(reviewed, null, 4) + '\n');
    console.log('Recorded MCP review for ' + names.join(', '));
}
if (Object.keys(changed).length) {
    console.error('Review the TurLink MCP guide, tool behaviour and tests for these inputs.');
    for (const [name, refs] of Object.entries(changed)) console.error(name + '\n  ' + refs.join('\n  '));
    console.error(
        'See docs/agent-tools.md, Keeping the guide current. After review, run npm run mcp:review -- <area> ...',
    );
    process.exitCode = 1;
} else if (!process.exitCode) console.log('TurLink MCP guide is current.');
