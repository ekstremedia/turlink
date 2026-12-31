//! Local checks, production checkout guards and the scripts behind `make deploy`.
//!
//! Profile resolution runs `deploy.sh --dry-run` in a throwaway copy of
//! `bin/` with a hand-written `.env`, so nothing here pulls, builds or
//! restarts anything. The copy has no `docker-compose.yml` unless a test adds
//! one with [`Checkout::use_docker`], which also puts a stand-in `docker` on
//! the PATH: the docker profile is then driven end to end without Docker. Its
//! real containers are exercised by `make deploy` on a laptop.
//!
//! Inside the `turlink` container (`make test`) the script resolves the
//! container profile before it reads `.env`, by design, so the host-profile
//! tests step aside there and `inside_a_container_the_container_profile_wins`
//! runs instead.

use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime};
use std::{env, fs};

const PRODUCTION_ENV: &str = "APP_ENV=production\nAPP_URL=https://turlink.no\nSERVER_PORT=8000\n";
const LOCAL_ENV: &str = "APP_ENV=local\nAPP_URL=http://localhost:8140\n";

fn repo() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

/// The same test `deploy.sh`'s `in_container` makes.
fn in_container() -> bool {
    Path::new("/.dockerenv").exists()
        || fs::read_to_string("/proc/1/cgroup").is_ok_and(|cgroup| {
            ["docker", "containerd", "kubepods"]
                .iter()
                .any(|name| cgroup.contains(name))
        })
}

/// True when this host-profile test cannot apply here; says so on stderr.
fn skipped_in_container(test: &str) -> bool {
    let inside = in_container();
    if inside {
        eprintln!("{test}: skipped inside a container, which always resolves the container profile");
    }
    inside
}

/// A temporary directory holding `bin/deploy.sh`, its UI library and an
/// `.env`, removed again when dropped.
struct Checkout {
    dir: PathBuf,
}

