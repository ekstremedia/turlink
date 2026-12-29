/** The DEV walking fixtures and local control files never enter the standard frontend build. */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

test('the standard build has no Mark fixture routes or controls', () => {
    const build = 'public/build';
    const manifest = JSON.parse(readFileSync(join(build, 'manifest.json'), 'utf8'));
    for (const [key, item] of Object.entries(manifest)) {
        for (const module of [key, item.src, ...(item.imports ?? []), ...(item.dynamicImports ?? [])].filter(Boolean))
            assert.doesNotMatch(module, /(^|\/)bin\/agent\/|resources\/js\/mark\/|^gpx\/|mark-(?:route|history)/);
    }
    assert.ok(readdirSync(join(build, 'assets')).every((file) => !file.endsWith('.gpx')));
    const files = ['manifest.json', ...readdirSync(join(build, 'assets')).map((file) => join('assets', file))];
    for (const file of files) {
        const content = readFileSync(join(build, file));
        for (const marker of [
            'Skog og mark',
            'gpx/Trollstien.gpx',
            '.env.mark-route',
            'mark_skog',
            'mark-replay',
            'mark-pick',
            'mark_preview',
            'X-Mark-Preview',
            '--mark-path',
            'preview.label',
            'Simulate Mark',
            'turlink-mark-access',
            'turlink-mark-expired-generation',
        ])
            assert.ok(!content.includes(marker), `${marker} appeared in ${file}`);
    }
});
