use laravel::Application;
use laravel::foundation::ApplicationBuilder;

/// The origin a test Android app reports in `clientDataJSON` (`android:apk-key-hash:` and the base64url of a
/// made-up certificate hash). The test application lists it as an extra origin, as `.env` does in production.
pub const ANDROID_ORIGIN: &str = "android:apk-key-hash:dGVzdC1jZXJ0aWZpY2F0ZS1oYXNoLTMyLWJ5dGVzLTAwMDA";

/// Create a fresh application for tests, reading `.env.testing` or `.env` with the overrides below.
pub fn create() -> Application {
    configure().create()
}

/// Create a test builder with synthetic signups for tests of unrelated features.
pub fn configure() -> ApplicationBuilder {
    // Tests that register synthetic accounts to exercise something else should not spend CPU on proof of work.
    configure_with_altcha().with_config(|config, _| {
        config.set(SyntheticRegistrations);
    })
}

/// An in-process test double only. A deployed server has no environment switch or HTTP opt-out.
pub(crate) struct SyntheticRegistrations;

/// Run the actual registration guard with the same isolated stores as the rest of the HTTP tests.
pub fn configure_with_altcha() -> ApplicationBuilder {
    crate::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "testing"),
            // It stands after the title of every page, which `tests/public_pages.rs` measures.
            ("APP_NAME", "TurLink"),
            ("APP_DEBUG", "true"),
            ("BCRYPT_ROUNDS", "4"),
            ("BROADCAST_CONNECTION", "discard"),
            ("CACHE_STORE", "memory"),
            ("FEATURE_STORE", "memory"),
            ("FILESYSTEM_DISK", "local"),
            ("FILESYSTEM_LOCAL_ROOT", "target/testing-photos"),
            ("AWS_BUCKET", ""),
            ("R2_BUCKET", ""),
            ("INERTIA_SSR", "false"),
            ("MAIL_MAILER", "log"),
            // Nobody's own details, whatever the machine's `.env` holds.
            ("CONTACT_EMAIL", ""),
            ("LEGAL_OPERATOR", ""),
            ("LEGAL_HOSTING_NB", ""),
            ("LEGAL_HOSTING_NN", ""),
            ("LEGAL_HOSTING_EN", ""),
            ("LEGAL_HOSTING_ES", ""),
            ("LEGAL_PROCESSING_NB", ""),
            ("LEGAL_PROCESSING_NN", ""),
            ("LEGAL_PROCESSING_EN", ""),
            ("LEGAL_PROCESSING_ES", ""),
            ("LEGAL_TRANSFERS_NB", ""),
            ("LEGAL_TRANSFERS_NN", ""),
            ("LEGAL_TRANSFERS_EN", ""),
            ("LEGAL_TRANSFERS_ES", ""),
            ("LEGAL_RETENTION_NB", ""),
            ("LEGAL_RETENTION_NN", ""),
            ("LEGAL_RETENTION_EN", ""),
            ("LEGAL_RETENTION_ES", ""),
            ("LEGAL_PUBLISHED_VERSION", ""),
            // Synthetic account tests fake the provider. Browsers explicitly disable it.
            ("GRAVATAR_LOOKUPS", "true"),
            ("SATELLITE_ENABLED", "false"),
            ("OTEL_SDK_DISABLED", "true"),
            // The production relying party, whatever `APP_URL` the machine's `.env` has: the ceremonies' tests
            // sign for it (`tests/passkeys.rs`).
            ("PASSKEY_RP_ID", "turlink.no"),
            ("PASSKEY_ORIGIN", "https://turlink.no"),
            ("PASSKEY_EXTRA_ORIGINS", ANDROID_ORIGIN),
            // Not configured unless a test says so, whatever the machine's `.env` holds: the two `.well-known`
            // files answer 404 until then.
            ("PASSKEY_ANDROID_PACKAGE", ""),
            ("PASSKEY_ANDROID_FINGERPRINTS", ""),
            ("PASSKEY_APPLE_APP_IDS", ""),
            ("QUEUE_CONNECTION", "sync"),
            // The precipitation radar is off too: no test reaches MET's data server (`tests/radar.rs` fakes the client).
            ("RADAR_ENABLED", ""),
            ("SEARCH_ENGINE", "database"),
            ("SESSION_DRIVER", "memory"),
            ("SMS_SENDER", "log"),
            // The hidden `/tech-stack` lock is unset in tests unless a test configures it, whatever `.env` holds.
            ("TECH_STACK_PASSWORD", ""),
            // The committed fixture set, so tile tests need no build and no `.env` entry.
            ("TILES_PATH", "tests/fixtures/tiles"),
            ("WORKFLOW_STORE", "memory"),
            // The danger warnings are off too: no test reaches NVE unless it switches them on and fakes the client
            // (`tests/warnings.rs`).
            ("WARNINGS_ENABLED", ""),
            // The weather is off, as it is wherever nothing says otherwise, whatever the machine's `.env` holds:
            // no test reaches MET unless it switches the package on and fakes the client (`tests/weather.rs`).
            ("YR_ENABLED", ""),
            ("YR_USER_AGENT", ""),
        ])
        .refresh_database()
}
