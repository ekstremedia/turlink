//! A trip's points: a numbered batch in, stretches out (`docs/app-api.md`, "Send points: the numbering" and
//! "Delete a stretch"). Both answer `/api` and `/account`, and a trip of another account is a `404`.

use laravel::db;
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::validation::{InvalidInput, ValidRequest, invalid};
use serde_json::json;

use crate::http::handlers::api::trips::{latest_time_ms, trip_uuid};
use crate::http::handlers::api::{is_on, private_json, trip_deletion};
use crate::models::live_projection::Upload;
use crate::models::{Received, Trip, TripPoint, TripPolicy, User};
use crate::support::locale::text_key;
use crate::support::time::timestamp;

/// The most `from-to` pairs of one `DELETE trips/{uuid}/points`.
const MAX_RANGES: usize = 100;

/// One point as the device sends it. The ranges are the contract's (`docs/app-api.md`, "One point"): they
/// refuse nonsense, not walks. A key that is not here is ignored (the field list is the privacy rule: no
/// network name, no cell identity, ever). `null` and a missing key both mean "unknown" for the optional ones.
#[laravel::input]
pub struct PointInput {
    #[validate(
        required.message("api.error.required"),
        min_value(0).message("api.error.out_of_range"),
        max_value(2_000_000).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    seq: i64,
    #[validate(
        required.message("api.error.required"),
        // 2020-01-01, as in `trips::CreateTrip`.
        min_value(1_577_836_800_000_i64).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    t: i64,
    #[validate(
        required.message("api.error.required"),
        between(-90.0, 90.0).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    lat: f64,
    #[validate(
        required.message("api.error.required"),
        between(-180.0, 180.0).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    lon: f64,
    #[validate(between(-500.0, 9000.0).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    ele: Option<f64>,
    #[validate(between(0.0, 10_000.0).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    h_acc: Option<f64>,
    #[validate(between(0.0, 10_000.0).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    v_acc: Option<f64>,
    #[validate(between(0.0, 350.0).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    speed: Option<f64>,
    // Up to but not 360: the largest number a device can mean by it, short of 360 itself.
    #[validate(between(0.0, 359.999_999_999).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    bearing: Option<f64>,
    #[validate(between(0.0, 359.999_999_999).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    compass: Option<f64>,
    #[validate(between(300.0, 1100.0).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    pressure: Option<f64>,
    #[validate(between(0, 10_000_000).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    steps: Option<i64>,
    #[validate(between(0, 100).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    battery: Option<i64>,
    #[validate(invalid = "api.error.invalid")]
    charging: Option<bool>,
    #[validate(between(-50.0, 100.0).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    battery_temp: Option<f64>,
    #[validate(
        one_of(["wifi", "cellular", "ethernet", "other", "none"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    net_transport: Option<String>,
    #[validate(invalid = "api.error.invalid")]
    net_metered: Option<bool>,
    #[validate(invalid = "api.error.invalid")]
    net_roaming: Option<bool>,
    #[validate(invalid = "api.error.invalid")]
    net_validated: Option<bool>,
    #[validate(one_of(["2g", "3g", "4g", "5g"]).message("api.error.invalid"), invalid = "api.error.invalid")]
    net_type: Option<String>,
    #[validate(between(-150, 0).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    net_signal_dbm: Option<i64>,
    #[validate(
        one_of(["still", "walking", "running", "cycling", "vehicle", "unknown"]).message("api.error.invalid"),
        invalid = "api.error.invalid"
    )]
    detected_activity: Option<String>,
    #[validate(between(0, 100).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    satellites: Option<i64>,
    #[validate(invalid = "api.error.invalid")]
    new_segment: Option<bool>,
}

/// What `POST trips/{uuid}/points` says: 1 to 500 points in ascending order.
#[laravel::input]
#[validate(authenticated)]
pub struct Batch {
    #[validate(
        required.message("api.error.required"),
        min_items(1).message("api.error.required"),
        max_items(500).message("api.error.out_of_range"),
        invalid = "api.error.invalid"
    )]
    points: Vec<PointInput>,
}

