//! Facts and version extraction for `/tech-stack` (`src/support/tech_stack.rs` and `build.rs`).

use std::cmp::Ordering;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use app::config::developer::Developer;
use app::config::tech_stack::{TechStack, fold_word};
use app::support::Locale;
use app::support::tech_stack::{
    self, Deployed, ServiceVersions, VERSIONS, app_versions, build_layers, deployed_info_from, is_prerelease, lock,
    parse_postgres_version, parse_redis_info_version, probe_services_uncached, uses_redis,
};
use laravel::config::{Config, Env};
use laravel::http::StatusCode;
use laravel::testing::TestResponse;
use laravel::testing::prelude::*;

#[test]
fn a_missing_package_in_cargo_lock_errors_with_the_package_and_file_name() {
    let sample = r#"
[[package]]
name = "tokio"
version = "1.55.0"
"#;

    let err = lock::cargo_lock_version(sample, "laravel-rust", "Cargo.lock").unwrap_err();
    assert!(err.contains("laravel-rust"), "error should name the package: {err}");
    assert!(err.contains("Cargo.lock"), "error should name the file: {err}");
}

#[test]
fn a_missing_package_in_package_lock_errors_with_the_package_and_file_name() {
    let sample = r#"{
  "lockfileVersion": 3,
  "packages": {
    "": { "name": "turlink" },
    "node_modules/vue": { "version": "3.6.0-rc.19" }
  }
}"#;

    let err = lock::package_lock_version(sample, "pmtiles", "package-lock.json").unwrap_err();
    assert!(err.contains("pmtiles"), "error should name the package: {err}");
    assert!(err.contains("package-lock.json"), "error should name the file: {err}");
}

#[test]
fn duplicate_packages_in_lockfiles_return_the_highest_semver_version() {
    let cargo_sample = r#"
[[package]]
name = "axum"
version = "0.9.0"

[[package]]
name = "axum"
version = "0.10.0"

[[package]]
name = "vue-like"
version = "3.6.0-rc.19"

[[package]]
name = "vue-like"
version = "3.6.0"
"#;
    assert_eq!(
        lock::cargo_lock_version(cargo_sample, "axum", "Cargo.lock").unwrap(),
        "0.10.0"
    );
    assert_eq!(
        lock::cargo_lock_version(cargo_sample, "vue-like", "Cargo.lock").unwrap(),
        "3.6.0"
    );

    let npm_sample = r#"{
  "lockfileVersion": 3,
  "packages": {
    "node_modules/pkg": { "version": "0.9.0" },
    "node_modules/other/node_modules/pkg": { "version": "0.10.0" },
    "node_modules/@scope/ui": { "version": "3.6.0-rc.2" },
    "node_modules/nested/node_modules/@scope/ui": { "version": "3.6.0-rc.19" }
  }
}"#;
    assert_eq!(
        lock::package_lock_version(npm_sample, "pkg", "package-lock.json").unwrap(),
        "0.10.0"
    );
    assert_eq!(
        lock::package_lock_version(npm_sample, "@scope/ui", "package-lock.json").unwrap(),
        "3.6.0-rc.19"
    );
}

#[test]
fn semver_ordering_handles_numeric_cores_and_prereleases() {
    assert_eq!(lock::compare_versions("0.10.0", "0.9.0"), Ordering::Greater);
    assert_eq!(lock::compare_versions("3.6.0", "3.6.0-rc.19"), Ordering::Greater);
    assert_eq!(lock::compare_versions("3.6.0-rc.19", "3.6.0-rc.2"), Ordering::Greater);
    assert_eq!(
        lock::compare_versions("1.0.0-beta.1", "1.0.0-alpha.9"),
        Ordering::Greater
    );
    assert_eq!(lock::compare_versions("1.2.3", "1.2.3"), Ordering::Equal);

    assert_eq!(
        lock::rustc_version("rustc 1.100.1 (20ddd0171 2026-11-25)\n").unwrap(),
        "1.100.1"
    );
    assert!(lock::rustc_version("not rustc").is_err());
}

#[test]
fn compile_time_constants_match_the_real_lockfiles_and_rustc() {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let cargo_lock = fs::read_to_string(manifest_dir.join("Cargo.lock")).expect("read Cargo.lock");
    let package_lock = fs::read_to_string(manifest_dir.join("package-lock.json")).expect("read package-lock.json");

    assert_eq!(
        VERSIONS.laravel_rust,
        lock::cargo_lock_version(&cargo_lock, "laravel-rust", "Cargo.lock").unwrap()
    );
    assert_eq!(
        VERSIONS.axum,
        lock::cargo_lock_version(&cargo_lock, "axum", "Cargo.lock").unwrap()
    );
    assert_eq!(
        VERSIONS.tokio,
        lock::cargo_lock_version(&cargo_lock, "tokio", "Cargo.lock").unwrap()
    );
    assert_eq!(
        VERSIONS.webauthn_rs,
        lock::cargo_lock_version(&cargo_lock, "webauthn-rs", "Cargo.lock").unwrap()
    );
    assert_eq!(
        VERSIONS.turlink_core,
        lock::cargo_lock_version(&cargo_lock, "turlink-core", "Cargo.lock").unwrap()
    );

    assert_eq!(
        VERSIONS.vue,
        lock::package_lock_version(&package_lock, "vue", "package-lock.json").unwrap()
    );
    assert_eq!(
        VERSIONS.inertia,
        lock::package_lock_version(&package_lock, "@inertiajs/vue3", "package-lock.json").unwrap()
    );
    assert_eq!(
        VERSIONS.typescript,
        lock::package_lock_version(&package_lock, "typescript", "package-lock.json").unwrap()
    );
    assert_eq!(
        VERSIONS.tailwindcss,
        lock::package_lock_version(&package_lock, "tailwindcss", "package-lock.json").unwrap()
    );
    assert_eq!(
        VERSIONS.vite_plus,
        lock::package_lock_version(&package_lock, "vite-plus", "package-lock.json").unwrap()
    );
    assert_eq!(
        VERSIONS.maplibre_gl,
        lock::package_lock_version(&package_lock, "maplibre-gl", "package-lock.json").unwrap()
    );
    assert_eq!(
        VERSIONS.pmtiles,
        lock::package_lock_version(&package_lock, "pmtiles", "package-lock.json").unwrap()
    );
    assert_eq!(
        VERSIONS.kart3d,
        lock::package_lock_version(&package_lock, "kart3d", "package-lock.json").unwrap()
    );

    let rustc_out = Command::new("rustc").arg("--version").output().expect("run rustc");
    assert!(rustc_out.status.success());
    let expected_rust = lock::rustc_version(&String::from_utf8_lossy(&rustc_out.stdout)).unwrap();
    assert_eq!(VERSIONS.rust, expected_rust);
}

