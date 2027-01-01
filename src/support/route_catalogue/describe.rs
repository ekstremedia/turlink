//! What a route's entries say of it: the activity, special types, grade and names, as codes.
//!
//! An entry speaks for its own segment. **A word is only used of the whole route when every segment has it and
//! none contradicts it**; otherwise the code says how it falls short, so that silence, disagreement and "not
//! graded" are never taken for one another. Codes follow the product specification `TurOgFriluftsruter/20171210`
//! (5.1.2.23 to 5.1.2.27). What a person reads is a text key's matter, in four languages.

use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::gml::Family;
use super::key;

/// What one entry says of the route. Blank texts are `None`, others trimmed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Entry {
    pub name: Option<String>,
    pub special_type: Option<String>,
    pub grade: Option<String>,
}

/// What a segment is used for on this route. In JSON it is its [`Activity::code`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Activity {
    Walking,
    Skiing,
    Cycling,
    Paddling,
    Riding,
    Snowshoeing,
    Climbing,
    /// `AnnenRute` of the kind "other", of no kind, or of a kind the whole route does not share.
    Other,
}

impl Activity {
    pub const ALL: [Self; 8] = [
        Self::Walking,
        Self::Skiing,
        Self::Cycling,
        Self::Paddling,
        Self::Riding,
        Self::Snowshoeing,
        Self::Climbing,
        Self::Other,
    ];

    pub fn code(self) -> &'static str {
        match self {
            Self::Walking => "walking",
            Self::Skiing => "skiing",
            Self::Cycling => "cycling",
            Self::Paddling => "paddling",
            Self::Riding => "riding",
            Self::Snowshoeing => "snowshoeing",
            Self::Climbing => "climbing",
            Self::Other => "other",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|activity| activity.code() == code)
    }
}

/// How hard a route is: **by its hardest part**, never its easiest and never a mean. A part is a segment, and it is
/// graded when an entry gives it one of the four grades.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Grade {
    /// Every part has this one.
    Graded(&'static str),
    /// Every entry says that the route is not graded (`I`).
    Ungraded,
    /// No entry says anything.
    Unknown,
    /// Some parts have no grade: the hardest that is known, if any is.
    Partial(Option<&'static str>),
    /// Every part is graded and they differ: the hardest of them.
    Mixed(&'static str),
    /// No part has a grade, and a code is outside the specification.
    NotUnderstood,
}

impl Grade {
    pub fn code(self) -> &'static str {
        match self {
            Self::Graded(_) => "graded",
            Self::Ungraded => "ungraded",
            Self::Unknown => "unknown",
            Self::Partial(_) => "partial",
            Self::Mixed(_) => "mixed",
            Self::NotUnderstood => "not_understood",
        }
    }

    pub fn grade(self) -> Option<&'static str> {
        match self {
            Self::Graded(grade) | Self::Mixed(grade) => Some(grade),
            Self::Partial(grade) => grade,
            _ => None,
        }
    }

    fn of(segments: &[&[Entry]]) -> Self {
        // In the order of how hard they are, so that the last is the hardest.
        let mut known: BTreeSet<(u8, &'static str)> = BTreeSet::new();
        let mut is_every_part_graded = true;
        for entries in segments {
            let mut grades = entries
                .iter()
                .filter_map(|entry| Self::from_source(entry.grade.as_deref()?))
                .peekable();
            is_every_part_graded &= grades.peek().is_some();
            known.extend(grades);
        }
        if let Some(&(_, hardest)) = known.last() {
            return match (is_every_part_graded, known.len()) {
                (false, _) => Self::Partial(Some(hardest)),
                (true, 1) => Self::Graded(hardest),
                (true, _) => Self::Mixed(hardest),
            };
        }

        let entries = || segments.iter().copied().flatten();
        let stated: BTreeSet<&str> = entries().filter_map(|entry| entry.grade.as_deref()).collect();
        if stated.iter().any(|&code| code != "I") {
            Self::NotUnderstood
        } else if stated.is_empty() {
            Self::Unknown
        } else if entries().all(|entry| entry.grade.is_some()) {
            Self::Ungraded
        } else {
            Self::Partial(None)
        }
    }

    /// The specification's words, not its colours, with how hard each is. `I`, "not graded", is none of them.
    pub fn from_source(code: &str) -> Option<(u8, &'static str)> {
        match code {
            "G" => Some((1, "easy")),
            "B" => Some((2, "medium")),
            "R" => Some((3, "demanding")),
            "S" => Some((4, "expert")),
            _ => None,
        }
    }
}

/// What a route is called.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Label {
    /// By its name. A route has one at most, and it is the name of all of it, also of the segments that leave it out:
    /// a real number says that they are of the same route ([`super::key`]).
    Named,
    /// It has no name and its number is a real one: by the number. [`describe`] does not know the number, so deriving
    /// says it.
    Numbered,
    /// A path with neither name nor number. The map may label it with a nearby place.
    Unnamed,
}

impl Label {
    pub const ALL: [Self; 3] = [Self::Named, Self::Numbered, Self::Unnamed];

    pub fn code(self) -> &'static str {
        match self {
            Self::Named => "named",
            Self::Numbered => "numbered",
            Self::Unnamed => "unnamed",
        }
    }
}

/// Something about the entries that a person should look at before anything is built on them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Remark {
    /// The name is not on every segment.
    NamePartial,
    /// A special type is on some of the segments.
    TypePartial,
    /// `AnnenRute` of different kinds, or of a kind that some segments leave out: shown as Other.
    ActivityUnclear,
    /// A special type outside the specification.
    TypeNotUnderstood,
}

impl Remark {
    pub fn code(self) -> &'static str {
        match self {
            Self::NamePartial => "name_partial",
            Self::TypePartial => "type_partial",
            Self::ActivityUnclear => "activity_unclear",
            Self::TypeNotUnderstood => "type_not_understood",
        }
    }
}

