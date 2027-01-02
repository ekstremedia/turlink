//! Suggested changes to a walker's published route, side by side. A suggestion is a list of changes
//! (`support::route_changes`) that is never rewritten. How each one stands is worked out when somebody asks, against what
//! is published then.

use laravel::db::{self, Json};
use laravel::str::Uuid;
use laravel::time::Timestamp;
use serde::Deserialize;
use serde_json::{Value, json};

use super::Locale;
use super::community::change_summary;
use super::route_changes::{self, As, Change, Field, Place, Stand, Take, between, judge, make};

/// The most of a history text, which is the sender's own limit too.
const HISTORY_CHARS: usize = 1000;

/// A suggestion as it is stored, beside the published route.
#[derive(db::FromRow)]
struct Row {
    id: i64,
    route: Uuid,
    owner: Option<i64>,
    sender: Option<i64>,
    username: Option<String>,
    status: String,
    changes: Json<Vec<Value>>,
    overview: Option<Json<Overview>>,
    editor: Option<String>,
    note: String,
    reason: Option<String>,
    locale: String,
    terms: String,
    accepted_at: Timestamp,
    reviewed_at: Option<Timestamp>,
    created_at: Timestamp,
    base_revision: i64,
    version: i64,
    revision: i64,
    preview: Value,
    steps: Json<Vec<Value>>,
    snapshot: Option<Value>,
    line: Option<String>,
}

/// What a new line, or another way to end it, gives. Worked out once, when the suggestion is sent.
#[derive(Clone, Deserialize)]
pub(crate) struct Overview {
    preview: Value,
    distance_m: Value,
    ascent_m: Value,
    checks: Value,
}

/// A suggestion held against the route as it is published now.
pub(crate) struct Held {
    pub id: i64,
    pub route: Uuid,
    /// Whose route it is, until the account is gone.
    pub owner: Option<i64>,
    /// Who sent it, until the account is gone.
    pub sender: Option<i64>,
    pub username: Option<String>,
    pub status: String,
    /// What it changes. Without a new line when only the outline was read.
    changes: Vec<Change>,
    /// All that it changes, for whoever may see the suggestion. A new line is in the route beside it, so here it is only
    /// the digest of the old one.
    pub outline: Value,
    overview: Option<Overview>,
    /// The name that the sender signs the change with in public. An owner's own new version has none.
    pub editor: Option<String>,
    pub note: String,
    pub reason: Option<String>,
    pub locale: String,
    pub terms: String,
    pub accepted_at: Timestamp,
    pub reviewed_at: Option<Timestamp>,
    pub created_at: Timestamp,
    /// The revision it was made from.
    pub base_revision: i64,
    /// The published version and its number.
    pub version: i64,
    pub revision: i64,
    /// The published overview of the line.
    preview: Value,
    /// The published route. Without its line when only the outline was read.
    pub now: Value,
    since: Vec<Vec<Change>>,
    /// How each change stands, in the order they were sent.
    pub stands: Vec<Stand>,
}

/// What of the routes is read.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Read {
    /// Everything but the lines, for lists and mails.
    Outline,
    Whole,
}

