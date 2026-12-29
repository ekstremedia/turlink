//! Private measurements for the same account on the session and token mounts.
use super::private_json;
use crate::models::{User, statistics};
use laravel::http::{Response, StatusCode};
use laravel::prelude::*;
use laravel::time::civil::Date;
use laravel::validation::invalid;

/// All days, the typical hours of each month, records and unfinished walks.
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    Ok(private_json(StatusCode::OK, statistics::overview(&user).await?))
}

/// The local hours and individual walks in a strict YYYY-MM.
pub async fn show(
    Authenticated(user): Authenticated<User>,
    Params(month): Params<String>,
) -> laravel::Result<Response> {
    let Ok(first) = format!("{month}-01").parse::<Date>() else {
        invalid!("month" => "api.error.invalid");
    };
    if first.year() < 1 || month.len() != 7 || first.strftime("%Y-%m").to_string() != month {
        invalid!("month" => "api.error.invalid");
    }
    Ok(private_json(StatusCode::OK, statistics::month(&user, first).await?))
}
