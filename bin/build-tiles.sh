#!/usr/bin/env bash
#
# Builds TurLink's own map data, so no page ever asks another host for a tile:
#
#   basemap-<version>.pmtiles  vector tiles (OpenStreetMap, OpenMapTiles schema): the whole world
#                              at low zoom (z0-6) and Norway in full detail (z7-14)
#   terrain-<version>.pmtiles  elevation tiles (Mapterhorn, Terrarium-encoded WebP): the whole world
#                              at low zoom (z0-6) and Norway in full detail (z7-12)
#
# Usage: bin/build-tiles.sh [options] [step...]
#
# Steps, in the order they run (default: tools world region basemap terrain):
#   tools     download the pinned planetiler and pmtiles, checked against their SHA-256
#   world     planetiler: z0-6 for the whole world (Natural Earth, OSM water polygons, the area's OSM)
#   region    planetiler: z7-14 for the area
#   basemap   merge world + region into basemap-<version>.pmtiles
#   terrain   pmtiles extract from Mapterhorn's planet archive: z0-6 for the world and z7-12 clipped
#             to the area's outline, merged like the basemap
#   fixtures  cut the small committed test set (tests/fixtures/tiles) from the files above; not in
#             the default run, because it rewrites tracked files
#   glyphs    fetch the label font's PBFs into public/map/glyphs; not in the default run, because
#             the result is committed
#
# Everything lands in the tiles directory (TILES_PATH from the environment or .env, default
# storage/tiles, git-ignored); downloads and scratch files go in its .cache subdirectory. The
# directory is the one the app serves at /tiles (src/http/handlers/tiles.rs). The version is in the
# file names, so a browser may keep a tile file forever and a new build never reuses an old name.
#
# Needs Java 21+ and curl; the rest is downloaded. Refuses to run on the production host (a build
# takes ~10 GB of scratch space and every core): build on a development machine and copy the two
# .pmtiles files over (docs/map-tiles.md).
#
# A basemap or terrain file is never overwritten: once a version is published, browsers keep its
# name for a year. The build refuses before it starts if the file exists; --replace overwrites one
# that was never published, and a published one needs a new --version instead.
#
# The sources are not versioned (Geofabrik's latest extract and Mapterhorn's current planet
# archive, Natural Earth and the OSM water polygons as planetiler fetches them), so what a build
# used is recorded in build-<version>.log next to the files: the date, planetiler's OSM replication
# sequence in the archive's metadata, and Mapterhorn's dataset version.

set -euo pipefail

cd "$(cd "$(dirname "$0")" && pwd)/.."

# Pinned tools. A new version is a deliberate edit here, with the new checksum.
PLANETILER_VERSION=0.11.2
PLANETILER_SHA256=ef972d7ce4688c182fe05399dbebc877cb23ea38467f91454f61c9d95fb32248
PMTILES_VERSION=1.31.2
# Mapterhorn publishes one planet archive (z0-12) and many z13+ archives; only the first is used.
TERRAIN_SOURCE=https://download.mapterhorn.com/planet.pmtiles
TERRAIN_VERSION_URL=https://download.mapterhorn.com/download_urls.json
# The label font: OpenMapTiles' Noto Sans PBFs (SIL OFL 1.1), release v2.0.
GLYPHS_URL=https://github.com/openmaptiles/fonts/releases/download/v2.0/noto-sans.zip
GLYPHS_SHA256=d117316544b43a5dde7ee761b36e17701e9f85574e181d76a74814240fdbaf34
GLYPH_FONTS=('Noto Sans Regular' 'Noto Sans Bold' 'Noto Sans Italic')
# The ranges (of 256 code points) the names need: Basic Latin and Latin-1 (0-255), Latin Extended-A
# and B (256-511, 512-767: ŋ, č, š and the Sami ǧ and ǥ, which are in 256-511), Cyrillic (1024-1279:
# Barentsburg and other Russian names on Svalbard) and the general punctuation block (8192-8447:
# dashes and quotes). MapLibre asks for a range only when a label holds a character in it, and
# asks each font separately; a range that is missing here is a 404 for that font (an error event
# in the page) and the label lacks those characters, since MapLibre draws characters from a local
# font only for the ideographs it is configured to (CJK by default).
GLYPH_RANGES='0-255 256-511 512-767 1024-1279 8192-8447'

