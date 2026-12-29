//! What only the whole file can say of which route is which (`docs/route-catalogue.md`, "Which pieces are one route").
//! The reader ([`super::collect`]) makes one route for each keeper, number and name, and one for a number's nameless
//! segments. Here that last one stays, joins the one name the number has, or is parted into **stretches**: segments
//! that hang together.
//!
//! | The number | Its nameless segments |
//! | --- | --- |
//! | real, no name anywhere | one route, in as many loose parts as it has |
//! | real, one name | that name's route: the number says they are the same |
//! | real, several names | a route where they hang together |
//! | made up, whatever its names | a route where they hang together |
//!
//! "Hang together" is that lines touch, or lie within [`JOINED_M`] of each other, one by one in a chain.
//!
//! Then **the routes of one family, maintainer and name under made-up numbers that hang together become one**. Many
//! made-up numbers are a day's batch and no route, so one trail stands under several and fills its own gaps with
//! them. A route is never cut by this: what touches one of its parts joins all of it. Real numbers take no part.
//! Where the name stands on more than [`TRAIL_NUMBERS`] made-up numbers of the maintainer it is an area's, and the
//! numbers keep its routes apart, except a chain that is plainly one trail: at most [`TRAIL_BRANCHINGS`] places in
//! all of it where more than two ends meet, as the graph of a route has them ([`super::assemble`]).

use std::collections::{BTreeMap, BTreeSet, HashMap};

use laravel::db::{self, FromRow};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::assemble::{JOINED_M, branching_places};
use super::collect::{Collected, GroupMark, bytea};
use super::identity::{Content, Hash16};

/// The most made-up numbers of one maintainer that a name can stand on and still be one trail's wherever its routes
/// hang together. On the national file an area's name stands on up to 201.
const TRAIL_NUMBERS: usize = 5;

/// The most branching places that all of a chain has and is still one trail, on however many numbers its name
/// stands. A trail has a spur or two; the paths of an area meet all over.
const TRAIL_BRANCHINGS: usize = 2;

#[derive(Serialize)]
struct Merged {
    old_id: u32,
    new_id: u32,
}

/// A nameless route that becomes a stretch, under the key of one.
#[derive(Serialize)]
struct Parted {
    old_id: u32,
    new_id: u32,
    key_hash: String,
}

#[derive(Serialize)]
struct Moved {
    old_id: u32,
    feature_id: u32,
    new_id: u32,
}

/// One segment of a nameless route, and which of its bunches it is in.
#[derive(FromRow)]
struct Bunched {
    group_id: i32,
    feature_id: i32,
    bunch: i32,
}

/// One segment of a named route under a made-up number.
#[derive(FromRow)]
struct Batched {
    group_id: i32,
    /// The route's number, as published.
    number: String,
    bunch: i32,
    /// Which family, maintainer and name the route is of: segments are bunched within one.
    set_at: i32,
}

#[derive(Serialize)]
struct Asked {
    group_id: u32,
    set_at: usize,
}

#[derive(Serialize)]
struct Edge {
    group_id: u32,
    feature_id: u32,
}

/// Settles which routes there are, both their rows and what is remembered of them. Call it in the generation's
/// transaction, when every segment is written and the planner knows the tables.
pub(super) async fn gather(generation: i64, collected: &mut Collected) -> laravel::Result<()> {
    let number_of = |group: &GroupMark| (group.family as i16, group.maintainer, group.number);
    let mut named: HashMap<(i16, Hash16, Hash16), Vec<usize>> = HashMap::new();
    for (at, group) in collected.groups.iter().enumerate() {
        if group.name.is_some() {
            named.entry(number_of(group)).or_default().push(at);
        }
    }

    // By index in `collected.groups`.
    let mut joined: Vec<(usize, usize)> = Vec::new();
    let mut apart: Vec<usize> = Vec::new();
    for (at, group) in collected.groups.iter().enumerate() {
        if group.name.is_some() {
            continue;
        }
        match named.get(&number_of(group)).map_or(&[][..], Vec::as_slice) {
            [] if group.is_real => {}
            [only] if group.is_real => joined.push((at, *only)),
            _ => apart.push(at),
        }
    }

    part(generation, collected, &apart).await?;
    join(generation, collected, &joined).await?;
    join_batches(generation, collected).await
}

