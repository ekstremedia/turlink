//! Check the same notice settings that govern public signup, without printing their values.

use laravel::console::{Console, command};

use crate::config::contact::Contact;
use crate::config::legal::{self, Legal};

/// List missing public notice settings. This does not approve a document or change registration.
#[command("privacy:check")]
pub async fn check(console: &mut Console) -> laravel::Result<u8> {
    console.line(format!("TurLink notices {}", legal::VERSION));
    let mut incomplete = false;
    let config = laravel::config();
    for (setting, locale) in config.section::<Legal>().missing(config.section::<Contact>()) {
        incomplete = true;
        match locale {
            Some(locale) => console.line(format!("Review {setting}_{}", locale.code().to_ascii_uppercase())),
            None => console.line(format!("Review {setting}")),
        }
    }
    if incomplete {
        console.error("Public notice settings are incomplete. See docs/self-hosting.md.");
        return Ok(1);
    }
    console.line("Notice settings complete. Check the signed decisions and the registration switch separately.");
    Ok(0)
}
