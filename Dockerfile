# The turlink app container: Debian 13 (trixie) with Rust and Node, running the
# release binary under supervisor. Multi-arch: builds natively on arm64 (Apple
# Silicon) and amd64, no `platform:` pinning anywhere.

# The Playwright version the lockfile pins, as a file. @playwright/test is the direct dependency
# and is always at the top level of node_modules, unlike its nested playwright-core.
FROM node:22-trixie-slim AS playwright-version
COPY package-lock.json /package-lock.json
RUN node -e "const p = require('/package-lock.json').packages['node_modules/@playwright/test']; \
	if (!p?.version) { console.error('Dockerfile: no @playwright/test version in package-lock.json'); process.exit(1); } \
	process.stdout.write(p.version)" > /playwright-version

FROM rust:1-trixie

ARG UID=1000
ARG GID=1000

COPY --from=node:22-trixie-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-trixie-slim /usr/local/lib/node_modules /usr/local/lib/node_modules

# Besides rustfmt and clippy the image has the Rust target the GPX page's WebAssembly core is built
# for (`npm run build:wasm`, run by `npm run build` and `make verify`); that target is all the module
# needs.
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
	&& ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
	&& apt-get update \
	&& apt-get install -y --no-install-recommends supervisor curl jq postgresql-client mold \
	&& rm -rf /var/lib/apt/lists/* \
	&& rustup component add rustfmt clippy \
	&& rustup target add wasm32-unknown-unknown

# Runs the Rust tests of all the test programs beside each other (bin/rust-tests.sh). CI has the same version
# (.github/workflows/ci.yml). Update both archive digests from the nextest-rs/nextest release with the version.
ARG NEXTEST=0.9.154
RUN case "$(dpkg --print-architecture)" in \
		arm64) build=linux-arm; sha256=991bd6d0abb41769429936b95e3ae3f925e61a6098cc205d73aca3b1bffabe80 ;; \
		amd64) build=linux; sha256=4168dffaa1d41dd9490c7027e4f59fe654d0a139cebcc96bf418d42c7c4b0e31 ;; \
		*) exit 1 ;; \
	esac \
	&& curl -fsSL "https://get.nexte.st/$NEXTEST/$build" -o /tmp/nextest.tar.gz \
	&& printf '%s  %s\n' "$sha256" /tmp/nextest.tar.gz | sha256sum --check - \
	&& tar -xzf /tmp/nextest.tar.gz -C /usr/local/cargo/bin \
	&& rm /tmp/nextest.tar.gz

# The headless Chromium (and its system libraries) for the browser tests, `npm run
# test:browser`. node_modules is a volume, so the image cannot use the project's own
# Playwright; it takes the version from the lockfile instead, so the browser matches what
# `npm ci` installs. Kept outside the user's home so every user finds it. If the lockfile moves
# to a newer Playwright before the image is rebuilt, the tests print the commands that fetch the
# matching browser.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
# Only a one-line version file crosses from the stage above, and Docker reuses the browser layer
# while that file's content is unchanged, so other lockfile changes do not download Chromium again.
COPY --from=playwright-version /playwright-version /tmp/playwright-version
RUN npx --yes playwright-core@"$(cat /tmp/playwright-version)" install --with-deps --only-shell chromium \
	&& rm -rf /var/lib/apt/lists/* /root/.npm /tmp/playwright-version

# A user with the host user's uid, so files written into the bind mount
# (public/build, storage/) belong to whoever owns the checkout. The volume
# mount points exist in the image with that owner, so Docker initialises the
# named volumes with it too.
RUN groupadd -o -g "$GID" turlink \
	&& useradd -o -m -u "$UID" -g "$GID" -s /bin/bash turlink \
	&& mkdir -p /app/target /app/node_modules /usr/local/cargo/registry /usr/local/cargo/git \
	&& chown -R turlink:turlink /app /opt/ms-playwright /usr/local/cargo/registry /usr/local/cargo/git

COPY docker/supervisor/supervisord.conf /etc/supervisor/supervisord.conf
COPY docker/entrypoint.sh /usr/local/bin/turlink-entrypoint

# The sync tests back up a throwaway database from the app container. Debian's pg_dump 17
# refuses the PostgreSQL 19 server, so use the same binary as docker/postgres/Dockerfile.
COPY --from=postgres:19-trixie /usr/lib/postgresql/19/bin/pg_dump /usr/local/bin/pg_dump
RUN pg_dump --version | grep -F 'pg_dump (PostgreSQL) 19.'

USER turlink
WORKDIR /app

# A checkout's own .cargo/config.local.toml (git-ignored) can put cargo's build dir elsewhere;
# keep it inside the target volume, next to the binaries.
ENV CARGO_BUILD_BUILD_DIR=/app/target/build

# On arm64 (Apple Silicon) rustc links with GNU ld, and `cargo test` links
# several test binaries at once at over 1 GB each: in a 7.7 GiB Docker VM that
# was killed by the OOM killer. mold needs about half the memory and is
# faster. amd64 keeps rustc's default (rust-lld).
ENV CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUSTFLAGS="-Clink-arg=-fuse-ld=mold"

EXPOSE 8140
ENTRYPOINT ["turlink-entrypoint"]