impl Checkout {
    fn with_env(contents: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = env::temp_dir().join(format!(
            "turlink-deploy-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(dir.join("bin/lib")).unwrap();
        fs::create_dir_all(dir.join("bin/agent")).unwrap();
        for script in [
            "Makefile",
            "bin/agent/whole-suite.sh",
            "bin/build-tiles.sh",
            "bin/build-wasm.sh",
            "bin/deploy.sh",
            "bin/keep-assets.sh",
            "bin/release.sh",
            "bin/rust-tests.sh",
            // `make context` asks it whether this worktree has a site.
            "bin/worktree.sh",
            "bin/lib/deploy-ui.sh",
            "bin/lib/deploy-ui.project.sh",
            "bin/lib/services-banner.sh",
            "bin/lib/rebuilding.sh",
            "bin/lib/wasm.sh",
        ] {
            fs::copy(repo().join(script), dir.join(script)).unwrap();
        }
        // Give each fixture its own Supervisor installation. The real guard
        // never accepts a path from the environment or the make command line.
        let guard = fs::read_to_string(repo().join("bin/lib/workspace.sh")).unwrap();
        fs::write(
            dir.join("bin/lib/workspace.sh"),
            guard.replace("/etc/supervisor/conf.d/turlink-web.conf", "supervisor.conf"),
        )
        .unwrap();
        if !contents.is_empty() {
            fs::write(dir.join(".env"), contents).unwrap();
        }
        Self { dir }
    }

    fn without_env() -> Self {
        Self::with_env("")
    }

    /// Model a production server without accessing any installed Supervisor service.
    fn supervise(&self, live: &Path) {
        let contents = format!("[program:turlink-web]\ndirectory={}\n", live.display());
        fs::write(self.dir.join("supervisor.conf"), contents).unwrap();
    }

    /// Run checks with harmless stand-ins for tools that build, publish or
    /// operate on a database. Print the arguments to verify order and guards.
    ///
    /// `rustc` is a stand-in too: it names a library directory of this checkout, which has the
    /// WebAssembly target's standard library only after [`Checkout::install_wasm_target`] (and no
    /// `rustc` at all after [`Checkout::uninstall_rustc`]), so the deploy's toolchain check can be
    /// driven both ways on any machine.
    fn run(&self, program: &str, args: &[&str]) -> Run {
        self.run_with(program, args, &[])
    }

    /// [`Checkout::run`] with `vars` in the (otherwise empty) environment.
    fn run_with(&self, program: &str, args: &[&str], vars: &[(&str, &str)]) -> Run {
        use std::os::unix::fs::PermissionsExt;
        let stub = |name: &str, body: String| {
            let path = self.dir.join("bin").join(name);
            fs::write(&path, body).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        };
        for name in ["cargo", "npm", "gh", "sudo", "git"] {
            // A successful `gh release view` would loop over release tags forever.
            let status = if matches!(name, "gh" | "sudo") { 1 } else { 0 };
            stub(name, format!("#!/bin/sh\necho \"TOOL {name} $*\"\nexit {status}\n"));
        }
        if !self.dir.join("no-rustc").exists() {
            // What `rustc --print target-libdir --target ...` answers: a directory that holds the
            // standard library only when the target is "installed".
            stub(
                "rustc",
                format!("#!/bin/sh\necho '{}'\n", self.dir.join("wasm-libdir").display()),
            );
        }
        let path = format!("{}:/usr/bin:/bin", self.dir.join("bin").display());
        Command::new(program)
            .current_dir(&self.dir)
            .args(args)
            .env_clear()
            .env("PATH", path)
            .envs(vars.iter().copied())
            .output()
            .unwrap()
            .into()
    }

    /// Stand-ins for the PostgreSQL programs that the full suite needs on PATH.
    fn install_postgres_clients(&self) {
        for tool in ["psql", "pg_dump"] {
            std::os::unix::fs::symlink("/usr/bin/false", self.dir.join("bin").join(tool)).unwrap();
        }
    }

    /// Make the stand-in `rustc` report the WebAssembly target's standard library as installed.
    fn install_wasm_target(&self) {
        let libdir = self.dir.join("wasm-libdir");
        fs::create_dir_all(&libdir).unwrap();
        fs::write(libdir.join("libstd-0123456789abcdef.rlib"), "").unwrap();
    }

    /// A machine with no Rust compiler on its PATH.
    fn uninstall_rustc(&self) {
        fs::write(self.dir.join("no-rustc"), "").unwrap();
        let _ = fs::remove_file(self.dir.join("bin/rustc"));
    }

    /// Runs `deploy.sh` for real, with the stand-in tools, in a checkout with no git history to pull.
    /// What it would build prints as `TOOL ...` lines; nothing is built.
    fn deploy(&self) -> Run {
        self.run_with(
            "bash",
            &["bin/deploy.sh", "--no-pull", "--plain"],
            &[("HOME", self.dir.to_str().unwrap())],
        )
    }

    /// Make this checkout resolve to the docker profile, on any machine: a Compose file, and a stand-in
    /// `docker` that answers like a running container (`compose ps` says `running`, everything else
    /// succeeds and prints a `TOOL` line) and a `curl` that always finds `/up` healthy.
    fn use_docker(&self) {
        use std::os::unix::fs::PermissionsExt;
        fs::write(self.dir.join("docker-compose.yml"), "").unwrap();
        let docker =
            "#!/bin/sh\ncase \"$*\" in\n*'compose ps'*) echo running ;;\n*) echo \"TOOL docker $*\" ;;\nesac\nexit 0\n";
        for (name, body) in [("docker", docker), ("curl", "#!/bin/sh\nexit 0\n")] {
            let path = self.dir.join("bin").join(name);
            fs::write(&path, body).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    /// Runs `deploy.sh --dry-run` plus `extra` flags with a clean caller
    /// environment apart from `vars`.
    fn dry_run(&self, extra: &[&str], vars: &[(&str, &str)]) -> Run {
        self.script("bin/deploy.sh", &[&["--dry-run"], extra].concat(), vars)
    }

    /// Runs `script` with a clean caller environment apart from `vars`.
    fn script(&self, script: &str, args: &[&str], vars: &[(&str, &str)]) -> Run {
        let output = Command::new("bash")
            .arg(self.dir.join(script))
            .args(args)
            .env_clear()
            .env("PATH", env::var("PATH").unwrap_or_default())
            .env("HOME", &self.dir)
            .envs(vars.iter().copied())
            .output()
            .expect("bash runs");
        Run::from(output)
    }
}

impl Drop for Checkout {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct Run {
    ok: bool,
    stdout: String,
    stderr: String,
}

impl From<Output> for Run {
    fn from(output: Output) -> Self {
        Self {
            ok: output.status.success(),
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        }
    }
}

/// Feeds `log` to one of the UI library's `summarise_<step>` functions.
fn summarise(step: &str, log: &str) -> String {
    let lib = repo().join("bin/lib");
    let output = Command::new("bash")
        .arg("-c")
        .arg(format!(
            ". '{0}/deploy-ui.sh'; . '{0}/deploy-ui.project.sh'; printf '%s' \"$1\" | summarise_{step}",
            lib.display()
        ))
        .arg("summarise")
        .arg(log)
        .output()
        .expect("bash runs");
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

#[test]
fn a_production_env_deploys_as_production() {
    if skipped_in_container("a_production_env_deploys_as_production") {
        return;
    }

    let checkout = Checkout::with_env(PRODUCTION_ENV);
    write_stub(&checkout.dir.join("bin"), "sudo", "#!/bin/sh\ntouch prompted\nexit 1\n");
    let path = format!("{}/bin:/usr/bin:/bin", checkout.dir.display());
    let run = checkout.dry_run(&[], &[("PATH", &path)]);

    assert!(run.ok, "{}", run.stderr);
    assert!(!checkout.dir.join("prompted").exists());
    assert!(run.stdout.contains("profile=host-prod"), "{}", run.stdout);
    assert!(run.stdout.contains("cargo build --release --locked"));
    assert!(run.stdout.contains("./target/release/turlink-web migrate --force"));
    assert!(
        run.stdout
            .contains("sudo -n supervisorctl restart turlink-web turlink-queue")
    );
    assert!(run.stdout.contains("http://127.0.0.1:8000/up"));
}

#[test]
fn the_steps_run_in_an_order_that_never_restarts_onto_a_half_deploy() {
    if skipped_in_container("the_steps_run_in_an_order_that_never_restarts_onto_a_half_deploy") {
        return;
    }

    let run = Checkout::with_env(PRODUCTION_ENV).dry_run(&[], &[]);
    let position = |needle: &str| {
        run.stdout
            .find(needle)
            .unwrap_or_else(|| panic!("`{needle}` is not in the dry run:\n{}", run.stdout))
    };

    // The migrations are compiled into the binary, so it is built first; the
    // restart comes only after everything else succeeded.
    assert!(position("sudo -v") < position("git pull"));
    assert!(position("git pull") < position("npm ci"));
    // The WebAssembly toolchain is checked after the pull (the pull may bring the need for it) and
    // before anything is installed or built.
    assert!(position("git pull") < position("bin/build-wasm.sh --check"));
    assert!(position("bin/build-wasm.sh --check") < position("npm ci"));
    assert!(position("bin/build-wasm.sh --check") < position("cargo build --release"));
    assert!(position("cargo build --release") < position("migrate --force"));
    assert!(position("migrate --force") < position("bin/keep-assets.sh aside"));
    // Vite empties the folder of the files that open pages still ask for.
    // The heading mentions the build before the assets are set aside. Match the command itself.
    let build = position(
        run.stdout
            .lines()
            .find(|line| line.contains("[dry-run]") && line.ends_with(" npm run build"))
            .expect("the dry run must build the frontend"),
    );
    assert!(position("bin/keep-assets.sh aside") < build);
    assert!(build < position("bin/keep-assets.sh back"));
    assert!(position("bin/keep-assets.sh back") < position("rm -f storage/app/deployed.json"));
    assert!(position("rm -f storage/app/deployed.json") < position("supervisorctl restart"));
    assert!(position("supervisorctl restart") < position("/up"));
}

fn production_deploy(scenario: &str) -> (Run, String) {
    production_build("deploy", scenario)
}

/// Exercise the production Make targets without a terminal, privileges, a server or a network.
/// Stand in for a slow compilation by waiting for a renewal during the full deploy.
fn production_build(target: &str, scenario: &str) -> (Run, String) {
    let checkout = Checkout::with_env(PRODUCTION_ENV);
    checkout.supervise(&checkout.dir);
    checkout.install_wasm_target();
    let tools = checkout.dir.join("tools");
    let release = checkout.dir.join("target/release");
    let assets = checkout.dir.join("public/build/assets");
    fs::create_dir(&tools).unwrap();
    fs::create_dir_all(&release).unwrap();
    fs::create_dir_all(&assets).unwrap();
    fs::write(assets.join("core-old.js"), "old").unwrap();
    if scenario == "cached" {
        fs::write(checkout.dir.join("ticket"), "").unwrap();
    }
    write_stub(&release, "turlink-web", "#!/bin/sh\nexit 0\n");
    write_stub(&tools, "curl", "#!/bin/sh\nexit 0\n");
    write_stub(&tools, "sleep", "#!/bin/sh\nexec /bin/sleep 0.02\n");
    write_stub(
        &tools,
        "sudo",
        r#"#!/bin/sh
echo "sudo $*" >>calls
case "$*" in
    -v) [ "$SCENARIO" != auth ] && touch ticket ;;
    '-n -v')
        [ -f ticket ] && [ "$SCENARIO" != uncached ] || exit 1
        if [ -f building ]; then touch renewed; fi ;;
    '-n supervisorctl restart turlink-web turlink-queue') test -f renewed && [ "$SCENARIO" != restart ] ;;
    -k) rm -f ticket ;;
    *) exit 1 ;;
esac
"#,
    );
    write_stub(
        &tools,
        "setpriv",
        r#"#!/bin/sh
[ "$1" = --no-new-privs ] || exit 1
shift
echo "$*" >>calls
if [ "$1" = cargo ]; then
    [ ! -d storage/app/rebuilding ] || exit 1
    [ "$SCENARIO" != build ] || exit 1
    touch building
    tries=0
    until [ -f renewed ]; do
        tries=$((tries + 1))
        [ "$tries" -lt 100 ] || exit 1
        /bin/sleep 0.02
    done
fi
if [ "$SCENARIO $*" = "stopped bash bin/keep-assets.sh back" ] && [ ! -f stopped ]; then
    touch stopped
    kill -TERM $PPID
    exit 1
fi
exec "$@"
"#,
    );
    write_stub(
        &tools,
        "git",
        "#!/bin/sh\ncase \"$1\" in rev-parse) echo main ;; esac\n",
    );
    // Vite empties the folder before it writes, and a build can still fail after that.
    write_stub(
        &tools,
        "npm",
        r#"#!/bin/sh
echo "TOOL npm $*"
[ "$1" = run ] || exit 0
rm -rf public/build
mkdir -p public/build/assets
[ "$SCENARIO" != assets ] || exit 1
echo new >public/build/assets/core-new.js
"#,
    );
    let path = format!("{}:{}/bin:/usr/bin:/bin", tools.display(), checkout.dir.display());
    let run = checkout.run_with(
        "make",
        &[target, "PLAIN=1"],
        &[
            ("HOME", checkout.dir.to_str().unwrap()),
            ("PATH", &path),
            ("SCENARIO", scenario),
        ],
    );
    let calls = fs::read_to_string(checkout.dir.join("calls")).unwrap_or_default();
    assert_eq!(checkout.dir.join("ticket").exists(), scenario == "cached", "{calls}");
    // However it ended, a page that was open before it finds its files.
    assert_eq!(
        fs::read_to_string(assets.join("core-old.js")).unwrap_or_default(),
        "old",
        "{calls}"
    );
    assert_eq!(
        assets.join("core-new.js").exists(),
        matches!(scenario, "success" | "cached" | "restart" | "stopped"),
        "{calls}"
    );
    (run, calls)
}

/// Rebuilding just the assets must also leave open pages working, even if Vite fails after emptying the folder.
#[test]
fn prod_assets_keeps_earlier_files_and_reports_build_failures() {
    for scenario in ["success", "assets"] {
        let (run, calls) = production_build("prod-assets", scenario);
        assert!(
            run.stdout.contains("TOOL npm run build"),
            "{}{}",
            run.stdout,
            run.stderr
        );
        assert_eq!(run.ok, scenario == "success", "{}{}", run.stdout, run.stderr);
        assert!(calls.is_empty(), "unexpected production steps: {calls}");
    }
}

/// A failed backup must stop the build. A failed restore must fail the command even when the build succeeded.
#[test]
fn prod_assets_reports_both_retention_failures() {
    let checkout = Checkout::with_env(PRODUCTION_ENV);
    checkout.supervise(&checkout.dir);
    for step in ["aside", "back"] {
        write_stub(
            &checkout.dir.join("bin"),
            "keep-assets.sh",
            &format!("#!/bin/sh\nif [ \"$1\" = {step} ]; then echo '{step} failed' >&2; exit 1; fi\n"),
        );
        let run = checkout.run("make", &["prod-assets"]);
        assert!(
            !run.ok && run.stderr.contains(&format!("{step} failed")),
            "{}",
            run.stderr
        );
        assert_eq!(
            run.stdout.contains("TOOL npm run build"),
            step == "back",
            "{}",
            run.stdout
        );
    }
}

#[test]
fn production_asks_once_before_pulling_and_renews_until_the_noninteractive_restart() {
    if skipped_in_container("production_asks_once_before_pulling_and_renews_until_the_noninteractive_restart") {
        return;
    }
    let (run, calls) = production_deploy("success");
    assert!(run.ok, "{calls}\n{}{}", run.stdout, run.stderr);
    let mut remaining = calls.as_str();
    for step in [
        "sudo -v",
        "git pull --ff-only",
        "bash bin/build-wasm.sh --check",
        "npm ci",
        "cargo build",
        "sudo -n -v",
        "./target/release/turlink-web migrate --force",
        "bash bin/keep-assets.sh aside",
        "npm run build",
        "bash bin/keep-assets.sh back",
        "sudo -n supervisorctl restart turlink-web turlink-queue",
        "sudo -k",
    ] {
        remaining = remaining
            .split_once(step)
            .unwrap_or_else(|| panic!("expected {step} in:\n{calls}"))
            .1;
    }
    assert_eq!(calls.matches("sudo -v").count(), 1, "{calls}");
    assert_eq!(calls.matches("supervisorctl").count(), 1, "{calls}");
    assert!(remaining.trim().is_empty(), "{calls}");
}

#[test]
fn production_keeps_an_existing_sudo_ticket_without_prompting() {
    if skipped_in_container("production_keeps_an_existing_sudo_ticket_without_prompting") {
        return;
    }
    let (run, calls) = production_deploy("cached");
    assert!(run.ok, "{calls}\n{}{}", run.stdout, run.stderr);
    assert!(!calls.contains("sudo -v") && !calls.contains("sudo -k"), "{calls}");
    assert!(calls.contains("sudo -n supervisorctl"), "{calls}");
}

#[test]
fn production_stops_on_refusal_and_drops_its_sudo_ticket_on_failure() {
    if skipped_in_container("production_stops_on_refusal_and_drops_its_sudo_ticket_on_failure") {
        return;
    }
    for scenario in ["auth", "uncached"] {
        let (run, calls) = production_deploy(scenario);
        assert!(!run.ok && calls.contains("sudo -v"), "{calls}");
        assert!(
            !calls.contains("git pull") && !run.stdout.contains("TOOL npm"),
            "{calls}"
        );
    }
    let (run, calls) = production_deploy("build");
    assert!(!run.ok && calls.contains("cargo build"), "{calls}");
    assert!(!calls.contains("supervisorctl"), "{calls}");
    assert!(!calls.contains("keep-assets"), "{calls}");
    let (run, calls) = production_deploy("assets");
    assert!(!run.ok && calls.contains("npm run build"), "{calls}");
    assert!(!calls.contains("supervisorctl"), "{calls}");
    assert_eq!(calls.matches("keep-assets.sh back").count(), 1, "{calls}");
    // Stopped in the middle of putting the files back: the way out does it again.
    let (run, calls) = production_deploy("stopped");
    assert!(!run.ok && !calls.contains("supervisorctl"), "{calls}");
    assert_eq!(calls.matches("keep-assets.sh back").count(), 2, "{calls}");
    let (run, calls) = production_deploy("restart");
    assert!(!run.ok && calls.contains("sudo -n supervisorctl"), "{calls}");
    assert_eq!(calls.matches("sudo -v").count(), 1, "{calls}");
}

/// Made-up builds in a throwaway checkout, for `bin/keep-assets.sh` alone.
struct Builds {
    checkout: Checkout,
}

impl Builds {
    fn new() -> Self {
        Self {
            checkout: Checkout::with_env(LOCAL_ENV),
        }
    }

