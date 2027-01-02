//! What a suggestion changes on a published route, and what becomes of each change when others were published first.
//! Nothing here reads a database or guesses: a change that no longer fits is for an administrator to settle.
//!
//! A public place has no id, because the editor works through GPX, where one would be lost. Places are matched by what
//! they say, and followed through what was approved since (`follow`). `tests/fixtures/route-changes.json` has the cases.
//! `resources/js/route-library/revision-diff.ts` matches places the same way while somebody is still editing.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use turlink_core::distance_between;

use super::hex;

/// A public place. A missing name or note and an empty one are the same: a GPX file cannot tell them apart.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Place {
    pub kind: String,
    pub lon: f64,
    pub lat: f64,
    pub name: Option<String>,
    pub note: Option<String>,
}

/// Each thing about a place that can change by itself: position, kind, name and note.
type Aspects = [bool; 4];

impl Place {
    fn name(&self) -> &str {
        self.name.as_deref().unwrap_or_default()
    }

    fn note(&self) -> &str {
        self.note.as_deref().unwrap_or_default()
    }

    pub(crate) fn is_at(&self, other: &Self) -> bool {
        self.lon == other.lon && self.lat == other.lat
    }

    fn differs(&self, other: &Self) -> Aspects {
        [
            !self.is_at(other),
            self.kind != other.kind,
            self.name() != other.name(),
            self.note() != other.note(),
        ]
    }

    /// This place with the given aspects of another.
    fn with(&self, other: &Self, [position, kind, name, note]: Aspects) -> Self {
        let from = |theirs| if theirs { other } else { self };
        Self {
            kind: from(kind).kind.clone(),
            lon: from(position).lon,
            lat: from(position).lat,
            name: from(name).name.clone(),
            note: from(note).note.clone(),
        }
    }
}

impl PartialEq for Place {
    fn eq(&self, other: &Self) -> bool {
        self.differs(other) == [false; 4]
    }
}

/// Everything but the line and the places that a suggestion can change.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Field {
    Title,
    Description,
    Activity,
    Grade,
    Finish,
    Months,
    Suitable,
    Access,
    // What only the owner decides.
    Author,
    Month,
    WalkedOn,
    DurationS,
    Licence,
}

impl Field {
    /// What anybody can suggest.
    pub(crate) const SHARED: [Self; 8] = [
        Self::Title,
        Self::Description,
        Self::Activity,
        Self::Grade,
        Self::Finish,
        Self::Months,
        Self::Suitable,
        Self::Access,
    ];
    /// What describes the owner's own walk, and how it may be used.
    pub(crate) const OWNED: [Self; 5] = [
        Self::Author,
        Self::Month,
        Self::WalkedOn,
        Self::DurationS,
        Self::Licence,
    ];

    /// Both, for what the owner sends and for what changed from one published revision to the next.
    pub(crate) fn all() -> Vec<Self> {
        [&Self::SHARED[..], &Self::OWNED].concat()
    }

    /// The key in a stored route.
    pub(crate) fn key(self) -> &'static str {
        match self {
            Self::Title => "title",
            Self::Description => "description",
            Self::Activity => "activity",
            Self::Grade => "grade",
            Self::Finish => "finish",
            Self::Months => "months",
            Self::Suitable => "suitable",
            Self::Access => "access",
            Self::Author => "author",
            Self::Month => "month",
            Self::WalkedOn => "walked_on",
            Self::DurationS => "duration_s",
            Self::Licence => "licence",
        }
    }
}

/// A place before and after. Without `before` it is new, and without `after` it is taken away.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct Sides {
    pub before: Option<Place>,
    pub after: Option<Place>,
}

/// A new line for the whole route. The old one is in the revision it was made from, so a digest is enough to know it by.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct Redrawn {
    pub before: String,
    pub after: Value,
}

/// One thing that a suggestion changes, which can be approved or left out by itself. It carries what was there, and can
/// therefore be held against any later revision.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub(crate) enum Change {
    Place { place: Sides },
    Line { line: Redrawn },
    Field { field: Field, before: Value, after: Value },
}

impl Change {
    fn place(&self) -> Option<&Sides> {
        match self {
            Self::Place { place } => Some(place),
            _ => None,
        }
    }
}