impl Batch {
    /// The rules that look at more than one point or at the clock, which the rules of a field cannot see:
    /// each `seq` is one more than the one before (`points.N.seq`), and no `t` is later than a day from now
    /// (`points.N.t`). Every point's own rules have run already.
    fn check_across_points(&self) -> laravel::Result<()> {
        let latest = latest_time_ms();
        let mut errors = InvalidInput::new();

        for (index, point) in self.points.iter().enumerate() {
            if index > 0 && point.seq != self.points[index - 1].seq + 1 {
                errors.add(format!("points.{index}.seq"), "api.error.invalid");
            }
            if point.t > latest {
                errors.add(format!("points.{index}.t"), "api.error.out_of_range");
            }
        }

        if errors.is_empty() { Ok(()) } else { Err(errors.into()) }
    }

    /// The batch as rows of `trip_id`. The numbers fit a column: the rules have kept them in range.
    fn into_rows(self, trip_id: u64) -> Vec<TripPoint> {
        let small = |value: i64| i16::try_from(value).expect("a validated number fits a smallint");

        self.points
            .into_iter()
            .map(|point| TripPoint {
                trip_id,
                seq: i32::try_from(point.seq).expect("a validated number fits an integer"),
                recorded_at: timestamp(point.t),
                lat: point.lat,
                lon: point.lon,
                ele: point.ele,
                h_acc: point.h_acc,
                v_acc: point.v_acc,
                speed: point.speed,
                bearing: point.bearing,
                compass: point.compass,
                pressure: point.pressure,
                steps: point
                    .steps
                    .map(|steps| i32::try_from(steps).expect("a validated number fits an integer")),
                battery: point.battery.map(small),
                charging: point.charging,
                battery_temp: point.battery_temp,
                net_transport: point.net_transport,
                net_metered: point.net_metered,
                net_roaming: point.net_roaming,
                net_validated: point.net_validated,
                net_type: point.net_type,
                net_signal_dbm: point.net_signal_dbm.map(small),
                detected_activity: point.detected_activity,
                satellites: point.satellites.map(small),
                new_segment: point.new_segment.unwrap_or(false),
            })
            .collect()
    }
}

/// Optional proof from a recorder. Neither a writer without the walk's secret nor an
/// unguarded replay of an already-accepted sequence can claim or advance a device watermark.
#[laravel::input]
#[validate(authenticated)]
struct Origin {
    #[validate(min_value(0).message("api.error.out_of_range"), invalid = "api.error.invalid")]
    upload_epoch: Option<i64>,
    live_secret: Option<String>,
    live_revision: Option<String>,
    live_epoch: Option<i64>,
    #[validate(invalid = "api.error.invalid")]
    start_at_first_point: Option<bool>,
}

async fn origin(input: ValidRequest<Batch>) -> laravel::Result<(Batch, Upload, i64)> {
    let (batch, request) = input.into_parts();
    let proof = request.validate::<Origin>().await?;
    Ok((
        batch,
        Upload {
            secret: proof.live_secret,
            revision: proof.live_revision,
            epoch: proof.live_epoch,
            start_at_first_point: proof.start_at_first_point.unwrap_or(false),
        },
        proof.upload_epoch.unwrap_or(0),
    ))
}

