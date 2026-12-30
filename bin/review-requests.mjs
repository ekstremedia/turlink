#!/usr/bin/env node
/**
 * Gives a worktree's site something for the administrator to answer, all from the test user: a friend request, a
 * suggested route, and four photos on a published route, two along it and one on each of two markers. `make worktree`
 * and `make site` run it (bin/worktree.sh). The routes and the photos are in tests/fixtures/review-requests, so that
 * every developer gets the same.
 *
 *   review-requests.mjs DATABASE SITE
 *
 * DATABASE is the site's own, written with libpq's variables (PGHOST, PGPASSWORD …). SITE is the worktree, running, with
 * TEST_USER_… and TEST_ADMIN_… in its .env.
 *
 * Nothing here sends mail: the rows are written without the app's notices, and the photos are sent with a token made
 * here, as signing in would warn the owner. What the administrator answers afterwards is mailed as usual. The markers
 * are written as an approved edit, because only a published marker can have a photo. What is there already stays.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const fixture = (name) => readFileSync(new URL(`../tests/fixtures/review-requests/${name}`, import.meta.url));
const pictures = ['1.jpg', '2.jpg'];

function fail(message) {
    console.error(`review-requests: ${message}`);
    process.exit(1);
}

/** Runs a script in one database. What it reads in goes on standard input, never on the command line. */
function psql(database, script, variables) {
    const given = Object.entries(variables).flatMap(([name, value]) => ['-v', `${name}=${value}`]);
    const run = spawnSync('psql', ['-d', database, '-XqAt', '-v', 'ON_ERROR_STOP=1', ...given], {
        input: script,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });
    if (run.status !== 0) fail(`the database ${database} refused: ${run.stderr ?? run.error}`);
    return run.stdout.trim();
}

/**
 * Puts the route and the test user's markers in place, and answers the version that is published then with the four
 * places for photos. The empty terms say that nobody agreed to anything here (bin/copy-account.sh reads them).
 */
const furnish = (route) => `
BEGIN;
CREATE TEMP TABLE given ON COMMIT DROP AS
SELECT $route$${route}$route$::jsonb AS r, :'route'::uuid AS id,
       (SELECT id FROM users WHERE username = :'admin') AS admin, (SELECT id FROM users WHERE username = :'tester') AS tester;

INSERT INTO contributed_routes (id, owner_id) SELECT id, admin FROM given ON CONFLICT DO NOTHING;
INSERT INTO contributed_route_versions (route_id, revision, snapshot, title, folded, activity, geom, preview,
                                        follow_line, status, locale, terms)
SELECT id, 1, r->'snapshot', r->>'title', r->>'folded', r->>'activity',
       ST_GeomFromGeoJSON(r->'geom'), r->'preview', r->'follow_line', 'accepted', 'nb', ''
  FROM given WHERE NOT EXISTS (SELECT FROM contributed_route_versions v WHERE v.route_id = given.id);
UPDATE contributed_routes c SET latest_version = v.id, published_version = v.id
  FROM contributed_route_versions v WHERE v.route_id = c.id AND c.id = :'route'::uuid AND c.latest_version IS NULL;

WITH spots AS (
    SELECT v.id, jsonb_agg(jsonb_build_object('kind', m.kind, 'name', m.name, 'note', m.note,
               'lon', round(ST_X(m.at)::numeric, 6), 'lat', round(ST_Y(m.at)::numeric, 6)) ORDER BY m.kind) AS places
      FROM contributed_routes c JOIN contributed_route_versions v ON v.id = c.published_version CROSS JOIN LATERAL (
          SELECT kind, name, note, ST_Project(ST_LineInterpolatePoint(v.geom, share)::geography, 25, 1)::geometry AS at
            FROM (VALUES ('parking', 'Testparkering', 'Plass til fem biler. Lagt inn av testbrukeren.', 0.05),
                         ('water', 'Testkilde', 'Friskt vann hele sommeren. Lagt inn av testbrukeren.', 0.6))
                 AS made_up (kind, name, note, share)) m
     WHERE c.id = :'route'::uuid AND c.latest_version = c.published_version
       AND NOT EXISTS (SELECT FROM contributed_route_versions o, given WHERE o.route_id = c.id AND o.submitted_by = given.tester)
     GROUP BY v.id
), edit AS (
    INSERT INTO contributed_route_versions (route_id, revision, base_revision, submitted_by, reviewed_by, reviewed_at,
               snapshot, title, folded, activity, geom, preview, follow_line, status, locale, terms)
    SELECT v.route_id, v.revision + 1, v.revision, given.tester, given.admin, now(),
           v.snapshot || jsonb_build_object('places', coalesce(v.snapshot->'places', '[]') || spots.places,
               'editor', :'tester', 'changes', 'La til parkering og vann.'),
           v.title, v.folded, v.activity, v.geom, v.preview, v.follow_line, 'accepted', v.locale, ''
      FROM contributed_route_versions v JOIN spots ON spots.id = v.id CROSS JOIN given
    RETURNING id, route_id
)
UPDATE contributed_routes c SET latest_version = edit.id, published_version = edit.id, updated_at = now()
  FROM edit WHERE c.id = edit.route_id;

SELECT jsonb_build_object('revision', v.id::text, 'photos',
           (SELECT jsonb_agg(jsonb_build_object('lon', ST_X(at), 'lat', ST_Y(at), 'method', 'manual') ORDER BY number)
              FROM (SELECT number, ST_LineInterpolatePoint(v.geom, share) AS at
                      FROM unnest(ARRAY[0.331, 0.039]) WITH ORDINALITY AS taken (share, number)) p)
           || (SELECT coalesce(jsonb_agg(jsonb_build_object('lon', p->'lon', 'lat', p->'lat', 'method', 'manual',
                                                   'place_kind', p->'kind') ORDER BY p->>'kind'), '[]')
                 FROM contributed_route_versions edit, jsonb_array_elements(v.snapshot->'places') p
                WHERE edit.route_id = v.route_id AND edit.submitted_by = (SELECT tester FROM given)
                  AND p->>'name' IN ('Testparkering', 'Testkilde')))
  FROM contributed_routes c JOIN contributed_route_versions v ON v.id = c.published_version WHERE c.id = :'route'::uuid;
COMMIT;`;

