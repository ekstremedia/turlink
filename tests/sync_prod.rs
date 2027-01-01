//! `make sync-prod` from end to end: the real `bin/sync-prod.sh`, with two throwaway databases in the roles of
//! production and of the local Docker database. Every row is made up.
//!
//! The script runs in a copy of the checkout with a stand-in `ssh` and `docker` first on the PATH. `ssh` runs what
//! it is sent with a clean environment in a directory that plays the server, and `docker compose exec postgres
//! psql` becomes `psql` on the local database. So the shell, the remote script, both SQL halves and `psql` itself
//! are the ones a real run uses. That matters: `psql` has rules of its own (it substitutes no variable inside a
//! `$$` body) that a test which sends the SQL through a driver cannot see.
//!
//! What each table is, copied or kept, is `bin/sync-tables.txt`, which `tests/sync_tables.rs` holds to the migrations.
//!
//! The last tests are of `bin/copy-account.sh` and `bin/copy-routes.sh`, which take an account and the marked routes
//! on from the main checkout's site to a worktree's: here the two databases play those two.
//!
//! The refusals that need no database are in `tests/sync_prod.test.mjs`. Without `psql` or a database server (a Mac
//! outside Docker) these tests step aside and say so. In CI that is a failure.

use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::{env, fs};

/// Production as the script finds it. `walker` has two ended trips and one still recording, a plan, two favourites, and two
/// suggested routes: one published with a newer version waiting, one that was refused. `stranger` has a trip, a plan and
/// two routes: one published with a newer version waiting, one that is withdrawn. A third route outlived its account.
const PRODUCTION: &str = r#"
INSERT INTO users (id, name, email, password, username, created_at, updated_at) VALUES
    (777, 'Walker', 'walker@production.example', 'production-hash', 'walker', now(), now()),
    (778, 'Stranger', 'stranger@production.example', 'production-hash', 'stranger', now(), now());
INSERT INTO trips (id, uuid, user_id, name, name_typed, lang, started_at, ended_at, point_count, distance_m, moving_time_s,
                   next_seq, created_at, updated_at) VALUES
    (9001, '00000000-0000-4000-8000-000000000001', 777, E'Over\t\'Fjellet\', \\. \n«nord» 🏔', true, 'nn', '2026-01-01 10:00:00.123',
     '2026-01-01 11:00', 3, 120.1234567890123, 99.5, 6, '2026-01-01 11:00:01.123456', '2026-01-05 12:00'),
    (9002, '00000000-0000-4000-8000-000000000002', 777, NULL, false, 'nb', '2026-01-02 10:00', '2026-01-02 11:00', 1, 0, NULL,
     1, '2026-01-02 11:00', '2026-01-02 11:00'),
    (9003, '00000000-0000-4000-8000-000000000003', 777, 'Underway', false, 'nb', '2026-01-03 10:00', NULL, 1, 0, NULL,
     1, '2026-01-03 10:00', '2026-01-03 10:00'),
    (9004, '00000000-0000-4000-8000-000000000004', 778, 'Private walk', true, 'nb', '2026-01-03 10:00', '2026-01-03 11:00', 1, 0,
     NULL, 1, '2026-01-03 11:00', '2026-01-03 11:00');
INSERT INTO trip_points (trip_id, seq, recorded_at, lat, lon, ele, h_acc, steps, battery, charging, net_type, detected_activity,
                         new_segment, received_at) VALUES
    (9001, 0, '2026-01-01 10:00:00.123', 60.123456789012345, 10.1, 500.25, 3.5, 12, 88, true, '5g', 'walking', true, '2026-01-01 10:00:09+00'),
    (9001, 2, '2026-01-01 10:02', 60.2, 10.2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, false, '2026-01-01 10:02:09+00'),
    (9001, 5, '2026-01-01 10:05', 60.3, 10.3, NULL, NULL, NULL, NULL, false, NULL, NULL, false, '2026-01-01 10:05:09+00'),
    (9002, 0, '2026-01-02 10:00', 61, 11, 1, NULL, NULL, NULL, NULL, NULL, NULL, false, '2026-01-02 10:00:09+00'),
    (9003, 0, '2026-01-03 10:00', 62, 12, 1, NULL, NULL, NULL, NULL, NULL, NULL, false, '2026-01-03 10:00:09+00'),
    (9004, 0, '2026-01-03 10:00', 63.987, 13.987, 1, NULL, NULL, NULL, NULL, NULL, NULL, false, '2026-01-03 10:00:09+00');
INSERT INTO trip_lines VALUES (9001, ST_GeomFromText('MULTILINESTRING((10.1 60.1, 10.3 60.3))', 4326));
INSERT INTO trip_hours VALUES (9001,777,'2025-12-18',10,230,220,12,104,300), (9004,778,'2025-12-18',11,350,260,NULL,NULL,NULL);
INSERT INTO trip_cells VALUES (9001, 777, 0, 42, 17), (9001, 777, 1, 21, 8), (9004, 778, 0, 1, 1);
INSERT INTO trip_shares (id, trip_id, owner_id, kind, code, hide_ends_m, created_at, updated_at)
    VALUES (gen_random_uuid(), 9001, 777, 'link', 'production-share-code', 200, now(), now());
UPDATE trips SET has_places = true, edit_version = 2, edit_end = 5 WHERE id = 9001;
INSERT INTO trip_places (trip_id, uuid, kind, lat, lon, name, note, along_m, offset_m, edge_m, only_for_me, show_near_ends, created_at, updated_at)
    VALUES (9001, '00000000-0000-4000-8000-0000000000c1', 'viewpoint', 60.2, 10.2, 'Utsikten', E'To\nlinjer', 60, 1.5, 60, true, false, now(), now()),
           (9004, '00000000-0000-4000-8000-0000000000c2', 'viewpoint', 63.987, 13.987, 'Private place', NULL, 0, 0, 0, true, false, now(), now());
INSERT INTO trip_points_removed (trip_id, seq, step, old_end, point) VALUES (9001, 1, 1, 5, '{"lat": 60.15, "lon": 10.15}');
INSERT INTO trip_point_moves (trip_id, seq, step, old_end, lat, lon) VALUES (9001, 2, 2, 5, 60.21, 10.21);
INSERT INTO route_plans (id, owner_id, title, revision, route, distance_m) VALUES
    ('00000000-0000-4000-8000-0000000000d1', 777, 'Planned walk', 3, '{"source": "drawing", "title": "Planned walk"}', 1234.5),
    ('00000000-0000-4000-8000-0000000000d2', 778, 'Private plan', 1, '{"source": "drawing"}', 1);
INSERT INTO route_favourites (user_id, public_id, name, created_at, updated_at) VALUES
    (777, '00000000-0000-4000-8000-0000000000e1', 'Rondanestien', now(), now()),
    (777, '00000000-0000-4000-8000-0000000000f3', 'Stranger route', now(), now()),
    (778, '00000000-0000-4000-8000-0000000000e2', 'Private favourite', now(), now());
INSERT INTO contributed_routes (id, owner_id, withdrawn, created_at) VALUES
    ('00000000-0000-4000-8000-0000000000f1', 777, false, '2026-03-01'), ('00000000-0000-4000-8000-0000000000f2', 777, false, '2026-03-02'),
    ('00000000-0000-4000-8000-0000000000f3', 778, false, '2026-03-03'), ('00000000-0000-4000-8000-0000000000f4', 778, true, '2026-03-04'),
    ('00000000-0000-4000-8000-0000000000f5', NULL, false, '2026-03-05');
INSERT INTO contributed_route_versions (id, route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, status, locale, terms, reviewed_by, reviewed_at, reason)
    SELECT id, ('00000000-0000-4000-8000-0000000000' || route)::uuid, revision,
           jsonb_build_object('title', title, 'author', author, 'segments', '[[[9, 61, 100.5], [9.1, 61.1, null]]]'::jsonb, 'checks', '["private-check"]'::jsonb),
           title, lower(title), 'walking', ST_GeomFromText('LINESTRING(9 61, 9.123456789012345 61.1)', 4326), '[[9, 61]]', '[[9, 61, 100.5]]',
           status, 'nn', 'v1', CASE WHEN status <> 'pending' THEN 778 END, CASE WHEN status <> 'pending' THEN timestamp '2026-03-06' END, reason
      FROM (VALUES (501, 'f1', 1, 'Own route', 'walker', 'accepted', NULL), (502, 'f1', 2, 'Own route again', 'walker', 'pending', NULL),
                   (503, 'f2', 1, 'Own refused', 'walker', 'rejected', 'Too short'),
                   (504, 'f3', 1, 'Stranger route', 'stranger', 'accepted', 'Private reason'), (505, 'f3', 2, 'Private draft', 'stranger', 'pending', NULL),
                   (506, 'f4', 1, 'Private withdrawn', 'stranger', 'accepted', NULL), (507, 'f5', 1, 'Orphan route', NULL, 'accepted', NULL)
           ) v (id, route, revision, title, author, status, reason);