/// The suggestions with these numbers whose route is public and whose sender is not banned.
pub(crate) async fn read(ids: &[i64], read: Read) -> laravel::Result<Vec<Held>> {
    let whole = read == Read::Whole;
    let ids = json!(ids);
    // The route's history since the base, each revision without its line. A line is compared here when it is not read.
    // The ids are an array, for the database takes a subquery of them for many rows and reads the whole table.
    db::query!(
        "SELECT s.id, s.route_id AS route, r.owner_id AS owner, s.submitted_by AS sender, e.username, s.status,
                CASE WHEN {whole} THEN s.changes ELSE s.outline END AS changes,
                s.overview, s.editor, s.note, s.reason, s.locale, s.terms, s.accepted_at, s.reviewed_at, s.created_at,
                s.base_revision, v.id AS version, v.revision, v.preview,
                (SELECT jsonb_agg(x.metadata ORDER BY x.revision) FROM contributed_route_versions x
                  WHERE x.route_id = s.route_id AND x.status = 'accepted'
                    AND x.revision BETWEEN least(s.base_revision, v.revision) AND v.revision) AS steps,
                CASE WHEN {whole} THEN v.snapshot END AS snapshot,
                CASE WHEN NOT {whole} AND s.outline @> '[{{\"line\":{{}}}}]' THEN
                    CASE WHEN b.id = v.id OR b.snapshot->'segments' = v.snapshot->'segments' THEN 'fits'
                         WHEN s.changes @> jsonb_build_array(jsonb_build_object('line',
                                  jsonb_build_object('after', v.snapshot->'segments'))) THEN 'done'
                         ELSE 'collides' END
                END AS line
           FROM route_suggestions s JOIN public_contributed_routes p ON p.route_id = s.route_id
           JOIN contributed_routes r ON r.id = s.route_id JOIN contributed_route_versions v ON v.id = p.id
           LEFT JOIN contributed_route_versions b ON b.route_id = s.route_id AND b.revision = s.base_revision
                AND b.status = 'accepted'
           LEFT JOIN users e ON e.id = s.submitted_by
          WHERE s.id = ANY(ARRAY(SELECT value::bigint FROM jsonb_array_elements_text({ids}::jsonb))) AND e.banned_at IS NULL
          ORDER BY s.id"
    )
    .select_as::<Row>()
    .await?
    .into_iter()
    .map(Held::new)
    .collect()
}

/// The one suggestion, or nothing as in [`read`].
pub(crate) async fn find(id: i64, whole: Read) -> laravel::Result<Option<Held>> {
    Ok(read(&[id], whole).await?.pop())
}

impl Held {
    fn new(row: Row) -> laravel::Result<Self> {
        let mut steps = row.steps.0;
        let since = steps
            .windows(2)
            .map(|pair| between(&pair[0], &pair[1], &Field::all()))
            .collect::<laravel::Result<Vec<_>>>()?;
        let now = row.snapshot.or_else(|| steps.pop()).unwrap_or_default();
        let (mut line_at, mut outline) = (None, Vec::with_capacity(row.changes.0.len()));
        let mut changes = Vec::with_capacity(row.changes.0.len());
        for (i, change) in row.changes.0.into_iter().enumerate() {
            outline.push(match change.get("line") {
                Some(line) => json!({"line": {"before": line["before"]}}),
                None => change.clone(),
            });
            if row.line.is_some() && change.get("line").is_some() {
                line_at = Some(i);
            } else {
                changes.push(serde_json::from_value(change)?);
            }
        }
        let mut stands = judge(&changes, &now, &since)?;
        if let Some(i) = line_at {
            let stand = match row.line.as_deref() {
                Some("fits") => Stand::Fits,
                Some("done") => Stand::Done,
                _ => Stand::Collides {
                    now: Value::Null,
                    both: false,
                },
            };
            stands.insert(i, stand);
        }
        Ok(Self {
            id: row.id,
            route: row.route,
            owner: row.owner,
            sender: row.sender,
            username: row.username,
            status: row.status,
            changes,
            outline: Value::Array(outline),
            overview: row.overview.map(|Json(overview)| overview),
            editor: row.editor,
            note: row.note,
            reason: row.reason,
            locale: row.locale,
            terms: row.terms,
            accepted_at: row.accepted_at,
            reviewed_at: row.reviewed_at,
            created_at: row.created_at,
            base_revision: row.base_revision,
            version: row.version,
            revision: row.revision,
            preview: row.preview,
            now,
            since,
            stands,
        })
    }

    /// Whether it has a new line for the route.
    pub fn has_line(&self) -> bool {
        let changes = self.outline.as_array().into_iter().flatten();
        changes.into_iter().any(|change| change.get("line").is_some())
    }

    /// The overview of the line that the sender wants.
    pub fn preview(&self) -> &Value {
        match &self.overview {
            Some(overview) if self.has_line() => &overview.preview,
            _ => &self.preview,
        }
    }