/// `POST trips/{uuid}/points`: stores a batch under the trip's row lock, by the rule that a number below
/// `next_seq` is always ignored (`Trip::receive`). One statement inserts the batch and one folds it in.
pub async fn store(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    input: ValidRequest<Batch>,
) -> laravel::Result<Response> {
    let (batch, upload, epoch) = origin(input).await?;
    // Every rule of the body runs before the path is looked at, so a refused batch says nothing about the trip.
    batch.check_across_points()?;
    let uuid = trip_uuid(&uuid)?;
    let hide_ends_m = f64::from(user.share_hide_ends_m);

    let (received, trip, revision) = db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        if epoch != i64::from(trip.upload_epoch) {
            return Ok((
                Received::Gap {
                    next_seq: trip.next_seq,
                },
                trip,
                None,
            ));
        }
        let received = trip
            .receive_from(batch.into_rows(trip.id), hide_ends_m, &upload)
            .await?;

        let revision = if upload.secret.is_some() {
            Some(Trip::find(trip.id).await?.or_abort(404)?.revision())
        } else {
            None
        };
        Ok((received, trip, revision))
    })
    .await?;

    match received {
        Received::Gap { next_seq } => {
            let mut body = json!({ "message": text_key("api.error.trip_seq_gap"), "next_seq": next_seq });
            if epoch != i64::from(trip.upload_epoch) {
                body["upload_epoch"] = json!(trip.upload_epoch);
            }
            Ok(private_json(StatusCode::CONFLICT, body))
        }
        Received::Stored {
            accepted,
            next_seq,
            naming,
        } => {
            // A trip that had ended is named again, after the commit so that the tiles are not read under the
            // lock. A failed write is a `500` for a batch that is stored (the retry answers `accepted: 0`), and
            // `AND NOT name_typed` keeps a typed name: see `Trip::name_from`.
            if let Some(track) = naming {
                trip.name_from(track).await?;
            }

            let mut body = json!({ "accepted": accepted, "next_seq": next_seq });
            if let Some(revision) = revision {
                body["revision"] = json!(revision);
            }
            Ok(private_json(StatusCode::OK, body))
        }
    }
}

/// The version whose contiguous point prefix a guarded uploader observed.
#[laravel::query]
pub struct UploadQuery {
    revision: Option<String>,
}

/// Append exactly one batch under the acknowledged revision. Guarded batches never partially overlap.
pub async fn store_unshared(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Query(query): Query<UploadQuery>,
    input: ValidRequest<Batch>,
) -> laravel::Result<Response> {
    let (batch, upload, epoch) = origin(input).await?;
    batch.check_across_points()?;
    let uuid = trip_uuid(&uuid)?;
    db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        laravel::abort_if(epoch != i64::from(trip.upload_epoch), 412)?;
        if batch.points.first().map(|point| point.seq) != Some(i64::from(trip.next_seq)) {
            return Ok(private_json(
                StatusCode::CONFLICT,
                json!({ "message": text_key("api.error.trip_seq_gap"), "next_seq": trip.next_seq }),
            ));
        }
        trip_deletion::require_upload(&trip, query.revision.as_deref().unwrap_or("")).await?;
        let receive = trip
            .receive_from(batch.into_rows(trip.id), f64::from(user.share_hide_ends_m), &upload)
            .await?;
        let Received::Stored { accepted, next_seq, .. } = receive else {
            unreachable!("the first sequence was checked under the trip lock")
        };
        let updated = Trip::find(trip.id).await?.or_abort(404)?;
        Ok(private_json(
            StatusCode::OK,
            json!({ "accepted": accepted, "next_seq": next_seq, "revision": updated.revision() }),
        ))
    })
    .await
}

/// The query of `DELETE trips/{uuid}/points`.
#[laravel::query]
pub struct RangesQuery {
    ranges: Option<String>,
    revision: Option<String>,
}

/// `ranges=10-42,60-61` as the pairs it holds, or `None` when it is not 1 to 100 pairs of whole numbers with
/// `from` not above `to`. Both ends are included; numbers are `seq`s, so non-negative.
pub fn parse_ranges(text: &str) -> Option<Vec<(i32, i32)>> {
    let pairs: Vec<&str> = text.split(',').collect();
    if pairs.len() > MAX_RANGES {
        return None;
    }
    let mut ranges = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let (from, to) = pair.split_once('-')?;
        let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
        if !digits(from) || !digits(to) {
            return None;
        }
        // A number too long for an `i32` is a number past anything that exists: it is cut to the widest `seq`.
        let number = |text: &str| text.parse::<i32>().unwrap_or(i32::MAX);
        let (from, to) = (number(from), number(to));
        if from > to {
            return None;
        }
        ranges.push((from, to));
    }

    Some(ranges)
}