usage() {
	cat <<'EOF'
Usage: bin/build-tiles.sh [options] [step...]

Steps (default: tools world region basemap terrain):
  tools world region basemap terrain   the full build (also: all)
  fixtures                             cut tests/fixtures/tiles from the built files (alone)
  glyphs                               fetch the font PBFs into public/map/glyphs

Options:
  --dir DIR             tiles directory (default: TILES_PATH from the environment or .env,
                        else storage/tiles)
  --version YYYY-MM     version in the file names (default: this month; for fixtures, the newest
                        basemap in the tiles directory)
  --area NAME           Geofabrik area for the OSM data (default: norway)
  --bbox W,S,E,N        clip the terrain to this box instead of the area's outline; needed for
                        every area but norway
  --terrain-maxzoom N   highest terrain zoom, 0-12 (default: 12; 11 is about a quarter of the size)
  --replace             overwrite a basemap or terrain file that already exists; only for a file
                        that was never published (a published one needs a new --version)
  --heap SIZE           Java heap for planetiler (default: 8g)
  --fixture-bbox BOX    the box the fixtures cover (default: 10 km around the example trip)
  --dry-run, -n         print what would run; download and write nothing
  --help, -h            show this message
EOF
}

die() {
	echo "build-tiles: $*" >&2
	exit 2
}

STEPS=()
DIR=''
VERSION=$(date +%Y-%m)
VERSION_GIVEN=0
REPLACE=0
AREA=norway
BBOX=''
TERRAIN_MAXZOOM=12
HEAP=8g
# Around the example trip (tests/fixtures/gpx/jotunheimen.gpx: 61.4975-61.5297 N, 8.6709-8.7867 E, from
# the east end of Gjende) with 1.5 km to spare: about 10 km by 10 km, so the fixtures stay a few
# megabytes. tests/tiles.test.mjs checks that every point of the trip lies inside.
FIXTURE_BBOX=8.64,61.47,8.82,61.56
DRY_RUN=0

say() {
	printf '==> %s\n' "$*"
}

# Prints the command in a dry run, runs it otherwise.
run() {
	if [ "$DRY_RUN" = 1 ]; then
		printf '    %s\n' "$*"
	else
		"$@"
	fi
}

sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d' ' -f1
	else
		shasum -a 256 "$1" | cut -d' ' -f1
	fi
}

# download URL DEST SHA256: fetch to a partial file, check the checksum, then move it into place.
download() {
	local url=$1 dest=$2 sha=$3 got
	if [ -f "$dest" ]; then
		return 0
	fi
	run mkdir -p "$(dirname "$dest")"
	run curl -fsSL --retry 3 -o "$dest.part" "$url"
	[ "$DRY_RUN" = 1 ] && return 0
	got=$(sha256_of "$dest.part")
	if [ "$got" != "$sha" ]; then
		rm -f "$dest.part"
		die "$url has SHA-256 $got, expected $sha"
	fi
	mv "$dest.part" "$dest"
}

# pmtiles for this machine: the release asset name and its SHA-256 differ per system.
pmtiles_asset() {
	case "$(uname -s)-$(uname -m)" in
	Darwin-arm64) echo "go-pmtiles-${PMTILES_VERSION}_Darwin_arm64.zip 40528f7f616fcbf91207cd48c8fc023d213f6d86c0cbf1f748732803d1880f3d" ;;
	Darwin-x86_64) echo "go-pmtiles-${PMTILES_VERSION}_Darwin_x86_64.zip 1f0dc02eee6c58312dd6c509faee1b5c32f0596568af1bf51f1b034e7a88a65b" ;;
	Linux-aarch64 | Linux-arm64) echo "go-pmtiles_${PMTILES_VERSION}_Linux_arm64.tar.gz f8bd47e7ea866863489cad588fbaf2f31f42e5821f7a03f009b3769f05801cb1" ;;
	Linux-x86_64) echo "go-pmtiles_${PMTILES_VERSION}_Linux_x86_64.tar.gz 3ed7dbf4ec2e6dfe5e25b6f70d1ffc932729f93c86db353bf514dd71010a312f" ;;
	*) die "no pinned pmtiles build for $(uname -s) $(uname -m)" ;;
	esac
}

