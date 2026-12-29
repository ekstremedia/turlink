//! The facts shown on `/tech-stack`: compile-time library versions, app versions from
//! `resources/tech-stack/apps.json`, deploy metadata from `storage/app/deployed.json`, and
//! one-shot runtime probes of PostgreSQL, PostGIS and Redis.
//!
//! Compile-time versions are extracted in `build.rs` from `Cargo.lock`, `package-lock.json` and
//! `rustc --version`, so a removed dependency stops the build instead of leaving stale copy.

use std::fs;
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

use laravel::config::Config;
use laravel::config::cache::StoreConfig;
use laravel::config::queue::ConnectionConfig;
use laravel::config::session::Driver as SessionDriver;
use laravel::{db, redis};
use serde::{Deserialize, Serialize};
use tokio::sync::OnceCell;

use crate::support::Locale;

#[path = "tech_stack_lock.rs"]
pub mod lock;

/// Where `bin/release.sh` writes the latest deploy's tag, date and reverse-proxy versions.
pub const DEPLOYED_PATH: &str = "storage/app/deployed.json";

/// Upper bound on any runtime version probe so an unreachable database or Redis never stalls the page.
pub const PROBE_TIMEOUT: Duration = Duration::from_millis(500);

/// Compile-time versions emitted by `build.rs` from `rustc`, `Cargo.lock` and `package-lock.json`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuildVersions {
    pub rust: &'static str,
    pub laravel_rust: &'static str,
    pub axum: &'static str,
    pub tokio: &'static str,
    pub webauthn_rs: &'static str,
    pub turlink_core: &'static str,
    pub vue: &'static str,
    pub inertia: &'static str,
    pub typescript: &'static str,
    pub tailwindcss: &'static str,
    pub vite_plus: &'static str,
    pub maplibre_gl: &'static str,
    pub pmtiles: &'static str,
    pub kart3d: &'static str,
}

/// Exact versions baked into this binary at compile time.
pub const VERSIONS: BuildVersions = BuildVersions {
    rust: env!("TURLINK_VERSION_RUST"),
    laravel_rust: env!("TURLINK_VERSION_LARAVEL_RUST"),
    axum: env!("TURLINK_VERSION_AXUM"),
    tokio: env!("TURLINK_VERSION_TOKIO"),
    webauthn_rs: env!("TURLINK_VERSION_WEBAUTHN_RS"),
    turlink_core: env!("TURLINK_VERSION_TURLINK_CORE"),
    vue: env!("TURLINK_VERSION_VUE"),
    inertia: env!("TURLINK_VERSION_INERTIA"),
    typescript: env!("TURLINK_VERSION_TYPESCRIPT"),
    tailwindcss: env!("TURLINK_VERSION_TAILWINDCSS"),
    vite_plus: env!("TURLINK_VERSION_VITE_PLUS"),
    maplibre_gl: env!("TURLINK_VERSION_MAPLIBRE_GL"),
    pmtiles: env!("TURLINK_VERSION_PMTILES"),
    kart3d: env!("TURLINK_VERSION_KART3D"),
};

/// One category card of the TurLink stack (`frameworks`, `frontend`, `backend`, `webserver`, `database`, `apps`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Layer {
    /// Stable identifier for layout, CSS and tests (`frameworks`, `frontend`, `backend`, `webserver`, `database`, `apps`).
    pub id: &'static str,
    /// Translated heading for the layer.
    pub name: String,
    /// Optional ISO date shown beside the heading (used by `apps` to show when `apps.json` was recorded).
    pub recorded_at: Option<String>,
    /// The parts in this layer, in display order.
    pub parts: Vec<Part>,
}

/// One row inside a layer: optional platform prefix (e.g. `"Android"`), one or more named
/// technologies paired with their own versions, and a translated one-line description.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Part {
    /// Optional prefix shown before the items (e.g. `"Android"`, `"iOS (beta)"`).
    pub prefix: Option<String>,
    /// Individual technologies in this row, each paired with its own version and pre-release mark.
    pub items: Vec<PartItem>,
    /// Translated one-line description of how TurLink uses this part.
    pub line: String,
}