    /// Whether everything can be made, or is published already.
    pub fn all_fits(&self) -> bool {
        route_changes::take_all(&self.stands).is_some()
    }

    /// The numbers of the changes that are neither chosen nor published already.
    pub fn left_out(&self, take: &[Take]) -> Vec<usize> {
        (0..self.stands.len())
            .filter(|&i| self.stands[i] != Stand::Done && !take.iter().any(|answer| answer.change == i))
            .collect()
    }

    /// Hold it against the revision it was made from, where everything fits. Nothing changes when the route's history no
    /// longer has that revision. Only for what was read whole.
    pub async fn on_base(mut self) -> laravel::Result<Self> {
        if let Some(base) = published(self.route, self.base_revision).await? {
            self.since.clear();
            self.stands = judge(&self.changes, &base, &[])?;
            self.now = base;
            self.revision = self.base_revision;
        }
        Ok(self)
    }

    /// The published route with the chosen changes made. `None` when one of them cannot be made like that now.
    pub fn with(&self, take: &[Take]) -> laravel::Result<Option<Value>> {
        make(&self.changes, take, &self.now, &self.since)?
            .map(|route| self.signed(route))
            .transpose()
    }

    /// The published route as the sender wants it, also where others changed the same thing. What is gone stays gone.
    pub fn as_suggested(&self) -> laravel::Result<Value> {
        let stands = judge(&self.changes, &self.now, &self.since)?;
        let take: Vec<_> = stands
            .iter()
            .enumerate()
            .filter(|(_, stand)| matches!(stand, Stand::Fits | Stand::Collides { .. }))
            .map(|(change, _)| Take {
                change,
                how: As::Theirs,
            })
            .collect();
        let mut route = self.with(&take)?.unwrap_or_else(|| self.now.clone());
        // The numbers of the new line, without measuring it again.
        let remeasured = route["finish"] != self.now["finish"] || self.has_line();
        if let Some(overview) = self.overview.as_ref().filter(|_| remeasured) {
            route["distance_m"] = overview.distance_m.clone();
            route["ascent_m"] = overview.ascent_m.clone();
            route["checks"] = overview.checks.clone();
        }
        Ok(route)
    }

    /// Says what was changed and who did it. Only what differs from the published route is named, so that nobody reads of
    /// a place that was left out.
    fn signed(&self, mut route: Value) -> laravel::Result<Value> {
        let made = between(&self.now, &route, &Field::all())?;
        let locale = Locale::from_code(&self.locale).unwrap_or(Locale::Nb);
        route["changes"] = json!(history(&made, &self.note, locale));
        if let Some(fields) = route.as_object_mut() {
            fields.remove("editor");
            if let Some(editor) = &self.editor {
                fields.insert("editor".into(), json!(editor));
            }
        }
        Ok(route)
    }
}

/// A published revision of a route whose history still has it.
pub(crate) async fn published(route: Uuid, revision: i64) -> laravel::Result<Option<Value>> {
    db::query!(
        "SELECT v.snapshot FROM public_contributed_routes p JOIN contributed_routes r ON r.id = p.route_id
           JOIN contributed_route_versions v ON v.route_id = r.id
          WHERE r.id = {route} AND v.revision = {revision} AND v.status = 'accepted'
            AND v.revision BETWEEN r.history_from AND p.revision"
    )
    .scalar::<Value>()
    .await
}

/// The words of a place for the history: its kind, and its name when that says more.
fn label(place: &Place, locale: Locale) -> String {
    let kind = locale.t(&format!("trip.story.{}", place.kind)).to_lowercase();
    match place.name.as_deref().map(str::trim).filter(|name| !name.is_empty()) {
        Some(name) if name.to_lowercase() != kind => format!("{kind} ({name})"),
        _ => kind,
    }
}

