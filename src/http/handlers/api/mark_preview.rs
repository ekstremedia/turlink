//! Opt-in local replay eligibility for a trip the viewer already has permission to read.
//! A reservation alone is insufficient. Its saved finish revision must still match this owner's walk.

use std::fs::File;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

use rustix::fs::{Mode, OFlags, open};
use serde_json::Value;

use crate::models::Trip;
use crate::support::dev_site;

// Match bin/agent/dev-friend.mjs and mark-history.mjs. Never read a larger state or lock a larger track.
const MAX_BYTES: u64 = 1024 * 1024;
const MAX_POINTS: i32 = 2300;
const WALKS: [&str; 3] = ["loop", "out-and-back", "private"];

/// Only an authorized friend GET on the local web mount can ask about a reservation.
pub(super) async fn eligible(trip: &Trip, host: Option<&str>) -> bool {
    if trip.ended_at.is_none() || !(2..=MAX_POINTS).contains(&trip.point_count) {
        return false;
    }
    let config = laravel::config();
    let app = &config.app;
    let origin = app.url.strip_suffix('/').unwrap_or(&app.url);
    let Some(port) = dev_site::port(app.env.as_str(), origin, host) else {
        return false;
    };
    let path = app.base_path.join(".env.mark-state");
    let Ok(Some(state)) = tokio::task::spawn_blocking(move || read_private(&path)).await else {
        return false;
    };
    matches_reservation(
        &state,
        origin,
        port,
        trip.user_id,
        &trip.uuid.to_string(),
        trip.point_count,
        &trip.revision(),
    )
}

fn read_private(path: &Path) -> Option<Value> {
    let file = File::from(
        open(
            path,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .ok()?,
    );
    let meta = file.metadata().ok()?;
    if !meta.is_file()
        || meta.nlink() != 1
        || meta.uid() != rustix::process::geteuid().as_raw()
        || meta.mode() & 0o7777 != 0o600
        || meta.len() > MAX_BYTES
    {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 != meta.len() {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

fn matches_reservation(
    state: &Value,
    origin: &str,
    port: u16,
    account: u64,
    uuid: &str,
    count: i32,
    revision: &str,
) -> bool {
    let entry = &state[origin];
    let Some(fixtures) = entry["fixtures"].as_object() else {
        return false;
    };
    if ["localhost", "127.0.0.1"]
        .iter()
        .filter(|host| state.get(format!("http://{host}:{port}")).is_some())
        .count()
        != 1
        || entry["fixtureVersion"] != 1
        || entry["accountId"] != account
        || entry.get("registrationPending").is_some()
        || entry.get("reset").is_some()
        || fixtures.len() != WALKS.len()
        || !WALKS.iter().all(|key| fixtures.contains_key(*key))
        || fixtures.values().any(|walk| walk.get("replacing").is_some())
    {
        return false;
    }
    let mut selected = fixtures.values().filter(|walk| walk["uuid"] == uuid);
    selected.next().is_some_and(|walk| {
        walk["phase"] == "finished"
            && walk["revision"] == revision
            && walk["nextSeq"] == count
            && walk.get("pendingThrough").is_none()
    }) && selected.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_one_current_finished_reservation_qualifies() {
        let origin = "http://localhost:15849";
        let walk = json!({"uuid":"synthetic","phase":"finished","nextSeq":5,"revision":"original"});
        let saved = json!({origin: {"accountId":12,"fixtureVersion":1,
            "fixtures":{"loop":walk,"out-and-back":{"uuid":"second"},"private":{"uuid":"third"}}}});
        let valid = |state: &Value| matches_reservation(state, origin, 15849, 12, "synthetic", 5, "original");
        assert!(valid(&saved));
        assert!(!matches_reservation(
            &saved,
            origin,
            15849,
            13,
            "synthetic",
            5,
            "original"
        ));
        assert!(!matches_reservation(&saved, origin, 15849, 12, "manual", 5, "original"));
        assert!(!matches_reservation(
            &saved,
            origin,
            15849,
            12,
            "synthetic",
            5,
            "edited"
        ));
        for path in ["registrationPending", "reset"] {
            let mut pending = saved.clone();
            pending[origin][path] = json!(true);
            assert!(!valid(&pending));
        }
        for path in ["phase", "revision", "replacing", "pendingThrough", "nextSeq"] {
            let mut pending = saved.clone();
            pending[origin]["fixtures"]["loop"][path] = json!(null);
            assert!(!valid(&pending));
        }
        let mut ambiguous = saved.clone();
        ambiguous["http://127.0.0.1:15849"] = saved[origin].clone();
        assert!(!valid(&ambiguous));
    }
}