/// The pairs of `ranges` with those that overlap or touch joined, in ascending order: deleting them one by
/// one in that order marks each stretch's successor once.
pub fn merged(mut ranges: Vec<(i32, i32)>) -> Vec<(i32, i32)> {
    ranges.sort_unstable();
    let mut merged: Vec<(i32, i32)> = Vec::with_capacity(ranges.len());
    for (from, to) in ranges {
        match merged.last_mut() {
            Some(last) if from <= last.1.saturating_add(1) => last.1 = last.1.max(to),
            _ => merged.push((from, to)),
        }
    }

    merged
}

/// `DELETE trips/{uuid}/points?ranges=`: deletes the stretches, makes the point after each start a new
/// segment, and computes the numbers and the line again (`Trip::delete_stretches`).
pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Params(uuid): Params<String>,
    Query(query): Query<RangesQuery>,
) -> laravel::Result<Response> {
    // The input is judged before the trip is looked up, as the body of every other route is: a refusal of
    // `ranges` says nothing about whether the trip exists.
    let Some(text) = query.ranges.as_deref() else {
        invalid!("ranges" => "api.error.required");
    };
    let Some(ranges) = parse_ranges(text) else {
        invalid!("ranges" => "api.error.invalid");
    };
    let uuid = trip_uuid(&uuid)?;
    let hide_ends_m = f64::from(user.share_hide_ends_m);

    let acknowledge = is_on(query.revision.as_deref());
    let (deleted, naming, trip, revision) = db::transaction(async |_| {
        let trip = Trip::lock(uuid).await?.or_abort(404)?;
        user.authorize(TripPolicy::update, &trip).await?;
        let (deleted, naming) = trip.delete_stretches(&merged(ranges), hide_ends_m).await?;

        let revision = if acknowledge {
            Some(Trip::find(trip.id).await?.or_abort(404)?.revision())
        } else {
            None
        };
        Ok((deleted, naming, trip, revision))
    })
    .await?;
    // After the commit, as for a batch (`Trip::name_from`); the delete is stored even if this write fails, and
    // repeating it deletes `0`.
    if let Some(track) = naming {
        trip.name_from(track).await?;
    }

    let mut answer = json!({ "deleted": deleted, "next_seq": trip.next_seq });
    if let Some(revision) = revision {
        answer["generation"] = json!(trip.upload_generation());
        answer["previous_revision"] = json!(trip.revision());
        answer["revision"] = json!(revision);
    }
    Ok(private_json(StatusCode::OK, answer))
}

#[cfg(test)]
mod tests {
    use super::{merged, parse_ranges};

    #[test]
    fn ranges_are_pairs_of_whole_numbers_with_both_ends_included() {
        assert_eq!(parse_ranges("10-42,60-61"), Some(vec![(10, 42), (60, 61)]));
        assert_eq!(parse_ranges("5-5"), Some(vec![(5, 5)]));
    }

    #[test]
    fn a_malformed_range_is_refused() {
        for bad in [
            "", "10", "10-", "-5", "a-b", "1.5-3", "5-3", "1-2,", "1--2", "+1-2", "1-2-3", " 1-2",
        ] {
            assert_eq!(parse_ranges(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn a_hundred_pairs_are_fine_and_a_hundred_and_one_are_not() {
        let pairs = |count: usize| (0..count).map(|n| format!("{n}-{n}")).collect::<Vec<_>>().join(",");

        assert_eq!(parse_ranges(&pairs(100)).map(|ranges| ranges.len()), Some(100));
        assert_eq!(parse_ranges(&pairs(101)), None);
    }

    #[test]
    fn a_number_past_every_seq_is_cut_and_not_refused() {
        assert_eq!(parse_ranges("5-99999999999999999999"), Some(vec![(5, i32::MAX)]));
    }

    #[test]
    fn overlapping_and_touching_ranges_become_one() {
        assert_eq!(
            merged(vec![(60, 61), (10, 42), (40, 50), (51, 52)]),
            vec![(10, 52), (60, 61)]
        );
        assert_eq!(merged(vec![(0, i32::MAX), (5, 6)]), vec![(0, i32::MAX)]);
    }
}
