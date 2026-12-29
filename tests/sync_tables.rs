//! `bin/sync-tables.txt`, the one list of what `make sync-prod` and a worktree's site copy, held against the database the
//! migrations make. A new table fails here until somebody has said in that file whether it comes along.
//!
//! What the copy then does with the list is `tests/sync_prod.rs`.

use std::collections::{BTreeMap, BTreeSet};

use laravel::db;
use laravel::testing::prelude::*;

const LIST: &str = include_str!("../bin/sync-tables.txt");

/// Whose a row is, by the column that says so (`public` is the view of what anyone can see).
const KEYS: [&str; 5] = ["user_id", "owner_id", "trip_id", "route_id", "public"];

/// Columns that refer to a row whose number is made anew here, and that `bin/sql/account-apply.sql` finds again.
const FOUND_AGAIN: [(&str, &str); 2] = [
    ("contributed_routes", "latest_version"),
    ("contributed_routes", "published_version"),
];

/// The list as the scripts read it: the first words of each line that is not a comment.
struct List {
    /// What happens to each table.
    fates: BTreeMap<&'static str, &'static str>,
    /// The key of each copied one.
    keys: BTreeMap<&'static str, &'static str>,
    left_out: BTreeSet<(&'static str, &'static str)>,
}

fn list() -> List {
    let mut list = List {
        fates: BTreeMap::new(),
        keys: BTreeMap::new(),
        left_out: BTreeSet::new(),
    };
    for line in LIST.lines().filter(|line| !line.is_empty() && !line.starts_with('#')) {
        let mut words = line.split_whitespace();
        let (fate, name) = (words.next().unwrap(), words.next().unwrap_or_default());
        match fate {
            "copied" => {
                let key = words.next().unwrap_or_default();
                assert!(
                    KEYS.contains(&key),
                    "bin/sync-tables.txt: whose is a row of {name}? One of {KEYS:?}"
                );
                list.keys.insert(name, key);
            }
            "left-out" => {
                assert!(
                    list.left_out.insert(name.split_once('.').unwrap()),
                    "{name} is listed twice"
                );
                continue;
            }
            "kept" | "routes" | "machinery" => {}
            _ => panic!("bin/sync-tables.txt: there is no {fate}, in: {line}"),
        }
        assert!(
            list.fates.insert(name, fate).is_none(),
            "bin/sync-tables.txt lists {name} twice"
        );
    }
    list
}

/// The one text column of a query, each value once.
macro_rules! names {
    ($sql:literal) => {
        db::query!($sql)
            .select_as::<String>()
            .await?
            .into_iter()
            .collect::<BTreeSet<String>>()
    };
}

#[laravel::test]
async fn every_table_is_in_the_list_with_what_a_copy_does_with_it(app: Application) -> laravel::Result<()> {
    // Not ours: PostGIS' coordinate systems, and the mark the test harness leaves in its copy.
    let tables = names!(
        "SELECT tablename::text FROM pg_tables
          WHERE schemaname = 'public' AND tablename NOT IN ('spatial_ref_sys', 'refreshed_database')"
    );
    let columns =
        names!("SELECT table_name || '.' || column_name FROM information_schema.columns WHERE table_schema = 'public'");
    let list = list();

    let undecided: Vec<_> = tables
        .iter()
        .filter(|table| !list.fates.contains_key(table.as_str()))
        .collect();
    assert!(
        undecided.is_empty(),
        "does make sync-prod copy these? Add each to bin/sync-tables.txt (its first lines say how): {undecided:?}"
    );
    let gone: Vec<_> = list
        .fates
        .keys()
        .filter(|name| !tables.contains(**name) && list.keys.get(*name) != Some(&"public"))
        .collect();
    assert!(
        gone.is_empty(),
        "bin/sync-tables.txt names tables there are none of: {gone:?}"
    );
    let keys = list
        .keys
        .iter()
        .map(|(table, key)| (*table, *key))
        .filter(|(_, key)| *key != "public");
    for (table, column) in keys.chain(list.left_out.iter().copied()) {
        assert!(
            columns.contains(&format!("{table}.{column}")),
            "bin/sync-tables.txt: there is no {table}.{column}"
        );
    }
    let _ = app;
    Ok(())
}

/// A number of another account, or of a row that stays behind, would point at somebody else here.
#[laravel::test]
async fn a_copied_table_refers_to_nothing_that_stays_behind(app: Application) -> laravel::Result<()> {
    let references = names!(
        "SELECT c.conrelid::regclass || ' ' || a.attname || ' ' || c.confrelid::regclass
           FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
          WHERE c.contype = 'f' AND a.attname <> 'id'"
    );
    let transactions = names!(
        "SELECT table_name || ' ' || column_name || ' ' || udt_name FROM information_schema.columns
          WHERE table_schema = 'public' AND udt_name IN ('xid8', 'pg_snapshot')"
    );
    let list = list();
    let is_copied = |table: &str| list.fates.get(table) == Some(&"copied");

    for reference in references.union(&transactions) {
        let [table, column, target] = reference.split(' ').collect::<Vec<_>>()[..] else {
            unreachable!()
        };
        let settled = list.keys.get(table) == Some(&column)
            || list.left_out.contains(&(table, column))
            || FOUND_AGAIN.contains(&(table, column));
        assert!(
            !is_copied(table) || settled,
            "{table}.{column} means something in one database only ({target}): name it as left-out in bin/sync-tables.txt, \
             or find its row again in bin/sql/account-apply.sql"
        );
        // `make sync-prod ARGS=--restore` empties what the backup holds by name, and may not reach further.
        let in_backup = |table: &str| matches!(list.fates.get(table), Some(&"copied" | &"kept"));
        assert!(
            in_backup(table) || !in_backup(target) || !list.fates.contains_key(table),
            "{table} refers to {target}, which is in the backup of make sync-prod, and so {table} must be: list it as kept or copied"
        );
    }
    let _ = app;
    Ok(())
}