# A Java of at least version 21 (planetiler's minimum): $JAVA, the first on PATH, or Homebrew's.
find_java() {
	local candidate major
	for candidate in "${JAVA:-}" "$(command -v java || true)" /opt/homebrew/opt/openjdk/bin/java; do
		[ -n "$candidate" ] && [ -x "$candidate" ] || continue
		major=$("$candidate" -version 2>&1 | sed -n '1s/.*version "\([0-9]*\).*/\1/p')
		if [ "${major:-0}" -ge 21 ]; then
			echo "$candidate"
			return 0
		fi
	done
	return 1
}

# Elapsed seconds since $1, for the build log.
since() {
	echo $(($(date +%s) - $1))
}

size_of() {
	du -h "$1" | cut -f1
}

# One line per finished step in the build log next to the files, so a build leaves its sizes and
# durations behind.
record() {
	[ "$DRY_RUN" = 1 ] && return 0
	printf '%s %s\n' "$(date +%Y-%m-%dT%H:%M:%S)" "$*" >>"$DIR/build-$VERSION.log"
}

finish_step() {
	local name=$1 started=$2 file=${3:-}
	if [ -n "$file" ] && [ "$DRY_RUN" != 1 ]; then
		say "$name done in $(since "$started") s: $file ($(size_of "$file"))"
		record "$name seconds=$(since "$started") file=$(basename "$file") size=$(wc -c <"$file" | tr -d ' ')"
	else
		say "$name done in $(since "$started") s"
	fi
}

step_tools() {
	local started asset name sha
	started=$(date +%s)
	say "tools: planetiler $PLANETILER_VERSION, pmtiles $PMTILES_VERSION"
	download "https://github.com/onthegomap/planetiler/releases/download/v$PLANETILER_VERSION/planetiler.jar" \
		"$PLANETILER" "$PLANETILER_SHA256"
	if [ ! -x "$PMTILES" ]; then
		asset=$(pmtiles_asset)
		name=${asset% *}
		sha=${asset#* }
		download "https://github.com/protomaps/go-pmtiles/releases/download/v$PMTILES_VERSION/$name" "$TOOLS/$name" "$sha"
		if [ "$DRY_RUN" = 1 ]; then
			printf '    unpack %s to %s\n' "$name" "$PMTILES"
		else
			rm -rf "$TOOLS/unpack"
			mkdir -p "$TOOLS/unpack"
			case "$name" in
			*.zip) unzip -q -o "$TOOLS/$name" -d "$TOOLS/unpack" ;;
			*) tar -xzf "$TOOLS/$name" -C "$TOOLS/unpack" ;;
			esac
			mv "$TOOLS/unpack/pmtiles" "$PMTILES"
			chmod +x "$PMTILES"
			rm -rf "$TOOLS/unpack"
		fi
	fi
	finish_step tools "$started"
}

# planetiler OUTPUT [options]: the OpenMapTiles profile on the area's OSM extract.
planetiler() {
	local output=$1 java
	shift
	if [ "$DRY_RUN" = 1 ]; then
		java=java
	else
		java=$(find_java) || die "needs Java 21 or newer (set JAVA=/path/to/java; Homebrew: brew install openjdk)"
	fi
	run mkdir -p "$SOURCES" "$TMP"
	# Names in the languages TurLink is written in (and the local name, always there): the default
	# of 80 languages would make every tile bigger for labels nobody asks for.
	run "$java" "-Xmx$HEAP" -jar "$PLANETILER" openmaptiles --area="$AREA" --languages=nb,nn,en,es \
		--download-dir="$SOURCES" --tmpdir="$TMP" --output="$output" --force --quiet "$@"
}

step_world() {
	local started
	started=$(date +%s)
	say "world: z0-6 for the whole world"
	# bounds=planet widens the tile set from the area to the world; the OSM data stays the area's,
	# so beyond it only Natural Earth and the OSM water polygons draw (coast, countries, big cities).
	planetiler "$WORLD" --bounds=planet --minzoom=0 --maxzoom=6
	finish_step world "$started" "$WORLD"
}

step_region() {
	local started
	started=$(date +%s)
	say "region: z7-14 for $AREA"
	# Trails are the point of an outdoor map, so paths come from z13 instead of z14.
	planetiler "$REGION" --minzoom=7 --maxzoom=14 --transportation-z13-paths
	finish_step region "$started" "$REGION"
}