/// Makes a stretch of each bunch of lines that hang together. The one with the lowest segment identity keeps the
/// route's row.
async fn part(generation: i64, collected: &mut Collected, apart: &[usize]) -> laravel::Result<()> {
    if apart.is_empty() {
        return Ok(());
    }
    let ids: Vec<u32> = apart.iter().map(|&at| collected.groups[at].id).collect();
    let ids = serde_json::to_string(&ids)?;
    let rows = db::query!(
        "SELECT e.group_id, e.feature_id,
                ST_ClusterDBSCAN(f.line_source, {JOINED_M}::float8, 1) OVER (PARTITION BY e.group_id) AS bunch
           FROM route_edges e
           JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id
          WHERE e.generation_id = {generation}
            AND e.group_id IN (SELECT value::int FROM jsonb_array_elements_text({ids}::jsonb))"
    )
    .select_as::<Bunched>()
    .await?;
    let bunch_of: HashMap<(u32, u32), i32> = rows
        .iter()
        .map(|row| {
            (
                (row.group_id.cast_unsigned(), row.feature_id.cast_unsigned()),
                row.bunch,
            )
        })
        .collect();

    let mut next = collected.groups.last().map_or(0, |group| group.id);
    let (mut parted, mut moved, mut made) = (Vec::new(), Vec::new(), Vec::new());
    for &at in apart {
        let group = &mut collected.groups[at];
        let old_id = group.id;
        let key = group.stretch_key.unwrap_or(group.key);
        let mut bunches: BTreeMap<i32, Vec<(u32, [u8; 32])>> = BTreeMap::new();
        for (feature_id, entries) in std::mem::take(&mut group.members) {
            let bunch = bunch_of.get(&(old_id, feature_id)).copied().unwrap_or_default();
            bunches.entry(bunch).or_default().push((feature_id, entries));
        }
        // By their lowest segment, so that neither the file's order nor the database's decides which is which.
        let mut bunches: Vec<_> = bunches.into_values().collect();
        bunches.sort_by_cached_key(|members| {
            members
                .iter()
                .map(|&(id, _)| collected.segments[id as usize - 1].identity)
                .min()
        });

        let mut bunches = bunches.into_iter();
        group.is_stretch = true;
        group.key = key;
        group.members = bunches.next().unwrap_or_default();
        parted.push(Parted {
            old_id,
            new_id: old_id,
            key_hash: bytea(&key),
        });
        for members in bunches {
            next += 1;
            parted.push(Parted {
                old_id,
                new_id: next,
                key_hash: bytea(&key),
            });
            moved.extend(members.iter().map(|&(feature_id, _)| Moved {
                old_id,
                feature_id,
                new_id: next,
            }));
            made.push(GroupMark {
                id: next,
                members,
                ..collected.groups[at]
            });
        }
    }
    collected.groups.append(&mut made);

    let parted = serde_json::to_string(&parted)?;
    db::query!(
        "UPDATE route_groups g SET is_stretch = true, key_hash = r.key_hash
           FROM jsonb_to_recordset({parted}::jsonb) AS r (old_id int, new_id int, key_hash bytea)
          WHERE g.generation_id = {generation} AND g.id = r.new_id AND r.new_id = r.old_id"
    )
    .update()
    .await?;
    db::query!(
        "INSERT INTO route_groups (generation_id, id, family, key_hash, maintainer_key, number_key, is_stretch)
         SELECT g.generation_id, r.new_id, g.family, r.key_hash, g.maintainer_key, g.number_key, true
           FROM jsonb_to_recordset({parted}::jsonb) AS r (old_id int, new_id int, key_hash bytea)
           JOIN route_groups g ON g.generation_id = {generation} AND g.id = r.old_id
          WHERE r.new_id <> r.old_id"
    )
    .insert()
    .await?;

    let moved = serde_json::to_string(&moved)?;
    db::query!(
        "UPDATE route_edges e SET group_id = r.new_id
           FROM jsonb_to_recordset({moved}::jsonb) AS r (old_id int, feature_id int, new_id int)
          WHERE e.generation_id = {generation} AND e.group_id = r.old_id AND e.feature_id = r.feature_id"
    )
    .update()
    .await?;
    db::query!(
        "UPDATE route_memberships m SET group_id = r.new_id
           FROM jsonb_to_recordset({moved}::jsonb) AS r (old_id int, feature_id int, new_id int)
          WHERE m.generation_id = {generation} AND m.feature_id = r.feature_id AND m.group_id = r.old_id"
    )
    .update()
    .await?;

    Ok(())
}

