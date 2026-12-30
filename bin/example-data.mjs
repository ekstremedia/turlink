#!/usr/bin/env node
/**
 * Gives a worktree's site something to try things on, the same for every developer. `make worktree`, `make site` and
 * `make site-reset` run it (bin/worktree.sh).
 *
 *   - Walks for the administrator, the test user and a second test user, `vennvennesen`, who is the administrator's
 *     friend, has the test user's password and shares a walk with them (bin/lib/example-walks.mjs).
 *   - A request of each kind for the administrator to answer: a friend request, a suggested route and four photos from
 *     the test user, and a suggested change and a report from the second one.
 *
 *   example-data.mjs DATABASE SITE
 *
 * DATABASE is the site's own, written with libpq's variables (PGHOST, PGPASSWORD …). SITE is the worktree, running, with
 * TEST_USER_… and TEST_ADMIN_… in its .env. The routes and photos are in tests/fixtures/review-requests.
 *
 * Nothing here sends mail: the rows are written without the app's notices, and the API is called with tokens made here,
 * as signing in would warn the owner. What is answered afterwards is mailed as usual. The markers with photos are written
 * as an approved edit, because only a published marker can have one. What is there already stays.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { sendWalks } from './lib/example-walks.mjs';

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const fixture = (name) => readFileSync(new URL(`../tests/fixtures/review-requests/${name}`, import.meta.url));
const pictures = ['1.jpg', '2.jpg'];

function fail(message) {
    console.error(`example-data: ${message}`);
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

/** The second test user, a friend of the administrator since a month ago. The social activity of it is old news. */
const introduce = `
BEGIN;
SET LOCAL turlink.friend_mail = 'off';
INSERT INTO users (name, username, email, email_verified_at, password, created_at, updated_at)
SELECT 'Venn Vennesen', :'friend', 'venn@test.no', now(), password, now(), now() FROM users WHERE username = :'tester'
ON CONFLICT DO NOTHING;
INSERT INTO friendships (requester_id, addressee_id, state, accepted_at, created_at, updated_at)
SELECT f.id, a.id, 'accepted', now() - interval '30 days', now() - interval '31 days', now() - interval '30 days'
  FROM users f CROSS JOIN users a WHERE f.username = :'friend' AND a.username = :'admin'
   AND NOT EXISTS (SELECT FROM blocks WHERE (blocker_id, blocked_id) IN ((f.id, a.id), (a.id, f.id)))
ON CONFLICT DO NOTHING;
COMMIT;`;

/** A change to the published route and a report about it, from the second test user, each unless there has been one. */
const comment = `
BEGIN;
CREATE TEMP TABLE given ON COMMIT DROP AS
SELECT v.*, (SELECT id FROM users WHERE username = :'friend') AS friend,
       ST_LineInterpolatePoint(v.geom, 0.5) AS middle, ST_LineInterpolatePoint(v.geom, 0.7) AS further
  FROM contributed_routes c JOIN contributed_route_versions v ON v.id = c.published_version
 WHERE c.id = :'route'::uuid AND c.latest_version = c.published_version;
INSERT INTO route_reports (id, owner_id, route_id, target, category, message, observed_on, lon, lat, locale)
SELECT gen_random_uuid(), friend, route_id, 'community:' || id, 'obstruction',
       'Et tre har falt over stien. Det går an å gå rundt på venstre side.', current_date - 1, ST_X(middle), ST_Y(middle), 'nb'
  FROM given WHERE NOT EXISTS (SELECT FROM route_reports r WHERE r.route_id = given.route_id AND r.owner_id = friend);
WITH edit AS (
    INSERT INTO contributed_route_versions (route_id, revision, base_revision, submitted_by, snapshot, title, folded,
               activity, geom, preview, follow_line, locale, terms)
    SELECT route_id, revision + 1, revision, friend,
           snapshot || jsonb_build_object('editor', :'friend', 'changes', 'La til en rasteplass med benk.',
               'places', coalesce(snapshot->'places', '[]') || jsonb_build_object('kind', 'bench', 'name', 'Testbenk',
                   'note', 'Fin plass for en pause.', 'lon', round(ST_X(further)::numeric, 6),
                   'lat', round(ST_Y(further)::numeric, 6))),
           title, folded, activity, geom, preview, follow_line, locale, ''
      FROM given WHERE NOT EXISTS (
          SELECT FROM contributed_route_versions v WHERE v.route_id = given.route_id AND v.submitted_by = friend)
    RETURNING id, route_id
)
UPDATE contributed_routes c SET latest_version = edit.id, updated_at = now() FROM edit WHERE c.id = edit.route_id;
COMMIT;`;

