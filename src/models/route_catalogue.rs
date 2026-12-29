//! The national trail catalogue's records (`docs/route-catalogue.md`, "Staged generations"): candidate
//! generations, the attempts that made them, the public identities and the questions about them. They are public
//! data and refer to no account.
//!
//! Only what is read as a whole row is a model. The segments, their parts and the entries are written and read
//! by set-based SQL (`support::route_catalogue::stage`), and the geometry is never loaded into a model.
//! **Which generation visitors see is `support::route_catalogue::publish`'s to say, and nothing here.**

use laravel::db::{self, FromRow};
use laravel::model::model;
use laravel::str::Uuid;
use laravel::time::Timestamp;

use crate::support::route_catalogue::{SOURCE, questions};

/// One complete candidate copy of the publication. It does not change once it is there.
#[model]
pub struct RouteGeneration {
    pub id: u64,
    pub source: String,
    /// The digest of the archive it was made from.
    pub sha256: String,
    pub parser_version: i32,
    /// The generation it was compared with.
    pub baseline_id: Option<u64>,
    /// The provider's notice: who to credit, under which licence, and where the data is from.
    pub attribution: String,
    pub licence_url: String,
    pub source_url: String,
    pub segment_count: i32,
    pub point_count: i32,
    pub rejected_count: i32,
    /// True-or-false fields that said neither, and are NULL on their segments.
    pub unknown_flag_count: i32,
    pub route_count: i32,
    /// Route and segment, each once.
    pub edge_count: i32,
    pub entry_count: i32,
    /// Entries without a maintainer or a number, in no route.
    pub incomplete_entry_count: i32,
    pub staged_at: Timestamp,
}

/// A route of one generation. Its maintainer and number are internal and not read.
#[derive(Debug, Clone, FromRow)]
pub struct GenerationRoute {
    /// Unique within the generation only.
    pub id: i32,
    pub identity_id: i64,
    /// What clients may know it by.
    pub public_id: Uuid,
    /// 0 foot, 1 ski, 2 cycle, 3 other (`gml::Family::ALL`).
    pub family: i16,
    /// Its canonical hash: segments, what they are and what its entries say.
    pub content_hash: Vec<u8>,
    pub feature_count: i32,
}

impl RouteGeneration {
    /// The newest candidate, whether or not anyone would publish it.
    pub async fn latest() -> laravel::Result<Option<RouteGeneration>> {
        RouteGeneration::query()
            .filter(RouteGeneration::source.eq(SOURCE.to_owned()))
            .order_by(RouteGeneration::id.desc())
            .first()
            .await
    }

    /// Its routes, in the order of their ids.
    pub async fn routes(&self) -> laravel::Result<Vec<GenerationRoute>> {
        let id = self.id.cast_signed();

        db::query!(
            "SELECT g.id, g.identity_id, i.public_id, g.family, g.content_hash, g.feature_count
               FROM route_groups g
               JOIN route_identities i ON i.id = g.identity_id
              WHERE g.generation_id = {id}
              ORDER BY g.id"
        )
        .select_as::<GenerationRoute>()
        .await
    }

    /// The questions of identity about its routes, oldest first: those that wait for a person
    /// ([`RouteIdentityQuestion::waiting`]) and those that have been answered.
    pub async fn questions(&self) -> laravel::Result<Vec<RouteIdentityQuestion>> {
        let id = self.id.cast_signed();

        db::query!(
            "SELECT q.id, q.kind, q.baseline_id, q.identity_id, l.group_id, q.shared_features,
                    NOT EXISTS (SELECT 1 FROM route_identity_answers a WHERE a.question_id = q.id) AS waiting,
                    g.identity_id <> q.identity_id
                        AND coalesce((SELECT a.same_route FROM route_identity_answers a
                                       WHERE a.question_id = q.id ORDER BY a.id DESC LIMIT 1), false)
                        AS yes_not_applied
               FROM route_generation_questions l
               JOIN route_identity_questions q ON q.id = l.question_id
               JOIN route_groups g ON g.generation_id = l.generation_id AND g.id = l.group_id
              WHERE l.generation_id = {id}
              ORDER BY q.id"
        )
        .select_as::<RouteIdentityQuestion>()
        .await
    }
}

/// One run that set out to stage a generation. A run that was killed stays `running`.
#[model]
pub struct RouteImportAttempt {
    pub id: u64,
    pub source: String,
    /// `running`, `staged` or `failed`.
    pub outcome: String,
    /// A reason code of a failed run.
    pub reason: Option<String>,
    /// The generation it made. It stays when that generation is removed, so that the change ledger can be tied
    /// to the digest below.
    pub generation_id: Option<u64>,
    /// `feed` or `file`.
    pub origin: Option<String>,
    pub sha256: Option<String>,
    pub archive_bytes: Option<i64>,
    /// The feed's and the archive's own words, kept as published.
    pub feed_updated: Option<String>,
    pub entry_updated: Option<String>,
    pub entry_published: Option<String>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub downloaded_at: Option<String>,
    pub started_at: Timestamp,
    pub finished_at: Option<Timestamp>,
}

/// A question of identity about a route of a generation: is the route, with this key and content, that identity?
/// Until a person answers, a route in doubt by `weak_continuity` has the identity asked about. Any other has what it
/// would have without that one: the one it kept, that of a withdrawn route it is exactly, or one of its own.
///
/// The question is one durable record for its baseline: every candidate compared with that one, and in the same
/// doubt about the same route, shows the same `id`.
#[derive(Debug, Clone, FromRow)]
pub struct RouteIdentityQuestion {
    pub id: i64,
    /// Why it was first asked: `reused_number`, `returned`, `renumbered`, `maintainer_changed`, `rekeyed`,
    /// `split`, `merge` or `weak_continuity`.
    pub kind: String,
    /// The generation it is asked against. An answer counts for candidates compared with that one alone.
    pub baseline_id: i64,
    /// The identity asked about.
    pub identity_id: i64,
    /// The route in this generation.
    pub group_id: i32,
    /// Segments in common when it was first asked.
    pub shared_features: i32,
    /// Whether nobody has answered.
    pub waiting: bool,
    /// Whether the last answer is a yes and the route has another identity in this generation: a newer yes has the
    /// route or the identity, or the answer came after the generation was staged.
    pub yes_not_applied: bool,
}

impl RouteIdentityQuestion {
    /// Records that the route is that identity. **It replaces the one the route has kept, if any**, which is then
    /// withdrawn unless a yes gives it to another route. No generation changes: the answer applies to the next
    /// candidate staged against the same baseline, so stage again. `reference` says who decided and on what.
    pub async fn confirm(&self, reference: &str) -> laravel::Result<()> {
        self.answer(true, reference).await
    }

    /// Records that the route is **not** that identity: staged again, it has what it would have without it (the one
    /// it kept, that of a withdrawn route it is exactly, or one of its own). `reference` as in
    /// [`RouteIdentityQuestion::confirm`].
    pub async fn decline(&self, reference: &str) -> laravel::Result<()> {
        self.answer(false, reference).await
    }

    /// Adds an answer, as [`questions::answer`] does for every caller: under the catalogue's lock, with a
    /// reference, and only while it can still count. Earlier ones are never touched: the last one counts.
    async fn answer(&self, same: bool, reference: &str) -> laravel::Result<()> {
        Ok(questions::answer(self.id, same, reference).await?)
    }
}
