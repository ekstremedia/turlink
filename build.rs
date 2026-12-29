use std::env;
use std::fs;
use std::process::Command;

#[path = "src/support/tech_stack_lock.rs"]
mod lock;

fn main() {
    println!("cargo::rerun-if-changed=database/migrations");
    println!("cargo::rerun-if-changed=database/schema");
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-changed=src/support/tech_stack_lock.rs");
    println!("cargo::rerun-if-changed=Cargo.lock");
    println!("cargo::rerun-if-changed=package-lock.json");

    emit_rustc_version();
    emit_cargo_lock_versions();
    emit_package_lock_versions();
}

fn emit_rustc_version() {
    let rustc = env::var_os("RUSTC").unwrap_or_else(|| "rustc".into());
    let output = Command::new(&rustc)
        .arg("--version")
        .output()
        .unwrap_or_else(|err| panic!("tech-stack: failed to run `rustc --version`: {err}"));
    if !output.status.success() {
        panic!("tech-stack: `rustc --version` exited with {}", output.status);
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let version = lock::rustc_version(&stdout).unwrap_or_else(|err| panic!("{err}"));
    println!("cargo::rustc-env=TURLINK_VERSION_RUST={version}");
}

fn emit_cargo_lock_versions() {
    const FILE: &str = "Cargo.lock";
    let contents = fs::read_to_string(FILE).unwrap_or_else(|err| panic!("tech-stack: failed to read `{FILE}`: {err}"));

    for (env_key, package) in [
        ("TURLINK_VERSION_LARAVEL_RUST", "laravel-rust"),
        ("TURLINK_VERSION_AXUM", "axum"),
        ("TURLINK_VERSION_TOKIO", "tokio"),
        ("TURLINK_VERSION_WEBAUTHN_RS", "webauthn-rs"),
        ("TURLINK_VERSION_TURLINK_CORE", "turlink-core"),
    ] {
        let version = lock::cargo_lock_version(&contents, package, FILE).unwrap_or_else(|err| panic!("{err}"));
        println!("cargo::rustc-env={env_key}={version}");
    }
}

fn emit_package_lock_versions() {
    const FILE: &str = "package-lock.json";
    let contents = fs::read_to_string(FILE).unwrap_or_else(|err| panic!("tech-stack: failed to read `{FILE}`: {err}"));

    for (env_key, package) in [
        ("TURLINK_VERSION_VUE", "vue"),
        ("TURLINK_VERSION_INERTIA", "@inertiajs/vue3"),
        ("TURLINK_VERSION_TYPESCRIPT", "typescript"),
        ("TURLINK_VERSION_TAILWINDCSS", "tailwindcss"),
        ("TURLINK_VERSION_VITE_PLUS", "vite-plus"),
        ("TURLINK_VERSION_MAPLIBRE_GL", "maplibre-gl"),
        ("TURLINK_VERSION_PMTILES", "pmtiles"),
        ("TURLINK_VERSION_KART3D", "kart3d"),
    ] {
        let version = lock::package_lock_version(&contents, package, FILE).unwrap_or_else(|err| panic!("{err}"));
        println!("cargo::rustc-env={env_key}={version}");
    }
}