#[test]
fn prerelease_versions_mark_themselves() {
    assert!(is_prerelease("3.6.0-rc.19"));
    assert!(is_prerelease("1.0.0-beta.2"));
    assert!(is_prerelease("2.0.0-alpha.1"));
    assert!(is_prerelease("3.6.0-RC.1"));
    assert!(!is_prerelease("3.6.0"));
    assert!(!is_prerelease("0.5.0"));
    assert!(!is_prerelease("2026.12.00"));
}

#[test]
fn layers_follow_request_order_and_translate_in_every_locale() {
    let services = ServiceVersions {
        postgres: Some("19.0".to_owned()),
        postgis: Some("3.6.0".to_owned()),
        redis: None,
    };

    for locale in Locale::ALL {
        let layers = build_layers(locale, false, None, &services);
        let ids: Vec<_> = layers.iter().map(|layer| layer.id).collect();
        assert_eq!(
            ids,
            vec!["frameworks", "frontend", "backend", "webserver", "database", "apps"]
        );

        for layer in &layers {
            assert!(
                !layer.name.starts_with("tech_stack."),
                "untranslated layer: {}",
                layer.name
            );
            for part in &layer.parts {
                assert!(
                    !part.line.starts_with("tech_stack."),
                    "untranslated part: {}",
                    part.line
                );
            }
        }

        let apps_layer = layers.iter().find(|l| l.id == "apps").unwrap();
        assert_eq!(
            apps_layer.recorded_at.as_deref(),
            Some(app_versions().recorded_at.as_str())
        );
    }

    let english = build_layers(Locale::En, false, None, &services);
    let frameworks = english.iter().find(|l| l.id == "frameworks").unwrap();
    let vue = &frameworks.parts[1];
    assert_eq!(vue.prefix, None);
    assert_eq!(vue.items.len(), 1);
    assert_eq!(vue.items[0].name, "Vue, Vapor mode");
    assert_eq!(vue.items[0].version.as_deref(), Some(VERSIONS.vue));
    assert_eq!(vue.items[0].prerelease, is_prerelease(VERSIONS.vue));
    assert_eq!(vue.line, "Most of our components run without a virtual DOM");

    let apps = english.iter().find(|l| l.id == "apps").unwrap();
    let android = &apps.parts[0];
    assert_eq!(android.prefix.as_deref(), Some("Android"));
    let android_names: Vec<_> = android.items.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(android_names, vec!["Kotlin", "Jetpack Compose", "MapLibre Native"]);
    assert_eq!(
        android.items[0].version.as_deref(),
        Some(app_versions().android.kotlin.as_str())
    );
    assert_eq!(
        android.items[1].version.as_deref(),
        Some(app_versions().android.compose_bom.as_str())
    );
    assert_eq!(
        android.items[2].version.as_deref(),
        Some(app_versions().android.maplibre.as_str())
    );
}

#[test]
fn redis_is_included_only_when_configured_for_cache_session_or_queue() {
    let env: Env = [
        ("CACHE_STORE", "database"),
        ("SESSION_DRIVER", "database"),
        ("QUEUE_CONNECTION", "database"),
    ]
    .into_iter()
    .collect();
    let db_only = Config::from_env(&env);
    assert!(!uses_redis(&db_only));

    let layers_without_redis = build_layers(Locale::En, uses_redis(&db_only), None, &ServiceVersions::default());
    let data_layer = layers_without_redis.iter().find(|l| l.id == "database").unwrap();
    assert_eq!(data_layer.parts.len(), 1);
    assert_eq!(data_layer.parts[0].items[0].name, "PostgreSQL");
    assert_eq!(data_layer.parts[0].items[1].name, "PostGIS");

    for pair in [
        ("CACHE_STORE", "redis"),
        ("SESSION_DRIVER", "redis"),
        ("QUEUE_CONNECTION", "redis"),
    ] {
        let mut pairs = vec![
            ("CACHE_STORE", "database"),
            ("SESSION_DRIVER", "database"),
            ("QUEUE_CONNECTION", "database"),
        ];
        pairs.retain(|(k, _)| *k != pair.0);
        pairs.push(pair);

        let env: Env = pairs.into_iter().collect();
        let config = Config::from_env(&env);
        assert!(uses_redis(&config), "expected Redis to be detected for {pair:?}");

        let services = ServiceVersions {
            postgres: Some("19.0".to_owned()),
            postgis: Some("3.6.0".to_owned()),
            redis: Some("8.0.0".to_owned()),
        };
        let layers = build_layers(Locale::En, true, None, &services);
        let data = layers.iter().find(|l| l.id == "database").unwrap();
        assert_eq!(data.parts.len(), 2);
        assert_eq!(data.parts[1].items[0].name, "Redis");
        assert_eq!(data.parts[1].items[0].version.as_deref(), Some("8.0.0"));
    }
}

