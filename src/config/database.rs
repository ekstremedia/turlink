use laravel::config::database::{ConnectionConfig, Database};
use laravel::config::{self, Env};

#[config::section]
fn database(env: &Env) -> Database {
    let mut database = Database::from_env(env);
    let publishing = super::updates::configured_broker(&config::Config::from_env(env)).is_some();

    let friend_mail = super::friend_mail::enabled(env);

    database
        .add_connection(
            "postgres",
            // The map reads (`models::trip_line`, `models::trip_cell`) filter by a view that is a different
            // box every time, and PostgreSQL cannot know how selective one is while it is a parameter. After
            // five runs it switches to a plan made for no box at all, and for the friends' lines that plan was
            // 30 times slower (200 ms against 7 ms by `EXPLAIN`). A plan made for the
            // values at hand costs well under a millisecond to make, so every query gets one: the setting the
            // framework's own documentation gives for skewed and spatial reads.
            ConnectionConfig::new("postgres://postgres@127.0.0.1/laravel")
                .initialize("SET plan_cache_mode = 'force_custom_plan'")
                .initialize(if publishing {
                    "SET turlink.updates = 'on'"
                } else {
                    "SET turlink.updates = 'off'"
                })
                .initialize(if friend_mail {
                    "SET turlink.friend_mail = 'on'"
                } else {
                    "SET turlink.friend_mail = 'off'"
                }),
        )
        .apply_env(env);

    database
}