/// How a change stands against the route as it is published now.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(tag = "stand", rename_all = "snake_case")]
pub(crate) enum Stand {
    /// What is published is what the change was made from.
    Fits,
    /// It is published already.
    Done,
    /// Others changed the same thing. `now` is what is published, but for a line. `both` says that the two changed
    /// different things about a place, and can be made together.
    Collides { now: Value, both: bool },
    /// The place is not there any more. `near` is the closest one of its kind that was added since, which may be the same
    /// place under a new name and position. That is for a person to see, and never chosen here.
    Gone { near: Option<Place> },
}

/// How a chosen change is made.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum As {
    /// As suggested, also where others changed the same thing.
    Theirs,
    /// What others changed is kept, with what the suggestion changed besides.
    Both,
}

/// An administrator's answer to one change. Those without an answer are left out.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Take {
    pub change: usize,
    #[serde(rename = "as")]
    pub how: As,
}

/// The places of a stored route.
pub(crate) fn places(route: &Value) -> laravel::Result<Vec<Place>> {
    Ok(Option::<Vec<Place>>::deserialize(&route["places"])?.unwrap_or_default())
}

/// What the line of a stored route is known by.
pub(crate) fn line_digest(route: &Value) -> laravel::Result<String> {
    let segments = Vec::<Vec<(f64, f64, Option<f64>)>>::deserialize(&route["segments"])?;
    let mut digest = Sha256::new();
    for segment in segments {
        digest.update((segment.len() as u64).to_le_bytes());
        for (lon, lat, height) in segment {
            digest.update(lon.to_le_bytes());
            digest.update(lat.to_le_bytes());
            digest.update(height.unwrap_or(f64::NAN).to_le_bytes());
        }
    }
    Ok(hex::encode(&digest.finalize()))
}

/// The same value, however "nothing" is written and in whatever order a list was ticked.
fn same(a: &Value, b: &Value) -> bool {
    let blank = |value: &Value| match value {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        _ => false,
    };
    match (a, b) {
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().all(|item| b.contains(item)),
        _ => a == b || blank(a) && blank(b),
    }
}

/// What changed between two routes: places first, then the line, then the given fields. The order of the places is not a
/// change.
pub(crate) fn between(before: &Value, after: &Value, fields: &[Field]) -> laravel::Result<Vec<Change>> {
    let mut changes: Vec<_> = place_changes(places(before)?, places(after)?)
        .into_iter()
        .map(|place| Change::Place { place })
        .collect();
    if before["segments"] != after["segments"] {
        let digest = line_digest(before)?;
        if digest != line_digest(after)? {
            changes.push(Change::Line {
                line: Redrawn {
                    before: digest,
                    after: after["segments"].clone(),
                },
            });
        }
    }
    for &field in fields {
        let (old, new) = (&before[field.key()], &after[field.key()]);
        if !same(old, new) {
            changes.push(Change::Field {
                field,
                before: old.clone(),
                after: new.clone(),
            });
        }
    }
    Ok(changes)
}

/// Take away exact copies first, then pair edits at the same position, then moves of a place that keeps its kind and
/// name, or its note when it has no name. Several alike are never paired: nobody knows which one moved.
/// Each side has at most 50 places.
pub(crate) fn place_changes(mut old: Vec<Place>, mut new: Vec<Place>) -> Vec<Sides> {
    old.retain(|place| {
        let copy = new.iter().position(|other| other == place);
        copy.map(|i| new.remove(i)).is_none()
    });
    let moved = |a: &Place, b: &Place| {
        a.kind == b.kind && a.name() == b.name() && (!a.name().is_empty() || a.note() == b.note())
    };
    let mut changes = Vec::new();
    for alike in [Place::is_at as fn(&Place, &Place) -> bool, moved] {
        let mut i = 0;
        while i < old.len() {
            let mut matches = (0..new.len()).filter(|&j| alike(&old[i], &new[j]));
            match (matches.next(), matches.next()) {
                (Some(j), None) if old.iter().filter(|place| alike(place, &new[j])).count() == 1 => {
                    changes.push(Sides {
                        before: Some(old.remove(i)),
                        after: Some(new.remove(j)),
                    });
                }
                _ => i += 1,
            }
        }
    }
    let added = new.into_iter().map(|place| Sides {
        before: None,
        after: Some(place),
    });
    let removed = old.into_iter().map(|place| Sides {
        before: Some(place),
        after: None,
    });
    changes.extend(added.chain(removed));
    changes
}