const admit = `INSERT INTO api_tokens (user_id, token_hash, name, created_at, updated_at)
SELECT id, :'hash', 'example-data', now(), now() FROM users WHERE username = :'username';`;

/** Calls the site's API as each person, with tokens that live only as long as this script. */
function visitor(to, origin, names) {
    const tokens = Object.fromEntries(
        Object.entries(names).map(([who, username]) => {
            const token = `tl_${randomBytes(43).reduce((text, byte) => text + alphabet[byte % 62], '')}`;
            const hash = createHash('sha256').update(token).digest('hex');
            psql(to, admit, { hash, username });
            process.on('exit', () => psql(to, `DELETE FROM api_tokens WHERE token_hash = :'hash';`, { hash }));
            return [who, token];
        }),
    );
    return async (who, method, path, body, accept = []) => {
        const response = await fetch(`${origin}/api${path}`, {
            method,
            headers: {
                accept: 'application/json',
                'content-type': 'application/json',
                authorization: `Bearer ${tokens[who]}`,
            },
            body: body && JSON.stringify(body),
            signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok && !accept.includes(response.status))
            fail(`the site answered ${response.status} to ${method} ${path}`);
        return { status: response.status, data: response.ok ? await response.json() : null };
    };
}

/** The markers and the photos on the published route, in the order they are sent, also those approved since. */
async function sendPhotos(request, wanted, route) {
    const album = `/route-photos/for/route/${route}`;
    const sent = (await request('tester', 'GET', album)).data.photos.length;
    for (const [index, place] of wanted.photos.entries()) {
        if (index < sent) continue;
        const image = fixture(pictures[index % pictures.length]).toString('base64');
        await request('tester', 'POST', album, { ...place, image, revision: wanted.revision, public: true });
    }
}

const [to, site] = process.argv.slice(2);
if (!site) fail('usage: example-data.mjs DATABASE SITE');
// Never the main checkout's own database (bin/worktree.sh names the others).
if (!/^turlink_w[a-z0-9_]+$/.test(to)) fail(`${to} is not the database of a worktree’s site`);
const env = parseEnv(readFileSync(join(site, '.env'), 'utf8'));
if (!/^http:\/\/localhost:\d+$/.test(env.APP_URL)) fail('that is not a local site');
const [admin, tester] = [env.TEST_ADMIN_USERNAME, env.TEST_USER_USERNAME].map((name) => name.toLowerCase());
const names = { admin, tester, friend: 'vennvennesen' };

psql(to, introduce, names);
psql(to, befriend, names);
psql(to, furnishSuggestion(fixture('suggestion.json')), { tester });
const published = fixture('route.json').toString();
const route = JSON.parse(published).id;
const wanted = JSON.parse(psql(to, furnish(published), { route, admin, tester }));

const request = visitor(to, env.APP_URL, names);
await sendPhotos(request, wanted, route);
await sendWalks(request, names);
// Last: a change that waits keeps the published version from being changed above.
psql(to, comment, { route, friend: names.friend });
console.log(`walks and requests from the test users are there: ${env.APP_URL}/admin/turforslag`);