/// Moves what a nameless route holds to the named one, and takes the nameless one away. No segment is in both: one
/// with an entry of each was given to the name as it was read.
async fn join(generation: i64, collected: &mut Collected, joined: &[(usize, usize)]) -> laravel::Result<()> {
    if joined.is_empty() {
        return Ok(());
    }
    let mut rows = Vec::with_capacity(joined.len());
    for &(from, into) in joined {
        let members = std::mem::take(&mut collected.groups[from].members);
        collected.groups[into].members.extend(members);
        rows.push(Merged {
            old_id: collected.groups[from].id,
            new_id: collected.groups[into].id,
        });
    }
    // Only now: the indices above are of the list as it was.
    collected.groups.retain(|group| !group.members.is_empty());

    let rows = serde_json::to_string(&rows)?;
    db::query!(
        "UPDATE route_edges e SET group_id = r.new_id
           FROM jsonb_to_recordset({rows}::jsonb) AS r (old_id int, new_id int)
          WHERE e.generation_id = {generation} AND e.group_id = r.old_id"
    )
    .update()
    .await?;
    db::query!(
        "UPDATE route_memberships m SET group_id = r.new_id
           FROM jsonb_to_recordset({rows}::jsonb) AS r (old_id int, new_id int)
          WHERE m.generation_id = {generation} AND m.group_id = r.old_id"
    )
    .update()
    .await?;
    db::query!(
        "DELETE FROM route_groups g
          USING jsonb_to_recordset({rows}::jsonb) AS r (old_id int, new_id int)
          WHERE g.generation_id = {generation} AND g.id = r.old_id"
    )
    .delete()
    .await?;

    Ok(())
}

