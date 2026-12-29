//! How a person reaches the people who run this site.

use laravel::config::Section;

use crate::config::legal::complete;

/// Where to reach the operator: on a closed account refusal, in the public notices and in `security.txt`.
#[derive(Debug, Clone, Section)]
pub struct Contact {
    #[env("CONTACT_EMAIL")]
    pub email: Option<String>,
}

impl Contact {
    /// The address, or `None` when the setting is absent, empty or not an address yet.
    pub fn address() -> Option<String> {
        laravel::config().section::<Contact>().usable().map(str::to_owned)
    }

    pub(super) fn usable(&self) -> Option<&str> {
        self.email.as_deref().filter(|email| {
            complete(email)
                && !email.contains(char::is_whitespace)
                && email
                    .split_once('@')
                    .is_some_and(|(name, domain)| !name.is_empty() && !domain.is_empty() && !domain.contains('@'))
        })
    }
}