    /// What Vite does: the folder is emptied, then written anew.
    fn build(&self, files: &[&str]) {
        let _ = fs::remove_dir_all(self.served());
        fs::create_dir_all(self.served()).unwrap();
        for file in files {
            fs::write(self.served().join(file), file).unwrap();
        }
    }

    fn keep(&self, step: &str) {
        let run = self.checkout.run("bash", &["bin/keep-assets.sh", step]);
        assert!(run.ok, "{step}: {}{}", run.stdout, run.stderr);
    }

    fn deploy(&self, files: &[&str]) {
        self.keep("aside");
        self.build(files);
        self.keep("back");
    }

    fn served(&self) -> PathBuf {
        self.checkout.dir.join("public/build/assets")
    }

    fn kept(&self) -> PathBuf {
        self.checkout.dir.join("storage/app/earlier-assets")
    }

    /// The names a page can ask for now.
    fn names(&self) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(self.served())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    /// Dates a served file, and the kept one it may be another name of, so many days back.
    fn age(&self, file: &str, days: u64) {
        let then = SystemTime::now() - Duration::from_secs(days * 24 * 60 * 60);
        fs::File::open(self.served().join(file))
            .unwrap()
            .set_modified(then)
            .unwrap();
    }
}

/// A tab from before a release asks for its own build's files until it is loaded again. They stay for a week from the day
/// they were replaced, however long the build had been live by then, and no longer.
#[test]
fn the_files_of_an_earlier_build_stay_for_a_week_after_it_was_replaced() {
    let builds = Builds::new();
    // The first build of all has nothing before it.
    builds.deploy(&["core-1.js", "same.js"]);
    assert_eq!(builds.names(), ["core-1.js", "same.js"]);

    builds.age("core-1.js", 30);
    builds.deploy(&["core-2.js", "same.js"]);
    assert_eq!(builds.names(), ["core-1.js", "core-2.js", "same.js"]);
    // What is in the build again is the build's, and has no date to leave on.
    assert!(!builds.kept().join("same.js").exists());

    builds.age("core-1.js", 6);
    builds.deploy(&["core-3.js"]);
    assert_eq!(builds.names(), ["core-1.js", "core-2.js", "core-3.js", "same.js"]);
    builds.age("core-1.js", 8);
    builds.deploy(&["core-4.js", "same.js"]);
    assert_eq!(builds.names(), ["core-2.js", "core-3.js", "core-4.js", "same.js"]);
    assert!(!builds.kept().join("core-1.js").exists());
}

/// A deploy can stop anywhere: the build fails, the terminal is closed, the machine restarts.
#[test]
fn keeping_the_earlier_files_can_be_stopped_anywhere_and_run_twice() {
    let builds = Builds::new();
    builds.build(&["core-1.js"]);

    // The build failed before it emptied the folder. The files that are live are not taken for old ones, so they have
    // their week from the day they do leave.
    builds.keep("aside");
    builds.keep("back");
    assert!(!builds.kept().join("core-1.js").exists());
    builds.age("core-1.js", 10);
    builds.keep("aside");
    builds.deploy(&["core-2.js"]);
    builds.keep("back");
    assert_eq!(builds.names(), ["core-1.js", "core-2.js"]);

    // Stopped after the folder was emptied, with a file or two written. The next run puts back what this one did not.
    builds.keep("aside");
    builds.build(&["half-3.js"]);
    builds.deploy(&["core-3.js"]);
    for file in ["core-1.js", "core-2.js", "core-3.js"] {
        assert!(builds.served().join(file).exists(), "{file}: {:?}", builds.names());
    }

    // Stopped while putting back: one is moved and not yet in place, the other is still where it was put aside.
    builds.keep("aside");
    builds.build(&["core-4.js"]);
    fs::rename(builds.kept().join("leaving/core-3.js"), builds.kept().join("core-3.js")).unwrap();
    builds.keep("back");
    for file in ["core-1.js", "core-2.js", "core-3.js", "half-3.js", "core-4.js"] {
        assert!(builds.served().join(file).exists(), "{file}: {:?}", builds.names());
    }

    let neither = builds.checkout.run("bash", &["bin/keep-assets.sh"]);
    assert!(!neither.ok && neither.stderr.contains("usage"), "{}", neither.stderr);
}

/// Only the live site has pages that other people keep open. A developer's build folder holds one build, which the tests of
/// the bundle read whole.
#[test]
fn only_a_production_deploy_keeps_the_files_of_earlier_builds() {
    if skipped_in_container("only_a_production_deploy_keeps_the_files_of_earlier_builds") {
        return;
    }
    let run = Checkout::with_env(LOCAL_ENV).dry_run(&[], &[]);
    assert!(run.ok, "{}", run.stderr);
    assert!(run.stdout.contains("npm run build"), "{}", run.stdout);
    assert!(!run.stdout.contains("keep-assets"), "{}", run.stdout);
}

/// A deploy on a machine without the Rust target for the WebAssembly core stops before it builds
/// anything, and says what to run. (The module is built on each machine, never committed, so a machine
/// without the target cannot serve the GPX tool: better to know in a second than after the release build.)
#[test]
fn a_deploy_without_the_wasm_target_stops_before_it_builds_anything() {
    if skipped_in_container("a_deploy_without_the_wasm_target_stops_before_it_builds_anything") {
        return;
    }
    let checkout = Checkout::with_env(LOCAL_ENV);

    let run = checkout.deploy();

    let output = format!("{}{}", run.stdout, run.stderr);
    assert!(!run.ok, "{output}");
    assert!(
        output.contains("the Rust target wasm32-unknown-unknown is not installed"),
        "{output}"
    );
    assert!(output.contains("rustup target add wasm32-unknown-unknown"), "{output}");
    // Nothing was installed, built or migrated.
    assert!(!output.contains("TOOL"), "{output}");
}

#[test]
fn a_deploy_without_rust_at_all_says_so_before_it_builds_anything() {
    if skipped_in_container("a_deploy_without_rust_at_all_says_so_before_it_builds_anything") {
        return;
    }
    let checkout = Checkout::with_env(LOCAL_ENV);
    checkout.uninstall_rustc();

    let run = checkout.deploy();

    let output = format!("{}{}", run.stdout, run.stderr);
    assert!(!run.ok, "{output}");
    assert!(output.contains("rustc is not installed here"), "{output}");
    assert!(!output.contains("TOOL"), "{output}");
}

#[test]
fn a_deploy_with_the_wasm_target_goes_on_to_install_and_build() {
    if skipped_in_container("a_deploy_with_the_wasm_target_goes_on_to_install_and_build") {
        return;
    }
    let checkout = Checkout::with_env(LOCAL_ENV);
    checkout.install_wasm_target();

    let run = checkout.deploy();

    // It fails later (there is no built server to migrate with), which is not what is tested; what is
    // tested is that the check let it through, and in order.
    let output = format!("{}{}", run.stdout, run.stderr);
    assert!(!output.contains("is not installed"), "{output}");
    let npm = output
        .find("TOOL npm ci")
        .unwrap_or_else(|| panic!("npm ci did not run:\n{output}"));
    let cargo = output
        .find("TOOL cargo build --release --locked")
        .unwrap_or_else(|| panic!("the release build did not run:\n{output}"));
    assert!(npm < cargo, "{output}");
}

/// The script behind the check, on its own: what it answers for each state of the machine, and that it
/// builds nothing when only asked to check.
#[test]
fn the_wasm_build_script_checks_the_target_and_says_how_to_install_it() {
    let checkout = Checkout::with_env(LOCAL_ENV);

    let missing = checkout.run("bash", &["bin/build-wasm.sh", "--check"]);
    assert!(!missing.ok);
    assert!(
        missing.stderr.contains("rustup target add wasm32-unknown-unknown"),
        "{}",
        missing.stderr
    );

    checkout.install_wasm_target();
    let installed = checkout.run("bash", &["bin/build-wasm.sh", "--check"]);
    assert!(installed.ok, "{}", installed.stderr);
    assert!(
        !installed.stdout.contains("TOOL cargo"),
        "--check must build nothing: {}",
        installed.stdout
    );

    let unknown = checkout.run("bash", &["bin/build-wasm.sh", "--now"]);
    assert!(!unknown.ok && unknown.stderr.contains("usage"), "{}", unknown.stderr);
}

/// Without `--check` the script builds with the `wasm` profile for the WebAssembly target, locked, and
/// puts the module where the page's build reads it.
#[test]
fn the_wasm_build_script_builds_the_module_with_the_wasm_profile_and_copies_it_into_place() {
    let checkout = Checkout::with_env(LOCAL_ENV);
    checkout.install_wasm_target();
    // What cargo would have left: the stand-in cargo builds nothing, so the file is placed by hand.
    let built = checkout.dir.join("target/wasm32-unknown-unknown/wasm");
    fs::create_dir_all(&built).unwrap();
    fs::write(built.join("turlink_wasm.wasm"), "\0asm-test").unwrap();

    let run = checkout.run("bash", &["bin/build-wasm.sh"]);

    assert!(run.ok, "{}", run.stderr);
    assert!(
        run.stdout
            .contains("TOOL cargo build --profile wasm --target wasm32-unknown-unknown -p turlink-wasm --locked"),
        "{}",
        run.stdout
    );
    assert_eq!(
        fs::read(checkout.dir.join("resources/wasm/turlink_core.wasm")).unwrap(),
        b"\0asm-test"
    );
}

#[test]
fn a_local_env_without_docker_builds_and_migrates_but_restarts_nothing() {
    if skipped_in_container("a_local_env_without_docker_builds_and_migrates_but_restarts_nothing") {
        return;
    }

    let run = Checkout::with_env(LOCAL_ENV).dry_run(&[], &[]);

    assert!(run.ok, "{}", run.stderr);
    assert!(run.stdout.contains("profile=host-local"), "{}", run.stdout);
    assert!(run.stdout.contains("cargo build --release"));
    assert!(!run.stdout.contains("supervisorctl"));
}

/// Updating a running Docker site needs only the current branch, the Rust build and the web process.
#[test]
fn update_web_only_restarts_the_web_server_after_a_successful_build() {
    let checkout = Checkout::with_env(LOCAL_ENV);
    checkout.use_docker();
    let pull = "TOOL git pull --ff-only\n";
    let build = "TOOL docker compose exec -T turlink cargo build --release --locked\n";
    let restart = "TOOL docker compose exec -T turlink supervisorctl restart server\n";
    for (flag, prefix) in [("NO_PULL=0", pull), ("NO_PULL=1", "")] {
        let run = checkout.run("make", &["-s", "update-web", flag]);
        assert!(run.ok, "{}", run.stderr);
        assert_eq!(
            run.stdout,
            format!("{prefix}{build}{restart}http://127.0.0.1:8140/up answered 200\n")
        );
    }

    write_stub(
        &checkout.dir.join("bin"),
        "docker",
        "#!/bin/sh\necho \"TOOL docker $*\"\nexit 1\n",
    );
    let failed = checkout.run("make", &["-s", "update-web"]);
    assert!(!failed.ok);
    assert_eq!(failed.stdout, format!("{pull}{build}"));

    checkout.supervise(&checkout.dir);
    let refused = checkout.run("make", &["-s", "update-web"]);
    assert!(!refused.ok && refused.stderr.contains("refusing"), "{}", refused.stderr);
    assert!(refused.stdout.is_empty(), "{}", refused.stdout);
}

/// A command must keep its own marker until health is confirmed, then clear it even on failure.
#[test]
fn local_builds_show_the_waiting_page_through_the_health_check() {
    if skipped_in_container("local_builds_show_the_waiting_page_through_the_health_check") {
        return;
    }
    for target in ["update-web", "deploy"] {
        let checkout = Checkout::with_env(&format!("{LOCAL_ENV}APP_PORT='8151' # a second checkout\n"));
        checkout.use_docker();
        let bin = checkout.dir.join("bin");
        let markers = checkout.dir.join("storage/app/rebuilding");
        write_stub(
            &bin,
            "curl",
            r#"#!/bin/sh
if test -f storage/app/rebuilding/job.*; then echo "$*" > healthy; fi
"#,
        );
        let run = checkout.run("make", &[target, "NO_PULL=1", "PLAIN=1"]);
        assert!(run.ok, "{target}: {}{}", run.stdout, run.stderr);
        let health = fs::read_to_string(checkout.dir.join("healthy")).unwrap();
        assert!(health.contains("http://127.0.0.1:8151/up"), "{health}");
        assert!(!markers.exists());

        write_stub(
            &bin,
            "docker",
            r#"#!/bin/sh
case "$*" in
    'compose version') exit 0 ;;
    *'compose ps'*) echo running ;;
    *'cargo build'*) test -f storage/app/rebuilding/job.* && touch building; exit 1 ;;
esac
"#,
        );
        let failed = checkout.run("make", &[target, "NO_PULL=1", "PLAIN=1"]);
        assert!(!failed.ok);
        assert!(checkout.dir.join("building").exists(), "{target}: {}", failed.stderr);
        assert!(!markers.exists());
    }
}