/// Makes one route of those of one name under made-up numbers that hang together (the module's head). The one of the
/// lowest number keeps the row, so that its key is the same from any order of the file.
async fn join_batches(generation: i64, collected: &mut Collected) -> laravel::Result<()> {
    // The routes under made-up numbers, by index, for each family, maintainer and name. Each has a number of its own.
    let mut named: BTreeMap<(i16, Hash16, Hash16), Vec<usize>> = BTreeMap::new();
    for (at, group) in collected.groups.iter().enumerate() {
        if let (false, Some(name)) = (group.is_real, group.name) {
            named
                .entry((group.family as i16, group.maintainer, name))
                .or_default()
                .push(at);
        }
    }
    let sets: Vec<Vec<usize>> = named.into_values().filter(|numbers| numbers.len() > 1).collect();
    if sets.is_empty() {
        return Ok(());
    }

    let mut asked = Vec::new();
    for (set_at, set) in sets.iter().enumerate() {
        for &at in set {
            asked.push(Asked {
                group_id: collected.groups[at].id,
                set_at,
            });
        }
    }
    let asked = serde_json::to_string(&asked)?;
    let rows = db::query!(
        "SELECT v.group_id, g.number_key AS number, v.set_at,
                ST_ClusterDBSCAN(f.line_source, {JOINED_M}::float8, 1) OVER (PARTITION BY v.set_at) AS bunch
           FROM jsonb_to_recordset({asked}::jsonb) AS v (group_id int, set_at int)
           JOIN route_groups g ON g.generation_id = {generation} AND g.id = v.group_id
           JOIN route_edges e ON e.generation_id = g.generation_id AND e.group_id = g.id
           JOIN route_features f ON f.generation_id = e.generation_id AND f.id = e.feature_id"
    )
    .select_as::<Batched>()
    .await?;

    // Routes that share a bunch hang together. All of a route counts, however many bunches it is in.
    let index_of: HashMap<u32, usize> = sets.iter().flatten().map(|&at| (collected.groups[at].id, at)).collect();
    let mut number_of: HashMap<usize, String> = HashMap::new();
    let mut first_in: HashMap<(i32, i32), usize> = HashMap::new();
    let mut towards: HashMap<usize, usize> = HashMap::new();
    for row in rows {
        let Some(&at) = index_of.get(&row.group_id.cast_unsigned()) else {
            continue;
        };
        number_of.insert(at, row.number);
        let first = *first_in.entry((row.set_at, row.bunch)).or_insert(at);
        let (one, other) = (root(&mut towards, first), root(&mut towards, at));
        if one != other {
            towards.insert(one.max(other), one.min(other));
        }
    }

    let (mut merged, mut kept, mut edges) = (Vec::new(), Vec::new(), Vec::new());
    for set in &sets {
        let mut chains: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        for &at in set {
            chains.entry(root(&mut towards, at)).or_default().push(at);
        }
        for mut chain in chains.into_values().filter(|chain| chain.len() > 1) {
            if set.len() > TRAIL_NUMBERS && branchings(collected, &chain) > TRAIL_BRANCHINGS {
                continue;
            }
            chain.sort_unstable_by(|a, b| number_of[a].cmp(&number_of[b]));
            let into = chain[0];
            let new_id = collected.groups[into].id;
            // A segment under two of the numbers is on the one route once, with what both say of it.
            let mut held: BTreeMap<u32, Vec<Content>> = BTreeMap::new();
            let mut entries = 0;
            for &at in &chain {
                for (feature_id, digest) in std::mem::take(&mut collected.groups[at].members) {
                    held.entry(feature_id).or_default().push(digest);
                    entries += 1;
                }
                if at != into {
                    merged.push(Merged {
                        old_id: collected.groups[at].id,
                        new_id,
                    });
                }
                kept.push(Merged {
                    old_id: collected.groups[at].id,
                    new_id,
                });
            }
            collected.edges -= entries - held.len() as u64;
            edges.extend(held.keys().map(|&feature_id| Edge {
                group_id: new_id,
                feature_id,
            }));
            collected.groups[into].members = held
                .into_iter()
                .map(|(feature_id, digests)| (feature_id, together(digests)))
                .collect();
        }
    }
    if merged.is_empty() {
        return Ok(());
    }
    // Only now: the indices above are of the list as it was.
    collected.groups.retain(|group| !group.members.is_empty());

    let kept = serde_json::to_string(&kept)?;
    db::query!(
        "DELETE FROM route_edges e
          USING jsonb_to_recordset({kept}::jsonb) AS r (old_id int, new_id int)
          WHERE e.generation_id = {generation} AND e.group_id = r.old_id"
    )
    .delete()
    .await?;
    let edges = serde_json::to_string(&edges)?;
    db::query!(
        "INSERT INTO route_edges (generation_id, group_id, feature_id)
         SELECT {generation}::bigint, r.group_id, r.feature_id
           FROM jsonb_to_recordset({edges}::jsonb) AS r (group_id int, feature_id int)"
    )
    .insert()
    .await?;
    let merged = serde_json::to_string(&merged)?;
    db::query!(
        "UPDATE route_memberships m SET group_id = r.new_id
           FROM jsonb_to_recordset({merged}::jsonb) AS r (old_id int, new_id int)
          WHERE m.generation_id = {generation} AND m.group_id = r.old_id"
    )
    .update()
    .await?;
    db::query!(
        "DELETE FROM route_groups g
          USING jsonb_to_recordset({merged}::jsonb) AS r (old_id int, new_id int)
          WHERE g.generation_id = {generation} AND g.id = r.old_id"
    )
    .delete()
    .await?;

    Ok(())
}

/// The one that stands for what this one hangs together with.
fn root(towards: &mut HashMap<usize, usize>, mut at: usize) -> usize {
    while let Some(&next) = towards.get(&at) {
        if let Some(&after) = towards.get(&next) {
            towards.insert(at, after);
        }
        at = next;
    }

    at
}

/// How many branching places all the segments of these routes have together.
fn branchings(collected: &Collected, routes: &[usize]) -> usize {
    let features: BTreeSet<u32> = routes
        .iter()
        .flat_map(|&at| collected.groups[at].members.iter().map(|&(feature_id, _)| feature_id))
        .collect();

    let segments = features.into_iter().map(|id| &collected.segments[id as usize - 1]);

    branching_places(
        segments
            .filter(|segment| segment.has_length)
            .map(|segment| (segment.line, segment.ends)),
    )
}

/// One digest of what a segment's entries say under each of several numbers, whatever order the routes came in.
fn together(mut digests: Vec<Content>) -> Content {
    if let [only] = digests[..] {
        return only;
    }
    digests.sort_unstable();
    let mut digest = Sha256::new();
    for each in digests {
        digest.update(each);
    }

    digest.finalize().into()
}
