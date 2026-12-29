//! Reviewed outings of the trail catalogue (`docs/route-catalogue.md`, "Reviewed outings"): what a person has approved,
//! and how it held in each generation. Nothing here refers to an account, a trip or a share.
//!
//! Outliving every generation, and **only ever added to** (a trigger refuses anything else):
//!
//! * `route_outings`: an outing and its public id. It belongs to one route identity.
//! * `route_reviews`: every version of its review, the document whole. The last version is the current one.
//! * `route_outing_events`: suspended and lifted, with a reference. The last event counts.
//!
//! Of one generation, and deleted with what is derived of it:
//!
//! * `route_outing_outcomes`: how a review held against it. A row never changes. **It is not the whole answer**: whether
//!   the review has expired and whether the outing is suspended is asked when it is read
//!   (`support::route_catalogue::review::eligibility`).
//!
//! Nothing says which reviews a visitor is shown: that is a publication's to say.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_outings (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            public_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
            identity_id bigint NOT NULL REFERENCES route_identities (id),
            created_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        // The outings of a route that somebody has selected.
        "CREATE INDEX route_outings_by_identity ON route_outings (identity_id)",
        // `remarks` is every place where something touched the segments when they were reviewed: which segments, as a hash,
        // and where on those that are used, so that a new one can be told later. `generation_id` is the one the document was held against, and may be gone.
        "CREATE TABLE route_reviews (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            outing_id bigint NOT NULL REFERENCES route_outings (id),
            version integer NOT NULL CHECK (version > 0),
            document jsonb NOT NULL,
            remarks jsonb NOT NULL,
            fingerprint bytea NOT NULL,
            recheck_on date NOT NULL,
            generation_id bigint NOT NULL,
            stored_at timestamp(3) with time zone NOT NULL DEFAULT now(),
            UNIQUE (outing_id, version)
        )",
        "CREATE TABLE route_outing_events (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            outing_id bigint NOT NULL REFERENCES route_outings (id),
            kind text NOT NULL CHECK (kind IN ('suspended', 'lifted')),
            reference text NOT NULL,
            recorded_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE INDEX route_outing_events_by_outing ON route_outing_events (outing_id, id)",
        // `lapse` is why the review does not hold, and then nothing else is told. `feature_ids` and `reversed` are the way
        // as listed, without a way back. `drawing` and `preview` are of the outing alone, encoded as those of a route.
        "CREATE TABLE route_outing_outcomes (
            generation_id bigint NOT NULL REFERENCES route_derivations (generation_id) ON DELETE CASCADE,
            review_id bigint NOT NULL REFERENCES route_reviews (id),
            lapse text CHECK (lapse IN ('withdrawn', 'changed', 'conflict', 'over_limit')),
            feature_ids integer[],
            reversed boolean[],
            label text CHECK (label IN ('named', 'partly_named', 'several_names', 'unnamed')),
            name text CHECK (label IS NULL OR (name IS NOT NULL) = (label IN ('named', 'partly_named'))),
            special_types text[],
            grade_state text CHECK (grade_state IN
                ('graded', 'ungraded', 'unknown', 'partial', 'mixed', 'not_understood')),
            grade text CHECK (grade IN ('easy', 'medium', 'demanding', 'expert')),
            one_way_m double precision,
            total_m double precision,
            point_count integer,
            line_bytes integer,
            west double precision,
            south double precision,
            east double precision,
            north double precision,
            drawing json,
            preview json,
            PRIMARY KEY (generation_id, review_id),
            CHECK (lapse IS NULL OR num_nonnulls(feature_ids, reversed, label, name, special_types, grade_state, grade,
                one_way_m, total_m, point_count, line_bytes, west, south, east, north, drawing, preview) = 0),
            CHECK (lapse IS NOT NULL OR num_nulls(feature_ids, reversed, label, special_types, grade_state, total_m,
                point_count, line_bytes, west, south, east, north, preview) = 0)
        )",
        "CREATE FUNCTION route_reviews_are_kept() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             RAISE EXCEPTION 'rows of % are only added', TG_TABLE_NAME;
         END $$",
        "CREATE TRIGGER kept BEFORE UPDATE OR DELETE ON route_outings
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        "CREATE TRIGGER kept BEFORE UPDATE OR DELETE ON route_reviews
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        "CREATE TRIGGER kept BEFORE UPDATE OR DELETE ON route_outing_events
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
        // Deleted with its generation, and otherwise as it was.
        "CREATE TRIGGER kept BEFORE UPDATE ON route_outing_outcomes
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