/// The three service lines of the banner, as `make up` and `make deploy` both print them.
fn service_lines(output: &str) -> Vec<&str> {
    output
        .lines()
        .filter(|line| {
            ["    App       ", "    Postgres  ", "    Redis     "]
                .iter()
                .any(|p| line.starts_with(p))
        })
        .collect()
}

/// The docker profile (the laptop's copy of production) ends a deploy by saying where its services
/// are, with the ports from `.env`: the same announcement `make up` gives.
#[test]
fn a_docker_deploy_ends_with_the_service_addresses_from_env() {
    if skipped_in_container("a_docker_deploy_ends_with_the_service_addresses_from_env") {
        return;
    }
    let checkout = Checkout::with_env(
        "APP_ENV=local\nAPP_URL=http://localhost:8150\nAPP_PORT=8150\nDB_PORT=5450\nREDIS_PORT=6400\n",
    );
    checkout.use_docker();
    checkout.install_wasm_target();

    let run = checkout.deploy();

    assert!(run.ok, "{}{}", run.stdout, run.stderr);
    assert!(run.stdout.contains("profile=docker"), "{}", run.stdout);
    assert_eq!(
        service_lines(&run.stdout),
        [
            "    App       http://localhost:8150",
            "    Postgres  127.0.0.1:5450 · db=turlink · user=turlink · password=secret",
            "    Redis     127.0.0.1:6400",
        ],
        "{}",
        run.stdout
    );
    // It is the last thing said, after every step has run and the summary is out.
    let after = |needle: &str| {
        run.stdout
            .rfind(needle)
            .unwrap_or_else(|| panic!("no `{needle}`:\n{}", run.stdout))
    };
    assert!(
        after("supervisorctl restart server queue updates reverb") < after("Deployed"),
        "{}",
        run.stdout
    );
    assert!(after("Deployed") < after("● Services"), "{}", run.stdout);
}

#[test]
fn a_docker_deploy_without_port_settings_announces_the_default_ports() {
    if skipped_in_container("a_docker_deploy_without_port_settings_announces_the_default_ports") {
        return;
    }
    // An empty value counts as unset, as it does for Compose's `${DB_PORT:-5440}`.
    let checkout = Checkout::with_env("APP_ENV=local\nAPP_URL=http://localhost:8140\nDB_PORT=\n");
    checkout.use_docker();
    checkout.install_wasm_target();

    let run = checkout.deploy();

    assert!(run.ok, "{}{}", run.stdout, run.stderr);
    assert_eq!(
        service_lines(&run.stdout),
        [
            "    App       http://localhost:8140",
            "    Postgres  127.0.0.1:5440 · db=turlink · user=turlink · password=secret",
            "    Redis     127.0.0.1:6390",
        ],
        "{}",
        run.stdout
    );
}

/// `--plain` and a pipe are the same thing here: no escape codes, banner included.
#[test]
fn the_plain_banner_has_no_escape_codes() {
    if skipped_in_container("the_plain_banner_has_no_escape_codes") {
        return;
    }
    let checkout = Checkout::with_env(LOCAL_ENV);
    checkout.use_docker();
    checkout.install_wasm_target();

    let run = checkout.deploy();

    assert!(run.ok, "{}{}", run.stdout, run.stderr);
    assert!(run.stdout.contains("● Services"), "{}", run.stdout);
    assert!(!run.stdout.contains('\u{1b}'), "{:?}", run.stdout);
}

