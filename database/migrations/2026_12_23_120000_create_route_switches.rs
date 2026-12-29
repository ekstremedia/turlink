//! The operator's two switches of the route catalogue (`docs/route-catalogue.md`, "Switches"): imports, and new
//! starts of Follow. Beside them `routes:close` takes the whole catalogue out of public view, which a publication
//! records.
//!
//! One row for each turn of a switch, **only ever added to**, with who decided it. The last row of a switch is its
//! state; a switch without rows is on. It is read at every request and never kept with a publication, so a turn
//! holds at once, also for a generation that is published already or rolled back to. It belongs to no generation and
//! refers to no account.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE route_switch_events (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            source text NOT NULL,
            switch text NOT NULL CHECK (switch IN ('imports', 'follow')),
            is_off boolean NOT NULL,
            reference text NOT NULL,
            made_at timestamp(3) with time zone NOT NULL DEFAULT now()
        )",
        "CREATE INDEX route_switch_events_by_switch ON route_switch_events (source, switch, id)",
        "CREATE TRIGGER kept BEFORE UPDATE OR DELETE ON route_switch_events
         FOR EACH ROW EXECUTE FUNCTION route_reviews_are_kept()",
    ] {
        tx.query(statement).statement().await?;
    }

    Ok(())
}