/// One named technology, its optional version, and its optional external URL inside a [`Part`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PartItem {
    /// Display name of the technology (e.g. `"Kotlin"`, `"Vue, Vapor mode"`).
    pub name: String,
    /// Version string when known (e.g. `"2.5.0"`, `"3.6.0-rc.19"`), or `None` when unavailable.
    pub version: Option<String>,
    /// `true` when `version` contains `-rc`, `-beta` or `-alpha`.
    pub prerelease: bool,
    /// Official homepage or repository opened in a new tab, or `None` for internal workspace crates.
    pub url: Option<&'static str>,
}

/// Release and reverse-proxy metadata written by `bin/release.sh` to `storage/app/deployed.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Deployed {
    /// Release tag, such as `"v2026.12.24.6"`.
    #[serde(default)]
    pub tag: Option<String>,
    /// Release date, such as `"2026-12-24"`.
    #[serde(default)]
    pub date: Option<String>,
    /// nginx version reported on the server, if available.
    #[serde(default)]
    pub nginx: Option<String>,
    /// Apache version reported on the server, if available.
    #[serde(default)]
    pub apache: Option<String>,
}

impl Deployed {
    /// Returns `(tag, date)` when both are present, for the page's "Latest release" line.
    pub fn release(&self) -> Option<(&str, &str)> {
        Some((self.tag.as_deref()?, self.date.as_deref()?))
    }

    fn normalized(self) -> Option<Self> {
        let normalized = Self {
            tag: trim_non_empty(self.tag),
            date: trim_non_empty(self.date),
            nginx: trim_non_empty(self.nginx),
            apache: trim_non_empty(self.apache),
        };
        if normalized.tag.is_none()
            && normalized.date.is_none()
            && normalized.nginx.is_none()
            && normalized.apache.is_none()
        {
            None
        } else {
            Some(normalized)
        }
    }
}

/// Runtime versions probed from live backing services.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ServiceVersions {
    pub postgres: Option<String>,
    pub postgis: Option<String>,
    pub redis: Option<String>,
}

/// Shipped mobile app versions recorded in `resources/tech-stack/apps.json`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct AppVersions {
    pub recorded_at: String,
    pub android: AndroidVersions,
    pub ios: IosVersions,
}

/// Android versions read from that app's `gradle/libs.versions.toml` on `origin/main`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct AndroidVersions {
    pub kotlin: String,
    pub compose_bom: String,
    pub maplibre: String,
}

/// iOS versions read from that app's `project.yml` and `Package.resolved` on `origin/main`.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct IosVersions {
    pub swift: String,
    pub maplibre: String,
}

static APPS: LazyLock<AppVersions> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../resources/tech-stack/apps.json"))
        .expect("resources/tech-stack/apps.json must be valid JSON")
});

static POSTGRES_VERSION: OnceCell<String> = OnceCell::const_new();
static POSTGIS_VERSION: OnceCell<String> = OnceCell::const_new();
static REDIS_VERSION: OnceCell<String> = OnceCell::const_new();

/// Returns the recorded mobile app versions embedded from `resources/tech-stack/apps.json`.
pub fn app_versions() -> &'static AppVersions {
    &APPS
}

/// Returns `true` when `version` carries a pre-release marker (`-rc`, `-beta` or `-alpha`).
pub fn is_prerelease(version: &str) -> bool {
    let lower = version.to_ascii_lowercase();
    lower.contains("-rc") || lower.contains("-beta") || lower.contains("-alpha")
}