/// A dry run executes nothing and so announces nothing; it only says the banner would come.
#[test]
fn a_docker_dry_run_prints_no_banner_but_says_it_would() {
    if skipped_in_container("a_docker_dry_run_prints_no_banner_but_says_it_would") {
        return;
    }
    let checkout = Checkout::with_env(LOCAL_ENV);
    checkout.use_docker();

    let run = checkout.run_with(
        "bash",
        &["bin/deploy.sh", "--dry-run"],
        &[("HOME", checkout.dir.to_str().unwrap())],
    );

    assert!(run.ok, "{}{}", run.stdout, run.stderr);
    assert!(run.stdout.contains("profile=docker"), "{}", run.stdout);
    assert!(
        run.stdout.contains("[dry-run] print the services banner"),
        "{}",
        run.stdout
    );
    assert!(service_lines(&run.stdout).is_empty(), "{}", run.stdout);
    assert!(!run.stdout.contains("● Services"), "{}", run.stdout);
}

/// Production never announces its database, in a dry run or otherwise: nothing about Postgres or Redis,
/// no banner, no mention of one.
#[test]
fn the_production_profile_prints_no_service_banner() {
    if skipped_in_container("the_production_profile_prints_no_service_banner") {
        return;
    }
    let run = Checkout::with_env(PRODUCTION_ENV).dry_run(&[], &[]);

    assert!(run.ok, "{}", run.stderr);
    assert!(run.stdout.contains("profile=host-prod"), "{}", run.stdout);
    for needle in ["Postgres", "Redis", "password", "Services", "banner"] {
        assert!(!run.stdout.contains(needle), "`{needle}` in:\n{}", run.stdout);
    }
}

/// A checkout that builds in place (no Docker, no restart) is not the laptop's Docker copy either.
#[test]
fn a_local_deploy_without_docker_prints_no_service_banner() {
    if skipped_in_container("a_local_deploy_without_docker_prints_no_service_banner") {
        return;
    }
    let checkout = Checkout::with_env(LOCAL_ENV);
    checkout.install_wasm_target();

    let run = checkout.deploy();

    let output = format!("{}{}", run.stdout, run.stderr);
    assert!(output.contains("profile=host-local"), "{output}");
    assert!(
        !output.contains("Postgres") && !output.contains("● Services"),
        "{output}"
    );
}

/// `make up` and `make deploy` print the addresses from one function; this pins that they say the same
/// thing for the same `.env`, so a change to one cannot leave the other behind.
#[test]
fn make_up_and_make_deploy_announce_the_same_addresses() {
    if skipped_in_container("make_up_and_make_deploy_announce_the_same_addresses") {
        return;
    }
    for env in [
        LOCAL_ENV,
        "APP_ENV=local\nAPP_URL=http://localhost:9000\nAPP_PORT=9000\nDB_PORT=5999\nREDIS_PORT=6999\n",
    ] {
        let checkout = Checkout::with_env(env);
        checkout.use_docker();
        checkout.install_wasm_target();

        let up = checkout.run("make", &["-s", "up"]);
        let deploy = checkout.deploy();

        assert!(up.ok, "{}{}", up.stdout, up.stderr);
        assert!(deploy.ok, "{}{}", deploy.stdout, deploy.stderr);
        assert_eq!(service_lines(&up.stdout).len(), 3, "{}", up.stdout);
        assert_eq!(service_lines(&up.stdout), service_lines(&deploy.stdout));
        assert!(up.stdout.contains("● Services"), "{}", up.stdout);
    }
}

#[test]
fn production_mode_on_another_host_is_refused() {
    if skipped_in_container("production_mode_on_another_host_is_refused") {
        return;
    }

    let run = Checkout::with_env("APP_ENV=production\nAPP_URL=https://staging.example\n").dry_run(&[], &[]);

    assert!(!run.ok);
    assert!(run.stderr.contains("refusing"), "{}", run.stderr);
}

#[test]
fn force_lets_production_mode_on_another_host_continue_but_never_as_production() {
    if skipped_in_container("force_lets_production_mode_on_another_host_continue_but_never_as_production") {
        return;
    }

    let run = Checkout::with_env("APP_ENV=production\nAPP_URL=https://staging.example\n").dry_run(&["--force"], &[]);

    assert!(run.ok, "{}", run.stderr);
    assert!(run.stdout.contains("profile=host-local"), "{}", run.stdout);
}

#[test]
fn the_production_host_without_production_mode_is_refused_even_with_force() {
    if skipped_in_container("the_production_host_without_production_mode_is_refused_even_with_force") {
        return;
    }

    let run = Checkout::with_env("APP_ENV=local\nAPP_URL=https://turlink.no\n").dry_run(&["--force"], &[]);

    assert!(!run.ok);
    assert!(run.stderr.contains("refusing"), "{}", run.stderr);
}

#[test]
fn the_callers_environment_cannot_steer_the_profile() {
    if skipped_in_container("the_callers_environment_cannot_steer_the_profile") {
        return;
    }

    let run =
        Checkout::with_env(LOCAL_ENV).dry_run(&[], &[("APP_ENV", "production"), ("APP_URL", "https://turlink.no")]);

    assert!(run.stdout.contains("profile=host-local"), "{}", run.stdout);
}

#[test]
fn the_first_assignment_in_env_wins_as_it_does_in_the_app() {
    if skipped_in_container("the_first_assignment_in_env_wins_as_it_does_in_the_app") {
        return;
    }

    let run = Checkout::with_env(&format!("{PRODUCTION_ENV}APP_ENV=local\n")).dry_run(&[], &[]);

    assert!(run.stdout.contains("profile=host-prod"), "{}", run.stdout);
}

#[test]
fn inside_a_container_the_container_profile_wins() {
    if !in_container() {
        return;
    }

    // Even a production .env: the container never deploys production.
    let run = Checkout::with_env(PRODUCTION_ENV).dry_run(&[], &[]);

    assert!(run.ok, "{}", run.stderr);
    assert!(run.stdout.contains("profile=container"), "{}", run.stdout);
    assert!(run.stdout.contains("supervisorctl restart server queue updates reverb"));
    assert!(!run.stdout.contains("sudo"));
    assert!(!run.stdout.contains("git pull --ff-only"));
}

#[test]
fn a_checkout_without_env_is_refused() {
    let run = Checkout::without_env().dry_run(&[], &[]);

    assert!(!run.ok);
    assert!(run.stderr.contains("no .env"), "{}", run.stderr);
}

#[test]
fn production_shortcuts_refuse_a_second_checkout_on_the_server() {
    let live = Checkout::with_env(PRODUCTION_ENV);
    live.supervise(&live.dir);
    assert!(live.run("make", &["native-only"]).ok);
    for contents in [LOCAL_ENV, PRODUCTION_ENV] {
        let dev = Checkout::with_env(contents);
        dev.supervise(&live.dir);
        let docker = dev.run("make", &["docker-only", "NATIVE="]);
        assert!(!docker.ok && docker.stderr.contains("refusing"), "{}", docker.stderr);
        let result = dev.run("make", &["prod-restart"]);
        assert!(!result.ok, "a second checkout could restart production");
        assert!(result.stderr.contains("refusing"), "{}", result.stderr);
        assert!(!result.stdout.contains("TOOL"));
        let release = dev.run("bash", &["bin/release.sh"]);
        assert!(!release.ok && release.stderr.contains("refusing"), "{}", release.stderr);
        if !in_container() {
            let deploy = dev.run("bash", &["bin/deploy.sh", "--force", "--no-pull"]);
            assert!(!deploy.ok && deploy.stderr.contains("refusing"), "{}", deploy.stderr);
            assert!(!deploy.stdout.contains("TOOL"));
        }
    }
}

/// The first assignment, without quotes, spaces and a comment after it, as the application reads the file.
#[test]
fn a_setting_is_read_from_its_first_assignment_alone() {
    let checkout = Checkout::without_env();
    for (contents, value) in [
        ("APP_ENV=local\nAPP_ENV=production\n", "local\n"),
        (
            "# APP_ENV=production\n APP_ENV=production\nMY_APP_ENV=production\nAPP_ENV=local",
            "local\n",
        ),
        ("APP_ENV=\"local\" # not production\r\n", "local\n"),
        ("APP_ENV='a=b#c'\t# d\n", "a=b#c\n"),
        ("APP_ENV=$(touch ran)`touch ran`\n", "$(touchran)`touchran`\n"),
        ("APP_ENV=\nAPP_ENV=production\n", "\n"),
        ("APP_ENVIRONMENT=production\n", ""),
    ] {
        fs::write(checkout.dir.join(".env"), contents).unwrap();
        let run = checkout.run("bash", &["-euc", ". bin/lib/workspace.sh; read_env APP_ENV"]);
        assert!(run.ok, "{}", run.stderr);
        assert_eq!(run.stdout, value, "{contents:?}");
        assert!(!checkout.dir.join("ran").exists());
    }
    fs::remove_file(checkout.dir.join(".env")).unwrap();
    let run = checkout.run("bash", &["-euc", ". bin/lib/workspace.sh; read_env APP_ENV"]);
    assert!(run.ok && run.stdout.is_empty() && run.stderr.is_empty());
}

#[test]
fn a_missing_supervisor_directory_blocks_both_development_and_production() {
    let checkout = Checkout::with_env(LOCAL_ENV);
    checkout.supervise(&checkout.dir.join("missing"));
    let info = checkout.run("make", &["context"]);
    assert!(info.ok && info.stdout.contains("BLOCKED"));
    for target in ["verify", "prod-assets"] {
        let run = checkout.run("make", &[target]);
        assert!(!run.ok && run.stderr.contains("refusing"), "{}", run.stderr);
        assert!(!run.stdout.contains("TOOL"));
    }
}