step_basemap() {
	local started
	started=$(date +%s)
	say "basemap: merge world and region into $BASEMAP"
	# merge only takes archives that share no zoom level, which is why the two runs split at z7. The
	# region goes first: merge keeps the first archive's metadata, and only the region's lists every
	# layer (buildings, POIs and peaks do not exist at z0-6) and has Norway as its centre.
	# Built beside the final name and moved into place once it verifies, so a failed build leaves no
	# file that would later pass for a finished one (and that --replace would then be needed for).
	run rm -f "$BASEMAP.part"
	run "$PMTILES" merge "$REGION" "$WORLD" "$BASEMAP.part"
	run "$PMTILES" verify "$BASEMAP.part"
	run mv -f "$BASEMAP.part" "$BASEMAP"
	finish_step basemap "$started" "$BASEMAP"
}

# The GeoJSON the terrain is clipped to, on stdout: the --bbox, or Geofabrik's outline of the area
# (an osmosis .poly file, the same shape the OSM extract was cut with) converted with awk.
region_geojson() {
	if [ -n "$BBOX" ]; then
		echo "$BBOX" | awk -F, '{ printf "{\"type\":\"Polygon\",\"coordinates\":[[[%s,%s],[%s,%s],[%s,%s],[%s,%s],[%s,%s]]]}\n", $1,$2,$3,$2,$3,$4,$1,$4,$1,$2 }'
		return
	fi
	curl -fsSL --retry 3 "https://download.geofabrik.de/europe/$AREA.poly" | LC_ALL=C awk '
		# A .poly file: a name line, then rings (a name line, "x y" lines, END), then END.
		NF == 0 { next }
		/^END/ { inring = 0; next }
		NF == 2 && inring { n[ring]++; x[ring, n[ring]] = $1; y[ring, n[ring]] = $2; next }
		NF == 1 && !named { named = 1; next }
		NF == 1 { ring++; inring = 1 }
		END {
			printf "{\"type\":\"MultiPolygon\",\"coordinates\":["
			for (r = 1; r <= ring; r++) {
				printf "%s[[", (r > 1 ? "," : "")
				for (i = 1; i <= n[r]; i++) printf "%s[%.6f,%.6f]", (i > 1 ? "," : ""), x[r, i], y[r, i]
				printf "]]"
			}
			print "]}"
		}'
}