/// Returns `true` when cache, session or queue configuration actively uses Redis.
pub fn uses_redis(config: &Config) -> bool {
    if config.session.driver == SessionDriver::Redis {
        return true;
    }

    if let Some(store) = config.cache.stores.get(&config.cache.default) {
        let cache_uses_redis = match store {
            StoreConfig::Redis(_) => true,
            StoreConfig::Failover(failover) => failover
                .stores
                .iter()
                .any(|name| matches!(config.cache.stores.get(name), Some(StoreConfig::Redis(_)))),
            _ => false,
        };
        if cache_uses_redis {
            return true;
        }
    }

    matches!(
        config.queue.connections.get(&config.queue.default),
        Some(ConnectionConfig::Redis(_))
    )
}

/// Reads `storage/app/deployed.json`, returning `None` when the file is missing, unreadable or invalid.
pub fn deployed_info() -> Option<Deployed> {
    deployed_info_from(Path::new(DEPLOYED_PATH))
}

/// Reads a `deployed.json` file at `path`, returning `None` when missing, unreadable or invalid.
pub fn deployed_info_from(path: &Path) -> Option<Deployed> {
    let contents = fs::read_to_string(path).ok()?;
    let parsed: Deployed = serde_json::from_str(&contents).ok()?;
    parsed.normalized()
}

/// Builds the six tech-stack layers for `locale`, probing live services (cached on first real answer)
/// and reading `storage/app/deployed.json`.
pub async fn layers(locale: Locale) -> Vec<Layer> {
    let redis_enabled = uses_redis(&laravel::config());
    let services = probe_services(redis_enabled).await;
    let deployed = deployed_info();
    build_layers(locale, redis_enabled, deployed.as_ref(), &services)
}