UPDATE contributed_routes r SET latest_version = (SELECT max(id) FROM contributed_route_versions v WHERE v.route_id = r.id),
       published_version = (SELECT max(id) FROM contributed_route_versions v WHERE v.route_id = r.id AND status = 'accepted');
INSERT INTO route_reports (id, owner_id, route_id, target, category, message, observed_on, locale) VALUES
    (gen_random_uuid(), 777, '00000000-0000-4000-8000-0000000000f3', 'community:504', 'info', 'Private report', '2026-03-07', 'nb');
"#;

/// The local side: the same username under another id with one of everything that production does not have, a route that
/// an earlier copy left without an owner, and another account.
const LOCAL: &str = "
INSERT INTO users (id, name, email, password, username, created_at, updated_at) VALUES
    (5, 'Local', 'walker@local.example', 'local-hash', 'walker', now(), now()),
    (6, 'Mark', 'mark@local.example', 'local-hash', 'mark', now(), now());
INSERT INTO trips (id, uuid, user_id, name, started_at, ended_at, created_at, updated_at) VALUES
    (nextval('trips_id_seq'), '00000000-0000-4000-8000-0000000000aa', 5, 'Only here', now(), now(), now(), now()),
    (nextval('trips_id_seq'), '00000000-0000-4000-8000-0000000000bb', 6, 'Marks', now(), now(), now(), now());
INSERT INTO route_plans (id, owner_id, title, route, distance_m) VALUES
    ('00000000-0000-4000-8000-0000000000da', 5, 'Only here', '{}', 1), ('00000000-0000-4000-8000-0000000000db', 6, 'Marks', '{}', 1);
INSERT INTO route_favourites (user_id, public_id, created_at, updated_at) VALUES
    (5, '00000000-0000-4000-8000-0000000000ea', now(), now()), (6, '00000000-0000-4000-8000-0000000000e1', now(), now());
INSERT INTO contributed_routes (id, owner_id) VALUES ('00000000-0000-4000-8000-0000000000fa', 5),
    ('00000000-0000-4000-8000-0000000000fb', 6), ('00000000-0000-4000-8000-0000000000fc', NULL);
INSERT INTO contributed_route_versions (route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, status, locale, terms)
    SELECT id, 1, '{}', 'Only here', 'only here', 'walking', ST_GeomFromText('LINESTRING(9 61, 9.1 61.1)', 4326), '[]', '[]', 'pending', 'nb', 'v1'
      FROM contributed_routes;
UPDATE contributed_routes r SET latest_version = v.id FROM contributed_route_versions v WHERE v.route_id = r.id;
";

/// What an account's trips hold, without the ids that differ between two databases and `received_at`.
const TRIPS: &str = "
SELECT to_jsonb(t) - 'id' - 'user_id',
       (SELECT jsonb_agg(to_jsonb(p) - 'trip_id' - 'received_at' ORDER BY seq) FROM trip_points p WHERE p.trip_id = t.id),
       (SELECT jsonb_agg(to_jsonb(h) - 'trip_id' - 'user_id' ORDER BY day,hour) FROM trip_hours h
         WHERE h.trip_id = t.id AND h.user_id = t.user_id),
       (SELECT ST_AsEWKT(line) FROM trip_lines l WHERE l.trip_id = t.id),
       (SELECT jsonb_agg(to_jsonb(c) - 'trip_id' - 'user_id' ORDER BY level, x, y) FROM trip_cells c
         WHERE c.trip_id = t.id AND c.user_id = t.user_id),
       (SELECT jsonb_agg(to_jsonb(p) - 'trip_id' ORDER BY uuid) FROM trip_places p WHERE p.trip_id = t.id),
       (SELECT jsonb_agg(to_jsonb(p) - 'trip_id' ORDER BY seq) FROM trip_points_removed p WHERE p.trip_id = t.id),
       (SELECT jsonb_agg(to_jsonb(p) - 'trip_id' ORDER BY seq, step) FROM trip_point_moves p WHERE p.trip_id = t.id)
  FROM trips t JOIN users u ON u.id = t.user_id
 WHERE u.username = 'walker' AND t.ended_at IS NOT NULL ORDER BY t.uuid";

/// The account's plans, favourites and suggested routes, each route with the revisions its two pointers name.
const ROUTES: &str = "
SELECT 'plan', to_jsonb(p) - 'owner_id' AS entry FROM route_plans p JOIN users u ON u.id = owner_id WHERE username = 'walker'
UNION ALL
SELECT 'favourite', to_jsonb(f) - 'user_id' FROM route_favourites f JOIN users u ON u.id = user_id WHERE username = 'walker'
UNION ALL
SELECT 'suggested', to_jsonb(r) - 'owner_id' - 'latest_version' - 'published_version' || jsonb_build_object(
           'latest', (SELECT revision FROM contributed_route_versions WHERE id = r.latest_version),
           'published', (SELECT revision FROM contributed_route_versions WHERE id = r.published_version),
           'versions', (SELECT jsonb_agg(to_jsonb(v) - 'id' - 'reviewed_by' ORDER BY revision) FROM contributed_route_versions v WHERE route_id = r.id))
  FROM contributed_routes r JOIN users u ON u.id = owner_id WHERE username = 'walker'
 ORDER BY 1, 2";

/// What anyone can see of the published routes, but for the three columns that need the owner's account.
const PUBLISHED: &str = "
SELECT route_id, to_jsonb(p) - 'id' - 'can_contact' - 'gravatar' FROM public_contributed_routes p ORDER BY route_id";

