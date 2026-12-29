//! One route segment by segment, for the person who writes a review of it (`docs/route-catalogue.md`, "Reviewed
//! outings"): the source identities as a document has them, the joints between them, and what each has to be looked at
//! for. It is the provider's data and printed only when a route is asked for.

use std::collections::BTreeSet;
use std::fmt::{self, Display, Formatter};

use laravel::db;
use laravel::str::Uuid;

use super::assemble::{Assembly, Line, assemble};
use super::derive::require_derived;
use super::describe::{Entry, describe};
use super::draw::{Ceilings, Path};
use super::outings::facts;
use super::projection::to_longitude_latitude;
use super::review::{DirectedSegment, Direction, Facts, remarks, told_of};
use super::stage::failure;
use super::{Failure, Reason, blocking};

/// A route laid out by its runs, in the order it is drawn, which says nothing of which way anyone should go.
#[derive(Debug, Clone)]
pub struct Listing {
    generation: i64,
    route: Uuid,
    facts: Facts,
    assembly: Assembly,
}

/// Lays out a route of a derived generation.
pub async fn listing(generation: i64, route: Uuid, ceilings: &Ceilings) -> Result<Listing, Failure> {
    require_derived(generation).await?;
    let identity = db::query!("SELECT id FROM route_identities WHERE public_id = {route}")
        .scalar::<i64>()
        .await
        .map_err(failure)?
        .ok_or(Reason::RouteMissing)?;
    let facts = facts(generation, identity)
        .await
        .map_err(failure)?
        .ok_or(Reason::RouteMissing)?;
    let ceiling = ceilings.ground;

    blocking(move || {
        let lines: Vec<&Line> = facts.source.segments.iter().map(|segment| &segment.line).collect();
        let assembly = assemble(&lines, ceiling);

        Ok(Listing {
            generation,
            route,
            facts,
            assembly,
        })
    })
    .await
}

impl Listing {
    fn segment(&self, line: usize, reversed: bool) -> DirectedSegment {
        let segment = &self.facts.segments[line];

        DirectedSegment {
            namespace: segment.namespace.clone(),
            local_id: segment.local_id.clone(),
            direction: match reversed {
                true => Direction::Backward,
                false => Direction::Forward,
            },
        }
    }

    /// What a review that uses the segments has to accept.
    fn remarks(&self, used: impl IntoIterator<Item = usize>) -> String {
        if self.assembly.ground.is_none() {
            return "not known".to_owned();
        }
        let used: BTreeSet<usize> = used.into_iter().collect();
        let entries: Vec<&[Entry]> = used
            .iter()
            .map(|&at| &self.facts.source.segments[at].entries[..])
            .collect();
        let description = describe(self.facts.source.family, &entries);
        let found = remarks(&self.facts, &self.assembly, &used, &description);
        let codes: Vec<String> = found.into_keys().collect();

        match codes.is_empty() {
            true => "nothing".to_owned(),
            false => codes.join(", "),
        }
    }

    fn metres(&self, line: usize) -> f64 {
        let positions = &self.facts.source.segments[line].line.positions;

        Path {
            places: positions.iter().copied().map(to_longitude_latitude).collect(),
            closed: false,
        }
        .length_m()
    }

    /// Where a segment begins or ends as it is gone, as a document has a place.
    fn joint(&self, line: usize, reversed: bool, end: usize) -> String {
        let [longitude, latitude] = to_longitude_latitude(self.facts.source.segments[line].line.at(reversed)[end]);

        format!("{{\"longitude\":{longitude:.6},\"latitude\":{latitude:.6}}}")
    }
}

impl Display for Listing {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        let all = 0..self.facts.segments.len();
        writeln!(out, "route {} in generation {}", self.route, self.generation)?;
        writeln!(
            out,
            "  {}, {} segments",
            self.assembly.shape.map_or("no_line", |shape| shape.code()),
            all.len()
        )?;
        if self.assembly.ground.is_none() {
            writeln!(
                out,
                "  its ground is more than is examined: no outing on it can be approved"
            )?;
        }
        writeln!(out, "  to accept for all of it: {}", self.remarks(all.clone()))?;
        writeln!(
            out,
            "The order is that of the drawing. It says nothing of a start or a direction. Provider data: keep it out of Git."
        )?;

        let mut listed = BTreeSet::new();
        for (run, number) in self.assembly.runs.iter().zip(1..) {
            let first = run.steps[0];
            write!(out, "\npart {number}")?;
            if run.closed {
                write!(out, ", closes on itself")?;
            }
            writeln!(out, "\n  {}", self.joint(first.line, first.reversed, 0))?;
            for step in &run.steps {
                listed.insert(step.line);
                writeln!(out, "    {}", self.segment(step.line, step.reversed))?;
                writeln!(
                    out,
                    "      {:.0} m, {}, to accept: {}",
                    self.metres(step.line),
                    told_of(self.facts.source.family, &self.facts.source.segments[step.line]),
                    self.remarks([step.line])
                )?;
                writeln!(out, "  {}", self.joint(step.line, step.reversed, 1))?;
            }
        }

        let left: Vec<usize> = all.filter(|at| !listed.contains(at)).collect();
        if !left.is_empty() {
            writeln!(
                out,
                "\nnot drawn: without length, or on exactly the ground of one above"
            )?;
        }
        for at in left {
            writeln!(out, "    {}", self.segment(at, false))?;
        }

        Ok(())
    }
}
