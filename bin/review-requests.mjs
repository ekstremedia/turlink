#!/usr/bin/env node
/**
 * Gives a worktree's site something to review: the test user has put a parking and a water marker on a route, and four
 * photos wait for an administrator, two on the route and one on each marker. `make worktree` and `make site` run it
 * (bin/worktree.sh) when TEST_REVIEW_ROUTE in the main checkout's .env names a route of its site.
 *
 *   review-requests.mjs FROM TO SITE ROUTE
 *
 * FROM and TO are local databases, read and written with libpq's own variables (PGHOST, PGPASSWORD …). SITE is the
 * worktree, running, with TEST_USER_… and TEST_ADMIN_… in its .env. ROUTE is a published route in FROM: its
 * id, or a link to it on the map.
 *
 * The markers are written as an approved edit, because only a published marker can have a photo. The photos go through
 * the site's API as anybody's do. What is there already stays, so a second run adds only what is missing.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const pictures = ['1.jpg', '2.jpg'].map((name) => new URL(`../tests/fixtures/review-photos/${name}`, import.meta.url));

function fail(message) {
    console.error(`review-requests: ${message}`);
    process.exit(1);
}

/** The id in a map link (`r=` and 22 characters, resources/js/map/view-link.ts), or the id itself. */
function routeId(text) {
    const id = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.exec(text)?.[0];
    if (id) return id.toLowerCase();
    const code = /(?:^|[#&]r=)([0-9A-Za-z]{22})(?:$|&)/.exec(text)?.[1];
    if (!code) fail('TEST_REVIEW_ROUTE is neither a route’s id nor a link to one');
    const hex = Array.from(code)
        .reduce((sum, character) => sum * 62n + BigInt(alphabet.indexOf(character)), 0n)
        .toString(16)
        .padStart(32, '0');
    return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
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

/** The published route, as everybody can read it. */
const published = `
SELECT to_jsonb(r) - 'geom' || jsonb_build_object('geom', r.geom::text)
  FROM (SELECT revision, snapshot, title, folded, activity, geom, preview, follow_line
          FROM public_contributed_routes WHERE route_id = :'route'::uuid) r;`;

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
SELECT id, (r->>'revision')::bigint, r->'snapshot', r->>'title', r->>'folded', r->>'activity',
       (r->>'geom')::geometry, r->'preview', r->'follow_line', 'accepted', 'nb', ''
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

async function ask(url, options) {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) fail(`the site answered ${response.status} to ${new URL(url).pathname}`);
    return response.json();
}

const [from, to, site, link] = process.argv.slice(2);
if (!link) fail('usage: review-requests.mjs FROM TO SITE ROUTE');
const route = routeId(link);
// Never the main checkout's own database (bin/worktree.sh names the others).
if (!/^turlink_w[a-z0-9_]+$/.test(to)) fail(`${to} is not the database of a worktree’s site`);
const env = parseEnv(readFileSync(join(site, '.env'), 'utf8'));
if (!/^http:\/\/localhost:\d+$/.test(env.APP_URL)) fail('that is not a local site');

const json = { accept: 'application/json', 'content-type': 'application/json' };
const session = await ask(`${env.APP_URL}/api/auth/login`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ email: env.TEST_USER_EMAIL, password: env.TEST_USER_PASSWORD, device: 'review-requests' }),
});
const headers = { ...json, authorization: `Bearer ${session.token}` };

const row = psql(from, published, { route });
if (!row) fail('the main checkout’s site does not show that route');
if (row.includes('$route$')) fail('that route cannot be copied');
const [admin, tester] = [env.TEST_ADMIN_USERNAME, env.TEST_USER_USERNAME].map((name) => name.toLowerCase());
const wanted = JSON.parse(psql(to, furnish(row), { route, admin, tester }));

// In the order they are sent, also those that have been approved since.
const album = `${env.APP_URL}/api/route-photos/for/route/${route}`;
const sent = (await ask(album, { headers })).photos.length;
for (const [index, place] of wanted.photos.entries()) {
    if (index < sent) continue;
    const image = readFileSync(pictures[index % pictures.length]).toString('base64');
    const body = JSON.stringify({ ...place, image, revision: wanted.revision, public: true });
    await ask(album, { method: 'POST', headers, body });
}
const added = Math.max(0, wanted.photos.length - sent);
if (added) console.log(`${added} photos from the test user wait for review: ${env.APP_URL}/admin/turforslag`);