/// Pure layer assembly from explicit configuration, deploy metadata and probed service versions.
///
/// Grouped into six clear architectural categories: frameworks, frontend, backend, web server,
/// database and mobile apps.
pub fn build_layers(
    locale: Locale,
    include_redis: bool,
    deployed: Option<&Deployed>,
    services: &ServiceVersions,
) -> Vec<Layer> {
    let apps = app_versions();
    let our_own = locale.t("tech_stack.our_own");

    let mut database_parts = vec![part_items(
        None,
        vec![
            item(
                "PostgreSQL",
                services.postgres.clone(),
                Some("https://www.postgresql.org/"),
            ),
            item("PostGIS", services.postgis.clone(), Some("https://postgis.net/")),
        ],
        locale.t("tech_stack.part.postgres"),
    )];
    if include_redis {
        database_parts.push(part(
            "Redis",
            services.redis.clone(),
            Some("https://redis.io/"),
            locale.t("tech_stack.part.redis"),
        ));
    }

    vec![
        Layer {
            id: "frameworks",
            name: locale.t("tech_stack.layer.frameworks").to_owned(),
            recorded_at: None,
            parts: vec![
                part(
                    "Laravel Rust",
                    Some(VERSIONS.laravel_rust.to_owned()),
                    Some("https://laravel.com/rust"),
                    locale.t("tech_stack.part.laravel_rust"),
                ),
                part(
                    "Vue, Vapor mode",
                    Some(VERSIONS.vue.to_owned()),
                    Some("https://vuejs.org/"),
                    locale.t("tech_stack.part.vue"),
                ),
                part(
                    "Inertia",
                    Some(VERSIONS.inertia.to_owned()),
                    Some("https://inertiajs.com/"),
                    locale.t("tech_stack.part.inertia"),
                ),
            ],
        },
        Layer {
            id: "frontend",
            name: locale.t("tech_stack.layer.frontend").to_owned(),
            recorded_at: None,
            parts: vec![
                part_items(
                    None,
                    vec![
                        item(
                            "TypeScript",
                            Some(VERSIONS.typescript.to_owned()),
                            Some("https://www.typescriptlang.org/"),
                        ),
                        item(
                            "Tailwind CSS",
                            Some(VERSIONS.tailwindcss.to_owned()),
                            Some("https://tailwindcss.com/"),
                        ),
                        item(
                            "Vite Plus",
                            Some(VERSIONS.vite_plus.to_owned()),
                            Some("https://viteplus.dev/"),
                        ),
                    ],
                    locale.t("tech_stack.part.frontend_tools"),
                ),
                part_items(
                    None,
                    vec![
                        item(
                            "MapLibre GL",
                            Some(VERSIONS.maplibre_gl.to_owned()),
                            Some("https://maplibre.org/"),
                        ),
                        item(
                            "PMTiles",
                            Some(VERSIONS.pmtiles.to_owned()),
                            Some("https://github.com/protomaps/pmtiles"),
                        ),
                    ],
                    locale.t("tech_stack.part.map"),
                ),
                part(
                    format!("kart3d ({our_own})"),
                    Some(VERSIONS.kart3d.to_owned()),
                    Some("https://github.com/ekstremedia/kart3d"),
                    locale.t("tech_stack.part.kart3d"),
                ),
            ],
        },
        Layer {
            id: "backend",
            name: locale.t("tech_stack.layer.backend").to_owned(),
            recorded_at: None,
            parts: vec![
                part(
                    "Rust",
                    Some(VERSIONS.rust.to_owned()),
                    Some("https://www.rust-lang.org/"),
                    locale.t("tech_stack.part.rust"),
                ),
                part_items(
                    None,
                    vec![
                        item(
                            "Axum",
                            Some(VERSIONS.axum.to_owned()),
                            Some("https://github.com/tokio-rs/axum"),
                        ),
                        item("Tokio", Some(VERSIONS.tokio.to_owned()), Some("https://tokio.rs/")),
                    ],
                    locale.t("tech_stack.part.axum_tokio"),
                ),
                part(
                    "webauthn-rs",
                    Some(VERSIONS.webauthn_rs.to_owned()),
                    Some("https://github.com/kanidm/webauthn-rs"),
                    locale.t("tech_stack.part.webauthn"),
                ),
                part_items(
                    None,
                    vec![
                        item(
                            format!("turlink-core ({our_own})"),
                            Some(VERSIONS.turlink_core.to_owned()),
                            None,
                        ),
                        item("WebAssembly", None, Some("https://webassembly.org/")),
                    ],
                    locale.t("tech_stack.part.turlink_core"),
                ),
            ],
        },
        Layer {
            id: "webserver",
            name: locale.t("tech_stack.layer.webserver").to_owned(),
            recorded_at: None,
            parts: vec![part_items(
                None,
                vec![
                    item(
                        "nginx",
                        deployed.and_then(|d| d.nginx.clone()),
                        Some("https://nginx.org/"),
                    ),
                    item(
                        "Apache",
                        deployed.and_then(|d| d.apache.clone()),
                        Some("https://httpd.apache.org/"),
                    ),
                ],
                locale.t("tech_stack.part.door"),
            )],
        },
        Layer {
            id: "database",
            name: locale.t("tech_stack.layer.database").to_owned(),
            recorded_at: None,
            parts: database_parts,
        },
        Layer {
            id: "apps",
            name: locale.t("tech_stack.layer.apps").to_owned(),
            recorded_at: Some(apps.recorded_at.clone()),
            parts: vec![
                part_items(
                    Some("Android"),
                    vec![
                        item(
                            "Kotlin",
                            Some(apps.android.kotlin.clone()),
                            Some("https://kotlinlang.org/"),
                        ),
                        item(
                            "Jetpack Compose",
                            Some(apps.android.compose_bom.clone()),
                            Some("https://developer.android.com/compose"),
                        ),
                        item(
                            "MapLibre Native",
                            Some(apps.android.maplibre.clone()),
                            Some("https://github.com/maplibre/maplibre-native"),
                        ),
                    ],
                    locale.t("tech_stack.part.android"),
                ),
                part_items(
                    Some("iOS (beta)"),
                    vec![
                        item("Swift", Some(apps.ios.swift.clone()), Some("https://www.swift.org/")),
                        item("SwiftUI", None, Some("https://developer.apple.com/swiftui/")),
                        item(
                            "MapLibre Native",
                            Some(apps.ios.maplibre.clone()),
                            Some("https://github.com/maplibre/maplibre-native"),
                        ),
                    ],
                    locale.t("tech_stack.part.ios"),
                ),
            ],
        },
    ]
}

