//! One approval covers the dated terms and privacy notice, in all four languages.

use laravel::config::Section;

use crate::config::contact::Contact;
use crate::config::developer::Developer;
use crate::support::Locale;

/// Change with the documents. Archive the approved wording and public settings for each version.
pub const VERSION: &str = "2026-12-29";

/// Facts that can only be established by the operator of this deployment.
#[derive(Clone, Section)]
pub struct Legal {
    /// Public legal name, address and registration details.
    #[env("LEGAL_OPERATOR")]
    operator: Option<String>,
    #[env("LEGAL_HOSTING_NB")]
    hosting_nb: Option<String>,
    #[env("LEGAL_HOSTING_NN")]
    hosting_nn: Option<String>,
    #[env("LEGAL_HOSTING_EN")]
    hosting_en: Option<String>,
    #[env("LEGAL_HOSTING_ES")]
    hosting_es: Option<String>,
    #[env("LEGAL_PUBLISHED_VERSION")]
    approved: Option<String>,
    #[env("LEGAL_PROCESSING_NB")]
    processing_nb: Option<String>,
    #[env("LEGAL_PROCESSING_NN")]
    processing_nn: Option<String>,
    #[env("LEGAL_PROCESSING_EN")]
    processing_en: Option<String>,
    #[env("LEGAL_PROCESSING_ES")]
    processing_es: Option<String>,
    #[env("LEGAL_TRANSFERS_NB")]
    transfers_nb: Option<String>,
    #[env("LEGAL_TRANSFERS_NN")]
    transfers_nn: Option<String>,
    #[env("LEGAL_TRANSFERS_EN")]
    transfers_en: Option<String>,
    #[env("LEGAL_TRANSFERS_ES")]
    transfers_es: Option<String>,
    #[env("LEGAL_RETENTION_NB")]
    retention_nb: Option<String>,
    #[env("LEGAL_RETENTION_NN")]
    retention_nn: Option<String>,
    #[env("LEGAL_RETENTION_EN")]
    retention_en: Option<String>,
    #[env("LEGAL_RETENTION_ES")]
    retention_es: Option<String>,
}

/// Deployment facts are reviewed separately for each topic, with no fallback across languages.
pub(crate) struct Facts<'a> {
    pub processing: &'a str,
    pub transfers: &'a str,
    pub retention: &'a str,
}

impl Legal {
    /// Who runs this site, shown before approval too. Nothing until the setting holds a finished text.
    pub(crate) fn operator(&self) -> Option<&str> {
        self.operator.as_deref().filter(|name| complete(name))
    }

    /// Who runs the server and where, shown like the operator. Optional: `LEGAL_PROCESSING_*` is what approval asks for.
    pub(crate) fn hosting(&self, locale: Locale) -> Option<&str> {
        let hosting = match locale {
            Locale::Nb => &self.hosting_nb,
            Locale::Nn => &self.hosting_nn,
            Locale::En => &self.hosting_en,
            Locale::Es => &self.hosting_es,
        };
        hosting.as_deref().filter(|text| complete(text))
    }

    /// Use the same text for rendering, registration and the operator's readiness check.
    pub(crate) fn facts(&self, locale: Locale) -> Facts<'_> {
        let (processing, transfers, retention) = match locale {
            Locale::Nb => (&self.processing_nb, &self.transfers_nb, &self.retention_nb),
            Locale::Nn => (&self.processing_nn, &self.transfers_nn, &self.retention_nn),
            Locale::En => (&self.processing_en, &self.transfers_en, &self.retention_en),
            Locale::Es => (&self.processing_es, &self.transfers_es, &self.retention_es),
        };
        Facts {
            processing: processing.as_deref().unwrap_or_default().trim(),
            transfers: transfers.as_deref().unwrap_or_default().trim(),
            retention: retention.as_deref().unwrap_or_default().trim(),
        }
    }

    /// The release check formats the missing keys. Request paths only need the first failure.
    pub(crate) fn missing(&self, contact: &Contact) -> impl Iterator<Item = (&'static str, Option<Locale>)> {
        let required = [
            ("LEGAL_PUBLISHED_VERSION", self.approved.as_deref() == Some(VERSION)),
            ("LEGAL_OPERATOR", self.operator().is_some()),
            ("CONTACT_EMAIL", contact.usable().is_some()),
        ];
        let general = required.into_iter().filter(|(_, set)| !set).map(|(key, _)| (key, None));
        general.chain(Locale::ALL.into_iter().flat_map(move |locale| {
            let facts = self.facts(locale);
            [
                ("LEGAL_PROCESSING", facts.processing),
                ("LEGAL_TRANSFERS", facts.transfers),
                ("LEGAL_RETENTION", facts.retention),
            ]
            .into_iter()
            .filter(|(_, value)| !complete(value))
            .map(move |(key, _)| (key, Some(locale)))
        }))
    }
}

// An unfinished marker from the drafting worksheet must not appear in a public notice.
pub(super) fn complete(value: &str) -> bool {
    !value.trim().is_empty() && !value.contains("[[") && !value.contains("]]")
}

/// Registration can ask for agreement only to documents that every reader can open.
pub fn published() -> bool {
    let config = laravel::config();
    config
        .section::<Legal>()
        .missing(config.section::<Contact>())
        .next()
        .is_none()
}

/// Permit marked drafts only on development and test sites.
pub fn preview() -> bool {
    matches!(
        laravel::config().section::<Developer>().environment.as_str(),
        "local" | "development" | "testing"
    )
}

/// Losing approval for the current version pauses public signup without affecting current accounts.
pub fn permits_signup() -> bool {
    preview() || published()
}