#[test]
fn missing_or_broken_deployed_json_leaves_release_and_door_versions_out() {
    let dir = tempfile::tempdir().expect("tempdir");

    let missing = dir.path().join("does-not-exist.json");
    assert_eq!(deployed_info_from(&missing), None);

    let broken = dir.path().join("broken.json");
    fs::write(&broken, "{ not valid json").unwrap();
    assert_eq!(deployed_info_from(&broken), None);

    let empty = dir.path().join("empty.json");
    fs::write(&empty, r#"{"tag": "  ", "date": "", "nginx": null}"#).unwrap();
    assert_eq!(deployed_info_from(&empty), None);

    let layers_missing = build_layers(Locale::En, false, None, &ServiceVersions::default());
    let door_missing = layers_missing.iter().find(|l| l.id == "webserver").unwrap();
    assert_eq!(door_missing.parts[0].items[0].version, None);
    assert_eq!(door_missing.parts[0].items[1].version, None);

    let valid = dir.path().join("deployed.json");
    fs::write(
        &valid,
        r#"{"tag":"v2026.12.24.6","date":"2026-12-24","nginx":"1.2.3","apache":"4.5.6"}"#,
    )
    .unwrap();
    let info = deployed_info_from(&valid).expect("valid deployed.json");
    assert_eq!(
        info,
        Deployed {
            tag: Some("v2026.12.24.6".to_owned()),
            date: Some("2026-12-24".to_owned()),
            nginx: Some("1.2.3".to_owned()),
            apache: Some("4.5.6".to_owned()),
        }
    );
    assert_eq!(info.release(), Some(("v2026.12.24.6", "2026-12-24")));

    let layers_valid = build_layers(Locale::En, false, Some(&info), &ServiceVersions::default());
    let door_valid = layers_valid.iter().find(|l| l.id == "webserver").unwrap();
    assert_eq!(door_valid.parts[0].items[0].version.as_deref(), Some("1.2.3"));
    assert_eq!(door_valid.parts[0].items[1].version.as_deref(), Some("4.5.6"));
}

#[test]
fn runtime_version_parsers_extract_clean_versions() {
    assert_eq!(
        parse_postgres_version("19.0 (Debian 19.0-1.pgdg120+1)"),
        Some("19.0".to_owned())
    );
    assert_eq!(parse_postgres_version("   "), None);

    let redis_info = "# Server\r\nredis_version:8.0.2\r\nredis_mode:standalone\r\n";
    assert_eq!(parse_redis_info_version(redis_info), Some("8.0.2".to_owned()));
    assert_eq!(parse_redis_info_version("# Server\r\n"), None);
}

fn app_with_unreachable_database() -> Application {
    // Port 1 refuses connections immediately without needing a running PostgreSQL server.
    app::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "testing"),
            ("DATABASE_URL", "postgres://postgres@127.0.0.1:1/nonexistent"),
            ("CACHE_STORE", "memory"),
            ("SESSION_DRIVER", "memory"),
            ("QUEUE_CONNECTION", "sync"),
            ("REDIS_URL", "redis://127.0.0.1:1"),
            ("OTEL_SDK_DISABLED", "true"),
        ])
        .create()
}

#[laravel::test(app = app_with_unreachable_database)]
async fn unreachable_database_omits_versions_without_hanging(_app: Application) {
    let started = Instant::now();
    let services = probe_services_uncached(false).await;
    let elapsed = started.elapsed();

    assert_eq!(services.postgres, None);
    assert_eq!(services.postgis, None);
    assert_eq!(services.redis, None);
    assert!(
        elapsed < tech_stack::PROBE_TIMEOUT + Duration::from_millis(500),
        "probe took too long: {elapsed:?}"
    );

    let layers = build_layers(Locale::En, false, None, &services);
    let data = layers.iter().find(|l| l.id == "database").unwrap();
    assert_eq!(data.parts[0].items[0].name, "PostgreSQL");
    assert_eq!(data.parts[0].items[0].version, None);
    assert_eq!(data.parts[0].items[1].name, "PostGIS");
    assert_eq!(data.parts[0].items[1].version, None);
}

// ---------------------------------------------------------------------------
// The lock
// ---------------------------------------------------------------------------

const LOCK_WORD: &str = "Solbakken ås";

fn locked_app() -> Application {
    app::testing::configure()
        .with_envs([("TECH_STACK_PASSWORD", LOCK_WORD)])
        .create()
}

fn production_without_word() -> Application {
    app::testing::configure()
        .with_envs([("TECH_STACK_PASSWORD", "")])
        .with_config(|config, _| {
            config.section_mut::<Developer>().environment = "production".into();
            config.app.url = "https://turlink.no".into();
        })
        .create()
}

fn production_with_blank_word() -> Application {
    app::testing::configure()
        .with_envs([("TECH_STACK_PASSWORD", "   \t\n  ")])
        .with_config(|config, _| {
            config.section_mut::<Developer>().environment = "production".into();
            config.app.url = "https://turlink.no".into();
        })
        .create()
}

fn dev_site_without_word() -> Application {
    app::testing::configure()
        .with_envs([("TECH_STACK_PASSWORD", "")])
        .with_config(|config, _| {
            config.section_mut::<Developer>().environment = "local".into();
            config.app.url = "http://localhost:8140".into();
        })
        .create()
}

fn dev_site_with_word() -> Application {
    app::testing::configure()
        .with_envs([("TECH_STACK_PASSWORD", LOCK_WORD)])
        .with_config(|config, _| {
            config.section_mut::<Developer>().environment = "local".into();
            config.app.url = "http://localhost:8140".into();
        })
        .create()
}

fn local_with_public_url() -> Application {
    app::testing::configure()
        .with_envs([("TECH_STACK_PASSWORD", LOCK_WORD)])
        .with_config(|config, _| {
            config.section_mut::<Developer>().environment = "local".into();
            config.app.url = "https://turlink.no".into();
        })
        .create()
}

fn production_with_word_and_loopback_url() -> Application {
    app::testing::configure()
        .with_envs([("TECH_STACK_PASSWORD", LOCK_WORD)])
        .with_config(|config, _| {
            config.section_mut::<Developer>().environment = "production".into();
            config.app.url = "http://localhost:8140".into();
        })
        .create()
}

fn locked_app_with_unreachable_database() -> Application {
    app::configure()
        .for_testing(env!("CARGO_MANIFEST_DIR"))
        .with_envs([
            ("APP_ENV", "testing"),
            ("DATABASE_URL", "postgres://postgres@127.0.0.1:1/nonexistent"),
            ("CACHE_STORE", "database"),
            ("SESSION_DRIVER", "database"),
            ("QUEUE_CONNECTION", "database"),
            ("REDIS_URL", "redis://127.0.0.1:1"),
            ("OTEL_SDK_DISABLED", "true"),
            ("TECH_STACK_PASSWORD", LOCK_WORD),
        ])
        .create()
}