/// Probes PostgreSQL, PostGIS and (when `include_redis` is true) Redis concurrently, caching only
/// real answers in process-wide `OnceCell`s so a transient outage is retried on the next request.
pub async fn probe_services(include_redis: bool) -> ServiceVersions {
    let pg_fut = async {
        POSTGRES_VERSION
            .get_or_try_init(|| async { probe_postgres_once().await.ok_or(()) })
            .await
            .ok()
            .cloned()
    };
    let postgis_fut = async {
        POSTGIS_VERSION
            .get_or_try_init(|| async { probe_postgis_once().await.ok_or(()) })
            .await
            .ok()
            .cloned()
    };
    let redis_fut = async {
        if !include_redis {
            return None;
        }
        REDIS_VERSION
            .get_or_try_init(|| async { probe_redis_once().await.ok_or(()) })
            .await
            .ok()
            .cloned()
    };

    let (postgres, postgis, redis) = tokio::join!(pg_fut, postgis_fut, redis_fut);
    ServiceVersions {
        postgres,
        postgis,
        redis,
    }
}

/// Probes live services without reading or populating the process-wide caches (for isolated tests).
pub async fn probe_services_uncached(include_redis: bool) -> ServiceVersions {
    let (postgres, postgis, redis) = tokio::join!(probe_postgres_once(), probe_postgis_once(), async {
        if include_redis { probe_redis_once().await } else { None }
    });
    ServiceVersions {
        postgres,
        postgis,
        redis,
    }
}

async fn probe_postgres_once() -> Option<String> {
    let raw = tokio::time::timeout(PROBE_TIMEOUT, async {
        db::query!("SELECT current_setting('server_version')")
            .select_one_as::<String>()
            .await
            .ok()
            .flatten()
    })
    .await
    .ok()??;
    parse_postgres_version(&raw)
}

async fn probe_postgis_once() -> Option<String> {
    let raw = tokio::time::timeout(PROBE_TIMEOUT, async {
        db::query!("SELECT PostGIS_Lib_Version()")
            .select_one_as::<String>()
            .await
            .ok()
            .flatten()
    })
    .await
    .ok()??;
    trim_non_empty(Some(raw))
}

async fn probe_redis_once() -> Option<String> {
    let info = tokio::time::timeout(PROBE_TIMEOUT, async {
        let conn = redis::default_connection().ok()?;
        let info: String = conn.command("INFO").arg("server").await.ok()?;
        Some(info)
    })
    .await
    .ok()??;
    parse_redis_info_version(&info)
}

/// Extracts the numeric version prefix from PostgreSQL's `current_setting('server_version')`.
pub fn parse_postgres_version(raw: &str) -> Option<String> {
    raw.split_whitespace()
        .next()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Extracts `redis_version` from a Redis `INFO server` response.
pub fn parse_redis_info_version(info: &str) -> Option<String> {
    info.lines()
        .find_map(|line| line.trim().strip_prefix("redis_version:"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn item(name: impl Into<String>, version: Option<String>, url: Option<&'static str>) -> PartItem {
    let prerelease = version.as_deref().is_some_and(is_prerelease);
    PartItem {
        name: name.into(),
        version,
        prerelease,
        url,
    }
}

fn part(name: impl Into<String>, version: Option<String>, url: Option<&'static str>, line: &str) -> Part {
    part_items(None, vec![item(name, version, url)], line)
}

fn part_items(prefix: Option<&str>, items: Vec<PartItem>, line: &str) -> Part {
    Part {
        prefix: prefix.map(str::to_owned),
        items,
        line: line.to_owned(),
    }
}

fn trim_non_empty(value: Option<String>) -> Option<String> {
    value.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_owned())
        }
    })
}
