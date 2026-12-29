use laravel::config::app::App;
use laravel::config::{self, Env};

/// ISO 639's code for "no linguistic content". There is no `lang/zxx.json`, and there must not be one.
const NO_LANGUAGE: &str = "zxx";

/// The framework translates every validation message it finds in `lang/*.json` (since 0.5). Those files are ours: a
/// refusal is a key of them, such as `api.error.required`, which the apps and the pages turn into text themselves
/// (`docs/app-api.md`). In a language without a file it finds nothing and leaves the key as it is. Set here and not
/// with `APP_LOCALE`, so that no server can be without it.
#[config::section]
fn app(env: &Env) -> App {
    App {
        // TurLink serves its own scripts and styles, even when the host sets ASSET_URL.
        asset_url: None,
        locale: NO_LANGUAGE.to_owned(),
        fallback_locale: NO_LANGUAGE.to_owned(),
        ..App::from_env(env)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vite_assets_stay_on_the_sites_own_origin() {
        let env = Env::from_iter([("ASSET_URL", "https://assets.example.test")]);
        assert_eq!(app(&env).asset_url, None);
    }
}