fn assert_keep_private(response: &TestResponse) {
    response
        .assert_header("cache-control", "private, no-store")
        .assert_header("x-robots-tag", "noindex")
        .assert_header("referrer-policy", "no-referrer")
        .assert_header_missing("set-cookie");
}

fn assert_no_tech_stack_leaks(locale: Locale, html: &str, context: &str) {
    // Synthetic service versions that do not collide with SVG coordinates (e.g. `m19.07` in the
    // theme toggle's sun icon).
    let services = ServiceVersions {
        postgres: Some("19.4".to_owned()),
        postgis: Some("3.6.0".to_owned()),
        redis: Some("8.0.0".to_owned()),
    };
    let deployed = Deployed {
        tag: Some("v2026.12.24.6".to_owned()),
        date: Some("2026-12-24".to_owned()),
        nginx: Some("1.2.3".to_owned()),
        apache: Some("4.5.6".to_owned()),
    };
    let layers = build_layers(locale, true, Some(&deployed), &services);

    for layer in &layers {
        for part in &layer.parts {
            if let Some(prefix) = &part.prefix {
                assert!(
                    !html.contains(prefix),
                    "{context} ({}) leaked part prefix {:?}",
                    locale.code(),
                    prefix
                );
            }
            assert!(
                !html.contains(&part.line),
                "{context} ({}) leaked part line {:?}",
                locale.code(),
                part.line
            );
            for item in &part.items {
                assert!(
                    !html.contains(&item.name),
                    "{context} ({}) leaked item name {:?}",
                    locale.code(),
                    item.name
                );
                if let Some(version) = &item.version {
                    assert!(
                        !html.contains(version),
                        "{context} ({}) leaked version {:?}",
                        locale.code(),
                        version
                    );
                }
            }
        }
    }
}

#[test]
fn tech_stack_config_folds_hashes_and_never_prints_the_word() {
    assert_eq!(fold_word("  Solbakken  A\u{030a}s \u{00a0}"), "solbakkenås");

    let env: Env = [("TECH_STACK_PASSWORD", "Secret Word 123")].into_iter().collect();
    let section = TechStack::from_env(&env);

    assert!(section.is_configured());
    assert!(section.matches("secretword123"));
    assert!(section.matches("  SECRET   word\t123 "));
    assert!(!section.matches(""));
    assert!(!section.matches("   "));
    assert!(!section.matches(&"a".repeat(300)));

    let debug = format!("{section:?}");
    assert!(!debug.contains("Secret"), "Debug output must not leak word: {debug}");
    assert!(
        !debug.contains("secretword123"),
        "Debug output must not leak folded word: {debug}"
    );
    assert!(debug.contains("configured: true"), "Debug output: {debug}");

    // An overlong configured word is treated as unset so it cannot become silently un-unlockable.
    let overlong_env: Env = [("TECH_STACK_PASSWORD", "a".repeat(300))].into_iter().collect();
    assert!(!TechStack::from_env(&overlong_env).is_configured());
}