/// What the entries of one route say, taken together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Description {
    pub activity: Activity,
    /// The special types every segment has. Several can be true at once: the specification lets a publisher
    /// register one beside another.
    pub special_types: Vec<&'static str>,
    pub grade: Grade,
    pub label: Label,
    /// Every name, under the spelling that most segments have (of equals the first in the order of their texts), with
    /// how many segments have it under any spelling. A route is told apart by its name ([`super::key`]), so it is one
    /// at most.
    pub names: BTreeMap<String, usize>,
    pub remarks: BTreeSet<Remark>,
}

impl Description {
    /// The name there is.
    pub fn name(&self) -> Option<&str> {
        self.names.keys().next().map(String::as_str)
    }
}

/// Takes a route's entries together. `segments` holds what each segment's entries say of this route.
pub fn describe(family: Family, segments: &[&[Entry]]) -> Description {
    let mut remarks = BTreeSet::new();

    let names = names_of(segments);
    let label = match names.values().next() {
        None => Label::Unnamed,
        Some(&covers) => {
            // For the person who reviews: the name is the route's, and the source does not write it on all of it.
            if covers < segments.len() {
                remarks.insert(Remark::NamePartial);
            }
            Label::Named
        }
    };

    let mut special_types = Vec::new();
    let types = covered(segments, |entry| entry.special_type.as_deref());
    for (code, &covers) in &types {
        match special_type(family, code) {
            Some(special) if covers == segments.len() => special_types.push(special),
            Some(_) => _ = remarks.insert(Remark::TypePartial),
            None => _ = remarks.insert(Remark::TypeNotUnderstood),
        }
    }
    let activity = match family {
        Family::Foot => Activity::Walking,
        Family::Ski => Activity::Skiing,
        Family::Cycle => Activity::Cycling,
        Family::Other => match &special_types[..] {
            [only] if types.len() == 1 => other_activity(only),
            _ => Activity::Other,
        },
    };
    if family == Family::Other && !types.is_empty() && (types.len() > 1 || special_types.is_empty()) {
        remarks.insert(Remark::ActivityUnclear);
    }

    Description {
        activity,
        special_types,
        grade: Grade::of(segments),
        label,
        names,
        remarks,
    }
}

/// Each name the entries give: those that are compared as one ([`key::compared_name`]) are one.
fn names_of(segments: &[&[Entry]]) -> BTreeMap<String, usize> {
    // By the name as compared: how many segments have each spelling, and how many have any.
    let mut found: BTreeMap<String, (BTreeMap<&str, usize>, usize)> = BTreeMap::new();
    for (spelling, covers) in covered(segments, |entry| entry.name.as_deref().and_then(key::name)) {
        let (spellings, _) = found.entry(key::compared_name(spelling)).or_default();
        spellings.insert(spelling, covers);
    }
    for entries in segments {
        let names = entries
            .iter()
            .filter_map(|entry| entry.name.as_deref().and_then(key::name));
        for name in names.map(key::compared_name).collect::<BTreeSet<_>>() {
            if let Some((_, covers)) = found.get_mut(&name) {
                *covers += 1;
            }
        }
    }

    found
        .into_values()
        .filter_map(|(spellings, covers)| {
            let most = spellings
                .into_iter()
                .max_by_key(|&(spelling, segments)| (segments, Reverse(spelling)));

            most.map(|(spelling, _)| (spelling.to_owned(), covers))
        })
        .collect()
}

/// Each value the entries give, and how many of the segments have it.
fn covered<'a>(segments: &[&'a [Entry]], value: impl Fn(&'a Entry) -> Option<&'a str>) -> BTreeMap<&'a str, usize> {
    let mut covered = BTreeMap::new();
    for entries in segments {
        for value in entries.iter().filter_map(&value).collect::<BTreeSet<_>>() {
            *covered.entry(value).or_default() += 1;
        }
    }

    covered
}

/// The specification's `spesial…type` codes under names of our own.
fn special_type(family: Family, code: &str) -> Option<&'static str> {
    Some(match (family, code) {
        (Family::Foot, "HF") => "historic",
        (Family::Foot, "KY") => "coastal",
        (Family::Foot, "KT") => "cultural",
        (Family::Foot, "NT") => "nature",
        (Family::Foot, "TR") => "exercise",
        // 5.1.2.24: "Løype for synshemmede — Enveiskjørt løype med slake kurver og lydfyr". That it is also one way is
        // told by `SegmentSource::is_one_way`.
        (Family::Ski, "SH") => "visually_impaired",
        (Family::Ski, "BV") => "mobility_impaired",
        (Family::Ski, "HL") => "dog_sledding",
        (Family::Ski, "KO") => "competition",
        (Family::Ski, "RL") => "roller_skiing",
        (Family::Cycle, "1") => "touring",
        (Family::Cycle, "2") => "off_road",
        (Family::Cycle, "3") => "downhill",
        (Family::Cycle, "4") => "commuting",
        (Family::Other, "1") => "paddling",
        (Family::Other, "2") => "riding",
        (Family::Other, "3") => "snowshoeing",
        // "ViaFerata: tilrettelagt klatresti".
        (Family::Other, "4") => "via_ferrata",
        (Family::Foot | Family::Ski, "AN") | (Family::Cycle | Family::Other, "9") => "other",
        _ => return None,
    })
}

fn other_activity(special_type: &str) -> Activity {
    match special_type {
        "paddling" => Activity::Paddling,
        "riding" => Activity::Riding,
        "snowshoeing" => Activity::Snowshoeing,
        "via_ferrata" => Activity::Climbing,
        _ => Activity::Other,
    }
}
