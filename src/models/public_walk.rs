//! A live walk behind a public link, for anybody who has the link. It shows what the recorder has approved for display
//! ([`live_projection`](super::live_projection)), and of that only what the owner chose. The measurements are stored
//! with each chunk of the trail. The browser adds up the chunks it shows, so that a hidden gap is never counted.

use super::{ApiToken, TripPolicy};
use laravel::cache;
use laravel::db;
use laravel::hash::{self, PasswordHash};
use laravel::prelude::*;
use laravel::rate_limit::{self, Limit};
use laravel::str::Uuid;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;
use turlink_core::{Fix, compute_stats, trip_from_fixes};

// What a public link can show, one bit for each choice. `public_mask` is the sum of those the owner made, and 0 is no
// link. The browser and the apps send the same numbers (`docs/app-api.md`, "Public live walks"), and SQL compares with
// them as they are.

/// The simplified trail.
pub(super) const TRAIL: i32 = 1;
/// The last position.
pub(super) const POSITION: i32 = 2;
/// Distance, time, ascent and descent, height and speed.
pub(super) const SUMMARY: i32 = 4;
/// The graphs of height and speed.
pub(super) const GRAPHS: i32 = 8;
/// The owner's name.
pub(super) const NAME: i32 = 16;
/// The owner's username.
pub(super) const USERNAME: i32 = 32;
/// A picture for link previews. It draws the trail, so it needs [`TRAIL`] as well.
pub(super) const PICTURE: i32 = 64;

/// A link must show at least one of these.
pub(super) const WALK: i32 = TRAIL | POSITION | SUMMARY | GRAPHS;
/// These two need measurements stored with each chunk.
pub(super) const MEASURED: i32 = SUMMARY | GRAPHS;
/// Every bit there is.
pub(super) const ALL: i32 = WALK | NAME | USERNAME | PICTURE;

