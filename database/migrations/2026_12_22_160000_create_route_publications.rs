//! Publishing the trail catalogue (`docs/route-catalogue.md`, "Publication"): which generation visitors are shown, what
//! every activation recorded, and what a sync has to remember between runs. Nothing here refers to an account, a trip
//! or a share.
//!
//! Outliving every generation:
//!
//! * `route_publications`: one row for each activation, **only ever added to** (a trigger refuses anything else). Its id
//!   is the publication sequence. Its `generation_id` is no foreign key, so that pruning leaves the record.
//! * `route_publication_pointer`: the one row that says which publication is active. Moved in the transaction that adds
//!   the publication.
//! * `route_published_identities`: every identity that was ever published, as the route it was last published as, so
//!   that no generation has to be kept for identity's sake.
//! * `route_identity_corrections`: what a person said about a published identity, only ever added to. Numbered from the
//!   same sequence as the answers to questions, so that the last one said counts.
//! * `route_source_state`: the source's own validators of the last accepted run.
//! * `route_sync_runs`: what each run of `routes:sync` came to.
//!
//! `route_candidates` is the one table that goes with its generation: what has been found out about it.
//!
//! Two functions say what identity reads of the past, so that staging and publishing read it one way:
//! `route_segments_of` (a route's segments as a tombstone keeps them) and `route_withdrawn_before` (the identities a
//! candidate compared with a generation must count as withdrawn: the generation's own tombstones, **and every identity
//! ever published that it has no route for**, whichever of the two knows the route later). A third,
//! `route_corrections_standing`, says which corrections against a generation still hold, for staging, for the gate and
//! for the run that asks whether what is shown needs another generation.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_publications (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            source text NOT NULL,
            kind text NOT NULL CHECK (kind IN
                ('published', 'reviews_changed', 'rolled_back', 'resumed', 'closed', 'reopened')),
            generation_id bigint,
            review_ids bigint[] NOT NULL,
            pinned boolean NOT NULL,
            reference text NOT NULL,
            overridden text[] NOT NULL,
            sha256 text,
            parser_version integer,
            derivation_version integer,
            attribution text,
            licence_url text,
            source_url text,
            source_updated text,
            activated_at timestamp(3) with time zone NOT NULL DEFAULT clock_timestamp()
        )",
        "CREATE INDEX route_publications_by_generation ON route_publications (generation_id)",
        "CREATE TRIGGER kept BEFORE UPDATE OR DELETE ON route_publications
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        "CREATE TABLE route_publication_pointer (
            source text PRIMARY KEY,
            publication_id bigint REFERENCES route_publications (id)
        )",
        // `segments` is as in `route_tombstones`; `generation_id` is the last generation it was published with.
        "CREATE TABLE route_published_identities (
            identity_id bigint PRIMARY KEY REFERENCES route_identities (id),
            generation_id bigint NOT NULL,
            family smallint NOT NULL,
            maintainer_key text NOT NULL,
            number_key text NOT NULL,
            content_hash bytea NOT NULL,
            segments bytea NOT NULL
        )",
        // `same_route` false is "this route is not that identity, but one of its own", and `denied` is every identity
        // it then is not. `takes_back` is "it is the one it has", which leaves nothing corrected. **Both are as the
        // baseline was when it was said**: later publications and prunings change what could be worked out, not
        // what a person meant.
        "CREATE TABLE route_identity_corrections (
            id bigint PRIMARY KEY DEFAULT nextval('route_identity_answers_id_seq'),
            baseline_id bigint NOT NULL,
            identity_id bigint NOT NULL REFERENCES route_identities (id),
            family smallint NOT NULL,
            key_hash bytea NOT NULL,
            maintainer_key text NOT NULL,
            number_key text NOT NULL,
            same_route boolean NOT NULL,
            denied bigint[] NOT NULL,
            takes_back boolean NOT NULL,
            reference text NOT NULL,
            made_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE INDEX route_identity_corrections_by_baseline ON route_identity_corrections (baseline_id)",
        // `answers_seen` is how many answers and corrections there were against its baseline when it was staged.
        // The reasons are those of the last time it was held against what was active, if ever.
        "CREATE TABLE route_candidates (
            generation_id bigint PRIMARY KEY REFERENCES route_generations (id) ON DELETE CASCADE,
            answers_seen bigint NOT NULL,
            refusals text[] NOT NULL DEFAULT '{}',
            holds text[] NOT NULL DEFAULT '{}',
            assessed_at timestamp(3) with time zone
        )",
        "CREATE TABLE route_source_state (
            source text PRIMARY KEY,
            sha256 text NOT NULL,
            entry_updated text,
            etag text,
            last_modified text,
            accepted_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE TABLE route_sync_runs (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            source text NOT NULL,
            outcome text NOT NULL DEFAULT 'running' CHECK (outcome IN
                ('running', 'published', 'unchanged', 'held', 'pinned', 'closed', 'refused', 'failed')),
            reason text,
            publication_id bigint,
            generation_id bigint,
            started_at timestamp(3) with time zone NOT NULL DEFAULT now(),
            finished_at timestamp(3) with time zone
        )",
        "CREATE FUNCTION route_segments_of(generation bigint, route integer) RETURNS bytea LANGUAGE sql STABLE AS $$
             SELECT string_agg(f.identity_hash || f.line_hash, ''::bytea ORDER BY f.identity_hash)
               FROM route_edges e
               JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
              WHERE e.generation_id = generation AND e.group_id = route
         $$",
        "CREATE FUNCTION route_withdrawn_before(baseline bigint)
         RETURNS TABLE (identity_id bigint, family smallint, maintainer_key text, number_key text,
                        content_hash bytea, segments bytea, withdrawn_in bigint)
         LANGUAGE sql STABLE AS $$
             SELECT t.identity_id, t.family, t.maintainer_key, t.number_key, t.content_hash, t.segments, t.withdrawn_in
               FROM route_tombstones t
              WHERE t.generation_id = baseline
                AND NOT EXISTS (SELECT 1 FROM route_published_identities p
                                 WHERE p.identity_id = t.identity_id AND p.generation_id >= t.withdrawn_in)
             UNION ALL
             SELECT p.identity_id, p.family, p.maintainer_key, p.number_key, p.content_hash, p.segments, p.generation_id
               FROM route_published_identities p
              WHERE NOT EXISTS (SELECT 1 FROM route_groups g
                                 WHERE g.generation_id = baseline AND g.identity_id = p.identity_id)
                AND NOT EXISTS (SELECT 1 FROM route_tombstones t
                                 WHERE t.generation_id = baseline AND t.identity_id = p.identity_id
                                   AND t.withdrawn_in > p.generation_id)
         $$",
        // What has been corrected against a baseline and still holds: the last word on each route, one row for each
        // identity it names. A take-back is a last word that leaves none.
        "CREATE FUNCTION route_corrections_standing(baseline bigint)
         RETURNS TABLE (id bigint, identity_id bigint, family smallint, key_hash bytea, maintainer_key text,
                        number_key text, same_route boolean)
         LANGUAGE sql STABLE AS $$
             WITH last AS (
                 SELECT DISTINCT ON (c.family, c.key_hash) c.*
                   FROM route_identity_corrections c
                  WHERE c.baseline_id = baseline
                  ORDER BY c.family, c.key_hash, c.id DESC)
             SELECT id, identity_id, family, key_hash, maintainer_key, number_key, true
               FROM last
              WHERE same_route AND NOT takes_back
             UNION ALL
             SELECT last.id, d.identity_id, last.family, last.key_hash, last.maintainer_key, last.number_key, false
               FROM last CROSS JOIN LATERAL unnest(last.denied) AS d (identity_id)
         $$",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