/** The test user's suggestion, unless the site has had it. `community_mail` is told by the handler, not by the table. */
const furnishSuggestion = (suggestion) => `
WITH given AS (
    SELECT $route$${suggestion}$route$::jsonb AS r, (SELECT id FROM users WHERE username = :'tester') AS tester
), route AS (
    INSERT INTO contributed_routes (id, owner_id) SELECT (r->>'id')::uuid, tester FROM given
    ON CONFLICT DO NOTHING RETURNING id
)
INSERT INTO contributed_route_versions (route_id, revision, submitted_by, snapshot, title, folded, activity, geom,
                                        preview, follow_line, locale, terms)
SELECT route.id, 1, tester, r->'snapshot' || jsonb_build_object('author', :'tester'), r->>'title', r->>'folded',
       r->>'activity', ST_GeomFromGeoJSON(r->'geom'), r->'preview', r->'follow_line', r->>'locale', r->>'terms'
  FROM route CROSS JOIN given;
UPDATE contributed_routes c SET latest_version = v.id
  FROM contributed_route_versions v WHERE v.route_id = c.id AND c.latest_version IS NULL;`;

/** A request to the administrator, unless the two are friends or one has blocked the other. */
const befriend = `
BEGIN;
SET LOCAL turlink.friend_mail = 'off';
INSERT INTO friendships (requester_id, addressee_id, created_at, updated_at)
SELECT t.id, a.id, now(), now() FROM users t CROSS JOIN users a
 WHERE t.username = :'tester' AND a.username = :'admin'
   AND NOT EXISTS (SELECT FROM blocks WHERE (blocker_id, blocked_id) IN ((t.id, a.id), (a.id, t.id)))
ON CONFLICT DO NOTHING;
COMMIT;`;

const admit = `INSERT INTO api_tokens (user_id, token_hash, name, created_at, updated_at)
SELECT id, :'hash', 'review-requests', now(), now() FROM users WHERE username = :'tester';`;

async function ask(url, options) {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) fail(`the site answered ${response.status} to ${new URL(url).pathname}`);
    return response.json();
}

/** The markers and the photos on the published route. The token lives only as long as this takes. */
async function sendPhotos({ to, origin, names }) {
    const row = fixture('route.json').toString();
    const route = JSON.parse(row).id;
    const wanted = JSON.parse(psql(to, furnish(row), { route, ...names }));

    const token = `tl_${randomBytes(43).reduce((text, byte) => text + alphabet[byte % 62], '')}`;
    const hash = createHash('sha256').update(token).digest('hex');
    psql(to, admit, { hash, tester: names.tester });
    process.on('exit', () => psql(to, `DELETE FROM api_tokens WHERE token_hash = :'hash';`, { hash }));
    const headers = {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
    };

    // In the order they are sent, also those that have been approved since.
    const album = `${origin}/api/route-photos/for/route/${route}`;
    const sent = (await ask(album, { headers })).photos.length;
    for (const [index, place] of wanted.photos.entries()) {
        if (index < sent) continue;
        const image = fixture(pictures[index % pictures.length]).toString('base64');
        const body = JSON.stringify({ ...place, image, revision: wanted.revision, public: true });
        await ask(album, { method: 'POST', headers, body });
    }
}

const [to, site] = process.argv.slice(2);
if (!site) fail('usage: review-requests.mjs DATABASE SITE');
// Never the main checkout's own database (bin/worktree.sh names the others).
if (!/^turlink_w[a-z0-9_]+$/.test(to)) fail(`${to} is not the database of a worktree’s site`);
const env = parseEnv(readFileSync(join(site, '.env'), 'utf8'));
if (!/^http:\/\/localhost:\d+$/.test(env.APP_URL)) fail('that is not a local site');
const names = { admin: env.TEST_ADMIN_USERNAME.toLowerCase(), tester: env.TEST_USER_USERNAME.toLowerCase() };

psql(to, befriend, names);
psql(to, furnishSuggestion(fixture('suggestion.json')), { tester: names.tester });
await sendPhotos({ to, origin: env.APP_URL, names });
console.log(`the test user’s requests wait for the administrator: ${env.APP_URL}/admin/turforslag`);