/// Where a place is after everything that was published since, or nothing if it was removed on the way.
fn follow(place: &Place, since: &[Vec<Change>]) -> Option<Place> {
    let mut place = place.clone();
    for revision in since {
        let step = revision
            .iter()
            .filter_map(Change::place)
            .find(|sides| sides.before.as_ref() == Some(&place));
        if let Some(sides) = step {
            place = sides.after.clone()?;
        }
    }
    Some(place)
}

/// The closest place of a kind among those that were added since and are still there.
fn near(place: &Place, now: &[Place], since: &[Vec<Change>]) -> Option<Place> {
    let metres = |other: &Place| distance_between((place.lat, place.lon), (other.lat, other.lon));
    since
        .iter()
        .enumerate()
        .flat_map(|(i, revision)| {
            let added = revision.iter().filter_map(Change::place).filter(|s| s.before.is_none());
            added.filter_map(move |sides| follow(sides.after.as_ref()?, &since[i + 1..]))
        })
        .filter(|other| other.kind == place.kind && now.contains(other))
        .min_by(|a, b| metres(a).total_cmp(&metres(b)))
}

/// How each change of one suggestion stands, and for a place, which of the published ones it is about.
fn hold(changes: &[Change], now: &Value, since: &[Vec<Change>]) -> laravel::Result<Vec<(Stand, Option<usize>)>> {
    let published = places(now)?;
    // Two that are exactly alike are two places, also when one suggestion changes both.
    let mut claimed = vec![false; published.len()];
    let mut claim = |place: &Place| {
        let found = (0..published.len()).find(|&i| !claimed[i] && published[i] == *place)?;
        claimed[found] = true;
        Some(found)
    };
    let mut held = Vec::with_capacity(changes.len());
    for change in changes {
        held.push(match change {
            Change::Line { line } => {
                let digest = line_digest(now)?;
                let stand = if digest == line.before {
                    Stand::Fits
                } else if digest == line_digest(&json!({"segments": line.after}))? {
                    Stand::Done
                } else {
                    Stand::Collides {
                        now: Value::Null,
                        both: false,
                    }
                };
                (stand, None)
            }
            Change::Field { field, before, after } => {
                let published = &now[field.key()];
                let stand = if same(published, after) {
                    Stand::Done
                } else if same(published, before) {
                    Stand::Fits
                } else {
                    Stand::Collides {
                        now: published.clone(),
                        both: false,
                    }
                };
                (stand, None)
            }
            Change::Place { place } => match (&place.before, &place.after) {
                (None, None) => (Stand::Done, None),
                (None, Some(new)) if published.contains(new) => (Stand::Done, None),
                (None, Some(_)) => (Stand::Fits, None),
                (Some(old), after) => {
                    if let Some(found) = claim(old) {
                        (Stand::Fits, Some(found))
                    } else if after.as_ref().is_some_and(|new| published.contains(new)) {
                        (Stand::Done, None)
                    } else {
                        let current = follow(old, since).and_then(|place| claim(&place));
                        match (current, after) {
                            (None, None) => (Stand::Done, None),
                            (None, Some(_)) => {
                                let near = near(old, &published, since);
                                (Stand::Gone { near }, None)
                            }
                            (Some(found), after) => (meet(old, after.as_ref(), &published[found])?, Some(found)),
                        }
                    }
                }
            },
        });
    }
    Ok(held)
}

/// A suggestion about a place that others have changed since.
fn meet(old: &Place, suggested: Option<&Place>, now: &Place) -> laravel::Result<Stand> {
    let mut both = false;
    if let Some(new) = suggested {
        let wanted = missing(old, new, now);
        if wanted == [false; 4] {
            return Ok(Stand::Done);
        }
        let taken = old.differs(now);
        both = wanted.iter().zip(taken).all(|(&wanted, taken)| !(wanted && taken));
    }
    Ok(Stand::Collides {
        now: serde_json::to_value(now)?,
        both,
    })
}

/// What the suggestion changed about a place, and is not published yet.
fn missing(old: &Place, new: &Place, now: &Place) -> Aspects {
    let (wanted, left) = (old.differs(new), now.differs(new));
    std::array::from_fn(|i| wanted[i] && left[i])
}

/// How each change of one suggestion stands against the route as it is published now. `since` has what was approved after
/// the revision it was made from, one list for each approval.
pub(crate) fn judge(changes: &[Change], now: &Value, since: &[Vec<Change>]) -> laravel::Result<Vec<Stand>> {
    Ok(hold(changes, now, since)?.into_iter().map(|(stand, _)| stand).collect())
}

