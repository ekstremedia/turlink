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
const route = '00000000-0000-4000-8000-000000000001';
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

    const answers = { from: JSON.stringify({ revision: 1 }), to: JSON.stringify({ revision: '7', photos: places }) };
    mkdirSync(join(root, 'bin'));
    writeFileSync(
        join(root, 'bin/psql'),
        `#!/bin/sh\ncat >> '${root}/sql.log'\necho "$*" >> '${root}/psql.log'\ncase "$2" in turlink) echo '${answers.from}' ;; *) echo '${answers.to}' ;; esac\n`,
    );
    chmodSync(join(root, 'bin/psql'), 0o755);
    const env = (url) =>
        writeFileSync(
            join(root, '.env'),
            `APP_URL=${url}\nTEST_USER_USERNAME=Tester\nTEST_USER_EMAIL=test@example.com\nTEST_USER_PASSWORD=made-up\nTEST_ADMIN_USERNAME=boss\n`,
        );
    env(`http://localhost:${server.address().port}`);
    const run = async (link, to = 'turlink_wtrial', ...more) => {
        const child = spawn(
            process.execPath,
            [script, 'turlink', to, root, ...(link ? [`--route=${link}`] : []), ...more],
            {
                env: { ...process.env, PATH: `${join(root, 'bin')}:${process.env.PATH}` },
            },
        );
        const [out, error, [code]] = await Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
        return { out, error, code };
    };
    return { root, photos, env, run, log, sql: () => readFileSync(join(root, 'sql.log'), 'utf8') };
}

test('the test user sends two photos on the route and one for each marker, once', async (t) => {
    const { photos, run, log, sql } = await scratch(t);
    const first = await run(route);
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
    await run(route);
    assert.equal(photos.length, 4);
    await run(route);
    assert.equal(photos.length, 4);
});

test('a site without a route gets the friend request, and a saved suggestion when there is one', async (t) => {
    const { root, photos, run, sql } = await scratch(t);
    assert.equal((await run()).code, 0);
    assert.match(sql(), /SET LOCAL turlink\.friend_mail = 'off';\nINSERT INTO friendships/);
    assert.doesNotMatch(sql(), /INSERT INTO contributed_routes|api_tokens/);

    const file = join(root, 'suggestion.json');
    writeFileSync(file, JSON.stringify({ id: route, title: 'Made up' }));
    assert.equal((await run(null, 'turlink_wtrial', `--suggestion=${file}`)).code, 0);
    assert.match(sql(), /"title":"Made up"\}\$route\$::jsonb/);
    assert.deepEqual(photos, []);
});

test('a link on the map names the route, and nothing else does', async (t) => {
    const { run, log } = await scratch(t);
    // The code of the made-up id above, as resources/js/map/view-link.ts writes it.
    const code = Array.from({ length: 22 }).reduce(
        ({ rest, out }) => ({
            rest: rest / 62n,
            out: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[Number(rest % 62n)] + out,
        }),
        { rest: BigInt(`0x${route.replaceAll('-', '')}`), out: '' },
    ).out;
    assert.equal((await run(`http://localhost:8140/kart#13/59.2/10.1&r=${code}`)).code, 0);
    assert.match(log(), new RegExp(`route=${route}`));
    const refused = await run('http://localhost:8140/kart#13/59.2/10.1');
    assert.equal(refused.code, 1);
    assert.match(refused.error, /neither a route’s id nor a link/);
});

test('only the site of a worktree on this machine is written to', async (t) => {
    const { photos, env, run } = await scratch(t);
    assert.match((await run(route, 'turlink')).error, /not the database of a worktree/);
    env('https://example.com');
    assert.match((await run(route)).error, /not a local site/);
    assert.deepEqual(photos, []);
});
