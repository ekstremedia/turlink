// What a worktree's site gets for the administrator to review (bin/review-requests.mjs), against a made-up site and psql.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../bin/review-requests.mjs', import.meta.url));
const fixture = (name) => new URL(`./fixtures/review-requests/${name}.json`, import.meta.url);
const { id: route } = JSON.parse(readFileSync(fixture('route'), 'utf8'));
const place = { lon: 10.1, lat: 59.2, method: 'manual' };
const places = [place, { ...place, lon: 10.2 }, { ...place, place_kind: 'parking' }, { ...place, place_kind: 'water' }];

/** A site that keeps the photos it is sent, and a psql that knows one route and writes down how it was called. */
async function scratch(t) {
    const root = mkdtempSync(join(tmpdir(), 'review-requests-'));
    const photos = [];
    const log = () => readFileSync(join(root, 'psql.log'), 'utf8');
    const server = createServer(async (request, response) => {
        const body = request.method === 'POST' ? JSON.parse(await text(request)) : null;
        let answer = { photos };
        const token = request.headers.authorization?.replace('Bearer ', '') ?? '';
        const hash = createHash('sha256').update(token).digest('hex');
        // A token the app would take, that was put in the database before and not signed in for.
        if (!/^tl_[0-9A-Za-z]{43}$/.test(token) || !log().includes(`hash=${hash}`)) response.statusCode = 401;
        else if (body) photos.push({ url: request.url, ...body });
        response.end(JSON.stringify(answer));
    }).listen(0, 'localhost');
    await once(server, 'listening');
    t.after(() => {
        server.close();
        rmSync(root, { recursive: true });
    });

    const answer = JSON.stringify({ revision: '7', photos: places });
    mkdirSync(join(root, 'bin'));
    writeFileSync(
        join(root, 'bin/psql'),
        `#!/bin/sh\ncat >> '${root}/sql.log'\necho "$*" >> '${root}/psql.log'\necho '${answer}'\n`,
    );
    chmodSync(join(root, 'bin/psql'), 0o755);
    const env = (url) =>
        writeFileSync(
            join(root, '.env'),
            `APP_URL=${url}\nTEST_USER_USERNAME=Tester\nTEST_USER_EMAIL=test@example.com\nTEST_USER_PASSWORD=made-up\nTEST_ADMIN_USERNAME=boss\n`,
        );
    env(`http://localhost:${server.address().port}`);
    const run = async (to = 'turlink_wtrial') => {
        const child = spawn(process.execPath, [script, to, root], {
            env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}` },
        });
        const [out, error, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
        return { out, error, code };
    };
    return { root, photos, env, run, log, sql: () => readFileSync(join(root, 'sql.log'), 'utf8') };
}

test('the test user sends two photos on the route and one for each marker, once', async (t) => {
    const { photos, run, log, sql } = await scratch(t);
    const first = await run();
    assert.equal(first.code, 0, first.error);
    assert.match(first.out, /wait for the administrator: .*\/admin\/turforslag$/m);
    assert.deepEqual(
        photos.map((photo) => ({ ...photo, image: typeof photo.image })),
        places.map((spot) => ({
            image: 'string',
            url: `/api/route-photos/for/route/${route}`,
            ...spot,
            revision: '7',
            public: true,
        })),
    );
    assert.equal(new Set(photos.map((photo) => photo.image)).size, 2);
    assert.match(log(), /-d turlink_wtrial .*admin=boss .*tester=tester/);
    assert.doesNotMatch(log(), /made-up/);
    assert.match(sql(), /DELETE FROM api_tokens WHERE token_hash = :'hash';$/, 'nothing stays signed in');

    photos.pop();
    await run();
    assert.equal(photos.length, 4);
    await run();
    assert.equal(photos.length, 4);
});

test('the friend request and the suggested route come along without mail', async (t) => {
    const { run, sql } = await scratch(t);
    assert.equal((await run()).code, 0);
    assert.match(sql(), /SET LOCAL turlink\.friend_mail = 'off';\nINSERT INTO friendships/);
    const suggestion = JSON.parse(readFileSync(fixture('suggestion'), 'utf8'));
    assert.ok(sql().includes(`"${suggestion.id}"`));
    // Whose they are is filled in on each site.
    for (const { snapshot } of [suggestion, JSON.parse(readFileSync(fixture('route'), 'utf8'))])
        assert.ok(!('author' in snapshot) && !('editor' in snapshot));
});

test('only the site of a worktree on this machine is written to', async (t) => {
    const { photos, env, run } = await scratch(t);
    assert.match((await run('turlink')).error, /not the database of a worktree/);
    env('https://example.com');
    assert.match((await run()).error, /not a local site/);
    assert.deepEqual(photos, []);
});