/// One sentence for each change, as `amendmentSummary` in `revision-diff.ts` writes them for the sender.
fn sentences(changes: &[Change], locale: Locale) -> Vec<String> {
    let say = |text: &str, items: &str| text.replace("{items}", items);
    let edited = |what: &str| say(locale.t("community.editor.amend_edited"), &what.to_lowercase());
    let mut lines = Vec::new();
    for change in changes {
        let line = match change {
            Change::Place { place } => match (&place.before, &place.after) {
                (Some(old), Some(new)) => {
                    let (from, to) = (label(old, locale), label(new, locale));
                    let text = if old.is_at(new) {
                        locale.t("community.editor.amend_edited")
                    } else {
                        locale.t("community.editor.amend_moved")
                    };
                    say(text, &if from == to { to } else { format!("{from} → {to}") })
                }
                (None, Some(new)) => say(locale.t("community.editor.amend_added"), &label(new, locale)),
                (Some(old), None) => say(locale.t("community.editor.amend_removed"), &label(old, locale)),
                (None, None) => continue,
            },
            Change::Line { .. } => edited(locale.t("community.editor.amend_line")),
            Change::Field { field, .. } => edited(match field {
                Field::Title => locale.t("community.editor.title"),
                Field::Description => locale.t("community.editor.description"),
                Field::Activity => locale.t("community.editor.activity"),
                Field::Grade => locale.t("community.editor.grade"),
                Field::Finish => locale.t("community.editor.finish"),
                Field::Months => locale.t("community.editor.months"),
                Field::Suitable => locale.t("community.editor.amend_suitable"),
                Field::Access => locale.t("community.editor.access"),
                Field::Author => locale.t("api.history.author"),
                Field::Month | Field::WalkedOn => locale.t("community.editor.date"),
                Field::DurationS => locale.t("api.history.time"),
                Field::Licence => locale.t("community.editor.licence"),
            }),
        };
        // A month that gives way to a day is one change of the date.
        if !lines.contains(&line) || matches!(change, Change::Place { .. }) {
            lines.push(line);
        }
    }
    lines
}

