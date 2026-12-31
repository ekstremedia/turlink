//! A readable comparison of two approved snapshots. The mail job never fetches either full line.

use std::borrow::Cow;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{Locale, distance};
use crate::support::community::change_summary;

/// Approved metadata and the comparison done beside the stored geometry.
#[derive(Deserialize)]
pub(super) struct Revision {
    before: Value,
    after: Value,
    previous: i64,
    revision: i64,
    old_points: usize,
    points: usize,
    /// Whether the preview should emphasize the route itself.
    pub(super) line_changed: bool,
}

/// Only the editor's explanation and the public changes enter the template.
#[derive(Serialize)]
pub(super) struct Summary<'a> {
    heading: String,
    summary: Cow<'a, str>,
    items: Vec<(&'static str, String)>,
}

impl Revision {
    /// Keep the explanation separate from changes established by comparing the two versions.
    pub(super) fn summary(&self, locale: Locale) -> Summary<'_> {
        let mut items = Vec::new();
        let (old, new) = (&self.before, &self.after);
        if self.line_changed {
            let mut line = locale.t("community.editor.amend_line").to_owned();
            if self.old_points != self.points {
                let counts = format!("{} → {}", self.old_points, self.points);
                line.push_str(" · ");
                line.push_str(&locale.t("gpx.trip.points").replace("{count}", &counts));
            }
            items.push((locale.t("mail.reviews.changed"), line));
        }
        if let (Some(a), Some(b)) = (old["distance_m"].as_f64(), new["distance_m"].as_f64()) {
            let (from, to) = (distance(locale, a), distance(locale, b));
            if from != to {
                items.push((locale.t("walk.distance"), format!("{from} → {to}")));
            }
        }
        for (field, label) in [
            ("title", locale.t("community.editor.title")),
            ("grade", locale.t("community.editor.grade")),
            ("activity", locale.t("community.editor.activity")),
            ("finish", locale.t("community.editor.finish")),
            ("months", locale.t("community.editor.months")),
            ("suitable", locale.t("routes.community.suitable")),
        ] {
            if old[field] != new[field] {
                let from = describe(locale, field, &old[field]);
                let to = describe(locale, field, &new[field]);
                items.push((label, format!("{from} → {to}")));
            }
        }
        // A correction may remove sensitive details. Do not quote earlier notes, prose or coordinates.
        for (field, label) in [
            ("description", locale.t("community.editor.description")),
            ("access", locale.t("community.editor.access")),
        ] {
            if old[field] != new[field] {
                items.push((locale.t("mail.reviews.changed"), label.to_owned()));
            }
        }
        let start = items.len();
        place_changes(locale, &old["places"], &new["places"], &mut items);
        if items.len() == start && old["places"] != new["places"] {
            items.push((
                locale.t("mail.reviews.changed"),
                locale.t("community.editor.amend_order").to_owned(),
            ));
        }
        let mut summary = change_summary(new["changes"].as_str().unwrap_or_default());
        if !items.is_empty()
            && let Some(note) = editor_note(&summary)
        {
            summary = Cow::Owned(note.to_owned());
        }
        Summary {
            heading: locale
                .t("mail.reviews.versions")
                .replace("{before}", &self.previous.to_string())
                .replace("{after}", &self.revision.to_string()),
            summary,
            items,
        }
    }
}

// Submission.vue stores localized automatic history, a blank line, then the optional personal note.
// The recipient may use a different language. Leave free-form and legacy explanations intact.
fn editor_note(text: &str) -> Option<&str> {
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

fn describe(locale: Locale, field: &str, value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return if field == "title" {
            text.to_owned()
        } else {
            locale.t(&format!("community.editor.{field}.{text}")).to_owned()
        };
    }
    let labels: Vec<_> = value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            if field == "months" {
                let month = item.as_u64()?.checked_sub(1)? as usize;
                locale.t("trip.name.months").split('|').nth(month).map(str::to_owned)
            } else {
                Some(locale.t(&format!("routes.community.{}", item.as_str()?)).to_owned())
            }
        })
        .collect();
    if labels.is_empty() {
        "—".to_owned()
    } else {
        labels.join(", ")
    }
}

