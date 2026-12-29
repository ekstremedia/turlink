//! What the read-only role of the Postgres MCP server can see on production (`deployment/postgres/mcp-role.sql`).
//! The script is read here, never run: every table the migrations make is granted in it or named as kept from
//! the role, so that no new table goes unseen. `tests/mcp_role.test.mjs` lists the grants themselves.

use std::collections::BTreeSet;

use laravel::db;
use laravel::testing::prelude::*;

const SCRIPT: &str = include_str!("../deployment/postgres/mcp-role.sql");

/// The tables the script grants, whole or by column: the name between `ON` and `TO` of a `GRANT SELECT`.
fn granted() -> BTreeSet<&'static str> {
    SCRIPT
        .lines()
        .filter(|line| line.starts_with("GRANT SELECT"))
        .filter_map(|line| line.split_once(" ON ")?.1.split_once(" TO "))
        .map(|(table, _)| table)
        .collect()
}

/// The tables the script names as kept from the role, one `-- kept out: <table>` line each.
fn kept_out() -> BTreeSet<&'static str> {
    SCRIPT
        .lines()
        .filter_map(|line| line.strip_prefix("-- kept out: "))
        .map(str::trim)
        .collect()
}

#[laravel::test]
async fn every_table_is_granted_to_the_read_only_role_or_named_as_kept_from_it(
    app: Application,
) -> laravel::Result<()> {
    // Two tables are not ours: PostGIS' coordinate systems, and the mark the test harness leaves in its copy.
    let tables = db::query!(
        "SELECT tablename::text FROM pg_tables \
         WHERE schemaname = 'public' AND tablename NOT IN ('spatial_ref_sys', 'refreshed_database')"
    )
    .select_as::<String>()
    .await?;
    let tables: BTreeSet<&str> = tables.iter().map(String::as_str).collect();
    let (granted, kept_out) = (granted(), kept_out());

    let undecided: Vec<_> = tables
        .iter()
        .filter(|table| !granted.contains(*table) && !kept_out.contains(*table))
        .collect();
    assert!(
        undecided.is_empty(),
        "grant each of these in mcp-role.sql, or name it in a `-- kept out:` line: {undecided:?}"
    );
    let both: Vec<_> = granted.intersection(&kept_out).collect();
    assert!(both.is_empty(), "granted and kept out at once: {both:?}");
    let gone: Vec<_> = granted
        .union(&kept_out)
        .filter(|table| !tables.contains(*table))
        .collect();
    assert!(gone.is_empty(), "mcp-role.sql names tables there are none of: {gone:?}");
    let _ = app;

    Ok(())
}
