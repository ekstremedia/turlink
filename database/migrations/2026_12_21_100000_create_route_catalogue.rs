//! The national trail catalogue (`docs/route-catalogue.md`, "Staged generations"): complete candidate copies of
//! Kartverket's publication, and what stays when a copy is gone. Nothing here refers to an account, a trip or a
//! share.
//!
//! **A generation is immutable and complete.** It is written in one transaction, and nothing says which one is
//! published: that is a later step, so no reader sees any of these rows. Everything a generation owns carries its
//! `generation_id` first in the key and goes with it (`ON DELETE CASCADE`).
//!
//! * `route_generations`: one row per candidate, with its source, digest, parser version, provider notice and
//!   counts. `route_import_attempts`: every run that tried to make one, failed ones included.
//! * `route_features` (segments, with the line as published in EPSG:25833), `route_parts` (the same lines in
//!   runs of at most 256 points, transformed to 4326 once, GiST) and `route_points` (`RuteInfoPunkt`).
//! * `route_memberships`: every `…Info` entry as published. `route_groups`: the routes (family, trimmed
//!   maintainer and number). `route_edges`: each route and segment once.
//! * `route_tombstones`: the identities the baseline knew and this generation has no route for, each as the route it
//!   last was. `route_generation_questions`: the questions of identity about its routes.
//!
//! Durable, outliving every generation: `route_identities` (the public ids), `route_identity_questions` (one row
//! for each doubt a person has to settle), `route_identity_answers` (what a person said, only ever added to),
//! `route_import_attempts` and `route_changes` (the change ledger). Their generation numbers are not foreign keys,
//! so that removing an old generation leaves them, and the ledger can still be tied to the digest of the attempt
//! that made it.
//!
//! A foreign key that a delete cascades along has an index on its columns: without one, removing a generation
//! reads all of its rows again for each parent row.
//!
//! `maintainer_key`, `number_key` and the published `maintainer` are internal: they identify a route and are never
//! served. The `…_hash` columns index and compare texts that may be longer than a btree entry holds.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_generations (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            source text NOT NULL,
            sha256 text NOT NULL,
            parser_version integer NOT NULL,
            baseline_id bigint REFERENCES route_generations (id) ON DELETE SET NULL,
            attribution text NOT NULL,
            licence_url text NOT NULL,
            source_url text NOT NULL,
            segment_count integer NOT NULL DEFAULT 0,
            point_count integer NOT NULL DEFAULT 0,
            rejected_count integer NOT NULL DEFAULT 0,
            unknown_flag_count integer NOT NULL DEFAULT 0,
            route_count integer NOT NULL DEFAULT 0,
            edge_count integer NOT NULL DEFAULT 0,
            entry_count integer NOT NULL DEFAULT 0,
            incomplete_entry_count integer NOT NULL DEFAULT 0,
            staged_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE TABLE route_import_attempts (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            source text NOT NULL,
            outcome text NOT NULL DEFAULT 'running' CHECK (outcome IN ('running', 'staged', 'failed')),
            reason text,
            generation_id bigint,
            origin text CHECK (origin IN ('feed', 'file')),
            sha256 text,
            archive_bytes bigint,
            feed_updated text,
            entry_updated text,
            entry_published text,
            etag text,
            last_modified text,
            downloaded_at text,
            started_at timestamp(3) with time zone NOT NULL DEFAULT now(),
            finished_at timestamp(3) with time zone
        )",
        "CREATE TABLE route_identities (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            public_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
            source text NOT NULL,
            family smallint NOT NULL,
            key_hash bytea NOT NULL,
            maintainer_key text NOT NULL,
            number_key text NOT NULL,
            content_hash bytea NOT NULL,
            created_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        // Is the route with this key and content that identity? One row for each baseline it is asked against, which
        // stays when that generation is gone.
        "CREATE TABLE route_identity_questions (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            kind text NOT NULL CHECK (kind IN
                ('reused_number', 'returned', 'renumbered', 'maintainer_changed', 'rekeyed', 'split', 'merge',
                 'weak_continuity')),
            baseline_id bigint NOT NULL,
            identity_id bigint NOT NULL REFERENCES route_identities (id),
            family smallint NOT NULL,
            key_hash bytea NOT NULL,
            maintainer_key text NOT NULL,
            number_key text NOT NULL,
            content_hash bytea NOT NULL,
            shared_features integer NOT NULL,
            asked_at timestamp(3) with time zone NOT NULL DEFAULT now(),
            UNIQUE (baseline_id, identity_id, family, key_hash, content_hash)
        )",
        // `same_route` false is "no, not the same route". The last answer to a question counts.
        "CREATE TABLE route_identity_answers (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            question_id bigint NOT NULL REFERENCES route_identity_questions (id),
            same_route boolean NOT NULL,
            reference text NOT NULL,
            answered_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE TABLE route_features (
            generation_id bigint NOT NULL REFERENCES route_generations (id) ON DELETE CASCADE,
            id integer NOT NULL,
            identity_hash bytea NOT NULL,
            namespace text NOT NULL,
            local_id text NOT NULL,
            version text,
            family smallint NOT NULL,
            captured text,
            updated text,
            marking text,
            signposted boolean,
            follows text,
            surface text,
            width text,
            traffic text,
            lit boolean,
            season text,
            facility_number text,
            accessibility_id text,
            grooming text,
            ski_tracks text,
            skating_lane boolean,
            cleared_width text,
            content_hash bytea NOT NULL,
            line_hash bytea NOT NULL,
            coincident boolean NOT NULL DEFAULT false,
            line_source geometry(LineString, 25833) NOT NULL,
            PRIMARY KEY (generation_id, id),
            UNIQUE (generation_id, identity_hash)
        )",
        "CREATE TABLE route_parts (
            generation_id bigint NOT NULL,
            feature_id integer NOT NULL,
            part smallint NOT NULL,
            line geometry(LineString, 4326) NOT NULL,
            PRIMARY KEY (generation_id, feature_id, part),
            FOREIGN KEY (generation_id, feature_id) REFERENCES route_features (generation_id, id) ON DELETE CASCADE
        )",
        "CREATE INDEX route_parts_line_gist ON route_parts USING gist (line)",
        "CREATE TABLE route_points (
            generation_id bigint NOT NULL REFERENCES route_generations (id) ON DELETE CASCADE,
            id integer NOT NULL,
            identity_hash bytea NOT NULL,
            namespace text NOT NULL,
            local_id text NOT NULL,
            version text,
            captured text,
            updated text,
            facility text,
            route_info_id text,
            season text,
            maintainer text,
            facility_number text,
            accessibility_id text,
            content_hash bytea NOT NULL,
            position_source geometry(Point, 25833) NOT NULL,
            position geometry(Point, 4326) NOT NULL,
            PRIMARY KEY (generation_id, id),
            UNIQUE (generation_id, identity_hash)
        )",
        // `identity_id` and `content_hash` are filled in before the generation's transaction ends: they depend on
        // every segment of the route, and the rows are needed while the segments are still being read.
        "CREATE TABLE route_groups (
            generation_id bigint NOT NULL REFERENCES route_generations (id) ON DELETE CASCADE,
            id integer NOT NULL,
            identity_id bigint REFERENCES route_identities (id),
            family smallint NOT NULL,
            key_hash bytea NOT NULL,
            maintainer_key text NOT NULL,
            number_key text NOT NULL,
            content_hash bytea,
            feature_count integer NOT NULL DEFAULT 0,
            PRIMARY KEY (generation_id, id),
            UNIQUE (generation_id, family, key_hash),
            UNIQUE (generation_id, identity_id)
        )",
        "CREATE TABLE route_memberships (
            generation_id bigint NOT NULL,
            feature_id integer NOT NULL,
            ordinal smallint NOT NULL,
            group_id integer,
            name text,
            number text,
            maintainer text,
            special_type text,
            grade text,
            route_type text,
            significance text,
            adaptation text,
            PRIMARY KEY (generation_id, feature_id, ordinal),
            FOREIGN KEY (generation_id, feature_id) REFERENCES route_features (generation_id, id) ON DELETE CASCADE,
            FOREIGN KEY (generation_id, group_id) REFERENCES route_groups (generation_id, id) ON DELETE CASCADE
        )",
        "CREATE INDEX route_memberships_by_group ON route_memberships (generation_id, group_id)",
        "CREATE TABLE route_edges (
            generation_id bigint NOT NULL,
            group_id integer NOT NULL,
            feature_id integer NOT NULL,
            PRIMARY KEY (generation_id, group_id, feature_id),
            FOREIGN KEY (generation_id, group_id) REFERENCES route_groups (generation_id, id) ON DELETE CASCADE,
            FOREIGN KEY (generation_id, feature_id) REFERENCES route_features (generation_id, id) ON DELETE CASCADE
        )",
        "CREATE INDEX route_edges_by_feature ON route_edges (generation_id, feature_id)",
        // The route as it last was, copied whole so that no other generation is needed to read it. `segments` is 32
        // bytes for each segment it held: the hashes of its identity and of its line. `withdrawn_in` is the generation
        // the identity was first gone from.
        "CREATE TABLE route_tombstones (
            generation_id bigint NOT NULL REFERENCES route_generations (id) ON DELETE CASCADE,
            identity_id bigint NOT NULL REFERENCES route_identities (id),
            family smallint NOT NULL,
            maintainer_key text NOT NULL,
            number_key text NOT NULL,
            content_hash bytea NOT NULL,
            segments bytea NOT NULL,
            withdrawn_in bigint NOT NULL,
            PRIMARY KEY (generation_id, identity_id)
        )",
        // The questions about a generation's routes. Whether one waits for a person follows from its answers.
        "CREATE TABLE route_generation_questions (
            generation_id bigint NOT NULL REFERENCES route_generations (id) ON DELETE CASCADE,
            question_id bigint NOT NULL REFERENCES route_identity_questions (id),
            group_id integer NOT NULL,
            PRIMARY KEY (generation_id, question_id),
            FOREIGN KEY (generation_id, group_id) REFERENCES route_groups (generation_id, id) ON DELETE CASCADE
        )",
        "CREATE INDEX route_generation_questions_by_group ON route_generation_questions (generation_id, group_id)",
        // What a generation changed against its baseline. `subject` says which columns name it: a segment or a
        // point by its source identity, a route by its public identity.
        "CREATE TABLE route_changes (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            generation_id bigint NOT NULL,
            baseline_id bigint NOT NULL,
            subject text NOT NULL CHECK (subject IN ('segment', 'point', 'route')),
            kind text NOT NULL CHECK (kind IN ('added', 'changed', 'removed', 'restored')),
            namespace text,
            local_id text,
            identity_id bigint REFERENCES route_identities (id),
            recorded_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE INDEX route_changes_by_generation ON route_changes (generation_id)",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