# The version of Mapterhorn's dataset, for the build log; "unknown" (with a warning) when its
# download list cannot be read, because the version is only a record and not worth a failed build.
mapterhorn_version() {
	local body version
	body=$(curl -fsSL --retry 3 "$TERRAIN_VERSION_URL" 2>/dev/null) || body=''
	version=$(printf '%s' "$body" | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' | head -n1)
	if [ -z "$version" ]; then
		echo "build-tiles: warning: could not read Mapterhorn's version from $TERRAIN_VERSION_URL; recording it as unknown" >&2
		version=unknown
	fi
	echo "$version"
}

step_terrain() {
	local started outline mapterhorn
	started=$(date +%s)
	say "terrain: Mapterhorn, the world to z0-$((TERRAIN_MAXZOOM < 6 ? TERRAIN_MAXZOOM : 6)), ${BBOX:-the outline of $AREA} to z$TERRAIN_MAXZOOM"
	outline=$CACHE/outline-$AREA.geojson
	if [ "$DRY_RUN" = 1 ]; then
		printf '    write the clip outline to %s\n' "$outline"
	else
		mkdir -p "$CACHE"
		region_geojson >"$outline" || die "could not make the outline for $AREA (download.geofabrik.de unreachable?)"
		[ -s "$outline" ] || die "could not make the outline for $AREA"
		mapterhorn=$(mapterhorn_version)
		say "Mapterhorn terrain dataset version $mapterhorn"
		record "terrain source=$TERRAIN_SOURCE mapterhorn_version=$mapterhorn"
	fi
	run rm -f "$TERRAIN_WORLD" "$TERRAIN_REGION" "$TERRAIN.part"
	if [ "$TERRAIN_MAXZOOM" -le 6 ]; then
		# Nothing finer than the world level was asked for, so there is nothing to merge.
		run "$PMTILES" extract "$TERRAIN_SOURCE" "$TERRAIN.part" --maxzoom="$TERRAIN_MAXZOOM"
	else
		# Like the basemap: the whole world at z0-6, the area from z7, merged. The region goes first so
		# that its metadata (the Mapterhorn attribution and centre) is the merged file's.
		run "$PMTILES" extract "$TERRAIN_SOURCE" "$TERRAIN_WORLD" --maxzoom=6
		run "$PMTILES" extract "$TERRAIN_SOURCE" "$TERRAIN_REGION" --region="$outline" --minzoom=7 --maxzoom="$TERRAIN_MAXZOOM"
		run "$PMTILES" merge "$TERRAIN_REGION" "$TERRAIN_WORLD" "$TERRAIN.part"
	fi
	run "$PMTILES" verify "$TERRAIN.part"
	run mv -f "$TERRAIN.part" "$TERRAIN"
	finish_step terrain "$started" "$TERRAIN"
}

step_fixtures() {
	local started terrain_source
	started=$(date +%s)
	say "fixtures: $FIXTURE_BBOX into $FIXTURES"
	if [ "$DRY_RUN" != 1 ] && [ ! -f "$BASEMAP" ]; then
		die "fixtures are cut from $BASEMAP: run the basemap step first"
	fi
	run mkdir -p "$FIXTURES"
	run rm -f "$FIXTURES"/*.pmtiles
	run "$PMTILES" extract "$BASEMAP" "$FIXTURES/basemap-$VERSION.pmtiles" --bbox="$FIXTURE_BBOX"
	# The terrain comes from the built file when there is one; the fixture is the same either way.
	terrain_source=$TERRAIN
	[ -f "$TERRAIN" ] || terrain_source=$TERRAIN_SOURCE
	# z8-12 only: a lossless 512 px WebP tile is ~100 KB, so each level more costs the budget.
	run "$PMTILES" extract "$terrain_source" "$FIXTURES/terrain-$VERSION.pmtiles" --bbox="$FIXTURE_BBOX" --minzoom=8 --maxzoom=12
	finish_step fixtures "$started"
}

step_glyphs() {
	local started zip font range
	started=$(date +%s)
	say "glyphs: ${GLYPH_FONTS[*]}, ranges $GLYPH_RANGES"
	[ -n "$GLYPHS_SHA256" ] || die "GLYPHS_SHA256 is not pinned in this script"
	zip=$CACHE/noto-sans-v2.0.zip
	download "$GLYPHS_URL" "$zip" "$GLYPHS_SHA256"
	# The licence text next to the fonts (public/map/glyphs/LICENSE.txt) is committed and stays.
	for font in "${GLYPH_FONTS[@]}"; do
		run rm -rf "${GLYPHS:?}/$font"
		run mkdir -p "$GLYPHS/$font"
		for range in $GLYPH_RANGES; do
			run unzip -q -o -j "$zip" "$font/$range.pbf" -d "$GLYPHS/$font"
		done
	done
	finish_step glyphs "$started"
}


main() {
	local step file newest
	while [ $# -gt 0 ]; do
		case "$1" in
		--dir | --version | --area | --bbox | --terrain-maxzoom | --heap | --fixture-bbox)
			[ $# -ge 2 ] || die "$1 needs a value"
			case "$1" in
			--dir) DIR=$2 ;;
			--version) VERSION=$2 VERSION_GIVEN=1 ;;
			--area) AREA=$2 ;;
			--bbox) BBOX=$2 ;;
			--terrain-maxzoom) TERRAIN_MAXZOOM=$2 ;;
			--heap) HEAP=$2 ;;
			--fixture-bbox) FIXTURE_BBOX=$2 ;;
			esac
			shift 2
			;;
		--dry-run | -n)
			DRY_RUN=1
			shift
			;;
		--replace)
			REPLACE=1
			shift
			;;
		--help | -h)
			usage
			exit 0
			;;
		-*)
			usage >&2
			die "unknown option $1"
			;;
		all)
			STEPS+=(tools world region basemap terrain)
			shift
			;;
		tools | world | region | basemap | terrain | fixtures | glyphs)
			STEPS+=("$1")
			shift
			;;
		*)
			usage >&2
			die "unknown step $1"
			;;
		esac
	done

	[ ${#STEPS[@]} -gt 0 ] || STEPS=(tools world region basemap terrain)

	# The version is part of a URL and a file name that browsers keep for a year: a fixed shape.
	[[ "$VERSION" =~ ^[0-9]{4}-(0[1-9]|1[0-2])$ ]] || die "--version must look like 2026-12, not '$VERSION'"
	[[ "$AREA" =~ ^[a-z][a-z-]*$ ]] || die "--area must be a Geofabrik name such as norway, not '$AREA'"
	[[ "$TERRAIN_MAXZOOM" =~ ^([0-9]|1[0-2])$ ]] || die "--terrain-maxzoom must be 0 to 12 (Mapterhorn's planet archive stops at 12), not '$TERRAIN_MAXZOOM'"
	[[ "$HEAP" =~ ^[0-9]+[gGmM]$ ]] || die "--heap must look like 8g, not '$HEAP'"
	BOX_PATTERN='^-?[0-9.]+,-?[0-9.]+,-?[0-9.]+,-?[0-9.]+$'
	[ -z "$BBOX" ] || [[ "$BBOX" =~ $BOX_PATTERN ]] || die "--bbox must be W,S,E,N in degrees, not '$BBOX'"
	[[ "$FIXTURE_BBOX" =~ $BOX_PATTERN ]] || die "--fixture-bbox must be W,S,E,N in degrees, not '$FIXTURE_BBOX'"
	# The outline comes from Geofabrik, which names only the areas it has; anything else needs a box.
	if [ -z "$BBOX" ] && [ "$AREA" != norway ]; then
		die "--area $AREA has no known outline: give --bbox W,S,E,N"
	fi

	# shellcheck source=bin/lib/workspace.sh
	. bin/lib/workspace.sh

	# The same test as require_docker_host: a host with TurLink's Supervisor program is production, in
	# whichever checkout. A build there would take its disk and cores from the live site.
	if [ -f "$native_config" ]; then
		die "refusing: this host runs TurLink in production ($native_config exists); build on a development machine and copy the files (docs/map-tiles.md)"
	fi

	if [ -z "$DIR" ]; then
		DIR=${TILES_PATH:-$(read_env TILES_PATH)}
		DIR=${DIR:-storage/tiles}
	fi

	# Cutting fixtures needs a basemap, and the month in its name is the month of the build, not of
	# today: without --version, take the newest one there is, so `make tiles-fixtures` keeps working
	# after the month turns.
	if [ "$VERSION_GIVEN" = 0 ] && [ "${#STEPS[@]}" = 1 ] && [ "${STEPS[0]}" = fixtures ]; then
		newest=$(ls "$DIR" 2>/dev/null | sed -n 's/^basemap-\([0-9]\{4\}-[0-9]\{2\}\)\.pmtiles$/\1/p' | sort | tail -n 1) || true
		if [ -n "$newest" ]; then
			VERSION=$newest
		elif [ "$DRY_RUN" != 1 ]; then
			die "no basemap-YYYY-MM.pmtiles in $DIR to cut fixtures from: run the build first, or name the version with --version"
		fi
	fi

	CACHE=$DIR/.cache
	TOOLS=$CACHE/tools
	SOURCES=$CACHE/sources
	TMP=$CACHE/tmp
	WORLD=$CACHE/world-$VERSION.pmtiles
	REGION=$CACHE/region-$VERSION.pmtiles
	TERRAIN_WORLD=$CACHE/terrain-world-$VERSION.pmtiles
	TERRAIN_REGION=$CACHE/terrain-region-$VERSION.pmtiles
	BASEMAP=$DIR/basemap-$VERSION.pmtiles
	TERRAIN=$DIR/terrain-$VERSION.pmtiles
	PLANETILER=$TOOLS/planetiler-$PLANETILER_VERSION.jar
	PMTILES=$TOOLS/pmtiles-$PMTILES_VERSION
	FIXTURES=tests/fixtures/tiles
	GLYPHS=public/map/glyphs

	# Refuse before any download or the long builds, not at the end of them.
	if [ "$REPLACE" != 1 ]; then
		for step in "${STEPS[@]}"; do
			case "$step" in
			basemap) file=$BASEMAP ;;
			terrain) file=$TERRAIN ;;
			*) continue ;;
			esac
			if [ -e "$file" ]; then
				die "$file already exists. A file keeps its name for a year in browsers, so never replace a published one: build a new version with --version, or pass --replace if this one was never published"
			fi
		done
	fi

	[ "$DRY_RUN" = 1 ] && say "dry run: nothing is downloaded or written"
	say "tiles directory $DIR, version $VERSION, area $AREA, planetiler $PLANETILER_VERSION, pmtiles $PMTILES_VERSION"
	[ "$DRY_RUN" = 1 ] || mkdir -p "$DIR"

	for step in "${STEPS[@]}"; do
		"step_$step"
	done
}

# One command list, so bash has read the whole script before it runs: editing this file during a
# long build cannot make a running build read a different file.
main "$@"; exit $?