fn place_name(place: &Value) -> Option<&str> {
    place["name"].as_str().filter(|name| !name.trim().is_empty())
}

fn place_label(locale: Locale, place: &Value) -> String {
    let kind = place["kind"].as_str().unwrap_or("other");
    let key = format!("trip.story.{kind}");
    let kind = locale.t(&key);
    match place_name(place) {
        Some(name) if name.trim().to_lowercase() != kind.to_lowercase() => format!("{kind} · {name}"),
        _ => kind.to_owned(),
    }
}

/// A public place has no private marker id. Consume exact matches first, including duplicates, then
/// pair edits at the same point, then unique moves by name or, for unnamed places, by note.
/// Each side has at most 50 places.
fn place_changes(locale: Locale, before: &Value, after: &Value, items: &mut Vec<(&'static str, String)>) {
    let mut previous: Vec<_> = before.as_array().into_iter().flatten().collect();
    let mut current: Vec<_> = after.as_array().into_iter().flatten().collect();
    current.retain(|new| {
        if let Some(i) = previous.iter().position(|old| old == new) {
            previous.remove(i);
            false
        } else {
            true
        }
    });
    // Match the administrator's comparison. Never guess which of two similar pins moved.
    for moved in [false, true] {
        let alike = |old: &Value, new: &Value| {
            if moved {
                old["kind"] == new["kind"]
                    && match (place_name(old), place_name(new)) {
                        (Some(a), Some(b)) => a == b,
                        (None, None) => {
                            old["note"].as_str().unwrap_or_default() == new["note"].as_str().unwrap_or_default()
                        }
                        _ => false,
                    }
            } else {
                old["lon"] == new["lon"] && old["lat"] == new["lat"]
            }
        };
        let mut i = 0;
        while i < previous.len() {
            let old = previous[i];
            let mut matches = current.iter().enumerate().filter(|(_, new)| alike(old, new));
            let Some((j, &new)) = matches.next() else {
                i += 1;
                continue;
            };
            if matches.next().is_some() || previous.iter().filter(|p| alike(p, new)).count() > 1 {
                i += 1;
                continue;
            }
            let from = place_label(locale, previous.remove(i));
            let to = place_label(locale, current.remove(j));
            let change = if from == to { to } else { format!("{from} → {to}") };
            let action = if moved {
                locale.t("admin.reviews.moved")
            } else {
                locale.t("mail.reviews.changed")
            };
            items.push((action, change));
        }
    }
    for new in current {
        items.push((locale.t("mail.reviews.added"), place_label(locale, new)));
    }
    for old in previous {
        items.push((locale.t("mail.reviews.place_removed"), place_label(locale, old)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn matches_unique_unnamed_moves_by_kind_and_note_without_printing_the_note() {
        let old = json!([
            {"kind":"parking","lat":55.1,"lon":12.1,"name":null},
            {"kind":"parking","lat":55.2,"lon":12.2,"note":"By the gate"},
        ]);
        let new = json!([
            {"kind":"parking","lat":55.3,"lon":12.3,"name":"","note":"By the gate"},
            {"kind":"parking","lat":55.4,"lon":12.4,"name":"","note":""},
        ]);
        let mut items = Vec::new();
        place_changes(Locale::En, &old, &new, &mut items);
        assert_eq!(
            items,
            [("Moved", "Parking".to_owned()), ("Moved", "Parking".to_owned())]
        );
    }

    #[test]
    fn never_guesses_an_unnamed_move_when_its_note_changed_or_either_side_is_ambiguous() {
        let a = json!({"kind":"toilet","lat":55.1,"lon":12.1});
        let b = json!({"kind":"toilet","lat":55.2,"lon":12.2});
        let c = json!({"kind":"toilet","lat":55.3,"lon":12.3});
        let d = json!({"kind":"toilet","lat":55.4,"lon":12.4,"note":"By the gate"});
        let changes = |before, after| {
            let mut items = Vec::new();
            place_changes(Locale::En, &before, &after, &mut items);
            items
        };
        assert_eq!(
            changes(json!([a]), json!([d])),
            [("Added", "Toilet".to_owned()), ("Removed", "Toilet".to_owned())]
        );
        assert_eq!(
            changes(json!([a, b]), json!([c])),
            [
                ("Added", "Toilet".to_owned()),
                ("Removed", "Toilet".to_owned()),
                ("Removed", "Toilet".to_owned())
            ]
        );
        assert_eq!(
            changes(json!([a]), json!([b, c])),
            [
                ("Added", "Toilet".to_owned()),
                ("Added", "Toilet".to_owned()),
                ("Removed", "Toilet".to_owned())
            ]
        );
        assert_eq!(changes(json!([a, b]), json!([a, c])), [("Moved", "Toilet".to_owned())]);
    }

    #[test]
    fn detects_moved_and_renamed_places_without_printing_coordinates_or_notes() {
        let a = json!({"kind":"parking","name":"East","lat":55.125,"lon":12.2,"note":"A note"});
        let b = json!({"kind":"toilet","name":"Rest stop","lat":55.126,"lon":12.3});
        let c = json!({"kind":"bus","lat":55.123,"lon":12.4});
        let mut moved = a.clone();
        moved["lat"] = json!(55.128);
        let mut renamed = b.clone();
        renamed["name"] = json!("Bridge");
        let mut items = Vec::new();
        place_changes(
            Locale::En,
            &json!([a, a, b, c]),
            &json!([renamed, moved, a]),
            &mut items,
        );
        assert_eq!(
            items,
            [
                ("Changed", "Toilet · Rest stop → Toilet · Bridge".to_owned()),
                ("Moved", "Parking · East".to_owned()),
                ("Removed", "Bus stop".to_owned()),
            ]
        );
    }

    #[test]
    fn generated_bullets_and_repeated_kind_names_are_not_printed_twice() {
        let mut edit = Revision {
            before: json!({"places":[]}),
            after: json!({"places":[{"kind":"water","name":"Vann"}],"changes":"• La til vann."}),
            previous: 1,
            revision: 2,
            old_points: 3,
            points: 3,
            line_changed: false,
        };
        let diff = edit.summary(Locale::Nb);
        assert_eq!(diff.items, [("Lagt til", "Vann".to_owned())]);
        assert_eq!(diff.summary, "");
        edit.after["changes"] = json!("• La til vann.\n\n• Fresh spring.\n\nOpen daily.");
        assert_eq!(edit.summary(Locale::En).summary, "• Fresh spring.\n\nOpen daily.");
        edit.after["changes"] = json!("• Check in winter.");
        assert_eq!(edit.summary(Locale::En).summary, "• Check in winter.");
    }

    #[test]
    fn a_line_correction_is_visible_even_if_point_count_and_distance_stay_the_same() {
        let edit = Revision {
            before: json!({"distance_m": 1400.1,"grade":"medium","months":[5],"suitable":[]}),
            after: json!({"distance_m": 1400.2,"grade":"easy","months":[5,6],"suitable":["children"],
                "changes":"• community.editor.amend_edited\n\nMoved the bend."}),
            previous: 1,
            revision: 3,
            old_points: 5,
            points: 5,
            line_changed: true,
        };
        let diff = edit.summary(Locale::En);
        assert_eq!(diff.summary, "Moved the bend.");
        assert_eq!(
            diff.items,
            [
                ("Changed", "Route line".to_owned()),
                ("Difficulty", "Moderate → Easy".to_owned()),
                ("Recommended months", "May → May, Jun".to_owned()),
                ("Suitable for", "— → Children".to_owned()),
            ]
        );
    }
}