#[laravel::test(app = locked_app)]
async fn locked_wrong_and_throttled_responses_leak_no_part_in_any_language(app: Application) {
    for (idx, locale) in Locale::ALL.into_iter().enumerate() {
        let path = locale.path("/tech-stack");

        // GET locked page: public, max-age=300, ETag, X-Robots-Tag: noindex, no cookie.
        let get_resp = app.get(&path).await;
        get_resp
            .assert_ok()
            .assert_view_is("tech_stack_locked")
            .assert_header("cache-control", "public, max-age=300")
            .assert_header("x-robots-tag", "noindex")
            .assert_header_present("etag")
            .assert_header_missing("set-cookie");
        let get_html = get_resp.text();
        assert_no_tech_stack_leaks(locale, &get_html, "GET locked");
        // Preview tags say TurLink and that it is locked, nothing more, plus robots noindex.
        assert!(
            get_html.contains(&format!(
                r#"<meta property="og:title" content="{}">"#,
                locale.t("tech_stack.lock.title")
            )),
            "{path}: missing exact og:title"
        );
        assert!(
            get_html.contains(&format!(
                r#"<meta property="og:description" content="{}">"#,
                locale.t("tech_stack.lock.description")
            )),
            "{path}: missing exact og:description"
        );
        assert!(
            get_html.contains(r#"<meta property="og:site_name" content="TurLink">"#),
            "{path}: missing og:site_name"
        );
        assert!(
            get_html.contains(r#"<meta name="robots" content="noindex">"#)
                || get_html.contains(r#"<meta name="robots" content="noindex, nofollow">"#),
            "{path}: missing meta robots noindex"
        );
        assert!(
            get_html.contains(r#"type="text""#)
                && get_html.contains(r#"autocapitalize="none""#)
                && get_html.contains(r#"autocomplete="off""#)
                && get_html.contains(r#"spellcheck="false""#),
            "{path}: input attributes missing"
        );
        // Language switcher is present on the locked page.
        assert!(
            get_html.contains(r#"<details class="lang">"#),
            "{path}: missing language switcher"
        );

        // Wrong word -> 422 with our locked page, keep_private, aria-invalid, autofocus, aria-describedby and copy.
        let ip = IpAddr::V4(Ipv4Addr::new(198, 51, 100, 10 + idx as u8));
        let wrong_resp = app.post(&path).with_ip(ip).form([("word", "not-the-word")]).await;
        wrong_resp
            .assert_status(StatusCode::UNPROCESSABLE_ENTITY)
            .assert_view_is("tech_stack_locked");
        assert_keep_private(&wrong_resp);
        let wrong_html = wrong_resp.text();
        assert_no_tech_stack_leaks(locale, &wrong_html, "POST 422");
        assert!(
            wrong_html.contains(r#"aria-invalid="true""#),
            "{path}: missing aria-invalid"
        );
        assert!(wrong_html.contains("autofocus"), "{path}: missing autofocus");
        assert!(
            wrong_html.contains(r#"aria-describedby="lock-error""#),
            "{path}: missing aria-describedby on 422"
        );
        assert!(
            wrong_html.contains(locale.t("tech_stack.lock.wrong")),
            "{path}: missing wrong-word copy"
        );

        // Exhaust the remaining 9 tries from this IP, then check the 11th -> 429.
        for _ in 0..9 {
            let r = app.post(&path).with_ip(ip).form([("word", "still-wrong")]).await;
            r.assert_status(StatusCode::UNPROCESSABLE_ENTITY);
        }
        let limited = app.post(&path).with_ip(ip).form([("word", LOCK_WORD)]).await;
        limited
            .assert_status(StatusCode::TOO_MANY_REQUESTS)
            .assert_view_is("tech_stack_locked")
            .assert_header_present("retry-after");
        let retry_after: u64 = limited
            .header("retry-after")
            .expect("retry-after header")
            .parse()
            .expect("retry-after is an integer");
        assert!(
            (1..=60).contains(&retry_after),
            "{path}: unexpected retry-after {retry_after}"
        );
        assert_keep_private(&limited);
        let limited_html = limited.text();
        assert_no_tech_stack_leaks(locale, &limited_html, "POST 429");
        assert!(
            limited_html.contains(r#"aria-describedby="lock-error""#),
            "{path}: missing aria-describedby on 429"
        );
        assert!(
            limited_html.contains(locale.t("tech_stack.lock.too_many")),
            "{path}: missing rate-limit copy"
        );
    }
}

#[laravel::test(app = locked_app)]
async fn capitals_spaces_and_unicode_nfc_are_forgiven_and_open_the_page(app: Application) {
    // Decomposed NFD `a` + combining ring above (`\u{030a}`) equals NFC `å`.
    for (idx, candidate) in ["solbakkenås", "  SOL BAKKEN   ÅS  ", "Solbakken\tA\u{030a}s"]
        .into_iter()
        .enumerate()
    {
        let ip = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 1 + idx as u8));
        let response = app.post("/en/tech-stack").with_ip(ip).form([("word", candidate)]).await;

        response
            .assert_ok()
            .assert_view_is("tech_stack")
            .assert_see("Vue, Vapor mode")
            .assert_see("Laravel Rust")
            .assert_see(VERSIONS.laravel_rust);
        assert_keep_private(&response);

        // A language link is a `GET`, which would lock the page again, so there is no switcher after a `POST`.
        assert!(
            !response.text().contains(r#"<details class="lang">"#),
            "POST open page must not render language switcher"
        );
    }
}

#[laravel::test(app = locked_app)]
async fn empty_missing_whitespace_and_very_long_words_are_refused(app: Application) {
    let long_word = "x".repeat(500);
    let ip = IpAddr::V4(Ipv4Addr::new(203, 0, 113, 50));

    for payload in [Some(""), Some("   \t  "), Some(long_word.as_str()), None] {
        let req = app.post("/tech-stack").with_ip(ip);
        let response = match payload {
            Some(word) => req.form([("word", word)]).await,
            None => req.await,
        };

        response
            .assert_status(StatusCode::UNPROCESSABLE_ENTITY)
            .assert_view_is("tech_stack_locked");
        assert_keep_private(&response);
        let html = response.text();
        assert!(html.contains(r#"aria-invalid="true""#));
        assert!(html.contains("autofocus"));
    }
}

#[laravel::test(app = locked_app)]
async fn rate_limit_counts_per_network_including_ipv6_64(app: Application) {
    let ipv4_a = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 10));
    let ipv4_b = IpAddr::V4(Ipv4Addr::new(192, 0, 2, 11));

    for _ in 0..10 {
        app.post("/tech-stack")
            .with_ip(ipv4_a)
            .form([("word", "wrong")])
            .await
            .assert_status(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let blocked = app
        .post("/tech-stack")
        .with_ip(ipv4_a)
        .form([("word", LOCK_WORD)])
        .await;
    blocked
        .assert_status(StatusCode::TOO_MANY_REQUESTS)
        .assert_header_present("retry-after");
    assert_keep_private(&blocked);

    // Another IPv4 network's first try succeeds.
    app.post("/tech-stack")
        .with_ip(ipv4_b)
        .form([("word", LOCK_WORD)])
        .await
        .assert_ok()
        .assert_view_is("tech_stack");

    // Two IPv6 addresses in the same /64 share one 10-try bucket.
    let v6_a1 = IpAddr::V6("2001:db8:abcd:0012::1".parse::<Ipv6Addr>().unwrap());
    let v6_a2 = IpAddr::V6("2001:db8:abcd:0012:ffff:ffff:ffff:9999".parse::<Ipv6Addr>().unwrap());
    let v6_b = IpAddr::V6("2001:db8:abcd:0013::1".parse::<Ipv6Addr>().unwrap());

    for i in 0..10 {
        let addr = if i % 2 == 0 { v6_a1 } else { v6_a2 };
        app.post("/en/tech-stack")
            .with_ip(addr)
            .form([("word", "wrong")])
            .await
            .assert_status(StatusCode::UNPROCESSABLE_ENTITY);
    }
    app.post("/tech-stack")
        .with_ip(v6_a2)
        .form([("word", LOCK_WORD)])
        .await
        .assert_status(StatusCode::TOO_MANY_REQUESTS)
        .assert_header_present("retry-after");

    // A different IPv6 /64 still succeeds on its first try.
    app.post("/tech-stack")
        .with_ip(v6_b)
        .form([("word", LOCK_WORD)])
        .await
        .assert_ok()
        .assert_view_is("tech_stack");
}

#[laravel::test(app = locked_app)]
async fn get_locked_supports_etag_and_empty_304(app: Application) {
    let first = app.get("/tech-stack").await;
    first
        .assert_ok()
        .assert_header("cache-control", "public, max-age=300")
        .assert_header("x-robots-tag", "noindex")
        .assert_header_missing("set-cookie");
    let etag = first.header("etag").expect("ETag header present").to_owned();

    let second = app.get("/tech-stack").header("if-none-match", &etag).await;
    second
        .assert_status(StatusCode::NOT_MODIFIED)
        .assert_header("cache-control", "public, max-age=300")
        .assert_header("x-robots-tag", "noindex")
        .assert_header_missing("set-cookie");
    assert!(second.text().is_empty(), "304 response must have an empty body");
}

#[laravel::test(app = production_without_word)]
async fn without_a_word_in_production_get_and_post_answer_the_ordinary_404(app: Application) {
    let unknown_post = app.post("/no-such-page").form([("word", "anything")]).await;
    unknown_post.assert_not_found();

    for locale in Locale::ALL {
        let path = locale.path("/tech-stack");
        let get_resp = app.get(&path).await;
        get_resp
            .assert_not_found()
            .assert_header_missing("set-cookie")
            .assert_inertia()
            .component("Error");

        let post_resp = app.post(&path).form([("word", "anything")]).await;
        post_resp.assert_not_found().assert_header_missing("set-cookie");
        assert_eq!(post_resp.text(), unknown_post.text());
    }
}

#[laravel::test(app = production_with_blank_word)]
async fn a_blank_password_in_production_counts_as_unset_and_answers_404(app: Application) {
    let unknown_post = app.post("/no-such-page").form([("word", "   ")]).await;
    unknown_post.assert_not_found();

    app.get("/tech-stack")
        .await
        .assert_not_found()
        .assert_inertia()
        .component("Error");
    let post_resp = app.post("/tech-stack").form([("word", "   ")]).await;
    post_resp.assert_not_found().assert_header_missing("set-cookie");
    assert_eq!(post_resp.text(), unknown_post.text());
}

#[laravel::test(app = dev_site_without_word)]
async fn developer_site_opens_on_get_unless_locked_query_and_requires_matching_host(app: Application) {
    // Matching developer Host opens directly with keep_private headers, no ETag and language switcher.
    let open = app.get("/en/tech-stack").header("host", "localhost:8140").await;
    open.assert_ok()
        .assert_view_is("tech_stack")
        .assert_see("Vue, Vapor mode")
        .assert_header_missing("etag");
    assert_keep_private(&open);
    assert!(
        open.text().contains(r#"<details class="lang">"#),
        "dev-site GET open page should include language switcher"
    );

    // Dev-site open GET does not answer 304 even with If-None-Match: *.
    let not_304 = app
        .get("/en/tech-stack")
        .header("host", "localhost:8140")
        .header("if-none-match", "*")
        .await;
    not_304
        .assert_ok()
        .assert_view_is("tech_stack")
        .assert_header_missing("etag");
    assert_keep_private(&not_304);

    // `?locked` forces the locked page even on a developer's own site.
    let forced_lock = app.get("/en/tech-stack?locked").header("host", "localhost:8140").await;
    forced_lock
        .assert_ok()
        .assert_view_is("tech_stack_locked")
        .assert_header("cache-control", "public, max-age=300")
        .assert_header("x-robots-tag", "noindex")
        .assert_header_present("etag")
        .assert_header_missing("set-cookie");
    assert_no_tech_stack_leaks(Locale::En, &forced_lock.text(), "dev-site ?locked");

    // Another Host header gets the lock, never the open page.
    let wrong_host = app.get("/en/tech-stack").header("host", "example.org:8140").await;
    wrong_host
        .assert_ok()
        .assert_view_is("tech_stack_locked")
        .assert_header("cache-control", "public, max-age=300")
        .assert_header("x-robots-tag", "noindex")
        .assert_header_present("etag")
        .assert_header_missing("set-cookie");
    assert_no_tech_stack_leaks(Locale::En, &wrong_host.text(), "wrong Host");

    // POST always checks the word, even on a developer's site (no password set -> 422).
    let post_resp = app
        .post("/en/tech-stack")
        .header("host", "localhost:8140")
        .form([("word", "anything")])
        .await;
    post_resp
        .assert_status(StatusCode::UNPROCESSABLE_ENTITY)
        .assert_view_is("tech_stack_locked");
    assert_keep_private(&post_resp);
}

#[laravel::test(app = dev_site_with_word)]
async fn developer_site_post_still_requires_the_right_word(app: Application) {
    // GET still opens directly on a developer's own site even when a password is configured.
    let open_get = app.get("/tech-stack").header("host", "localhost:8140").await;
    open_get
        .assert_ok()
        .assert_view_is("tech_stack")
        .assert_header_missing("etag");
    assert_keep_private(&open_get);

    app.post("/tech-stack")
        .header("host", "localhost:8140")
        .form([("word", "wrong")])
        .await
        .assert_status(StatusCode::UNPROCESSABLE_ENTITY)
        .assert_view_is("tech_stack_locked");

    let ok = app
        .post("/tech-stack")
        .header("host", "localhost:8140")
        .form([("word", LOCK_WORD)])
        .await;
    ok.assert_ok().assert_view_is("tech_stack");
    assert_keep_private(&ok);
    assert!(!ok.text().contains(r#"<details class="lang">"#));
}

#[laravel::test(app = production_with_word_and_loopback_url)]
async fn production_with_loopback_url_and_host_still_gets_the_lock(app: Application) {
    let response = app.get("/en/tech-stack").header("host", "localhost:8140").await;
    response
        .assert_ok()
        .assert_view_is("tech_stack_locked")
        .assert_header("cache-control", "public, max-age=300")
        .assert_header("x-robots-tag", "noindex")
        .assert_header_present("etag")
        .assert_header_missing("set-cookie");
    assert_no_tech_stack_leaks(Locale::En, &response.text(), "production loopback GET");
}

#[laravel::test(app = local_with_public_url)]
async fn local_env_with_public_app_url_gets_the_lock(app: Application) {
    app.get("/tech-stack")
        .header("host", "turlink.no")
        .await
        .assert_ok()
        .assert_view_is("tech_stack_locked")
        .assert_header_missing("set-cookie");
}

#[laravel::test(app = locked_app_with_unreachable_database)]
async fn right_word_opens_the_page_even_when_the_database_is_down(app: Application) {
    let response = app
        .post("/en/tech-stack")
        .with_ip(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 99)))
        .form([("word", LOCK_WORD)])
        .await;

    response
        .assert_ok()
        .assert_view_is("tech_stack")
        .assert_see("Vue, Vapor mode")
        .assert_see("PostgreSQL")
        .assert_see("PostGIS");
    assert_keep_private(&response);
}

#[test]
fn robots_txt_does_not_name_tech_stack() {
    let robots = fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("public/robots.txt"))
        .expect("read public/robots.txt");
    assert!(
        !robots.contains("tech-stack"),
        "public/robots.txt must not name /tech-stack"
    );
}

// ---------------------------------------------------------------------------
// The open page, its promises and pinned sizes
// ---------------------------------------------------------------------------

const TECH_STACK_ADDRESSES: [&str; 4] = ["/tech-stack", "/nn/tech-stack", "/en/tech-stack", "/es/tech-stack"];

fn inline_scripts(html: &str) -> Vec<&str> {
    html.split("<script")
        .skip(1)
        .map(|rest| rest.split("</script>").next().unwrap_or_default())
        .collect()
}

fn assert_self_contained_html(address: &str, kind: &str, response: &TestResponse) {
    response
        .assert_header_missing("set-cookie")
        .assert_dont_see_html("<script src")
        .assert_dont_see_html(r#"rel="stylesheet""#)
        .assert_dont_see_html(r#"rel="preconnect""#)
        .assert_dont_see_html(r#"rel="modulepreload""#)
        .assert_dont_see_html("<img")
        .assert_see_html(r#"<div class="page-contours" aria-hidden="true">"#)
        .assert_see_html(include_str!("../resources/contour-heart.svg"))
        .assert_dont_see_html("@import");

    let html = response.text();
    let scripts = inline_scripts(&html);
    // The unlocked POST renders no language menu. It must never replay the submitted word.
    let switcher = html.contains(r#"<details class="lang">"#);
    assert_eq!(scripts.len(), 1 + usize::from(switcher), "{kind} {address}");
    if switcher {
        assert!(scripts[1].starts_with('>') && scripts[1].contains("history.pushState") && scripts[1].len() < 2_186);
    }
    assert!(
        scripts[0].starts_with('>'),
        "{kind} {address}: the script tag must not carry attributes"
    );
    assert!(
        scripts[0].len() < 700,
        "{kind} {address}: the inline script grew to {} bytes",
        scripts[0].len()
    );
    assert!(
        scripts[0].contains("turlink-theme"),
        "{kind} {address}: inline script must be the theme script"
    );
    assert!(!html.contains("\"></svg>"), "{kind} {address}: an icon is empty");

    let allowed_outbound: Vec<&str> = if kind == "open" {
        build_layers(Locale::En, true, None, &ServiceVersions::default())
            .into_iter()
            .flat_map(|layer| layer.parts)
            .flat_map(|part| part.items)
            .filter_map(|item| item.url)
            .collect()
    } else {
        Vec::new()
    };

    for (index, _) in html.match_indices("http://").chain(html.match_indices("https://")) {
        let rest = &html[index..];
        let is_own_or_svg = rest.starts_with("https://turlink.no") || rest.starts_with("http://www.w3.org/2000/svg");
        let is_outbound_chip = allowed_outbound.iter().any(|url| {
            let prefix = &html[..index];
            prefix.ends_with(r#"<a class="stack-chip" href=""#)
                && rest.starts_with(&format!(r#"{url}" target="_blank" rel="noopener noreferrer""#))
        });
        assert!(
            is_own_or_svg || is_outbound_chip,
            "{kind} {address} mentions another host outside a technology link: {}",
            &rest[..rest.len().min(60)]
        );
    }
}

#[laravel::test(app = locked_app)]
async fn open_page_renders_every_layer_and_part_in_every_language(app: Application) {
    for (idx, locale) in Locale::ALL.into_iter().enumerate() {
        let path = locale.path("/tech-stack");
        let ip = IpAddr::V4(Ipv4Addr::new(198, 51, 100, 120 + idx as u8));
        let response = app.post(&path).with_ip(ip).form([("word", LOCK_WORD)]).await;
        response.assert_ok().assert_view_is("tech_stack");
        let html = response.text();

        assert!(
            html.contains(&format!(
                r#"<h1 class="stack-title">{}</h1>"#,
                locale.t("tech_stack.open.heading")
            )),
            "{path}: missing main heading"
        );
        assert!(
            html.contains(locale.t("tech_stack.open.footnote")),
            "{path}: missing bottom-line footnote"
        );

        let expected = build_layers(locale, false, None, &ServiceVersions::default());
        let mut cursor = 0usize;
        for layer in &expected {
            let marker = format!(r#"<section class="stack-layer" data-layer="{}">"#, layer.id);
            let pos = html[cursor..]
                .find(&marker)
                .unwrap_or_else(|| panic!("{path}: missing layer {} in order", layer.id));
            cursor += pos + marker.len();

            assert!(
                html.contains(&format!("<h2>{}</h2>", layer.name)),
                "{path}: missing <h2> for layer {}",
                layer.id
            );

            for part in &layer.parts {
                if let Some(prefix) = &part.prefix {
                    response.assert_see(prefix);
                }
                response.assert_see(&part.line);
                for item in &part.items {
                    response.assert_see(&item.name);
                    if let Some(version) = &item.version {
                        response.assert_see(version);
                    }
                    if let Some(url) = item.url {
                        let expected_link =
                            format!(r#"<a class="stack-chip" href="{url}" target="_blank" rel="noopener noreferrer">"#);
                        assert!(
                            html.contains(&expected_link),
                            "{path}: missing new-tab link for {} ({url})",
                            item.name
                        );
                    }
                }
            }
        }

        // Any pre-release version (Vue RC today) renders the translated pre-release badge.
        if expected
            .iter()
            .flat_map(|l| &l.parts)
            .flat_map(|p| &p.items)
            .any(|item| item.prerelease)
        {
            assert!(
                html.contains(&format!(
                    r#"<span class="stack-prerelease">{}</span>"#,
                    locale.t("tech_stack.open.prerelease")
                )),
                "{path}: missing pre-release badge"
            );
        }
    }
}

#[laravel::test(app = locked_app)]
async fn both_tech_stack_pages_fulfill_the_bottom_line_promises(app: Application) {
    for (idx, address) in TECH_STACK_ADDRESSES.into_iter().enumerate() {
        let locked = app.get(address).await;
        locked.assert_ok().assert_view_is("tech_stack_locked");
        assert_self_contained_html(address, "locked", &locked);

        let ip = IpAddr::V4(Ipv4Addr::new(198, 51, 100, 140 + idx as u8));
        let open = app.post(address).with_ip(ip).form([("word", LOCK_WORD)]).await;
        open.assert_ok().assert_view_is("tech_stack");
        assert_self_contained_html(address, "open", &open);
    }
}

/// Measured sizes of the locked and open documents, uncompressed. The test allows 0.5 % more. Both carry their styles,
/// the theme transition and the contour heart inline. The locked one also has the language switch that keeps the typed
/// word, which the page opened by a `POST` has not.
const TECH_STACK_LOCKED_MEASURED: [(&str, usize); 4] = [
    ("/tech-stack", 43_608),
    ("/nn/tech-stack", 43_602),
    ("/en/tech-stack", 43_609),
    ("/es/tech-stack", 43_654),
];

const TECH_STACK_OPEN_MEASURED: [(&str, usize); 4] = [
    ("/tech-stack", 61_227),
    ("/nn/tech-stack", 61_243),
    ("/en/tech-stack", 61_238),
    ("/es/tech-stack", 61_337),
];

#[laravel::test(app = locked_app)]
async fn the_locked_and_open_pages_stay_small_in_every_language(app: Application) {
    assert_eq!(
        TECH_STACK_LOCKED_MEASURED.map(|(address, _)| address),
        TECH_STACK_ADDRESSES,
        "every locked address has a measure"
    );
    assert_eq!(
        TECH_STACK_OPEN_MEASURED.map(|(address, _)| address),
        TECH_STACK_ADDRESSES,
        "every open address has a measure"
    );

    let mut too_big = Vec::new();
    for (idx, (address, locked_measured)) in TECH_STACK_LOCKED_MEASURED.into_iter().enumerate() {
        let locked_len = app.get(address).await.text().len();
        let locked_limit = locked_measured + locked_measured / 200;
        if locked_len > locked_limit {
            too_big.push(format!(
                "locked {address} is {locked_len} bytes: more than the {locked_measured} measured plus 0.5 % ({locked_limit})"
            ));
        }

        let (_, open_measured) = TECH_STACK_OPEN_MEASURED[idx];
        let ip = IpAddr::V4(Ipv4Addr::new(198, 51, 100, 160 + idx as u8));
        let open_len = app
            .post(address)
            .with_ip(ip)
            .form([("word", LOCK_WORD)])
            .await
            .text()
            .len();
        let open_limit = open_measured + open_measured / 200;
        if open_len > open_limit {
            too_big.push(format!(
                "open {address} is {open_len} bytes: more than the {open_measured} measured plus 0.5 % ({open_limit})"
            ));
        }
    }
    assert!(too_big.is_empty(), "{too_big:#?}");
}

// ---------------------------------------------------------------------------
// The opening reveal and the wrong-word shake
// ---------------------------------------------------------------------------

#[laravel::test(app = dev_site_with_word)]
async fn opening_reveal_runs_only_on_post_unlock_and_shake_only_on_wrong_word(app: Application) {
    // Developer-site GET opens directly without the reveal overlay or opening class.
    let dev_open = app.get("/tech-stack").header("host", "localhost:8140").await;
    dev_open.assert_ok().assert_view_is("tech_stack");
    let dev_html = dev_open.text();
    let dev_body = dev_html.split_once("<body>").expect("body tag").1;
    assert!(
        !dev_body.contains("is-opening"),
        "dev-site GET must not carry is-opening"
    );
    assert!(
        !dev_body.contains("stack-reveal"),
        "dev-site GET must not render stack-reveal overlay"
    );
    assert!(
        !dev_body.contains("lock-shackle"),
        "dev-site GET must not render lock-shackle"
    );

    // Locked GET does not shake.
    let locked_get = app.get("/tech-stack?locked").header("host", "localhost:8140").await;
    locked_get.assert_ok().assert_view_is("tech_stack_locked");
    let locked_html = locked_get.text();
    let locked_body = locked_html.split_once("<body>").expect("body tag").1;
    assert!(!locked_body.contains("is-shaking"), "GET locked must not shake");

    // POST wrong word (422) carries the shake class on the emblem.
    let ip = IpAddr::V4(Ipv4Addr::new(198, 51, 100, 210));
    let wrong = app
        .post("/tech-stack")
        .header("host", "localhost:8140")
        .with_ip(ip)
        .form([("word", "wrong-word")])
        .await;
    wrong
        .assert_status(StatusCode::UNPROCESSABLE_ENTITY)
        .assert_view_is("tech_stack_locked");
    assert!(
        wrong.text().contains(r#"class="lock-emblem is-shaking""#),
        "422 response must shake the lock emblem"
    );

    // POST right word (200) carries the opening class and the aria-hidden reveal overlay.
    let post_open = app
        .post("/tech-stack")
        .header("host", "localhost:8140")
        .with_ip(ip)
        .form([("word", LOCK_WORD)])
        .await;
    post_open.assert_ok().assert_view_is("tech_stack");
    let post_html = post_open.text();
    assert!(
        post_html.contains(r#"class="quiet tech-stack-page is-opening""#),
        "POST 200 must carry is-opening"
    );
    assert!(
        post_html.contains(r#"<div class="stack-reveal" aria-hidden="true">"#),
        "POST 200 must render aria-hidden stack-reveal overlay"
    );
    assert!(
        post_html.contains("lock-shackle"),
        "POST 200 must include the split lock-shackle path"
    );

    // Exhaust the remaining 8 tries (2 already used) and verify 429 does NOT shake.
    for _ in 0..8 {
        app.post("/tech-stack")
            .header("host", "localhost:8140")
            .with_ip(ip)
            .form([("word", "still-wrong")])
            .await
            .assert_status(StatusCode::UNPROCESSABLE_ENTITY);
    }
    let throttled = app
        .post("/tech-stack")
        .header("host", "localhost:8140")
        .with_ip(ip)
        .form([("word", "still-wrong")])
        .await;
    throttled
        .assert_status(StatusCode::TOO_MANY_REQUESTS)
        .assert_view_is("tech_stack_locked");
    let throttled_html = throttled.text();
    let throttled_body = throttled_html.split_once("<body>").expect("body tag").1;
    assert!(!throttled_body.contains("is-shaking"), "429 response must not shake");
}