/// The summary and the graphs of one chunk's `line`, each null unless `mask` asks for it. `previous` is the point
/// before it, when the line continues from there.
pub(super) fn measure(line: &[Fix], previous: Option<Fix>, mask: i32) -> (Value, Value) {
    if mask & MEASURED == 0 {
        return (Value::Null, Value::Null);
    }
    let mut points = Vec::with_capacity(line.len() + 1);
    if let Some(point) = previous {
        points.push(point);
    }
    points.extend_from_slice(line);
    let stats = compute_stats(&trip_from_fixes(&points));
    let mut measures = Value::Null;
    let mut graphs = Value::Null;
    if mask & SUMMARY != 0
        && let Some(totals) = stats.totals
    {
        let last = stats.segments.last().map(|s| &s.series);
        let speed = last
            .and_then(|s| s.speed_ms.as_ref())
            .and_then(|v| v.last())
            .copied()
            .flatten();
        measures = json!({"distance":totals.distance_m,"duration":totals.duration_s,
                "moving":totals.moving_time_s,"up":totals.ascent_m,"down":totals.descent_m,
                "height":line.last().and_then(|p|p.ele),"speed":speed});
    }
    if mask & GRAPHS != 0 {
        graphs = json!(
            stats
                .segments
                .iter()
                .map(|part| {
                    let series = &part.series;
                    // The core counts the distance from the start of the line it is given. Each segment is sent from
                    // zero, and the viewer puts them after each other, so that a hidden gap has no length.
                    let offset = series.distance_m.first().copied().unwrap_or_default();
                    let n = series.distance_m.len();
                    (0..n)
                        .filter(|i| i % 8 == 0 || i + 1 == n)
                        .map(|i| {
                            json!([
                                series.distance_m[i] - offset,
                                series.ele_m.as_ref().and_then(|v| v[i]),
                                series.speed_ms.as_ref().and_then(|v| v[i])
                            ])
                        })
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>()
        );
    }
    (measures, graphs)
}

/// How long a tab is counted after it last asked. It asks every five seconds, so it may miss two.
const TAB_SECONDS: i64 = 15;
/// The most tabs counted for one link, so that a client with a new id in every request cannot make the work grow.
const TAB_LIMIT: usize = 1_000;

/// How many tabs watch a link now, with `viewer`, the tab that asks. `None` when the cache fails or is too slow.
///
/// They are counted under the link's `nonce`, so both forms of the link share the count, and a link made after a stop
/// begins at zero. The cache holds only hashes of the tabs' ids.
pub(super) async fn viewers(nonce: &str, viewer: Option<Uuid>) -> Option<usize> {
    let key = format!("public-walk:{}", ApiToken::hash(nonce));
    let count = async || -> laravel::Result<usize> {
        let mut tabs: HashMap<String, i64> = cache::get(&key).await?.unwrap_or_default();
        let now = laravel::now().timestamp().as_millisecond();
        tabs.retain(|_, until| *until > now);
        if let Some(tab) = viewer {
            let id = ApiToken::hash(&format!("{nonce}:{tab}"));
            if tabs.len() < TAB_LIMIT || tabs.contains_key(&id) {
                tabs.insert(id, now + TAB_SECONDS * 1_000);
                cache::put(&key, &tabs, TAB_SECONDS.seconds()).await?;
            }
        }
        Ok(tabs.len())
    };
    let lookup = async {
        if viewer.is_none() {
            return count().await;
        }
        cache::lock(&format!("{key}:lock"), 1.seconds())?
            .between_attempts(4.milliseconds())
            .block(24.milliseconds())
            .get(count)
            .await
    };
    // A busy or unreachable cache must not hold up the live display or invent a zero.
    tokio::time::timeout(Duration::from_millis(50), lookup).await.ok()?.ok()
}

/// Keep a protected code out of reach of older servers that know only plain digests.
pub(super) fn link_digest(code: &str, protected: bool) -> String {
    let digest = ApiToken::hash(code);
    if protected { format!("locked:{digest}") } else { digest }
}

/// Exactly one of the indexed columns can match a well-formed code.
struct Link {
    legacy: Option<String>,
    short: Option<String>,
}

impl Link {
    fn checked(code: &str, protected: bool) -> laravel::Result<Self> {
        let short = code.len() == 22
            && code
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'));
        let legacy = code.len() == 64 && code.bytes().all(|c| c.is_ascii_hexdigit());
        laravel::abort_if(!short && !legacy, 404)?;
        Ok(Self {
            legacy: legacy.then(|| link_digest(code, protected)),
            short: short.then(|| link_digest(code, protected)),
        })
    }
}

fn token_key(token: &str) -> String {
    format!("live-access:{}", ApiToken::hash(token))
}

impl TripPolicy {
    /// Unlock this publication only. Both versions of its link share one attempt limit. An expired or replaced
    /// publication cannot be read even if a successful password check was still in flight when it ended.
    pub(crate) async fn unlock_walk(code: &str, password: &str) -> laravel::Result<String> {
        let Link { legacy, short } = Link::checked(code, true)?;
        #[derive(db::FromRow)]
        struct Locked {
            public_nonce: String,
            public_password_hash: PasswordHash,
        }
        let link = db::query!(
            "SELECT s.public_nonce, s.public_password_hash
             FROM live_sources s JOIN trips t ON t.id = s.trip_id JOIN users u ON u.id = t.user_id
             WHERE (s.public_digest = {legacy} OR s.public_short_digest = {short})
                AND s.public_password_hash IS NOT NULL AND s.public_mask <> 0 AND s.verified_next_seq = t.next_seq
                AND t.ended_at IS NULL AND u.banned_at IS NULL
                AND s.grant_until > statement_timestamp() AND s.source_until > statement_timestamp()"
        )
        .select_one_as::<Locked>()
        .await?
        .or_abort(404)?;
        let key = format!("live-unlock:{}", ApiToken::hash(&link.public_nonce));
        rate_limit::attempt(&key, Limit::per_minute(10)).await??;
        laravel::abort_if(!hash::check(password, &link.public_password_hash).await, 401)?;
        rate_limit::clear(&key).await?;
        let token = laravel::str::random(64);
        cache::put(&token_key(&token), &link.public_nonce, 8.hours()).await?;
        Ok(token)
    }

    /// The walk behind the link `code`. A locked link asks for its password with a 401 and reads no chunks.
    /// One statement checks the current grant and the unlocked publication while reading only approved fields.
    pub(crate) async fn public_walk(
        code: &str,
        access: Option<&str>,
        since: Option<i64>,
        viewer: Option<Uuid>,
    ) -> laravel::Result<Value> {
        let Link {
            legacy: digest,
            short: short_digest,
        } = Link::checked(code, false)?;
        let Link {
            legacy: locked,
            short: locked_short,
        } = Link::checked(code, true)?;
        let unlocked: Option<String> = match access {
            Some(token) if token.len() == 64 && token.bytes().all(|b| b.is_ascii_alphanumeric()) => {
                cache::get(&token_key(token)).await?
            }
            _ => None,
        };
        #[derive(db::FromRow)]
        struct Display {
            public_nonce: String,
            payload: Option<Value>,
        }
        // The bits in the SQL are those named above: 1 trail, 2 position, 4 summary, 8 graphs, 16 name, 32 username. 13
        // is the trail, the summary and the graphs, which is what a chunk holds.
        let display = db::query!(
            "SELECT s.public_nonce, CASE WHEN s.public_password_hash IS NULL OR s.public_nonce = {unlocked}
              THEN jsonb_strip_nulls(jsonb_build_object(
                'server_ms', floor(extract(epoch FROM statement_timestamp()) * 1000),
                'valid_until_ms', floor(extract(epoch FROM least(s.grant_until, s.source_until,
                    statement_timestamp() + interval '15 seconds')) * 1000),
                'version', s.projection_version,
                -- Each renewal gives a link that waits 30 minutes, so this is when the recorder was last heard.
                'silent_since_ms', CASE WHEN s.public_waits
                    AND s.source_until < statement_timestamp() + interval '29 minutes'
                    THEN floor(extract(epoch FROM s.source_until - interval '30 minutes') * 1000) END,
                'name', CASE WHEN (s.public_mask & 16) <> 0 THEN u.name END,
                'username', CASE WHEN (s.public_mask & 32) <> 0 THEN u.username END,
                'position', CASE WHEN (s.public_mask & 2) <> 0 THEN s.position END,
                'reset', NOT (d.same OR d.delta),
                'public_route', CASE WHEN NOT (d.same OR d.delta) THEN s.public_route END,
                'replace_last', d.delta AND s.replace_last,
                'chunks', coalesce((SELECT jsonb_agg(jsonb_build_object(
                       'path', CASE WHEN (s.public_mask & 1) <> 0 THEN c.display END,
                       'stats', CASE WHEN (s.public_mask & 4) <> 0 THEN c.measures END,
                       'graphs', CASE WHEN (s.public_mask & 8) <> 0 THEN c.graphs END) ORDER BY c.part)
                     FROM live_chunks c WHERE c.trip_id = s.trip_id AND NOT d.same
                         AND (s.public_mask & 13) <> 0
                         AND c.part >= CASE WHEN d.delta THEN s.delta_part ELSE 0 END), '[]'::jsonb))) END AS payload
              FROM live_sources s JOIN trips t ON t.id = s.trip_id JOIN users u ON u.id = t.user_id
              CROSS JOIN LATERAL (SELECT ({since}::bigint = s.projection_version) IS TRUE AS same,
                ({since}::bigint = s.projection_version - 1 AND s.delta_part IS NOT NULL) IS TRUE AS delta) d
              WHERE (s.public_digest IN ({digest}, {locked}) OR s.public_short_digest IN ({short_digest}, {locked_short}))
                AND s.public_mask <> 0 AND s.verified_next_seq = t.next_seq
                AND t.ended_at IS NULL AND u.banned_at IS NULL
                AND s.grant_until > statement_timestamp() AND s.source_until > statement_timestamp()"
        )
        .select_one_as::<Display>()
        .await?
        .or_abort(404)?;
        let mut payload = display.payload.or_abort(401)?;
        if let Some(count) = viewers(&display.public_nonce, viewer).await {
            payload["public_viewers"] = json!(count);
        }
        Ok(payload)
    }

    /// What the preview picture at the address `id` shows, while the link is active. The `id` opens the picture alone,
    /// never the walk. One statement checks the permission and reads the trail.
    pub(crate) async fn walk_card(id: &str) -> laravel::Result<Option<Card>> {
        // 2 is the position, and 65 is the picture with the trail it needs.
        let row = db::query!(
            "SELECT jsonb_build_object(
                'blocks', coalesce((SELECT jsonb_agg(c.display ORDER BY c.part)
                    FROM live_chunks c WHERE c.trip_id = s.trip_id), '[]'::jsonb),
                'position', CASE WHEN (s.public_mask & 2) <> 0 AND s.position IS NOT NULL
                    THEN jsonb_build_array(s.position->'lon', s.position->'lat') END)
            FROM live_sources s JOIN trips t ON t.id = s.trip_id JOIN users u ON u.id = t.user_id
            WHERE s.public_preview = {id} AND s.public_password_hash IS NULL AND (s.public_mask & 65) = 65 AND s.verified_next_seq = t.next_seq
              AND t.ended_at IS NULL AND u.banned_at IS NULL
              AND s.grant_until > statement_timestamp() AND s.source_until > statement_timestamp()"
        )
        .scalar::<Value>()
        .await?;
        Ok(row.map(serde_json::from_value).transpose()?)
    }
}

/// What the picture for link previews is drawn from: the stored display alone, and the position only if the owner chose
/// to show it.
#[derive(serde::Deserialize)]
pub(crate) struct Card {
    blocks: Vec<CardBlock>,
    position: Option<(f64, f64)>,
}

#[derive(serde::Deserialize)]
struct CardBlock {
    join: bool,
    segments: Vec<Vec<(f64, f64)>>,
}

impl Card {
    /// The picture as a PNG. A chunk that joins the one before continues its line. Everywhere else the line is broken.
    pub(crate) fn render(self) -> Option<Vec<u8>> {
        let mut lines: Vec<Vec<_>> = Vec::new();
        for block in self.blocks {
            for (index, mut segment) in block.segments.into_iter().enumerate() {
                if index == 0
                    && block.join
                    && let Some(last) = lines.last_mut()
                {
                    last.append(&mut segment);
                } else {
                    lines.push(segment);
                }
            }
        }
        crate::support::walk_card::render(&lines, self.position).ok()
    }
}
