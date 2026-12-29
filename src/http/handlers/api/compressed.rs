//! For the answers that are sent compressed by this server itself, the catalogue's tiles and lines: whether the
//! client takes gzip.

/// Whether an `Accept-Encoding` names gzip, or anything, and does not refuse it. A client that sends none is answered
/// as it is.
pub fn takes_gzip(accepted: Option<&str>) -> bool {
    let offers = |wanted: &str| {
        accepted.unwrap_or_default().split(',').find_map(|offer| {
            let mut parts = offer.split(';');
            let coding = parts.next().unwrap_or_default().trim();
            let weight = parts
                .find_map(|part| part.trim().strip_prefix("q="))
                .and_then(|weight| weight.parse::<f32>().ok())
                .unwrap_or(1.0);

            coding.eq_ignore_ascii_case(wanted).then_some(weight > 0.0)
        })
    };

    offers("gzip").or_else(|| offers("*")).unwrap_or(false)
}