#[test]
fn verify_requires_database_checks_and_its_own_browser_server_before_building() {
    let dev = Checkout::with_env(LOCAL_ENV);
    for contents in ["", "DATABASE_URL=\n"] {
        fs::write(dev.dir.join(".env.testing"), contents).unwrap();
        let run = dev.run("make", &["-s", "verify"]);
        assert!(!run.ok && run.stderr.contains(".env.testing"), "{}", run.stderr);
        assert!(!run.stdout.contains("TOOL"));
    }

    dev.install_postgres_clients();
    fs::write(
        dev.dir.join(".env.testing"),
        "DATABASE_URL=postgres://tests@localhost/scratch\n",
    )
    .unwrap();
    for (name, value) in [
        ("TURLINK_URL", "http://localhost:8140"),
        ("TURLINK_URL", ""),
        ("DATABASE_URL", ""),
    ] {
        let run = dev.run_with("make", &["-s", "verify"], &[(name, value)]);
        assert!(
            !run.ok && run.stderr.contains(&format!("unset {name}")),
            "{name}: {}",
            run.stderr
        );
        assert!(!run.stdout.contains("TOOL"));
    }
}

#[test]
fn verify_finds_the_worktree_database_tools_or_reports_what_is_missing() {
    use std::os::unix::fs::symlink;
    let dev = Checkout::with_env(LOCAL_ENV);
    let bins = dev.dir.join("bin");
    // Keep the host's PostgreSQL installation out of the fixture.
    for tool in ["bash", "grep", "head", "cut", "tr", "dirname"] {
        let path = ["/bin", "/usr/bin"]
            .map(|dir| Path::new(dir).join(tool))
            .into_iter()
            .find(|file| file.exists())
            .unwrap();
        symlink(path, bins.join(tool)).unwrap();
    }
    let clients = dev.dir.join("clients");
    fs::create_dir(&clients).unwrap();
    let verify = || {
        dev.run_with(
            "make",
            &["-s", "verify"],
            &[
                ("DATABASE_URL", "postgres://tests@localhost/scratch"),
                ("TURLINK_PSQL_DIRS", clients.to_str().unwrap()),
                ("PATH", bins.to_str().unwrap()),
            ],
        )
    };
    symlink("/usr/bin/make", bins.join("make")).unwrap();
    for tool in ["psql", "pg_dump"] {
        let missing = verify();
        assert!(!missing.ok && missing.stderr.contains(tool), "{}", missing.stderr);
        assert!(!missing.stdout.contains("TOOL"));
        symlink("/usr/bin/false", clients.join(tool)).unwrap();
    }
    let run = verify();
    assert!(run.ok, "{}", run.stderr);
    assert!(run.stdout.contains("TOOL npm run test:browser"));
}

#[test]
fn verify_runs_the_entire_suite_in_a_local_checkout() {
    let dev = Checkout::with_env(LOCAL_ENV);
    dev.install_postgres_clients();
    fs::write(
        dev.dir.join(".env.testing"),
        "DATABASE_URL=postgres://tests@localhost/scratch\n",
    )
    .unwrap();
    assert!(dev.run("make", &["docker-only"]).ok);
    let run = dev.run("make", &["-s", "verify"]);
    assert!(run.ok, "{}", run.stderr);
    let calls: Vec<_> = run.stdout.lines().filter(|s| s.starts_with("TOOL ")).collect();
    assert_eq!(
        calls,
        [
            "TOOL npm run test:guide",
            "TOOL cargo fmt --all --check",
            "TOOL cargo clippy --workspace --all-targets -- -D warnings",
            "TOOL cargo doc --workspace --no-deps --locked",
            // bin/rust-tests.sh, where nextest is installed.
            "TOOL cargo nextest run --workspace",
            "TOOL cargo test --workspace --doc",
            "TOOL npm run build:wasm",
            "TOOL npm run types:check",
            "TOOL npm run check",
            "TOOL npm test",
            "TOOL npm run test:components",
            "TOOL npm run build",
            "TOOL npm run test:bundle",
            "TOOL cargo build --release --locked",
            "TOOL npm run test:browser",
        ]
    );
}

