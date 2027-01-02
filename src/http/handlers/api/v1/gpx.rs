//! `GET /v1/routes/{id}/gpx`: GPX 1.1 export (`application/gpx+xml`) with credit and licence metadata.

use laravel::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE, HeaderValue};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use turlink_core::{GpxLink, GpxMetadata, Point, Segment, Trip, Waypoint, write_gpx_with_metadata};

use super::DISCLAIMER;
use super::geometry::{ExportableRoute, load_exportable};
use crate::http::handlers::api::trip_gpx::file_stem;

/// `GET /v1/routes/{id}/gpx`.
pub async fn show(Params(id): Params<String>) -> laravel::Result<Response> {
    let route = match load_exportable(&id).await? {
        Ok(route) => route,
        Err(problem) => return Ok(problem.into_response()),
    };

    let stem = file_stem(route.name.as_deref().or(route.number.as_deref()));
    let body = render_gpx(&route);

    let mut response = Response::new(body).with_status(StatusCode::OK);
    let headers = response.headers_mut();
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/gpx+xml; charset=utf-8"),
    );
    headers.insert(
        CONTENT_DISPOSITION,
        HeaderValue::from_str(&format!("attachment; filename=\"{stem}.gpx\""))
            .unwrap_or_else(|_| HeaderValue::from_static("attachment; filename=\"route.gpx\"")),
    );
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(route.cache));
    Ok(response)
}

fn render_gpx(route: &ExportableRoute) -> String {
    let mut description_parts = Vec::new();
    if let Some(desc) = route.description.as_deref().filter(|s| !s.is_empty()) {
        description_parts.push(desc.to_owned());
    }
    let mut credit_line = format!(
        "Credit: {} ({}, {})",
        route.credit.attribution, route.credit.licence, route.credit.licence_url
    );
    if let Some(changes) = &route.credit.changes {
        credit_line.push_str(". ");
        credit_line.push_str(changes);
    }
    credit_line.push('.');
    description_parts.push(credit_line);
    for src in &route.credit.sources {
        let who = src.attribution.as_deref().unwrap_or("Anonymous");
        let title = src.title.as_deref().unwrap_or("Source route");
        description_parts.push(format!(
            "Adapted from: {title} by {who} ({}, {}).",
            src.licence, src.licence_url
        ));
    }
    description_parts.push(DISCLAIMER.to_owned());

    let segments = route
        .segments
        .iter()
        .map(|seg| Segment {
            points: seg
                .iter()
                .map(|&(lon, lat, ele)| {
                    let mut point = Point::new(lat, lon);
                    point.ele = ele;
                    point
                })
                .collect(),
        })
        .collect();

    let waypoints = route
        .places
        .iter()
        .map(|place| Waypoint {
            lat: place.lat,
            lon: place.lon,
            ele: None,
            name: place.name.clone().or_else(|| Some(place.kind.clone())),
            desc: place.note.clone(),
            sym: Some(place.kind.clone()),
        })
        .collect();

    let trip = Trip {
        name: route.name.clone().or_else(|| route.number.clone()),
        description: Some(description_parts.join("\n\n")),
        waypoints,
        routes: Vec::new(),
        segments,
    };

    let mut links = vec![GpxLink {
        href: route.links.web.clone(),
        text: Some("TurLink".to_owned()),
    }];
    if let Some(source_url) = &route.credit.source_url {
        links.push(GpxLink {
            href: source_url.clone(),
            text: Some("Source dataset".to_owned()),
        });
    }

    let meta = GpxMetadata {
        author: Some(route.credit.attribution.clone()),
        copyright_author: Some(route.credit.attribution.clone()),
        copyright_licence: Some(route.credit.licence_url.clone()),
        links,
    };

    write_gpx_with_metadata(&trip, &meta)
}