/// One line for every table: its rows with the transaction that wrote each, so that rewriting a row with the
/// same values shows too.
const EVERYTHING: &str = r"
SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(x.xmin::text || x::text, ''|'' ORDER BY x::text), '''')) FROM %I x',
              tablename, tablename) FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'spatial_ref_sys' ORDER BY 1 \gexec";

/// The tables a copy writes (`bin/sync-tables.txt`), and the tombstones of the trips it takes away.
const COPIED: [&str; 13] = [
    "trips",
    "trip_points",
    "trip_lines",
    "trip_cells",
    "trip_hours",
    "trip_places",
    "trip_points_removed",
    "trip_point_moves",
    "route_plans",
    "route_favourites",
    "contributed_routes",
    "contributed_route_versions",
    "deleted_trips",
];

struct Lab {
    dir: PathBuf,
    /// `postgres://user:password@host:port`, the server of both databases.
    server: String,
    name: String,
    template: Arc<Migrated>,
}

/// A migrated and empty database that the tests running now copy theirs from, since the migrations take most of a
/// test's time. The last test that holds it removes it.
struct Migrated {
    server: String,
    name: String,
}

impl Migrated {
    fn shared(server: &str) -> Arc<Self> {
        static HELD: Mutex<Weak<Migrated>> = Mutex::new(Weak::new());
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        // The others wait here while the first one migrates. One that failed leaves nothing to wait for.
        let mut held = HELD.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(migrated) = held.upgrade() {
            return migrated;
        }
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let migrated = Arc::new(Self {
            server: server.to_owned(),
            name: format!("turlink_sync_{}_migrated_{number}", std::process::id()),
        });
        psql(
            &format!("{server}/postgres"),
            &format!("CREATE DATABASE {}", migrated.name),
        );
        let output = Command::new(env!("CARGO_BIN_EXE_turlink-web"))
            .args(["migrate", "--force"])
            .current_dir(repo())
            .env("DATABASE_URL", format!("{server}/{}", migrated.name))
            .output()
            .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        *held = Arc::downgrade(&migrated);
        migrated
    }
}

impl Drop for Migrated {
    fn drop(&mut self) {
        psql(
            &format!("{}/postgres", self.server),
            &format!("DROP DATABASE IF EXISTS {} WITH (FORCE)", self.name),
        );
    }
}

struct Run {
    ok: bool,
    /// Standard output and standard error.
    text: String,
}

impl Lab {
    /// Two migrated databases and a checkout, or nothing where there is no `psql` or no database server.
    fn new() -> Option<Self> {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let url = env::var("DATABASE_URL").ok().or_else(|| {
            let file = fs::read_to_string(repo().join(".env.testing")).ok()?;
            let value = file.lines().find_map(|line| line.strip_prefix("DATABASE_URL="))?;
            Some(value.trim_matches(['"', '\'']).to_owned())
        });
        let psql = Command::new("psql").arg("--version").output().is_ok();
        let Some(url) = url.filter(|_| psql) else {
            assert!(env::var_os("CI").is_none(), "CI must have psql and a DATABASE_URL");
            eprintln!("skipped: sync-prod needs psql and a DATABASE_URL (run it in the turlink container)");
            return None;
        };
        let url = url.split('?').next().unwrap();
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let name = format!("turlink_sync_{}_{number}", std::process::id());
        let server = url.rsplit_once('/').unwrap().0.to_owned();
        let lab = Self {
            dir: env::temp_dir().join(&name),
            template: Migrated::shared(&server),
            server,
            name,
        };

        for role in ["production", "local"] {
            lab.admin(&format!(
                "CREATE DATABASE {}_{role} TEMPLATE {}",
                lab.name, lab.template.name
            ));
        }
        lab.sql("production", PRODUCTION);
        lab.sql("local", LOCAL);
        lab.make_checkout();
        Some(lab)
    }

    fn url(&self, role: &str) -> String {
        format!("{}/{}_{role}", self.server, self.name)
    }

    fn password(&self) -> &str {
        let login = self.server.rsplit_once('@').unwrap().0;
        login.rsplit_once(':').unwrap().1
    }

    fn make_checkout(&self) {
        for dir in ["bin/lib", "bin/sql", "stubs", "server", "tmp"] {
            fs::create_dir_all(self.dir.join(dir)).unwrap();
        }
        for file in [
            "bin/sync-prod.sh",
            "bin/copy-account.sh",
            "bin/copy-routes.sh",
            "bin/lib/account-copy.sh",
            "bin/sql/account-apply.sql",
            "bin/sync-tables.txt",
        ] {
            fs::copy(repo().join(file), self.dir.join(file)).unwrap();
        }
        // A fixture must not depend on whether this machine has the real Supervisor file.
        let guard = fs::read_to_string(repo().join("bin/lib/workspace.sh")).unwrap();
        let guard = guard.replace("/etc/supervisor/conf.d/turlink-web.conf", "supervisor.conf");
        fs::write(self.dir.join("bin/lib/workspace.sh"), guard).unwrap();
        fs::write(
            self.dir.join(".env"),
            format!(
                "APP_ENV=local\nAPP_URL=http://localhost:8140\nPROD_SYNC_SSH=deploy@production.example\n\
                 PROD_SYNC_PATH={}\nPROD_SYNC_USER=walker\n",
                self.dir.join("server").display()
            ),
        )
        .unwrap();
        // The password's first character is percent-encoded, as a special one has to be.
        let first = self.password().chars().next().unwrap();
        let encoded = format!(":%{:02x}{}@", first as u32, &self.password()[first.len_utf8()..]);
        let url = self
            .url("production")
            .replacen(&format!(":{}@", self.password()), &encoded, 1);
        fs::write(
            self.dir.join("server/.env"),
            format!("APP_KEY=production-app-key\nDATABASE_URL=\"{url}?sslmode=prefer\"\n"),
        )
        .unwrap();
        let stub = |name: &str, body: String| {
            let path = self.dir.join("stubs").join(name);
            fs::write(&path, format!("#!/bin/bash\n{body}")).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        let dir = self.dir.display();
        // What crosses the wire is kept, for the tests that read it.
        stub(
            "ssh",
            format!("set -o pipefail\ncd /\nenv -i PATH=\"$PATH\" bash -s | tee '{dir}/wire'\n"),
        );
        let (local, password) = split_password(&self.url("local"));
        let password = password.replace('\'', r"'\''");
        stub(
            "docker",
            format!(
                "case \"$*\" in\n'compose ps '*) echo postgres ;;\n\
                 'compose exec -T postgres psql -U turlink -d turlink '*) shift 9; export PGPASSWORD='{password}'; \
                 exec psql -d '{local}' \"$@\" ;;\n\
                 'compose exec -T postgres pg_dump -U turlink -d turlink '*) shift 9; export PGPASSWORD='{password}'; \
                 exec pg_dump -d '{local}' \"$@\" ;;\n\
                 *) echo \"unexpected: docker $*\" >&2; exit 64 ;;\nesac\n",
            ),
        );
    }

    fn admin(&self, statement: &str) {
        psql(&format!("{}/postgres", self.server), statement);
    }

    fn sql(&self, role: &str, statements: &str) -> String {
        psql(&self.url(role), statements)
    }

    fn sync(&self, args: &[&str]) -> Run {
        self.run(&[&["--yes"], args].concat(), "")
    }

    /// The command as a person runs it, with what they type.
    fn run(&self, args: &[&str], typed: &str) -> Run {
        let typed_file = self.dir.join("typed");
        fs::write(&typed_file, typed).unwrap();
        let output = Command::new("bash")
            .arg(self.dir.join("bin/sync-prod.sh"))
            .args(args)
            .stdin(fs::File::open(typed_file).unwrap())
            .env_clear()
            .env(
                "PATH",
                format!("{}:{}", self.dir.join("stubs").display(), env::var("PATH").unwrap()),
            )
            .env("TMPDIR", self.dir.join("tmp"))
            .output()
            .unwrap();
        let run = Run {
            ok: output.status.success(),
            text: String::from_utf8_lossy(&output.stdout).into_owned() + &String::from_utf8_lossy(&output.stderr),
        };
        // Whatever happened: no copy of the tracks is left on disk, and nothing private was printed.
        let left: Vec<_> = fs::read_dir(self.dir.join("tmp")).unwrap().collect();
        assert!(left.is_empty(), "left behind: {left:?}");
        for private in [
            "Fjellet",
            "Underway",
            "Private walk",
            "Own route",
            "Planned walk",
            "60.1234",
            "production-hash",
            "production-app-key",
        ] {
            assert!(!run.text.contains(private), "account copy printed private data");
        }
        run
    }
}

/// What `make site` copies from one local database to another: `stranger`, whom the target does not have.
impl Lab {
    /// Gives `stranger` a row of everything that goes along, and of what must not.
    fn furnish(&self) {
        self.sql(
            "production",
            r#"
UPDATE users SET share_gpx = true, share_hide_ends_m = 350, map_layer = 'satellite', is_admin = true, remember_token = 'signed-in',
       shared_seen_at = now(), shared_seen_snapshot = pg_current_snapshot() WHERE id = 778;
INSERT INTO passkeys (user_id, user_handle, credential_id, credential, name, opens_admin, created_at, updated_at)
    VALUES (778, gen_random_uuid(), '\x0102', '{"made": "up"}', 'Secret key', true, now(), now()),
           (777, gen_random_uuid(), '\x0304', '{}', 'Of another', false, now(), now());
INSERT INTO route_favourites (user_id, public_id, name, created_at, updated_at)
    VALUES (778, gen_random_uuid(), 'Secret route', now(), now()), (777, gen_random_uuid(), 'Of another', now(), now());
INSERT INTO trips (id, uuid, user_id, name, started_at, created_at, updated_at)
    VALUES (9005, '00000000-0000-4000-8000-000000000005', 778, 'Underway', now(), now(), now());
INSERT INTO trip_lines VALUES (9004, ST_GeomFromText('MULTILINESTRING((13.1 63.1, 13.3 63.3))', 4326));
INSERT INTO trip_shares (id, trip_id, owner_id, kind, code, hide_ends_m, created_at, updated_at)
    VALUES (gen_random_uuid(), 9004, 778, 'link', 'secret-share-code', 200, now(), now());
INSERT INTO friendships (requester_id, addressee_id, state, created_at, updated_at) VALUES (778, 777, 'accepted', now(), now());
"#,
        );
    }

    fn copy(&self, account: &str) -> Run {
        let run = self.take_on("copy-account.sh", &[account]);
        for private in [
            account,
            "Private walk",
            "63.987",
            "production-hash",
            "production.example",
            "Secret",
        ] {
            assert!(!run.text.contains(private), "account copy printed private data");
        }
        run
    }

    /// One of the two scripts, from `production` to `local`.
    fn take_on(&self, script: &str, args: &[&str]) -> Run {
        let (from, password) = split_password(&self.url("production"));
        let (to, _) = split_password(&self.url("local"));
        let output = Command::new("bash")
            .arg(self.dir.join("bin").join(script))
            .args([&from, &to])
            .args(args)
            .env_clear()
            .env("PATH", env::var("PATH").unwrap())
            .env("PGPASSWORD", password)
            .output()
            .unwrap();
        Run {
            ok: output.status.success(),
            text: String::from_utf8_lossy(&output.stdout).into_owned() + &String::from_utf8_lossy(&output.stderr),
        }
    }
}

/// What `stranger` has besides trips, without the ids that differ between two databases.
const ACCOUNT: &str = "
SELECT to_jsonb(u) - 'id' - 'remember_token' - 'shared_seen_at' - 'shared_seen_snapshot',
       (SELECT jsonb_agg(to_jsonb(p) - 'id' - 'user_id') FROM passkeys p WHERE p.user_id = u.id),
       (SELECT jsonb_agg(to_jsonb(f) - 'user_id' ORDER BY name) FROM route_favourites f WHERE f.user_id = u.id)
  FROM users u WHERE username = 'stranger'";

impl Drop for Lab {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
        for role in ["local", "production"] {
            self.admin(&format!("DROP DATABASE IF EXISTS {}_{role} WITH (FORCE)", self.name));
        }
    }
}

fn repo() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

/// `url` without its password, and the password itself: `psql` gets it from the environment, because an argument is
/// visible to every process on the machine. A URL has its special characters percent-encoded; `PGPASSWORD` does not.
fn split_password(url: &str) -> (String, String) {
    let (login, place) = url.rsplit_once('@').unwrap();
    let (user, password) = login.rsplit_once(':').unwrap();
    let mut decoded = Vec::new();
    let mut rest = password.as_bytes();
    while let Some((&first, tail)) = rest.split_first() {
        let hex = tail.get(..2).and_then(|hex| std::str::from_utf8(hex).ok());
        match hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
            Some(byte) if first == b'%' => {
                decoded.push(byte);
                rest = &tail[2..];
            }
            _ => {
                decoded.push(first);
                rest = tail;
            }
        }
    }
    (format!("{user}@{place}"), String::from_utf8(decoded).unwrap())
}

fn psql(url: &str, statements: &str) -> String {
    let (url, password) = split_password(url);
    let mut child = Command::new("psql")
        .args(["-XqAt", "-v", "ON_ERROR_STOP=1", "-d", &url])
        .env("PGPASSWORD", password)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(statements.as_bytes()).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap()
}

/// The rows of [`EVERYTHING`] for every table but `tables`.
fn without(everything: &str, tables: &[&str]) -> Vec<String> {
    let kept = |line: &&str| !tables.contains(&line.split('|').next().unwrap());
    everything.lines().filter(kept).map(str::to_owned).collect()
}

#[test]
fn the_account_arrives_whole_and_a_second_run_changes_no_trip() {
    let Some(lab) = Lab::new() else { return };
    let production = lab.sql("production", EVERYTHING);
    let before = lab.sql("local", EVERYTHING);
    let marks = "SELECT t.xmin, t, p.xmin, p, f.xmin, f, r.xmin, r, v.xmin, v.id FROM users u JOIN trips t ON t.user_id = u.id
                   JOIN route_plans p ON p.owner_id = u.id JOIN route_favourites f ON f.user_id = u.id
                   JOIN contributed_routes r ON r.owner_id = u.id JOIN contributed_route_versions v ON v.route_id = r.id WHERE username = 'mark'";
    let kept = lab.sql("local", marks);
    assert_eq!(kept.lines().count(), 1, "Mark has one of each");

    let first = lab.sync(&[]);
    assert!(first.ok, "{}", first.text);
    for said in [
        "2 new, 0 changed, 0 the same",
        "1 saved plan, 2 favourites, 2 suggested routes, 2 published routes of others",
        "1 trip, 1 saved plan, 1 favourite, 2 suggested routes",
        "1 still recording on production",
    ] {
        assert!(first.text.contains(said), "{said} is missing from:\n{}", first.text);
    }

    for (what, rows) in [(TRIPS, 2), (ROUTES, 5), (PUBLISHED, 3)] {
        let here = lab.sql("local", what);
        assert_eq!(here, lab.sql("production", what), "every column is production's");
        assert_eq!(here.lines().count(), rows, "the comparison above compared something");
    }
    assert_eq!(lab.sql("local", marks), kept, "nothing of Mark's was written");
    assert_eq!(
        lab.sql(
            "local",
            "SELECT count(*) FROM trip_points WHERE received_at < now() - interval '1 hour'"
        ),
        "0\n",
        "received_at is when this server got the point"
    );
    assert_eq!(
        lab.sql("local", "SELECT user_id, uuid FROM deleted_trips"),
        "5|00000000-0000-4000-8000-0000000000aa\n",
        "a device that has the trip that went away is told"
    );
    assert_eq!(
        lab.sql(
            "local",
            "SELECT count(*), count(owner_id), count(reviewed_by), count(reason) FROM contributed_routes r JOIN contributed_route_versions v
              ON v.route_id = r.id WHERE r.id::text ~ '(f3|f4|f5)$'"
        ),
        "2|0|0|0\n",
        "of others there is the published version alone, without an account or a reviewer"
    );
    let synced = lab.sql("local", EVERYTHING);
    assert_eq!(
        without(&synced, &COPIED),
        without(&before, &COPIED),
        "no other table is written, and none is added"
    );
    assert_eq!(lab.sql("production", EVERYTHING), production, "production is only read");

    let content = |what: &str| lab.sql("local", what);
    let (routes, published) = (content(ROUTES), content(PUBLISHED));
    let second = lab.sync(&[]);
    assert!(second.ok, "{}", second.text);
    assert!(
        second.text.contains("0 new, 0 changed, 2 the same") && second.text.contains("Went away   nothing"),
        "{}",
        second.text
    );
    let rewritten = [
        "route_plans",
        "route_favourites",
        "contributed_routes",
        "contributed_route_versions",
    ];
    assert_eq!(
        without(&lab.sql("local", EVERYTHING), &rewritten),
        without(&synced, &rewritten),
        "not one row of a trip is written again"
    );
    assert_eq!((content(ROUTES), content(PUBLISHED)), (routes, published));
}

#[test]
fn only_the_accounts_own_and_what_is_public_cross_the_wire() {
    let Some(lab) = Lab::new() else { return };
    assert!(lab.sync(&[]).ok);

    let wire = fs::read_to_string(lab.dir.join("wire")).unwrap();
    for sent in [
        "Fjellet",
        "Utsikten",
        "Planned walk",
        "Own refused",
        "Stranger route",
        "Orphan route",
    ] {
        assert!(wire.contains(sent), "{sent} is on the wire");
    }
    for private in [
        "production-hash",
        "production.example",
        "production-share-code",
        "production-app-key",
        // Of `stranger`: a trip, its position and place, a plan, a favourite, what is not published, and an answer.
        "Private",
        "63.987",
        "Underway",
        lab.password(),
    ] {
        assert!(!wire.contains(private), "the transfer included private data");
    }
    let public = wire.split("COPY sync_public_contributed_routes").nth(1).unwrap();
    assert!(
        !public.contains("private-check") && wire.contains("private-check"),
        "what a reviewer is warned of is the owner's to read"
    );
}

/// A route belongs to its uploader. Another walker's proposal and moderation reason stay with the editor.
#[test]
fn route_edits_keep_private_drafts_and_banned_bylines_off_the_wire() {
    let Some(lab) = Lab::new() else { return };
    lab.sql(
        "production",
        r#"
INSERT INTO users (id, name, email, password, username, banned_at, created_at, updated_at)
    VALUES (779, 'Former editor', 'former@example.test', 'unused', 'former_editor', now(), now(), now());
-- A banned editor's approved change to the account's own route and to somebody else's public route.
UPDATE contributed_route_versions SET base_revision = 1, submitted_by = 779, status = 'accepted',
    snapshot = snapshot || '{"editor":"former_editor"}' WHERE id IN (502, 505);
UPDATE contributed_route_versions SET title = 'Public update', snapshot = snapshot || '{"title":"Public update"}' WHERE id = 505;
UPDATE contributed_route_versions SET status = 'accepted', reason = NULL WHERE id = 503;
UPDATE contributed_routes SET published_version = latest_version WHERE latest_version IN (502, 503, 505);
INSERT INTO contributed_route_versions
    (id, route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, status, locale, terms,
     base_revision, submitted_by, reason)
SELECT e.id, p.route_id, e.revision, jsonb_build_object('title', e.title), e.title, lower(e.title), p.activity,
       p.geom, p.preview, p.follow_line, e.status, p.locale, p.terms, p.revision, e.editor, e.reason
  FROM (VALUES (508, 502, 3, 778, 'rejected', 'Foreign refusal', 'Hidden reason'),
               (509, 502, 4, 778, 'pending', 'Foreign draft', NULL),
               (510, 503, 2, 777, 'pending', 'My proposal', NULL)) e(id, parent, revision, editor, status, title, reason)
  JOIN contributed_route_versions p ON p.id = e.parent;
UPDATE contributed_routes SET latest_version = CASE latest_version WHEN 502 THEN 509 ELSE 510 END
 WHERE latest_version IN (502, 503);
"#,
    );
    let check_copy = || {
        let run = lab.sync(&[]);
        assert!(run.ok, "{}", run.text);
        let wire = fs::read_to_string(lab.dir.join("wire")).unwrap();
        for private in ["Foreign refusal", "Hidden reason", "Foreign draft", "former_editor"] {
            assert!(!wire.contains(private), "{private} left the source");
        }
        assert!(wire.contains("My proposal"));
        assert_eq!(
            lab.sql(
                "local",
                "SELECT v.title, v.snapshot ? 'editor' FROM contributed_routes r
                   JOIN contributed_route_versions v ON v.id = r.latest_version
                  WHERE r.id::text ~ '(f1|f2|f3)$' ORDER BY r.id"
            ),
            "Own route again|f\nMy proposal|f\nPublic update|f\n"
        );
    };
    check_copy();
    assert_eq!(
        lab.sql(
            "local",
            "SELECT v.submitted_by, v.title FROM owner_route_submissions r
               JOIN contributed_route_versions v ON v.id = r.visible_version WHERE v.status = 'pending' AND r.owner_id = 5"
        ),
        "5|My proposal\n",
        "a pending change by the owner is still theirs to review here"
    );
    // The destination's column list must never decide whether to protect the source's drafts.
    lab.sql(
        "local",
        "ALTER TABLE contributed_route_versions DROP COLUMN base_revision CASCADE, DROP COLUMN submitted_by CASCADE",
    );
    check_copy();
}

#[test]
fn a_source_before_collaborative_edits_still_copies_its_owners_drafts() {
    let Some(lab) = Lab::new() else { return };
    lab.sql(
        "production",
        "ALTER TABLE contributed_route_versions DROP COLUMN base_revision CASCADE, DROP COLUMN submitted_by CASCADE",
    );
    let run = lab.sync(&[]);
    assert!(run.ok, "{}", run.text);
    assert_eq!(
        lab.sql(
            "local",
            "SELECT title FROM contributed_route_versions WHERE title = 'Own route again'"
        ),
        "Own route again\n"
    );
    assert_eq!(lab.sql("local", PUBLISHED), lab.sql("production", PUBLISHED));
}

#[test]
fn a_trip_is_new_changed_the_same_or_gone() {
    let Some(lab) = Lab::new() else { return };
    // Production has eight more ended trips, each of one point.
    lab.sql(
        "production",
        "INSERT INTO trips (id, uuid, user_id, name, started_at, ended_at, point_count, next_seq, created_at, updated_at)
         SELECT 9100 + n, ('00000000-0000-4000-8000-0000000001' || lpad(n::text, 2, '0'))::uuid, 777, 'From production',
                '2026-02-01', '2026-02-02', 1, 1, now(), now() FROM generate_series(1, 8) n;
         INSERT INTO trip_points (trip_id, seq, recorded_at, lat, lon) SELECT 9100 + n, 0, '2026-02-01', 60, 10 FROM generate_series(1, 8) n;",
    );
    assert!(lab.sync(&[]).text.contains("10 new, 0 changed, 0 the same"));
    let trip = |n: u32| format!("(SELECT id FROM trips WHERE uuid = '00000000-0000-4000-8000-00000000010{n}')");
    let share = |n: u32| {
        format!(
            "INSERT INTO trip_shares (id, trip_id, owner_id, kind, code, hide_ends_m, created_at, updated_at)
             VALUES (gen_random_uuid(), {}, 5, 'link', 'local-{n}', 200, now(), now());",
            trip(n)
        )
    };
    lab.sql(
        "local",
        &[
            format!("UPDATE trips SET name = 'Renamed here' WHERE id = {};", trip(1)),
            format!("UPDATE trip_points SET lat = 61 WHERE trip_id = {};", trip(2)),
            format!("INSERT INTO trip_lines VALUES ({}, ST_GeomFromText('MULTILINESTRING((1 1, 2 2))', 4326));", trip(3)),
            format!("INSERT INTO trip_point_moves (trip_id, seq, step, lat, lon) VALUES ({}, 0, 1, 60, 10);", trip(4)),
            share(4),
            share(5),
            format!("INSERT INTO live_sources (trip_id, credential_hash) VALUES ({}, 'synthetic');", trip(6)),
            format!("DELETE FROM trips WHERE id = {};", trip(7)),
            "INSERT INTO deleted_trips (user_id, uuid, deleted_at) VALUES (5, '00000000-0000-4000-8000-000000000107', now());".into(),
        ]
        .concat(),
    );
    lab.sql("production", "DELETE FROM trips WHERE id = 9108");
    let same = format!(
        "SELECT id FROM trips WHERE id IN ({}, {}) ORDER BY id",
        trip(5),
        trip(6)
    );
    let numbers = lab.sql("local", &same);

    let run = lab.sync(&[]);
    assert!(run.ok, "{}", run.text);
    // 1 to 4 were changed here in the row, a point, the line and an edit. 7 had been deleted here.
    assert!(run.text.contains("1 new, 4 changed, 4 the same"), "{}", run.text);
    assert!(run.text.contains("1 trip, 1 local share"), "{}", run.text);
    assert_eq!(lab.sql("local", TRIPS), lab.sql("production", TRIPS));
    assert_eq!(
        lab.sql("local", &same),
        numbers,
        "a trip that is the same keeps its number"
    );
    assert_eq!(
        lab.sql(
            "local",
            "SELECT (SELECT string_agg(code, ' ') FROM trip_shares), (SELECT count(*) FROM live_sources)"
        ),
        "local-5|1\n",
        "and its share, and who follows it"
    );
    assert_eq!(
        lab.sql("local", "SELECT right(uuid::text, 3) FROM deleted_trips ORDER BY 1"),
        "0aa\n108\n",
        "the one that came back is no longer told as deleted"
    );
    assert_eq!(
        lab.sql("local", "SELECT count(*) FROM update_outbox"),
        "0\n",
        "no open page is told"
    );
}

/// Each database gave the marked routes ids of its own.
#[test]
fn a_favourite_follows_its_route_to_the_id_it_has_here() {
    let Some(lab) = Lab::new() else { return };
    let identity = |id: &str, key: &str, name: &str, content: &str| {
        format!(
            "INSERT INTO route_identities (public_id, source, family, key_hash, maintainer_key, number_key, content_hash, name_key)
             VALUES ('00000000-0000-4000-8000-0000000000{id}', 'made.up', 1, '\\x{key}', 'm', '1', '\\x{content}', {name});"
        )
    };
    let favourite = |id: &str| {
        format!(
            "INSERT INTO route_favourites (user_id, public_id, created_at, updated_at) VALUES (777, '00000000-0000-4000-8000-0000000000{id}', now(), now());"
        )
    };
    lab.sql("production", "DELETE FROM route_favourites");
    for (role, statements) in [
        (
            "production",
            [
                identity("11", "01", "NULL", "aa"),
                identity("12", "02", "'north'", "bb"),
                identity("13", "03", "NULL", "cc"),
                identity("14", "04", "NULL", "dd"),
                favourite("11"),
                favourite("12"),
                favourite("13"),
                favourite("14"),
            ]
            .concat(),
        ),
        (
            "local",
            [
                // The same key twice: the content tells which. Another content: still the only one with that key and name.
                identity("21", "01", "NULL", "ab"),
                identity("22", "01", "NULL", "aa"),
                identity("23", "02", "'north'", "b0"),
                identity("24", "02", "'south'", "bb"),
                // Two with the key and neither with the content, and one that is not here at all.
                identity("25", "03", "NULL", "c0"),
                identity("26", "03", "NULL", "c1"),
            ]
            .concat(),
        ),
    ] {
        lab.sql(role, &statements);
    }

    let run = lab.sync(&[]);
    assert!(run.ok, "{}", run.text);
    assert_eq!(
        lab.sql(
            "local",
            "SELECT right(public_id::text, 2) FROM route_favourites WHERE user_id = 5 ORDER BY 1"
        ),
        "13\n14\n22\n23\n"
    );
}

/// The question is asked about what a trial found, and the backup puts everything back.
#[test]
fn it_asks_after_a_trial_and_the_backup_undoes_it() {
    let Some(lab) = Lab::new() else { return };
    let backup = lab.dir.join("storage/app/sync-prod-backup.sql.gz");
    lab.sql(
        "local",
        "INSERT INTO friendships (requester_id, addressee_id, state, created_at, updated_at) VALUES (5, 6, 'accepted', now(), now());
         INSERT INTO trip_shares (id, trip_id, owner_id, kind, friendship_id, hide_ends_m, created_at, updated_at)
             SELECT gen_random_uuid(), t.id, 5, 'friend', f.id, 200, now(), now() FROM trips t, friendships f WHERE t.user_id = 5;
         INSERT INTO route_generations (source, sha256, parser_version, attribution, licence_url, source_url) VALUES ('made.up', 'd', 3, 'Nobody', 'l', 's');",
    );
    let before = lab.sql("local", EVERYTHING);

    let declined = lab.run(&[], "n\n");
    assert!(!declined.ok);
    for said in [
        "2 new, 0 changed",
        "Goes away   1 trip, 1 local share, 1 saved plan",
        "cancelled. Nothing was changed.",
    ] {
        assert!(
            declined.text.contains(said),
            "{said} is missing from:\n{}",
            declined.text
        );
    }
    // A trial takes numbers from a sequence, and nothing else.
    assert_eq!(lab.sql("local", EVERYTHING), before);
    assert!(!backup.exists());

    let content = EVERYTHING.replace("x.xmin::text || ", "");
    let was = lab.sql("local", &content);
    let agreed = lab.run(&[], "y\n");
    assert!(agreed.ok, "{}", agreed.text);
    assert_ne!(lab.sql("local", &content), was);
    assert_eq!(fs::metadata(&backup).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(fs::read_dir(backup.parent().unwrap()).unwrap().count(), 1);

    lab.sql("local", "INSERT INTO route_plans (id, owner_id, title, route, distance_m) VALUES (gen_random_uuid(), 5, 'Later', '{}', 1)");
    let changed = lab.sql("local", EVERYTHING);
    assert!(!lab.run(&["--restore"], "\n").ok);
    assert_eq!(lab.sql("local", EVERYTHING), changed, "it asks too");
    let restored = lab.run(&["--restore"], "y\n");
    assert!(restored.ok, "{}", restored.text);
    // The news for open pages that the fixture itself made is not in a backup, and is not put back or taken away.
    assert_eq!(lab.sql("local", &content), was, "every row of every table is back");
    assert_eq!(
        lab.sql("local", "INSERT INTO trips (uuid, user_id, started_at, created_at, updated_at) VALUES (gen_random_uuid(), 5, now(), now(), now()) RETURNING id > 2"),
        "t\n",
        "and a new row takes a free number"
    );

    // A table that a later branch made refers to an account: it is not emptied along.
    lab.sql(
        "local",
        "CREATE TABLE later (user_id bigint REFERENCES users); INSERT INTO later VALUES (5)",
    );
    let later = lab.sql("local", EVERYTHING);
    let refused = lab.sync(&["--restore"]);
    assert!(
        !refused.ok && refused.text.contains("The local database is unchanged."),
        "{}",
        refused.text
    );
    assert_eq!(lab.sql("local", EVERYTHING), later);
}

/// The local schema is often ahead of production, and now and then behind it.
#[test]
fn the_two_schemas_may_differ_until_a_needed_column_is_missing() {
    let Some(lab) = Lab::new() else { return };
    lab.sql(
        "production",
        "ALTER TABLE trip_points DROP COLUMN received_at; ALTER TABLE trips DROP COLUMN moving_time_s;
         ALTER TABLE trips ADD COLUMN only_in_production text DEFAULT 'x';
         DROP TABLE trip_point_moves, route_photos, route_photo_files, route_plans,
                    contributed_routes, contributed_route_versions CASCADE;",
    );
    let theirs =
        "SELECT p.xmin, p, r.xmin, r FROM route_plans p JOIN contributed_routes r USING (owner_id) WHERE owner_id = 5";
    let kept = lab.sql("local", theirs);
    let first = lab.sync(&[]);
    assert!(first.text.contains("2 new"), "{}", first.text);
    assert_eq!(
        lab.sql("local", theirs),
        kept,
        "a table that production does not have yet stays as it is here"
    );
    lab.sql(
        "local",
        "UPDATE trips SET moving_time_s = 7 WHERE uuid = '00000000-0000-4000-8000-000000000001'",
    );
    let again = lab.sync(&[]);
    assert!(
        again.text.contains("0 new, 0 changed, 2 the same"),
        "production has no say in a column it lacks:\n{}",
        again.text
    );

    lab.sql("local", "ALTER TABLE trips ADD COLUMN needed integer; UPDATE trips SET needed = 1; ALTER TABLE trips ALTER needed SET NOT NULL");
    let before = lab.sql("local", EVERYTHING);
    let refused = lab.sync(&[]);
    assert!(!refused.ok);
    assert!(
        refused.text.contains("production has no trips.needed"),
        "{}",
        refused.text
    );
    assert_eq!(lab.sql("local", EVERYTHING), before);
}

/// Both failures come after rows have been written inside the transaction, or while they load. psql's usual
/// messages would quote the row; `Lab::sync` checks that none does.
#[test]
fn a_failure_keeps_the_local_database_as_it_was() {
    let Some(lab) = Lab::new() else { return };
    lab.sql(
        "local",
        "ALTER TABLE trip_cells ADD CONSTRAINT cells_fail CHECK (x <> 42)",
    );
    let before = lab.sql("local", EVERYTHING);
    let applying = lab.sync(&[]);
    assert!(!applying.ok);
    assert!(
        applying.text.contains("The local database is unchanged."),
        "{}",
        applying.text
    );
    assert!(
        applying.text.contains("cells_fail"),
        "the reason is shown:\n{}",
        applying.text
    );
    assert_eq!(lab.sql("local", EVERYTHING), before);

    lab.sql(
        "production",
        "ALTER TABLE trips ALTER lang TYPE text; UPDATE trips SET lang = 'Fjellet is no language' WHERE id = 9001",
    );
    let loading = lab.sync(&["--verbose"]);
    assert!(!loading.ok);
    assert!(
        loading.text.contains("The local database is unchanged."),
        "{}",
        loading.text
    );
    assert_eq!(lab.sql("local", EVERYTHING), before);
}

#[test]
fn a_worktrees_site_gets_the_account_with_its_trips_and_nobody_elses() {
    let Some(lab) = Lab::new() else { return };
    lab.furnish();
    let source = lab.sql("production", EVERYTHING);
    let before = lab.sql("local", EVERYTHING);
    let others = "SELECT u.xmin, u, t.xmin, t FROM users u LEFT JOIN trips t ON t.user_id = u.id WHERE username <> 'stranger' ORDER BY u.id";
    let kept = lab.sql("local", others);

    let run = lab.copy("stranger");
    assert!(run.ok, "{}", run.text);
    assert!(run.text.contains("copied the account"), "{}", run.text);

    let account = lab.sql("local", ACCOUNT);
    assert_eq!(account, lab.sql("production", ACCOUNT));
    assert!(account.contains("Secret key") && account.contains("Secret route") && !account.contains("Of another"));
    let trips = TRIPS.replace("walker", "stranger");
    assert_eq!(lab.sql("local", &trips), lab.sql("production", &trips));
    assert_eq!(
        lab.sql("local", &trips).lines().count(),
        1,
        "the comparison compared the ended trip, with its place"
    );
    assert_eq!(
        lab.sql(
            "local",
            "SELECT count(*), count(ended_at), count(remember_token), count(shared_seen_at), count(shared_seen_snapshot)
               FROM users u JOIN trips t ON t.user_id = u.id WHERE username = 'stranger'"
        ),
        "1|1|0|0|0\n",
        "no trip under way, no sign-in, and no snapshot of another database"
    );
    for (what, rows) in [(ROUTES, 5), (PUBLISHED, 3)] {
        let what = what.replace("walker", "stranger");
        let here = lab.sql("local", &what);
        assert_eq!(here, lab.sql("production", &what));
        assert_eq!(here.lines().count(), rows, "the comparison compared something");
    }
    assert_eq!(lab.sql("local", others), kept, "the other accounts are not written");
    let copied = [&COPIED[..], &["users", "passkeys"]].concat();
    let after = lab.sql("local", EVERYTHING);
    assert_eq!(
        without(&after, &copied),
        without(&before, &copied),
        "no share, friend or event"
    );
    assert_eq!(lab.sql("production", EVERYTHING), source, "the source is only read");

    // What was tried on the site stays, so the account is copied once.
    lab.sql(
        "local",
        "DELETE FROM trips WHERE uuid = '00000000-0000-4000-8000-000000000004'",
    );
    let tried = lab.sql("local", EVERYTHING);
    let again = lab.copy("stranger");
    assert!(again.ok && again.text.is_empty(), "{}", again.text);
    assert_eq!(lab.sql("local", EVERYTHING), tried);
}

/// `dev:accounts` gives a new site the account before anybody asks for the copy.
#[test]
fn a_bare_account_becomes_the_copy_and_a_used_one_stays() {
    let Some(lab) = Lab::new() else { return };
    lab.furnish();
    lab.sql(
        "local",
        "INSERT INTO users (name, username, email, password, created_at, updated_at)
         VALUES ('Bare', 'stranger', 'bare@example.com', 'bare-hash', now(), now())",
    );
    let number = "SELECT id FROM users WHERE username = 'stranger'";
    let bare = lab.sql("local", number);
    // An example walk (bin/lib/example-walks.mjs) is not something the person made.
    lab.sql(
        "local",
        "INSERT INTO trips (user_id, uuid, started_at, created_at, updated_at)
         SELECT id, '00000000-0000-4000-8000-000000000001', now(), now(), now() FROM users WHERE username = 'stranger'",
    );

    let run = lab.copy("stranger");
    assert!(run.ok && run.text.contains("copied the account"), "{}", run.text);
    assert_eq!(lab.sql("local", ACCOUNT), lab.sql("production", ACCOUNT));
    assert_eq!(
        lab.sql("local", number),
        bare,
        "it is the same account, with its sign-ins"
    );
    let trips = TRIPS.replace("walker", "stranger");
    assert_eq!(lab.sql("local", &trips), lab.sql("production", &trips));

    // Nothing left but the trace of a deleted trip: somebody has used it.
    lab.sql(
        "local",
        "DELETE FROM passkeys; DELETE FROM route_favourites; DELETE FROM contributed_routes; DELETE FROM route_plans;
         DELETE FROM trips WHERE user_id = (SELECT id FROM users WHERE username = 'stranger');
         INSERT INTO deleted_trips (user_id, uuid, deleted_at)
         SELECT id, '00000000-0000-4000-8000-000000000004', now() FROM users WHERE username = 'stranger'
             ON CONFLICT DO NOTHING",
    );
    let used = lab.sql("local", EVERYTHING);
    let again = lab.copy("stranger");
    assert!(again.ok && again.text.is_empty(), "{}", again.text);
    assert_eq!(lab.sql("local", EVERYTHING), used);
}

/// A worktree's branch is often at other migrations than the main checkout.
#[test]
fn an_account_is_copied_between_two_schemas_or_not_at_all() {
    let Some(lab) = Lab::new() else { return };
    lab.furnish();
    assert!(!lab.copy("nobody").ok, "an account that is nowhere");

    lab.sql(
        "local",
        "ALTER TABLE trip_cells ADD CONSTRAINT cells_fail CHECK (x <> 1)",
    );
    let before = lab.sql("local", EVERYTHING);
    let failed = lab.copy("stranger");
    assert!(!failed.ok);
    assert!(
        failed.text.contains("cells_fail"),
        "the reason is shown:\n{}",
        failed.text
    );
    assert_eq!(lab.sql("local", EVERYTHING), before, "not even the account");

    lab.sql(
        "local",
        "ALTER TABLE trip_cells DROP CONSTRAINT cells_fail; ALTER TABLE users ADD COLUMN only_here text DEFAULT 'x';
         ALTER TABLE trips DROP COLUMN moving_time_s;",
    );
    lab.sql("production", "DROP TABLE route_favourites");
    let copied = lab.copy("stranger");
    assert!(copied.ok, "{}", copied.text);
    assert_eq!(
        lab.sql("local", "SELECT only_here FROM users WHERE username = 'stranger'"),
        "x\n"
    );
}

/// A catalogue as the main checkout's site has it after two imports: generation 3, and generation 8, which is shown.
/// One made-up route with a row in every table, also those that stay behind.
const CATALOGUE: &str = r"
CREATE TEMP TABLE g AS SELECT unnest(ARRAY[3, 8]) AS id;
INSERT INTO route_generations (id, source, sha256, parser_version, baseline_id, attribution, licence_url, source_url)
    OVERRIDING SYSTEM VALUE SELECT id, 'made.up', 'digest', 3, CASE id WHEN 8 THEN 3 END, 'Nobody', 'l', 's' FROM g ORDER BY id;
INSERT INTO route_identities (id, source, family, key_hash, maintainer_key, number_key, content_hash)
    OVERRIDING SYSTEM VALUE VALUES (41, 'made.up', 1, '\x01', 'm', '1', '\x02');
INSERT INTO route_features (generation_id, id, identity_hash, namespace, local_id, family, content_hash, line_hash, line_source)
    SELECT id, 1, '\x05', 'n', E'tab\t and \\. «æ»', 1, '\x06', '\x07',
           ST_GeomFromText('LINESTRING(500000 6700000.123456789, 500100 6700100)', 25833) FROM g;
INSERT INTO route_parts SELECT id, 1, 0, ST_GeomFromText('LINESTRING(9 61, 9.123456789012345 61.1)', 4326) FROM g;
INSERT INTO route_points (generation_id, id, identity_hash, namespace, local_id, content_hash, position_source, position)
    SELECT id, 1, '\x08', 'n', 'p', '\x09', ST_GeomFromText('POINT(500000 6700000)', 25833), ST_GeomFromText('POINT(9 61)', 4326) FROM g;
INSERT INTO route_groups (generation_id, id, identity_id, family, key_hash, maintainer_key, number_key, content_hash)
    SELECT id, 1, 41, 1, '\x01', 'm', '1', '\x02' FROM g;
INSERT INTO route_memberships (generation_id, feature_id, ordinal, group_id, name) SELECT id, 1, 0, 1, 'Made-up route' FROM g;
INSERT INTO route_edges SELECT id, 1, 1 FROM g;
INSERT INTO route_tombstones (generation_id, identity_id, family, maintainer_key, number_key, content_hash, segments, withdrawn_in)
    SELECT id, 41, 1, 'm', '2', '\x02', '\x03', 3 FROM g;
INSERT INTO route_candidates (generation_id, answers_seen) SELECT id, 0 FROM g;
INSERT INTO route_derivations (generation_id, version) SELECT id, 5 FROM g;
INSERT INTO route_evidence (generation_id, group_id, activity, graph, graph_by_entries, remarks)
    SELECT id, 1, 'walking', 'chain', 'chain', '{}' FROM g;
INSERT INTO route_summaries (generation_id, group_id, activity, special_types, label, name, name_count, grade_state, shape,
                             section_count, west, south, east, north)
    SELECT id, 1, 'walking', '{}', 'named', 'Made-up route', 1, 'ungraded', 'line', 1, 9, 61, 9.1, 61.1 FROM g;
INSERT INTO route_names (generation_id, group_id, ordinal, name, feature_count, folded, feature_ids)
    SELECT id, 1, 0, 'Made-up route', 1, 'made-up route', '{1}' FROM g;
INSERT INTO route_previews (generation_id, group_id, lines, vertex_count, shown_runs, run_count) SELECT id, 1, '[[1,2]]', 2, 1, 1 FROM g;
INSERT INTO route_traversals (generation_id, group_id, feature_ids, reversed, closed, point_count, line_bytes, within_limits)
    SELECT id, 1, '{1}', '{false}', false, 2, 32, true FROM g;
INSERT INTO route_tile_sets (generation_id, version) SELECT id, 7 FROM g;
INSERT INTO route_tile_labels (generation_id, group_id, place, folded, feature_count)
    SELECT id, 1, 'Testtoppen', 'testtoppen', 1 FROM g;
INSERT INTO route_tiles SELECT id, 12, 1, 2, '\x1f8b00' FROM g;
INSERT INTO route_outings (id, identity_id) OVERRIDING SYSTEM VALUE VALUES (51, 41);
INSERT INTO route_reviews (id, outing_id, version, document, remarks, fingerprint, recheck_on, generation_id)
    OVERRIDING SYSTEM VALUE VALUES (61, 51, 1, '{}', '[]', '\x01', '2030-01-01', 8);
INSERT INTO route_outing_events (outing_id, kind, reference) VALUES (51, 'suspended', 'r');
INSERT INTO route_review_ground (review_id, identity_hash, line) VALUES (61, '\x05', ST_GeomFromText('LINESTRING(500000 6700000, 500100 6700100)', 25833));
INSERT INTO route_suspension_events (id, identity_id, kind, reference) OVERRIDING SYSTEM VALUE VALUES (71, 41, 'suspended', 'r');
INSERT INTO route_suspension_ground (suspension_id, identity_hash, line) VALUES (71, '\x05', ST_GeomFromText('LINESTRING(500000 6700000, 500100 6700100)', 25833));
INSERT INTO route_outing_outcomes (generation_id, review_id, lapse) SELECT id, 61, 'changed' FROM g;
INSERT INTO route_review_closures SELECT id, 61, '{1}' FROM g;
INSERT INTO route_suspension_closures SELECT id, 71, '{1}' FROM g;
INSERT INTO route_switch_events (source, switch, is_off, reference) VALUES ('made.up', 'imports', true, 'r');
INSERT INTO route_published_identities (identity_id, generation_id, family, maintainer_key, number_key, content_hash, segments)
    VALUES (41, 8, 1, 'm', '1', '\x02', '\x03');
INSERT INTO route_publications (id, source, kind, generation_id, review_ids, pinned, reference, overridden, parser_version, derivation_version)
    OVERRIDING SYSTEM VALUE VALUES (11, 'made.up', 'published', 3, '{}', false, 'r', '{}', 3, 5), (12, 'made.up', 'published', 8, '{61}', false, 'r', '{}', 3, 5);
INSERT INTO route_publication_pointer VALUES ('made.up', 12);
INSERT INTO route_source_state (source, sha256) VALUES ('made.up', 'digest');
INSERT INTO route_import_attempts (source, generation_id) VALUES ('made.up', 8);
INSERT INTO route_sync_runs (source) VALUES ('made.up');
INSERT INTO route_changes (generation_id, baseline_id, subject, kind, identity_id) VALUES (8, 3, 'route', 'changed', 41);
INSERT INTO route_identity_questions (id, kind, baseline_id, identity_id, family, key_hash, maintainer_key, number_key, content_hash, shared_features)
    OVERRIDING SYSTEM VALUE VALUES (81, 'returned', 3, 41, 1, '\x01', 'm', '1', '\x02', 1);
INSERT INTO route_generation_questions VALUES (8, 81, 1);
INSERT INTO route_identity_answers (question_id, same_route, reference) VALUES (81, true, 'r');
INSERT INTO route_favourites (user_id, public_id, name, created_at, updated_at) VALUES (777, gen_random_uuid(), 'Secret route', now(), now());
INSERT INTO route_plans (id, owner_id, title, route, distance_m) VALUES (gen_random_uuid(), 777, 'Private plan', '{}', 100);
INSERT INTO route_reports (id, owner_id, route_id, target, category, message, observed_on, locale)
    VALUES (gen_random_uuid(), 777, gen_random_uuid(), 'marked', 'info', 'Private report', current_date, 'nb');
WITH draft AS (
    INSERT INTO contributed_routes (id, owner_id) VALUES (gen_random_uuid(), 777) RETURNING id
), submitted AS (
    INSERT INTO contributed_route_versions (route_id, revision, snapshot, title, folded, activity, geom, preview, follow_line, locale, terms)
        SELECT id, 1, '{}', 'Draft', 'draft', 'walking', ST_GeomFromText('LINESTRING(9 61, 9.1 61.1)', 4326), '[]', '[]', 'nb', 'v1'
        FROM draft RETURNING id
), receipt AS (
    INSERT INTO route_review_receipts (admin_id, version_id, reviewed) SELECT 778, id, true FROM submitted RETURNING version_id
), logged AS (
    INSERT INTO admin_actions (admin_id, action, user_id, fields, created_at) VALUES (778, 'review_route', 777, '[]', now()) RETURNING id
)
INSERT INTO route_review_actions (action_id, version_id) SELECT logged.id, receipt.version_id FROM logged, receipt;
";

/// What stays behind: an operator's history, and what belongs to an account.
const LEFT_BEHIND: [&str; 15] = [
    "route_changes",
    "route_favourites",
    "route_generation_questions",
    "route_identity_answers",
    "route_identity_corrections",
    "route_identity_questions",
    "route_import_attempts",
    "route_photo_files",
    "route_photos",
    "route_plans",
    "route_report_photos",
    "route_reports",
    "route_review_actions",
    "route_review_receipts",
    "route_sync_runs",
];

/// The rows of a catalogue table that belong to what is shown, but for the older generation the shown one names.
fn shown_rows(lab: &Lab, role: &str, table: &str) -> String {
    let shown = match table {
        "route_generations" => "id = 8",
        "route_publications" => "id = 12",
        "route_reviews" | "route_published_identities" => "true",
        _ => "coalesce((to_jsonb(entry) ->> 'generation_id')::bigint, 8) = 8",
    };
    lab.sql(
        role,
        &format!("SELECT to_jsonb(entry) - 'baseline_id' FROM {table} entry WHERE {shown} ORDER BY entry::text"),
    )
}

/// Every table of the catalogue is either copied or named in [`LEFT_BEHIND`], so a new one fails here until somebody
/// has said which.
#[test]
fn a_worktrees_site_gets_the_routes_that_are_shown_and_no_older_ones() {
    let Some(lab) = Lab::new() else { return };
    lab.sql("production", CATALOGUE);
    let source = lab.sql("production", EVERYTHING);
    let before = lab.sql("local", EVERYTHING);

    let run = lab.take_on("copy-routes.sh", &[]);
    assert!(run.ok, "{}", run.text);
    assert_eq!(run.text, "copied 1 marked routes from the main checkout's site\n");

    let tables = lab.sql(
        "production",
        r"SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'route\_%' ORDER BY 1",
    );
    let copied: Vec<&str> = tables.lines().filter(|table| !LEFT_BEHIND.contains(table)).collect();
    for table in &copied {
        let expected = shown_rows(&lab, "production", table);
        assert!(!expected.is_empty(), "the fixture has a row in {table}");
        assert_eq!(shown_rows(&lab, "local", table), expected, "{table}");
        assert_eq!(
            lab.sql("local", &format!("SELECT count(*) FROM {table}")),
            format!("{}\n", expected.lines().count()),
            "nothing of an older generation in {table}"
        );
    }
    let after = lab.sql("local", EVERYTHING);
    assert_eq!(without(&after, &copied), without(&before, &copied));
    assert_eq!(lab.sql("production", EVERYTHING), source, "the source is only read");
    assert_eq!(
        lab.sql("local", "SELECT nextval(pg_get_serial_sequence('route_generations', 'id')), nextval(pg_get_serial_sequence('route_publications', 'id'))"),
        "9|13\n",
        "an import on the site numbers its rows from there"
    );

    let settled = lab.sql("local", EVERYTHING);
    let again = lab.take_on("copy-routes.sh", &[]);
    assert!(
        again.ok && again.text.contains("has its routes already"),
        "{}",
        again.text
    );
    assert_eq!(lab.sql("local", EVERYTHING), settled);
}

#[test]
fn the_routes_are_copied_between_two_schemas_or_not_at_all() {
    let Some(lab) = Lab::new() else { return };
    let refused = |why: &str| {
        let before = lab.sql("local", EVERYTHING);
        let run = lab.take_on("copy-routes.sh", &[]);
        assert!(!run.ok && run.text.contains(why), "{why}:\n{}", run.text);
        assert_eq!(lab.sql("local", EVERYTHING), before, "{why}");
    };
    refused("shows no routes to copy");
    lab.sql("production", CATALOGUE);

    // An import that waits for a person is not written over.
    lab.sql(
        "local",
        "INSERT INTO route_generations (source, sha256, parser_version, attribution, licence_url, source_url)
         VALUES ('made.up', 'other', 3, 'Nobody', 'l', 's')",
    );
    refused("an import of its own that is not shown");
    lab.sql("local", "DELETE FROM route_generations");

    lab.sql(
        "local",
        "ALTER TABLE route_suspension_closures ADD CONSTRAINT routes_fail CHECK (generation_id <> 8)",
    );
    refused("routes_fail");

    lab.sql(
        "local",
        "ALTER TABLE route_suspension_closures DROP CONSTRAINT routes_fail; ALTER TABLE route_groups ADD COLUMN only_here text DEFAULT 'x';
         ALTER TABLE route_memberships DROP COLUMN special_type; DROP TABLE route_tiles;",
    );
    let copied = lab.take_on("copy-routes.sh", &[]);
    assert!(copied.ok, "{}", copied.text);
    assert_eq!(lab.sql("local", "SELECT only_here FROM route_groups"), "x\n");
}
