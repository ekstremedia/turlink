//! How long a session lasts: a day after the last request, and not the framework's two hours.
//!
//! A time limit under 20 hours needs a warning and a way to extend it (WCAG 2.2.1). The browser's own cookie already
//! brings a person back after the session (`http::middleware::browser`), but what only the session holds, such as a form's
//! proof or a code sent by email, went with it. The administrators' confirmation and a recent sign-in have shorter
//! limits of their own, which this one does not touch.

use std::time::Duration;

use laravel::config::session::Session;
use laravel::config::{self, Env};

/// The default of `SESSION_LIFETIME`, which is in minutes.
const DAY: Duration = Duration::from_hours(24);

/// The framework's section, with a day where `SESSION_LIFETIME` says nothing.
#[config::section]
fn session(env: &Env) -> Session {
    let session = Session::from_env(env);

    match env.get::<String>("SESSION_LIFETIME") {
        Some(_) => session,
        None => Session {
            lifetime: DAY.into(),
            ..session
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_lasts_a_day_unless_the_setting_says_otherwise() {
        let lasts = |env: &Env| *session(env).lifetime;

        assert_eq!(lasts(&Env::default()), DAY);
        assert_eq!(
            lasts(&Env::from_iter([("SESSION_LIFETIME", "30")])),
            Duration::from_mins(30)
        );
    }
}
