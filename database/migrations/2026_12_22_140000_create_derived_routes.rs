//! What is derived from a staged generation of the trail catalogue (`docs/route-catalogue.md`, "Derived routes"):
//! what each route may be called, what shape it has, and its drawings. Everything here can be made again from the
//! generation alone (`support::route_catalogue::derive`), and refers to no review, account, trip or share.
//!
//! `route_derivations` says that a generation is derived, and by which version of the rules. The other tables hang on
//! its row, so that deriving again with newer rules removes the whole of the old with one delete. **A generation
//! without that row, or with another version, is not ready to be read.**
//!
//! The tables are apart because they are read apart:
//!
//! * `route_summaries`: what one row of a result list needs, drawing included. Only routes that may be found.
//! * `route_names`: every name of a route as published, for searching.
//! * `route_previews`: the simplified line of one selected route.
//! * `route_traversals`: the way through a route that is one continuous line, as references to its segments. The
//!   exact line stays in `route_features` and is stored once.
//! * `route_evidence`: how the source's segments are joined, for the operator and the review. Every route, also one
//!   that is left out, with the reason.
//!
//! A result is found through `route_parts` (its GiST index), `route_edges_by_feature` and then the primary keys
//! here, and a selected one through `route_identities.public_id`: no other index has a query that needs it yet.
//!
//! `drawing` and `lines` are the bytes that are served, kept as `json` because their ceilings were checked on
//! exactly them. They are pictures: the geometry is in `route_features` and `route_parts`.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_derivations (
            generation_id bigint PRIMARY KEY REFERENCES route_generations (id) ON DELETE CASCADE,
            version integer NOT NULL,
            route_count integer NOT NULL DEFAULT 0,
            searchable_count integer NOT NULL DEFAULT 0,
            derived_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE TABLE route_evidence (
            generation_id bigint NOT NULL REFERENCES route_derivations (generation_id) ON DELETE CASCADE,
            group_id integer NOT NULL,
            activity text NOT NULL,
            graph text NOT NULL CHECK (graph IN ('disconnected', 'branched', 'loop', 'chain')),
            graph_by_entries text NOT NULL CHECK (graph_by_entries IN ('disconnected', 'branched', 'loop', 'chain')),
            gap_m double precision,
            remarks text[] NOT NULL,
            excluded text CHECK (excluded IN ('no_line')),
            PRIMARY KEY (generation_id, group_id),
            FOREIGN KEY (generation_id, group_id) REFERENCES route_groups (generation_id, id) ON DELETE CASCADE
        )",
        // `line_length_m` is the length along the one marked line, and only there when there is one. How long an
        // outing is, one way or there and back, is a review's to say and has no column here.
        "CREATE TABLE route_summaries (
            generation_id bigint NOT NULL REFERENCES route_derivations (generation_id) ON DELETE CASCADE,
            group_id integer NOT NULL,
            activity text NOT NULL CHECK (activity IN
                ('walking', 'skiing', 'cycling', 'paddling', 'riding', 'snowshoeing', 'climbing', 'other')),
            special_types text[] NOT NULL,
            label text NOT NULL CHECK (label IN ('named', 'partly_named', 'several_names', 'unnamed')),
            name text CHECK ((name IS NOT NULL) = (label IN ('named', 'partly_named'))),
            name_count integer NOT NULL,
            grade_state text NOT NULL CHECK (grade_state IN
                ('graded', 'ungraded', 'unknown', 'partial', 'mixed', 'not_understood')),
            grade text CHECK (grade IN ('easy', 'medium', 'demanding', 'expert')),
            shape text NOT NULL CHECK (shape IN ('line', 'loop', 'network', 'sections', 'unclear')),
            section_count integer NOT NULL,
            line_length_m double precision CHECK (line_length_m IS NULL OR shape IN ('line', 'loop')),
            west double precision NOT NULL,
            south double precision NOT NULL,
            east double precision NOT NULL,
            north double precision NOT NULL,
            drawing json,
            PRIMARY KEY (generation_id, group_id),
            FOREIGN KEY (generation_id, group_id) REFERENCES route_groups (generation_id, id) ON DELETE CASCADE,
            CHECK ((grade IS NOT NULL) = (grade_state = 'graded'))
        )",
        "CREATE TABLE route_names (
            generation_id bigint NOT NULL,
            group_id integer NOT NULL,
            ordinal integer NOT NULL,
            name text NOT NULL,
            feature_count integer NOT NULL,
            PRIMARY KEY (generation_id, group_id, ordinal),
            FOREIGN KEY (generation_id, group_id) REFERENCES route_summaries (generation_id, group_id) ON DELETE CASCADE
        )",
        "CREATE TABLE route_previews (
            generation_id bigint NOT NULL,
            group_id integer NOT NULL,
            lines json NOT NULL,
            vertex_count integer NOT NULL,
            shown_runs integer NOT NULL,
            run_count integer NOT NULL,
            PRIMARY KEY (generation_id, group_id),
            FOREIGN KEY (generation_id, group_id) REFERENCES route_summaries (generation_id, group_id) ON DELETE CASCADE
        )",
        // In the order of drawing, which is no direction to walk in. `reversed` is against the way a segment was drawn.
        "CREATE TABLE route_traversals (
            generation_id bigint NOT NULL,
            group_id integer NOT NULL,
            feature_ids integer[] NOT NULL,
            reversed boolean[] NOT NULL,
            closed boolean NOT NULL,
            point_count integer NOT NULL,
            line_bytes integer NOT NULL,
            within_limits boolean NOT NULL,
            PRIMARY KEY (generation_id, group_id),
            FOREIGN KEY (generation_id, group_id) REFERENCES route_summaries (generation_id, group_id) ON DELETE CASCADE,
            CHECK (cardinality(feature_ids) = cardinality(reversed))
        )",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
