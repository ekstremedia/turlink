//! Trips: one recorded walk (`docs/app-api.md`, "Trips"). The device makes the `uuid`, so creating a trip is
//! repeatable; the rows go with the account (`ON DELETE CASCADE`).
//!
//! The row is the trip's summary and nothing heavier, so that a list of fifty is a single indexed read and a
//! batch of points can lock and fold it cheaply: the points are in `trip_points`, the simplified line in
//! `trip_lines`. Alongside the summary it keeps what the fold of the next batch starts from, so that a batch
//! never reads the points already stored: the number the server wants next (`next_seq`, which never goes
//! down), the first and the latest fix time, and the position of the last stored point.
//!
//! `distance_m`, `point_count` and `duration_s` are the running totals of a trip being recorded; the rest of
//! the totals are the core's numbers, written when the trip ends (and again when points arrive or are deleted
//! later), and `NULL` where the core cannot know them: an unknown number is absent, never `0`.
//!
//! Indexes: `uuid` is the lookup of every route; `(user_id, started_at, uuid)` serves the list, newest first;
//! `(user_id, updated_at)` serves what a second device asks for with `since`.

use laravel::db::Transaction;

pub async fn migrate(tx: &mut Transaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("trips", |table| {
            table.id();
            table.uuid("uuid").unique();
            table.foreign_id("user_id").constrained().cascade_on_delete();
            // Absent until the trip ends (the server names it from the tiles) or a person renames it.
            table.string("name").length(120).nullable();
            // A name a person typed is never replaced by the server's.
            table.boolean("name_typed").default(false);
            // The language the server names the trip in (`nb`, `nn`, `en` or `es`): what the request that
            // ended it said, kept so that the name made again when points arrive later is in it too.
            table.string("lang").length(2).default("nb");
            table.string("activity").length(20).default("walking");
            // UTC to the millisecond, as the device measured them.
            table.timestamp("started_at").precision(3);
            table.timestamp("ended_at").precision(3).nullable();
            // The device's offset from UTC when the trip began: it decides the day in the name.
            table.integer("utc_offset_s").default(0);

            table.integer("point_count").default(0);
            table.double("distance_m").default(0.0);
            table.double("duration_s").nullable().default(0.0);
            table.double("ascent_m").nullable();
            table.double("descent_m").nullable();
            table.double("highest_m").nullable();
            table.double("lowest_m").nullable();
            table.double("moving_time_s").nullable();
            table.double("pause_time_s").nullable();
            table.double("average_moving_speed_mps").nullable();

            // West, south, east, north in degrees; all four are NULL for a trip with no point yet.
            table.double("west").nullable();
            table.double("south").nullable();
            table.double("east").nullable();
            table.double("north").nullable();

            // The number after the highest `seq` ever stored: the batch numbering of `POST trips/{uuid}/points`.
            table.integer("next_seq").default(0);
            // The earliest and the latest fix time (UTC ms) of the stored points, and where the last one is.
            table.big_integer("first_fix_ms").nullable();
            table.big_integer("last_fix_ms").nullable();
            table.double("last_lat").nullable();
            table.double("last_lon").nullable();

            table.timestamps();

            // `uuid` is the tie-break of the list's order and of its cursor, so that a page is read straight off
            // the index with nothing left to sort.
            table.index(["user_id", "started_at", "uuid"]);
            table.index(["user_id", "updated_at"]);
        })
        .await?;

    tx.query("ALTER TABLE trips ADD CONSTRAINT trips_next_seq_range CHECK (next_seq >= 0)")
        .statement()
        .await?;

    Ok(())
}