/// The public text about a revision: what was changed, a blank line and the sender's own words. Whole lines are left out
/// when it would be too long, as in `historyLines` in `revision-diff.ts`, and never the sender's words.
fn history(changes: &[Change], note: &str, locale: Locale) -> String {
    let count = |text: &str| text.chars().count();
    let room = HISTORY_CHARS.saturating_sub(if note.is_empty() { 0 } else { count(note) + 2 });
    let mut lines: Vec<_> = sentences(changes, locale)
        .into_iter()
        .map(|line| format!("• {line}"))
        .collect();
    if count(&lines.join("\n")) > room {
        let more = |left: usize| {
            locale
                .t("community.editor.amend_more")
                .replace("{count}", &left.to_string())
        };
        let (mut used, mut kept) = (0, 0);
        while kept < lines.len() {
            used += count(&lines[kept]) + 1;
            if used + count(&more(lines.len() - kept - 1)) > room {
                break;
            }
            kept += 1;
        }
        let left = more(lines.len() - kept);
        lines.truncate(kept);
        if kept > 0 || count(&left) <= room {
            lines.push(left);
        }
    }
    let parts = [lines.join("\n"), note.to_owned()];
    parts
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// The sender's own words in a history text that the editor or [`history`] wrote, in whichever language. `None` for a text
/// that somebody wrote by hand, which is all theirs.
pub(crate) fn editor_note(text: &str) -> Option<&str> {
    let (history, note) = text.split_once("\n\n").unwrap_or((text, ""));
    let generated = Locale::ALL.into_iter().any(|lang| {
        !history.is_empty()
            && history.lines().all(|line| {
                if let Some(bullet) = line.strip_prefix("• ") {
                    return [
                        "community.editor.amend_added",
                        "community.editor.amend_edited",
                        "community.editor.amend_moved",
                        "community.editor.amend_removed",
                    ]
                    .iter()
                    .any(|key| {
                        lang.t(key)
                            .split_once("{items}")
                            .is_some_and(|(start, end)| bullet.starts_with(start) && bullet.ends_with(end))
                    });
                }
                lang.t("community.editor.amend_more")
                    .split_once("{count}")
                    .is_some_and(|(start, end)| {
                        line.strip_prefix(start)
                            .and_then(|s| s.strip_suffix(end))
                            .is_some_and(|n| n.parse::<usize>().is_ok())
                    })
            })
    });
    generated.then_some(note)
}

/// What to keep of the text a client sent: only what the sender wrote. The rest is written anew at approval, when it is
/// known what was published.
pub(crate) fn own_words(text: &str) -> String {
    let text = change_summary(text.trim());
    editor_note(&text).unwrap_or(&text).trim().to_owned()
}

/// A route that is not public any more has nothing to suggest for.
pub(crate) async fn close(route: Uuid) -> laravel::Result<()> {
    db::query!(
        "UPDATE route_suggestions SET status = 'withdrawn', updated_at = now()
          WHERE route_id = {route} AND status = 'pending'"
    )
    .statement()
    .await?;
    Ok(())
}

/// Make suggestions of what waits, or was declined last, as a version of a published route. It keeps its number, and the
/// route's newest version is the published one again.
///
/// The migration does this, and then the queue worker for what the program before it accepted until the restart. It may
/// therefore name only what was there when `create_route_suggestions` had run.
pub async fn adopt() -> laravel::Result<()> {
    let waiting = db::query!(
        "SELECT v.id FROM contributed_routes r JOIN contributed_route_versions v ON v.id = r.latest_version
          WHERE r.published_version <> r.latest_version AND v.status IN ('pending', 'rejected')
            AND NOT r.removed AND r.deleted_at IS NULL ORDER BY r.id"
    )
    .select_as::<i64>()
    .await?;
    for version in waiting {
        db::transaction(async |_| adopt_one(version).await).await?;
    }
    Ok(())
}

async fn adopt_one(version: i64) -> laravel::Result<()> {
    // The account before the route, as when it is deleted.
    db::query!(
        "SELECT u.id FROM contributed_route_versions v JOIN users u ON u.id = v.submitted_by WHERE v.id = {version}
            FOR KEY SHARE OF u"
    )
    .scalar::<i64>()
    .await?;
    let route = db::query!(
        "SELECT id FROM contributed_routes WHERE latest_version = {version} AND published_version <> {version} FOR UPDATE"
    )
    .scalar::<Uuid>()
    .await?;
    // The owner's own new version said nothing of what it was made from, which was the revision published then.
    let row = db::query!(
        "SELECT v.snapshot, b.snapshot, b.revision, v.base_revision IS NULL
           FROM contributed_route_versions v CROSS JOIN LATERAL (
               SELECT snapshot, revision FROM contributed_route_versions
                WHERE route_id = v.route_id AND status = 'accepted' AND revision < v.revision
                ORDER BY revision IS NOT DISTINCT FROM v.base_revision DESC, revision DESC LIMIT 1) b
          WHERE v.id = {version}"
    )
    .select_one_as::<(Value, Value, i64, bool)>()
    .await?;
    let Some((route, (after, before, base, owned))) = route.zip(row) else {
        return Ok(());
    };
    let fields = if owned { Field::all() } else { Field::SHARED.to_vec() };
    let changes = between(&before, &after, &fields)?;
    let remeasured = before["finish"] != after["finish"] || changes.iter().any(|c| matches!(c, Change::Line { .. }));
    let nothing = changes.is_empty();
    let changes = serde_json::to_value(&changes)?;
    let note = own_words(after["changes"].as_str().unwrap_or_default());
    db::query!(
        "INSERT INTO route_suggestions (id, subject, kind, submitted_by, base_revision, changes, overview, editor, note,
                locale, terms, accepted_at, status, reason, reviewed_by, reviewed_at, created_at, updated_at)
         SELECT v.id, v.route_id, 'walker', CASE WHEN {owned} THEN coalesce(v.submitted_by, r.owner_id) ELSE v.submitted_by END,
                {base}, {changes}::jsonb,
                CASE WHEN {remeasured} THEN jsonb_build_object('preview', v.preview, 'distance_m', v.snapshot->'distance_m',
                    'ascent_m', v.snapshot->'ascent_m', 'checks', coalesce(v.snapshot->'checks', '[]')) END,
                CASE WHEN NOT {owned} THEN v.snapshot->>'editor' END, {note}, v.locale, v.terms, v.accepted_at,
                CASE WHEN {nothing} AND v.status = 'pending' THEN 'done' ELSE v.status END,
                v.reason, v.reviewed_by, v.reviewed_at, v.created_at, v.updated_at
           FROM contributed_route_versions v JOIN contributed_routes r ON r.id = v.route_id WHERE v.id = {version}"
    )
    .statement()
    .await?;
    db::query!(
        "UPDATE route_review_receipts SET suggestion_id = version_id, version_id = NULL WHERE version_id = {version}"
    )
    .statement()
    .await?;
    db::query!(
        "UPDATE route_review_actions SET suggestion_id = version_id, version_id = NULL WHERE version_id = {version}"
    )
    .statement()
    .await?;
    db::query!("UPDATE contributed_routes SET latest_version = published_version WHERE id = {route}")
        .statement()
        .await?;
    db::query!("DELETE FROM contributed_route_versions WHERE id = {version}")
        .delete()
        .await?;
    Ok(())
}