/// Everything that can be made without asking, or nothing when a change has to be settled by a person first.
pub(crate) fn take_all(stands: &[Stand]) -> Option<Vec<Take>> {
    stands
        .iter()
        .enumerate()
        .filter(|(_, stand)| **stand != Stand::Done)
        .map(|(change, stand)| {
            (*stand == Stand::Fits).then_some(Take {
                change,
                how: As::Theirs,
            })
        })
        .collect()
}

/// The published route with the chosen changes made. `None` when one of them cannot be made like that, or is not there.
pub(crate) fn make(
    changes: &[Change],
    take: &[Take],
    now: &Value,
    since: &[Vec<Change>],
) -> laravel::Result<Option<Value>> {
    let held = hold(changes, now, since)?;
    let mut route = now.clone();
    let mut kept: Vec<_> = places(now)?.into_iter().map(Some).collect();
    let mut added = Vec::new();
    for (i, answer) in take.iter().enumerate() {
        let known = changes.get(answer.change).zip(held.get(answer.change));
        let Some((change, (stand, at))) = known else {
            return Ok(None);
        };
        let twice = take[..i].iter().any(|other| other.change == answer.change);
        let possible = match stand {
            Stand::Fits | Stand::Done => answer.how == As::Theirs,
            Stand::Collides { both, .. } => answer.how == As::Theirs || *both,
            Stand::Gone { .. } => false,
        };
        if twice || !possible {
            return Ok(None);
        }
        if *stand == Stand::Done {
            continue;
        }
        match change {
            Change::Line { line } => route["segments"] = line.after.clone(),
            Change::Field { field, after, .. } => route[field.key()] = after.clone(),
            Change::Place { place } => match (*at, &place.before, &place.after) {
                (Some(at), Some(old), Some(new)) if answer.how == As::Both => {
                    let current = kept[at].take();
                    kept[at] = current.map(|now| now.with(new, missing(old, new, &now)));
                }
                (Some(at), _, new) => kept[at].clone_from(new),
                (None, _, new) => added.extend(new.clone()),
            },
        }
    }
    let places: Vec<_> = kept.into_iter().flatten().chain(added).collect();
    route["places"] = serde_json::to_value(places)?;
    Ok(Some(route))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Cases {
        derive: Vec<Derive>,
        judge: Vec<Judge>,
    }

    #[derive(Deserialize)]
    struct Derive {
        name: String,
        before: Vec<Place>,
        after: Vec<Place>,
        changes: Vec<Change>,
    }

    #[derive(Deserialize)]
    struct Judge {
        name: String,
        history: Vec<Vec<Place>>,
        change: Change,
        stand: Stand,
        theirs: Option<Vec<Place>>,
        both: Option<Vec<Place>>,
    }

    fn cases() -> Cases {
        serde_json::from_str(include_str!("../../tests/fixtures/route-changes.json")).expect("the cases")
    }

    fn route(places: &[Place]) -> Value {
        json!({
            "title": "Rundt vannet", "description": "", "months": [6, 7], "walked_on": null,
            "segments": [[[10.0, 60.0, 12.5], [10.01, 60.01, null]]], "places": places,
        })
    }

    fn set(route: &Value, key: &str, value: Value) -> Value {
        let mut route = route.clone();
        route[key] = value;
        route
    }

    #[test]
    fn places_are_paired_as_in_the_browser() {
        for case in cases().derive {
            let found = between(&route(&case.before), &route(&case.after), &Field::SHARED).unwrap();
            assert_eq!(found, case.changes, "{}", case.name);
        }
    }

    #[test]
    fn a_place_is_followed_through_what_was_published_since() {
        for case in cases().judge {
            let routes: Vec<_> = case.history.iter().map(|places| route(places)).collect();
            let since: Vec<_> = routes
                .windows(2)
                .map(|pair| between(&pair[0], &pair[1], &Field::SHARED).unwrap())
                .collect();
            let (now, changes) = (routes.last().unwrap(), [case.change]);
            assert_eq!(judge(&changes, now, &since).unwrap(), [case.stand], "{}", case.name);
            for (how, expected) in [(As::Theirs, case.theirs), (As::Both, case.both)] {
                let made = make(&changes, &[Take { change: 0, how }], now, &since).unwrap();
                let made = made.map(|route| places(&route).unwrap());
                assert_eq!(made, expected, "{}, {how:?}", case.name);
            }
            // Leaving it out is always possible and changes nothing.
            assert_eq!(
                make(&changes, &[], now, &since).unwrap().unwrap(),
                *now,
                "{}",
                case.name
            );
        }
    }

    #[test]
    fn texts_facts_and_the_line_are_changes_of_their_own() {
        let old = route(&[]);
        let mut new = set(&old, "title", json!("Rundt Prøvevannet"));
        new["months"] = json!([7, 6]);
        new["description"] = Value::Null;
        new["walked_on"] = json!("2026-08-12");
        new["segments"][0][1] = json!([10.02, 60.01, null]);
        let changes = between(&old, &new, &Field::SHARED).unwrap();
        assert_eq!(
            changes.len(),
            2,
            "ticking months in another order is no change, nor is a date for others"
        );
        assert!(matches!(changes[0], Change::Line { .. }));
        assert!(matches!(
            between(&old, &new, &Field::OWNED).unwrap()[..],
            [
                Change::Line { .. },
                Change::Field {
                    field: Field::WalkedOn,
                    ..
                }
            ]
        ));

        let stored: Vec<Change> = serde_json::from_value(serde_json::to_value(&changes).unwrap()).unwrap();
        assert_eq!(stored, changes);
        let stands = judge(&changes, &old, &[]).unwrap();
        assert_eq!(stands, [Stand::Fits, Stand::Fits]);
        let made = make(&changes, &take_all(&stands).unwrap(), &old, &[]).unwrap().unwrap();
        assert_eq!((&made["title"], &made["segments"]), (&new["title"], &new["segments"]));
        assert_eq!(made["walked_on"], Value::Null);
        assert_eq!(judge(&changes, &made, &[]).unwrap(), [Stand::Done, Stand::Done]);
        assert_eq!(take_all(&[Stand::Done, Stand::Done]), Some(vec![]));
    }

    #[test]
    fn the_same_field_or_a_new_line_collides_and_is_never_both() {
        let old = route(&[]);
        let mut theirs = set(&old, "title", json!("Vannrunden"));
        theirs["segments"][0][0] = json!([10.001, 60.0, 12.5]);
        let mut now = set(&old, "title", json!("Rundtur"));
        now["segments"][0][0] = json!([10.002, 60.0, 12.5]);
        now["access"] = json!("Bommen er låst om natta.");
        let changes = between(&old, &theirs, &Field::SHARED).unwrap();
        let since = [between(&old, &now, &Field::SHARED).unwrap()];
        let stands = judge(&changes, &now, &since).unwrap();
        assert!(
            stands
                .iter()
                .all(|stand| matches!(stand, Stand::Collides { both: false, .. }))
        );
        assert_eq!(take_all(&stands), None);
        let both = Take {
            change: 0,
            how: As::Both,
        };
        assert_eq!(make(&changes, &[both], &now, &since).unwrap(), None);
        let title = Take {
            change: 1,
            how: As::Theirs,
        };
        let made = make(&changes, &[title], &now, &since).unwrap().unwrap();
        assert_eq!(
            made,
            set(&now, "title", json!("Vannrunden")),
            "the rest is as published"
        );
        for wrong in [vec![title, title], vec![Take { change: 9, ..title }]] {
            assert_eq!(make(&changes, &wrong, &now, &since).unwrap(), None);
        }
    }

    #[test]
    fn two_places_in_either_order_end_as_the_same_route() {
        let bench: Place = serde_json::from_value(json!({"kind":"bench","lon":10.1,"lat":60.1})).unwrap();
        let water = Place {
            kind: "water".into(),
            lon: 10.2,
            ..bench.clone()
        };
        let old = route(&[]);
        let add = |place: &Place| between(&old, &route(std::slice::from_ref(place)), &Field::SHARED).unwrap();
        for [first, second] in [[&bench, &water], [&water, &bench]] {
            let one = make(&add(first), &take_all(&[Stand::Fits]).unwrap(), &old, &[])
                .unwrap()
                .unwrap();
            let since = [between(&old, &one, &Field::SHARED).unwrap()];
            let stands = judge(&add(second), &one, &since).unwrap();
            let two = make(&add(second), &take_all(&stands).unwrap(), &one, &since)
                .unwrap()
                .unwrap();
            assert_eq!(places(&two).unwrap(), [first.clone(), second.clone()]);
        }
    }
}