/// `bin/rust-tests.sh` with a `cargo` that has nextest or not, and whose tests pass or fail.
fn rust_tests(has_nextest: bool, status: i32, args: &[&str], vars: &[(&str, &str)]) -> Run {
    use std::os::unix::fs::PermissionsExt;
    let checkout = Checkout::without_env();
    let tools = checkout.dir.join("tools");
    fs::create_dir(&tools).unwrap();
    let version = if has_nextest { 0 } else { 101 };
    let cargo = format!(
        "#!/bin/sh
[ \"$*\" = 'nextest --version' ] && exit {version}
echo \"TOOL cargo $* (${{NEXTEST_TEST_THREADS:-all}})\"
case \"$*\" in *--doc) exit 0 ;; *) exit {status} ;; esac
"
    );
    fs::write(tools.join("cargo"), cargo).unwrap();
    fs::set_permissions(tools.join("cargo"), fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!("{}:/usr/bin:/bin", tools.display());

    checkout.run_with(
        "bash",
        &[&["bin/rust-tests.sh"][..], args].concat(),
        &[&[("PATH", path.as_str())], vars].concat(),
    )
}

#[test]
fn the_rust_tests_run_with_nextest_and_without_it() {
    let args = &["--no-fail-fast"];
    let with = "TOOL cargo nextest run --workspace --no-fail-fast (all)\nTOOL cargo test --workspace --doc (all)\n";
    let run = rust_tests(true, 0, args, &[]);
    assert!(run.ok, "{}", run.stderr);
    assert_eq!(run.stdout, with);
    // A failure is the answer, and the documentation's examples are tried all the same.
    let run = rust_tests(true, 100, args, &[]);
    assert!(!run.ok);
    assert_eq!(run.stdout, with);
    let run = rust_tests(true, 0, args, &[("RUST_TEST_THREADS", "4")]);
    assert_eq!(run.stdout, with.replace("all", "4"));

    let run = rust_tests(false, 0, args, &[]);
    assert!(run.ok && run.stderr.contains("cargo install cargo-nextest --locked"));
    assert_eq!(run.stdout, "TOOL cargo test --workspace --no-fail-fast (all)\n");
    assert!(!rust_tests(false, 101, args, &[]).ok);
}

#[test]
fn focused_rust_tests_do_not_expand_to_other_packages_or_all_doctests() {
    let agent = &[("CODEX_THREAD_ID", "test")];
    for (nextest, runner) in [(true, "nextest run"), (false, "test")] {
        for args in [
            &["-p", "turlink-core"][..],
            &["--package", "turlink-core"],
            &["--package=turlink-core"],
            &["-p=turlink-core"],
            &["-p", "turlink-c*"],
        ] {
            let run = rust_tests(nextest, 0, args, agent);
            assert!(run.ok, "{}", run.stderr);
            assert_eq!(run.stdout, format!("TOOL cargo {runner} {} (all)\n", args.join(" ")));
        }
        let run = rust_tests(nextest, 0, &["--test", "api_trips"], agent);
        assert!(run.ok, "{}", run.stderr);
        assert_eq!(
            run.stdout,
            format!("TOOL cargo {runner} --workspace --test api_trips (all)\n")
        );

        let run = rust_tests(nextest, 0, &["-p", "turlink-web", "--test", "api_trips"], agent);
        assert!(run.ok, "{}", run.stderr);
        assert_eq!(
            run.stdout,
            format!("TOOL cargo {runner} -p turlink-web --test api_trips (all)\n")
        );

        // The website's own package holds every test of `tests/`.
        for args in [
            &["-p", "turlink-core", "--workspace"][..],
            &["-p", "turlink-web"],
            &["-p=turlink-web"],
            &["-pturlink-web"],
            &["-p", "turlink-*"],
            &["--package=turlink-web@0.1.0"],
            &["--package", "turlink-web", "--lib"],
            &["-p", "turlink-web", "--jobs", "4"],
            &["--package=turlink-web", "--no-fail-fast"],
            &["-p", "turlink-core", "--package", "turlink-web"],
        ] {
            let run = rust_tests(nextest, 0, args, agent);
            assert!(
                !run.ok && run.stderr.contains("Stopped:") && run.stdout.is_empty(),
                "{args:?}"
            );
        }
        // A person may run it, and gets that package alone.
        let run = rust_tests(nextest, 0, &["-p", "turlink-web"], &[]);
        assert!(run.ok, "{}", run.stderr);
        assert_eq!(run.stdout, format!("TOOL cargo {runner} -p turlink-web (all)\n"));
    }
}

#[test]
fn agents_can_select_a_test_in_the_website_library() {
    for (nextest, runner) in [(true, "nextest run"), (false, "test")] {
        for args in [
            &["-p", "turlink-web", "--lib", "route_photo_image"][..],
            &["-p=turlink-web", "--lib", "route_photo_image"],
            &["--lib", "-p", "turlink-web", "route_photo_image"],
            &["--package=turlink-web", "route_photo_image"],
            &["--package", "turlink-web", "--jobs", "4", "--lib", "route_photo_image"],
        ] {
            let run = rust_tests(nextest, 0, args, &[("CODEX_THREAD_ID", "test")]);
            assert!(run.ok, "{}", run.stderr);
            assert_eq!(run.stdout, format!("TOOL cargo {runner} {} (all)\n", args.join(" ")));
        }
    }
}

#[test]
fn verify_refuses_production_even_with_a_local_env_and_blocks_unknown_checkouts() {
    for contents in [PRODUCTION_ENV, LOCAL_ENV, ""] {
        let checkout = Checkout::with_env(contents);
        checkout.supervise(&checkout.dir);
        let run = checkout.run("make", &["verify"]);
        assert!(!run.ok && run.stderr.contains("refusing"), "{}", run.stderr);
        assert!(!run.stdout.contains("TOOL"));
    }
}

#[test]
fn a_development_copy_on_the_server_requires_an_isolated_test_database_and_context_hides_credentials() {
    let live = Checkout::with_env(PRODUCTION_ENV);
    let dev = Checkout::with_env(LOCAL_ENV);
    dev.supervise(&live.dir);
    dev.install_postgres_clients();
    let file = dev.dir.join(".env.testing");
    for url in ["", "postgres://site_owner@127.0.0.1/turlink"] {
        fs::write(&file, format!("DATABASE_URL={url}\n")).unwrap();
        let run = dev.run("make", &["verify"]);
        assert!(!run.ok && !run.stdout.contains("TOOL"));
    }
    fs::write(
        file,
        "DATABASE_URL=postgres://turlink_test:no-print-this-pass@127.0.0.1:5432/turlink_test\n",
    )
    .unwrap();
    let info = dev.run("make", &["context"]);
    assert!(info.ok && info.stdout.contains("SERVER-DEV"), "{}", info.stderr);
    assert!(!info.stdout.contains("no-print-this-pass") && !info.stderr.contains("no-print-this-pass"));
    let override_db = dev.run(
        "make",
        &["verify", "DATABASE_URL=postgres://site_owner@127.0.0.1/turlink"],
    );
    assert!(!override_db.ok && override_db.stderr.contains("unset DATABASE_URL"));
    assert!(!override_db.stdout.contains("TOOL"));
    let run = dev.run("make", &["verify"]);
    assert!(run.ok, "{}", run.stderr);
}

#[test]
fn unknown_flags_are_refused() {
    let run = Checkout::with_env(LOCAL_ENV).dry_run(&["--yolo"], &[]);

    assert!(!run.ok);
    assert!(run.stderr.contains("unknown flag"), "{}", run.stderr);
}

#[test]
fn the_summaries_read_the_tools_output() {
    assert_eq!(summarise("npm", "added 175 packages in 4s"), "175 packages");
    assert_eq!(
        summarise(
            "cargo",
            "   Compiling a v1\n   Compiling turlink-web v0.1.0\n    Finished `release` profile [optimized] target(s) in 3m 54s"
        ),
        "2 crates compiled in 3m 54s"
    );
    assert_eq!(
        summarise("cargo", "    Finished `release` profile [optimized] target(s) in 0.21s"),
        "up to date"
    );
    assert_eq!(summarise("migrate", "No pending migrations found."), "none pending");
    assert_eq!(summarise("migrate", "3 migrations ran."), "3 ran");
    assert_eq!(summarise("build", "✓ 42 modules transformed."), "42 modules");
    assert_eq!(
        summarise(
            "workers",
            "turlink-web: stopped\nturlink-web: started\nturlink-queue: started"
        ),
        "2 restarted"
    );
    assert_eq!(
        summarise(
            "release",
            "already the latest release\nrelease: warning: changelog was not published"
        ),
        "release recorded, retry changelog"
    );
    assert_eq!(summarise("migrate", "something new"), "done");
}

/// The deploy view is a vendored copy: a change belongs in the shared deploy-ui project, or the next
/// `deploy-ui/bin/vendor` loses it.
#[test]
fn the_vendored_deploy_view_is_untouched() {
    let script = r#"f=bin/lib/deploy-ui.sh
want=$(sed -n 's/^# deploy-ui-sha256: //p' "$f")
got=$(awk 'f{print} /^# ---$/ && !f{f=1}' "$f" | (sha256sum 2>/dev/null || shasum -a 256) | cut -d' ' -f1)
[ -n "$want" ] && [ "$want" = "$got" ]"#;
    let status = Command::new("sh")
        .args(["-c", script])
        .current_dir(repo())
        .status()
        .expect("sh runs");
    assert!(
        status.success(),
        "bin/lib/deploy-ui.sh was edited by hand: change the shared deploy-ui project and re-vendor"
    );
}

/// A build takes ~10 GB of scratch space and every core: never on the host that serves the site.
/// The check is the one `require_docker_host` makes, whichever checkout the script is run from.
#[test]
fn the_tile_build_refuses_on_the_production_host() {
    for env in [LOCAL_ENV, PRODUCTION_ENV, ""] {
        let checkout = Checkout::with_env(env);
        let anywhere = checkout.dir.join("elsewhere");
        checkout.supervise(&anywhere);

        let run = checkout.script("bin/build-tiles.sh", &["--dry-run"], &[]);

        assert!(!run.ok, "{env:?}: {}{}", run.stdout, run.stderr);
        assert!(
            run.stderr.contains("this host runs TurLink in production")
                && run.stderr.contains("build on a development machine"),
            "{env:?}: {}",
            run.stderr
        );
        assert!(!run.stdout.contains("==>"), "{env:?}: it refused only after starting");
    }
}

#[test]
fn the_tile_build_runs_where_turlink_is_not_installed() {
    let checkout = Checkout::with_env(LOCAL_ENV);

    let run = checkout.script(
        "bin/build-tiles.sh",
        &["--dry-run", "--version", "2031-07", "tools"],
        &[],
    );

    assert!(run.ok, "{}{}", run.stdout, run.stderr);
    assert!(run.stdout.contains("==> dry run: nothing is downloaded or written"));
}

#[test]
fn the_scripts_parse() {
    for script in [
        "bin/build-tiles.sh",
        "bin/build-wasm.sh",
        "bin/deploy.sh",
        "bin/keep-assets.sh",
        "bin/lib/account-copy.sh",
        "bin/lib/deploy-ui.sh",
        "bin/lib/deploy-ui.project.sh",
        "bin/lib/services-banner.sh",
        "bin/lib/wasm.sh",
        "bin/lib/workspace.sh",
        "bin/release.sh",
        "docker/entrypoint.sh",
    ] {
        let output = Command::new("bash")
            .arg("-n")
            .arg(repo().join(script))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{script}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

/// A named test for one line of shell.
type LineCheck = fn(&str) -> bool;

/// `make deploy` on a Mac runs `/bin/bash` 3.2. Running the scripts here (bash
/// 5) cannot catch what 3.2 lacks, so this looks for it instead. Comment lines
/// are skipped, since the library's header names what it must not use.
#[test]
fn the_deploy_scripts_use_nothing_bash_3_2_lacks() {
    let forbidden: &[(&str, LineCheck)] = &[
        ("associative array or declare -g/-n", |line| {
            ["declare -A", "declare -g", "declare -n", "local -n", "typeset -A"]
                .iter()
                .any(|needle| line.contains(needle))
        }),
        ("mapfile/readarray", |line| {
            line.contains("mapfile") || line.contains("readarray")
        }),
        ("case-changing expansion", |line| {
            [",,}", "^^}"].iter().any(|needle| line.contains(needle))
        }),
        ("&>> or |&", |line| line.contains("&>>") || line.contains("|&")),
        // 3.2 keeps the backslash of a literal `\~` replacement.
        ("escaped ~ in a ${x/pat/repl} replacement", |line| {
            line.contains("/\\~}")
        }),
        // 3.2 cannot parse `${x/#${HOME:-/...}/...}`: "bad substitution".
        ("nested ${v:-/...} in a substitution pattern", |line| {
            line.contains("/#${") && line.contains(":-/")
        }),
    ];

    let mut hits = Vec::new();
    for script in [
        "bin/build-tiles.sh",
        "bin/build-wasm.sh",
        "bin/copy-account.sh",
        "bin/copy-routes.sh",
        "bin/deploy.sh",
        "bin/keep-assets.sh",
        "bin/lib/deploy-ui.sh",
        "bin/lib/deploy-ui.project.sh",
        "bin/lib/services-banner.sh",
        "bin/lib/wasm.sh",
        "bin/lib/workspace.sh",
        "bin/release.sh",
        "bin/sync-prod.sh",
    ] {
        let source = fs::read_to_string(repo().join(script)).unwrap();
        for (number, line) in source.lines().enumerate() {
            if line.trim_start().starts_with('#') {
                continue;
            }
            for (what, matches) in forbidden {
                if matches(line) {
                    hits.push(format!("{script}:{} {what}: {}", number + 1, line.trim()));
                }
            }
        }
    }

    assert!(hits.is_empty(), "{}", hits.join("\n"));
}

/// `make deploy FORCE=0` must not force: each flag passes only for a value
/// other than 0, no, false or empty, in any letter case. `make -n` prints the
/// command without running it.
#[test]
fn make_deploy_passes_a_flag_only_for_a_true_value() {
    let command = |assignment: &str| {
        let output = Command::new("make")
            .args(["-n", "-s", "deploy", assignment])
            .current_dir(repo())
            .output()
            .expect("make runs");
        String::from_utf8_lossy(&output.stdout).into_owned()
    };

    for on in ["DRY=1", "DRY=yes", "DRY=true"] {
        assert!(command(on).contains("--dry-run"), "{on}");
    }
    for off in ["DRY=0", "DRY=no", "DRY=False", "DRY=NO", "DRY="] {
        assert!(!command(off).contains("--dry-run"), "{off}");
    }
    assert!(command("FORCE=1").contains("--force"));
    assert!(!command("FORCE=0").contains("--force"));
    assert!(command("NO_PULL=1").contains("--no-pull"));
    assert!(command("PLAIN=1").contains("--plain"));
}

/// Write an executable stub into `dir` for release-note tests.
fn write_stub(dir: &Path, name: &str, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(name);
    fs::write(&path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

/// Runs `bin/release.sh` in `checkout` with `tools_dir` first on PATH (and `/usr/bin:/bin` after),
/// so `nginx` / `apache2` / `gh` / `git` are fully controlled without touching the host's tools.
fn run_release(checkout: &Checkout, tools_dir: &Path, args: &[&str]) -> Run {
    write_stub(tools_dir, "node", "#!/bin/sh\necho \"TOOL node $*\"\n");
    let path = format!("{}:/usr/bin:/bin", tools_dir.display());
    Command::new("bash")
        .current_dir(&checkout.dir)
        .arg("bin/release.sh")
        .args(args)
        .env_clear()
        .env("PATH", path)
        .env("HOME", &checkout.dir)
        .output()
        .unwrap()
        .into()
}

#[test]
fn a_release_records_only_the_tag_and_date_without_probing_web_servers() {
    let checkout = Checkout::with_env(PRODUCTION_ENV);
    checkout.supervise(&checkout.dir);
    let tools = checkout.dir.join("tools");
    fs::create_dir_all(&tools).unwrap();

    write_stub(&tools, "git", "#!/bin/sh\necho abcdef1234567890\n");
    write_stub(
        &tools,
        "gh",
        "#!/bin/sh\ncase \"$1 $2\" in\n  'api '*) echo 0000000000000000 ;;\n  'release view') exit 1 ;;\n  'release create') echo \"TOOL gh $*\" ;;\n  *) exit 1 ;;\nesac\n",
    );
    for command in ["nginx", "apache2"] {
        write_stub(&tools, command, "#!/bin/sh\ntouch probed\n");
    }

    let run = run_release(&checkout, &tools, &[]);
    assert!(run.ok, "{}{}", run.stdout, run.stderr);
    assert!(run.stdout.contains("TOOL gh release create v"), "{}", run.stdout);

    let deployed_path = checkout.dir.join("storage/app/deployed.json");
    let deployed = app::support::tech_stack::deployed_info_from(&deployed_path)
        .expect("storage/app/deployed.json parses as Deployed");
    let (tag, date) = deployed.release().expect("tag and date present");
    assert!(tag.starts_with('v'), "{tag}");
    assert!(
        run.stdout
            .contains(&format!("TOOL node bin/publish-changelog.mjs {tag}"))
    );
    assert_eq!(date.len(), 10, "{date}");
    assert!(!checkout.dir.join("probed").exists());
    let json: serde_json::Value = serde_json::from_slice(&fs::read(&deployed_path).unwrap()).unwrap();
    assert_eq!(json, serde_json::json!({"tag": tag, "date": date}));

    // Atomic write leaves no temporary file behind.
    let leftovers: Vec<_> = fs::read_dir(checkout.dir.join("storage/app"))
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| name != "deployed.json")
        .collect();
    assert!(leftovers.is_empty(), "leftover files: {leftovers:?}");
}

#[test]
fn a_repeated_release_refreshes_deployed_json_with_the_existing_tag() {
    let checkout = Checkout::with_env(PRODUCTION_ENV);
    checkout.supervise(&checkout.dir);
    let tools = checkout.dir.join("tools");
    fs::create_dir_all(&tools).unwrap();

    write_stub(&tools, "git", "#!/bin/sh\necho abcdef1234567890\n");
    write_stub(
        &tools,
        "gh",
        "#!/bin/sh\ncase \"$*\" in\n  *'.target_commitish'*) echo abcdef1234567890 ;;\n  *'.tag_name'*) echo v2026.11.05.3 ;;\n  'release create'*) echo 'UNEXPECTED create' >&2; exit 1 ;;\n  *) exit 1 ;;\nesac\n",
    );
    let run = run_release(&checkout, &tools, &[]);
    assert!(run.ok, "{}{}", run.stdout, run.stderr);
    assert!(run.stdout.contains("already the latest release"), "{}", run.stdout);

    let deployed = app::support::tech_stack::deployed_info_from(&checkout.dir.join("storage/app/deployed.json"))
        .expect("storage/app/deployed.json written on repeated release");
    assert!(run.stdout.contains("TOOL node bin/publish-changelog.mjs v2026.11.05.3"));
    assert_eq!(deployed.tag.as_deref(), Some("v2026.11.05.3"));
    assert_eq!(deployed.date.as_deref(), Some("2026-11-05"));
}

#[test]
fn a_failed_release_writes_nothing_and_deploy_removes_any_stale_deployed_json() {
    // 1. `bin/release.sh` does not write `deployed.json` when `gh release create` fails.
    let release_checkout = Checkout::with_env(PRODUCTION_ENV);
    release_checkout.supervise(&release_checkout.dir);
    let tools = release_checkout.dir.join("tools");
    fs::create_dir_all(&tools).unwrap();

    write_stub(&tools, "git", "#!/bin/sh\necho abcdef1234567890\n");
    write_stub(
        &tools,
        "gh",
        "#!/bin/sh\ncase \"$1 $2\" in\n  'api '*) echo 0000000000000000 ;;\n  'release view') exit 1 ;;\n  'release create') echo 'API error' >&2; exit 1 ;;\n  *) exit 1 ;;\nesac\n",
    );

    let failed = run_release(&release_checkout, &tools, &[]);
    assert!(!failed.ok);
    assert!(!failed.stdout.contains("publish-changelog"));
    assert!(!release_checkout.dir.join("storage/app/deployed.json").exists());

    // 2. `bin/deploy.sh` removes any stale `deployed.json` before restarting.
    if !skipped_in_container("a_failed_release_writes_nothing_and_deploy_removes_any_stale_deployed_json") {
        let deploy_checkout = Checkout::with_env(LOCAL_ENV);
        deploy_checkout.use_docker();
        deploy_checkout.install_wasm_target();
        let stale = deploy_checkout.dir.join("storage/app/deployed.json");
        fs::create_dir_all(stale.parent().unwrap()).unwrap();
        fs::write(&stale, r#"{"tag":"v2025.01.01","date":"2025-01-01"}"#).unwrap();

        let run = deploy_checkout.deploy();
        assert!(run.ok, "{}{}", run.stdout, run.stderr);
        assert!(!stale.exists(), "stale deployed.json must be removed before restart");
    }
}

#[test]
fn dry_run_neither_writes_nor_removes_deployed_json() {
    let checkout = Checkout::with_env(PRODUCTION_ENV);
    checkout.supervise(&checkout.dir);
    let tools = checkout.dir.join("tools");
    fs::create_dir_all(&tools).unwrap();

    write_stub(&tools, "git", "#!/bin/sh\necho abcdef1234567890\n");
    write_stub(
        &tools,
        "gh",
        "#!/bin/sh\ncase \"$1 $2\" in\n  'api '*) echo 0000000000000000 ;;\n  'release view') exit 1 ;;\n  *) exit 1 ;;\nesac\n",
    );

    let run = run_release(&checkout, &tools, &["--dry-run"]);
    assert!(run.ok, "{}{}", run.stdout, run.stderr);
    assert!(
        run.stdout.contains("[dry-run] write storage/app/deployed.json"),
        "{}",
        run.stdout
    );
    assert!(!run.stdout.contains("publish-changelog"));
    assert!(!checkout.dir.join("storage/app/deployed.json").exists());

    // `bin/deploy.sh --dry-run` leaves an existing `deployed.json` untouched.
    if !skipped_in_container("dry_run_neither_writes_nor_removes_deployed_json") {
        let stale = checkout.dir.join("storage/app/deployed.json");
        fs::create_dir_all(stale.parent().unwrap()).unwrap();
        fs::write(&stale, r#"{"tag":"v2025.01.01","date":"2025-01-01"}"#).unwrap();

        let deploy = checkout.dry_run(&[], &[]);
        assert!(deploy.ok, "{}", deploy.stderr);
        assert!(stale.exists(), "--dry-run must not remove deployed.json");
    }
}

#[test]
fn an_unwritable_storage_path_does_not_fail_a_release() {
    let checkout = Checkout::with_env(PRODUCTION_ENV);
    checkout.supervise(&checkout.dir);
    let tools = checkout.dir.join("tools");
    fs::create_dir_all(&tools).unwrap();

    // Block `mkdir -p storage/app` by placing a regular file at `storage/app`.
    fs::create_dir_all(checkout.dir.join("storage")).unwrap();
    fs::write(checkout.dir.join("storage/app"), "not a directory").unwrap();

    write_stub(&tools, "git", "#!/bin/sh\necho abcdef1234567890\n");
    write_stub(
        &tools,
        "gh",
        "#!/bin/sh\ncase \"$1 $2\" in\n  'api '*) echo 0000000000000000 ;;\n  'release view') exit 1 ;;\n  'release create') exit 0 ;;\n  *) exit 1 ;;\nesac\n",
    );

    let run = run_release(&checkout, &tools, &[]);
    assert!(
        run.ok,
        "writing deployed.json must never fail a release: {}",
        run.stderr
    );
    assert!(
        run.stderr.contains("could not write storage/app/deployed.json"),
        "{}",
        run.stderr
    );
}