/// What a stand is called, without what it is about.
pub(crate) fn word(stand: &Stand) -> &'static str {
    match stand {
        Stand::Fits => "fits",
        Stand::Done => "done",
        Stand::Collides { .. } => "collides",
        Stand::Gone { .. } => "gone",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn add(name: &str) -> Change {
        serde_json::from_value(
            json!({"place":{"before":null,"after":{"kind":"bench","lon":10.1,"lat":60.1,"name":name,"note":"Hemmelig"}}}),
        )
        .unwrap()
    }

    #[test]
    fn the_history_names_each_change_and_is_read_back_without_them() {
        let moved: Change = serde_json::from_value(json!({"place":{
            "before":{"kind":"water","lon":10.1,"lat":60.1,"name":"","note":null},
            "after":{"kind":"water","lon":10.2,"lat":60.1,"name":"Kilden","note":null}}}))
        .unwrap();
        let field = |field, after: &str| Change::Field {
            field,
            before: Value::Null,
            after: json!(after),
        };
        let changes = [
            add("Utsikten"),
            moved,
            field(Field::Title, "Ny"),
            field(Field::Month, "2026-08"),
            field(Field::WalkedOn, "2026-08-12"),
        ];
        let text = history(&changes, "Åpent hele året.", Locale::Nb);
        let kind = |key: &str| Locale::Nb.t(key).to_lowercase();
        let (bench, water) = (kind("trip.story.bench"), kind("trip.story.water"));
        assert_eq!(
            text,
            format!(
                "• La til {bench} (Utsikten).\n• Flyttet {water} → {water} (Kilden).\n• Endret tittel.\n• Endret dato for \
                 turen.\n\nÅpent hele året."
            )
        );
        for locale in Locale::ALL {
            let text = history(&changes, "Åpent hele året.", locale);
            assert!(!text.contains("Hemmelig"));
            assert_eq!(own_words(&text), "Åpent hele året.");
            assert_eq!(own_words(&history(&changes, "", locale)), "");
        }
        assert_eq!(own_words(" • Sjekk om vinteren. \n"), "• Sjekk om vinteren.");
    }

    #[test]
    fn a_long_history_keeps_whole_lines_and_all_of_the_note() {
        let changes: Vec<_> = (0..50).map(|i| add(&format!("{i:02} {}", "a".repeat(40)))).collect();
        for length in [0, 1, 500, 900, 975, 990, 1000] {
            let note = "å".repeat(length);
            let text = history(&changes, &note, Locale::Nb);
            assert!(text.chars().count() <= 1000, "{length}");
            assert!(text.ends_with(&note), "{length}");
            assert_eq!(own_words(&text), note, "{length}");
        }
        assert!(history(&changes, "", Locale::Nb).ends_with(" til"));
    }
}
