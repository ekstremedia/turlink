//! What is said of a route is true (`docs/route-catalogue.md`, "Derived routes"): whether it is marked, how much of
//! it is by boat, and the hardest grade of a route whose parts differ.
//!
//! * **`marking`** is `unmarked` or `partly`, and `NULL` for one that is marked or of which it is not said.
//! * **`crossing`** is on foot or on wheels over water: `part` of the route, or `all` of it, which is then no walk.
//!   `crossing_m` is how much of the told length that is, where a length is told.
//! * A grade is also kept where the parts differ (`mixed`) or some have none (`partial`): the hardest that is known.
//!
//! Every column may be `NULL`: a publication derived before this one is still read.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE route_summaries
            ADD COLUMN marking text CHECK (marking IN ('unmarked', 'partly')),
            ADD COLUMN crossing text CHECK (crossing IN ('part', 'all')),
            ADD COLUMN crossing_m double precision,
            DROP CONSTRAINT route_summaries_check2,
            ADD CONSTRAINT route_summaries_grade_told_check
                CHECK (grade IS NULL OR grade_state IN ('graded', 'mixed', 'partial')),
            ADD CONSTRAINT route_summaries_graded_check CHECK (grade_state <> 'graded' OR grade IS NOT NULL),
            ADD CONSTRAINT route_summaries_crossing_m_check CHECK (crossing_m IS NULL OR crossing IS NOT NULL)",
        "ALTER TABLE route_outing_outcomes
            ADD COLUMN marking text CHECK (marking IN ('unmarked', 'partly')),
            ADD COLUMN crossing text CHECK (crossing IN ('part', 'all')),
            ADD COLUMN crossing_m double precision",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
