//! The routes' paths as vector tiles (`docs/route-catalogue.md`, "Map tiles"): drawn once from a derived generation,
//! as the base map's tiles are, and served as they are stored.
//!
//! One layer, [`LAYER`], with one multi-line per selectable part of a marked route, so that routes on the same trail are
//! drawn apart. **Only marked routes are in them**: an outing can be suspended or withdrawn at any moment, and a tile
//! stays in browsers for a year.
//!
//! The local basemap can also give unnamed paths a nearby place. Each set of tiles has a random token
//! that is in every tile's address, so the address changes whenever what is at it can, and says nothing of which
//! generation that is. They are not part of the derivation: a change to how they are drawn makes new tiles for a
//! published generation without touching what is read from it.
//!
//! **Making them is one transaction**: a reader sees the whole of a set or none of it, and a run that dies leaves
//! nothing behind. It holds no lock that a reader waits for, and this process holds one batch of tiles at a time.

mod labels;

use std::fmt::{self, Display, Formatter};
use std::io::Write;
use std::time::{Duration, Instant};

use flate2::Compression;
use flate2::write::GzEncoder;
use laravel::db::{self, FromRow, values};

use super::lock::{RunLock, alone};
use super::publish::{READABLE_DERIVATIONS, head, is_readable};
use super::stage::failure;
use super::{Failure, Reason, SOURCE, blocking};

/// Changes when the same generation would be drawn into other tiles.
pub const TILES_VERSION: i32 = 7;

/// The zooms there are tiles for. A map stretches those of the last one when it is zoomed further in, and draws no
/// routes further out than the first: **the web map stops where its scale bar says 20 km**, which at the
/// northernmost route (71.2 degrees north) is at zoom 6.9 and further south at a closer one. A tile that is never shown
/// is not made.
pub const MIN_ZOOM: u8 = 6;
pub const MAX_ZOOM: u8 = 12;

/// The name of the one layer of a tile.
pub const LAYER: &str = "routes";

/// The steps along a side of a tile, and how many of them a line is kept for beyond each side, so that it is not cut
/// where two tiles meet.
const EXTENT: i32 = 4096;
const BUFFER: i32 = 64;

/// The side of the square Web Mercator world, in its metres.
const WORLD_M: f64 = 40_075_016.685_578_49;

/// How many tiles are compressed and written at a time.
const BATCH_TILES: i64 = 128;

/// Four pixels of a tile, which a map stretches to less than eight before the next zoom's tiles take over: under eight
/// the web map gives a route of its list a dot (`SMALL_PX` in `resources/js/map/route-paths.ts`), so none is lost.
const SMALLEST: f64 = 32.0;

/// How the lines of one zoom are drawn, in steps of its tiles. A tile is 512 pixels wide on a map, so eight steps are
/// a pixel.
struct Drawn {
    /// How far a line may be from the source.
    tolerance: f64,
    /// A route that is smaller than this both ways is left out.
    smallest: f64,
}

/// The finest zoom follows the source to about a step, the others to about half a pixel. Far out, where one tile holds
/// thousands of routes, lines are coarser and those of a few pixels are left out: the largest tile is 183 KB as it is
/// sent, and 135 KB from zoom 7 (measured on the national file).
fn drawn(zoom: u8) -> Drawn {
    let (tolerance, smallest) = match zoom {
        MAX_ZOOM => (1.0, 0.0),
        6 => (8.0, SMALLEST),
        7 => (6.0, SMALLEST),
        8 => (4.0, SMALLEST),
        _ => (4.0, 0.0),
    };

    Drawn { tolerance, smallest }
}

/// What making the tiles of a generation came to. Its [`Display`] is the command's output: counts only.
#[derive(Debug, Clone, PartialEq)]
pub struct Made {
    pub generation_id: i64,
    pub tiles: i64,
    /// Of the tiles as they are stored and sent.
    pub bytes: i64,
    /// Whether this version had made them already, and nothing was written.
    pub was_there: bool,
    pub duration: Duration,
}

impl Display for Made {
    fn fmt(&self, out: &mut Formatter) -> fmt::Result {
        writeln!(out, "tiles")?;
        writeln!(out, "  generation   {}", self.generation_id)?;
        writeln!(out, "  tiles        {}", self.tiles)?;
        writeln!(out, "  bytes        {}", self.bytes)?;
        match self.was_there {
            true => write!(out, "  made         already"),
            false => write!(out, "  made in      {:.1} s", self.duration.as_secs_f64()),
        }
    }
}

/// Makes the tiles of a derived generation, or of the one that is published when none is named, as the only writer of
/// the catalogue. It does nothing where this version has made them.
pub async fn make(generation: Option<i64>) -> Result<Made, Failure> {
    alone(async |lock| {
        let generation = match generation {
            Some(generation) => generation,
            None => head()
                .await
                .map_err(failure)?
                .and_then(|head| head.generation_id)
                .ok_or(Reason::NothingPublished)?,
        };

        make_held(lock, generation).await
    })
    .await
}

/// [`make`] in a run that holds the lock already, which also keeps the generation from being pruned meanwhile.
pub(super) async fn make_held(_lock: &RunLock, generation: i64) -> Result<Made, Failure> {
    let started = Instant::now();

    db::transaction(async |_| make_alone(generation, started).await)
        .await
        .map_err(failure)
}

#[derive(FromRow)]
struct SetRow {
    version: i32,
    tile_count: i32,
    byte_count: i64,
}

async fn make_alone(generation: i64, started: Instant) -> laravel::Result<Made> {
    let derived = db::query!("SELECT version FROM route_derivations WHERE generation_id = {generation}")
        .scalar::<i32>()
        .await?;
    if !derived.is_some_and(|version| READABLE_DERIVATIONS.contains(&version)) {
        let there = db::query!("SELECT id FROM route_generations WHERE id = {generation}")
            .scalar::<i64>()
            .await?;
        let reason = match there {
            Some(_) => Reason::NotDerived,
            None => Reason::GenerationMissing,
        };

        return Err(Failure::from(reason).into());
    }
    let set =
        db::query!("SELECT version, tile_count, byte_count FROM route_tile_sets WHERE generation_id = {generation}")
            .select_as::<SetRow>()
            .await?
            .pop();
    if let Some(set) = set.filter(|set| set.version == TILES_VERSION) {
        return Ok(Made {
            generation_id: generation,
            tiles: i64::from(set.tile_count),
            bytes: set.byte_count,
            was_there: true,
            duration: started.elapsed(),
        });
    }

    db::query!("DELETE FROM route_tile_sets WHERE generation_id = {generation}")
        .delete()
        .await?;
    // First, so that deriving the generation again waits until these tiles are written.
    db::query!("INSERT INTO route_tile_sets (generation_id, version) VALUES ({generation}, {TILES_VERSION})")
        .insert()
        .await?;
    gather(generation).await?;
    let (mut tiles, mut bytes) = (0, 0);
    for zoom in MIN_ZOOM..=MAX_ZOOM {
        draw_zoom(zoom).await?;
        let (made, size) = store(generation, zoom).await?;
        tiles += made;
        bytes += size;
    }
    db::query!(
        "UPDATE route_tile_sets SET tile_count = {tiles}::bigint, byte_count = {bytes}
          WHERE generation_id = {generation}"
    )
    .update()
    .await?;
    db::query!("ANALYZE route_tiles").statement().await?;

    Ok(Made {
        generation_id: generation,
        tiles,
        bytes,
        was_there: false,
        duration: started.elapsed(),
    })
}

/// Puts aside the lines and the boxes of their pieces for all zooms. The boxes keep a tile from clipping distant
/// lines, particularly the other parts of a long route.
async fn gather(generation: i64) -> laravel::Result<()> {
    // **Made once in an outermost transaction and used again there, never dropped before it ends**: PostgreSQL keeps
    // the locks of a dropped table until then, so several sets inside one transaction would fill the server's lock
    // table. The commit drops them and a rollback undoes their making, so none is left on a pooled connection, nor
    // met by a later version that defines it otherwise.
    db::query!(
        "CREATE TEMPORARY TABLE IF NOT EXISTS route_tile_lines (
             group_id integer NOT NULL, part integer, parts integer, position integer, route text NOT NULL, activity text NOT NULL,
             name text, number text, place text, boat boolean, grade text, length_m bigint, line geometry NOT NULL) ON COMMIT DROP"
    )
    .statement()
    .await?;
    db::query!(
        "CREATE TEMPORARY TABLE IF NOT EXISTS route_tile_sections (
             group_id integer NOT NULL, feature_id integer NOT NULL, part integer NOT NULL,
             PRIMARY KEY (group_id, feature_id)) ON COMMIT DROP"
    )
    .statement()
    .await?;
    // In parts of the world's side, from its north-west corner: times 2 to the zoom is a tile's number.
    db::query!(
        "CREATE TEMPORARY TABLE IF NOT EXISTS route_tile_boxes (
             group_id integer NOT NULL, part integer, west float8 NOT NULL, north float8 NOT NULL, east float8 NOT NULL,
             south float8 NOT NULL) ON COMMIT DROP"
    )
    .statement()
    .await?;
    db::query!(
        "CREATE TEMPORARY TABLE IF NOT EXISTS route_tile_zoom (
             n bigint PRIMARY KEY, x integer, y integer, tile bytea) ON COMMIT DROP"
    )
    .statement()
    .await?;
    // `route_tile_zoom` is emptied before each zoom is drawn.
    db::query!("TRUNCATE route_tile_lines, route_tile_boxes, route_tile_sections")
        .statement()
        .await?;
    // `section` in the preview and geometry API is zero based. Anything past the fifty told parts stays drawn
    // with its route but has no section that could be asked for.
    db::query!(
        "INSERT INTO route_tile_sections (group_id, feature_id, part)
         SELECT p.group_id, f.id::int, s.nth::int - 1 FROM route_previews p
          CROSS JOIN LATERAL jsonb_array_elements(p.sections) WITH ORDINALITY AS s (part, nth)
          CROSS JOIN LATERAL jsonb_array_elements_text(s.part -> 'feature_ids') AS f (id)
          WHERE p.generation_id = {generation}"
    )
    .insert()
    .await?;
    db::query!("ANALYZE route_tile_sections").statement().await?;
    // A boat crossing is drawn as a path. Distance on foot excludes the crossing, as in the preview.
    db::query!(
        "INSERT INTO route_tile_lines (group_id, route, activity, name, number, boat, grade, part, parts, length_m, line)
         SELECT s.group_id, i.public_id::text, s.activity,
                CASE WHEN s.crossing IS DISTINCT FROM 'all' THEN s.name END,
                CASE WHEN s.crossing IS DISTINCT FROM 'all' THEN s.number END,
                CASE WHEN s.crossing = 'all' THEN true END,
                s.grade, l.part, s.section_count,
                CASE WHEN l.part IS NOT NULL
                       THEN round((p.sections -> l.part ->> 'length_m')::float8)::bigint
                            - coalesce(round((p.sections -> l.part ->> 'crossing_m')::float8)::bigint, 0)
                     WHEN s.line_length_m IS NOT NULL
                       THEN round(s.line_length_m)::bigint - coalesce(round(s.crossing_m)::bigint, 0)
                     ELSE round((p.measurements ->> 'mapped_m')::float8)::bigint END,
                l.line
           FROM route_summaries s
           JOIN route_groups g ON g.generation_id = s.generation_id AND g.id = s.group_id
           JOIN route_identities i ON i.id = g.identity_id
           JOIN route_previews p ON p.generation_id = s.generation_id AND p.group_id = s.group_id
          CROSS JOIN LATERAL (
                SELECT t.part, ST_LineMerge(ST_Collect(ST_Transform(q.line, 3857) ORDER BY q.feature_id, q.part)) AS line
                  FROM route_edges e
                  JOIN route_parts q ON q.generation_id = e.generation_id AND q.feature_id = e.feature_id
                  LEFT JOIN route_tile_sections t ON t.group_id = e.group_id AND t.feature_id = e.feature_id
                 WHERE e.generation_id = s.generation_id AND e.group_id = s.group_id GROUP BY t.part) l
          WHERE s.generation_id = {generation} AND NOT ST_IsEmpty(l.line)"
    )
    .insert()
    .await?;
    labels::order(generation).await?;
    labels::places(generation).await?;
    db::query!(
        "UPDATE route_tile_lines l SET position = a.positions[l.part + 1], place = a.place
           FROM route_tile_labels a WHERE a.generation_id = {generation} AND a.group_id = l.group_id"
    )
    .update()
    .await?;
    let (world, half) = (WORLD_M, WORLD_M / 2.0);
    db::query!(
        "INSERT INTO route_tile_boxes (group_id, part, west, north, east, south)
         SELECT e.group_id, a.part, (ST_XMin(t.line) + {half}::float8) / {world}::float8,
                ({half}::float8 - ST_YMax(t.line)) / {world}::float8,
                (ST_XMax(t.line) + {half}::float8) / {world}::float8,
                ({half}::float8 - ST_YMin(t.line)) / {world}::float8
           FROM route_edges e
           JOIN route_parts p ON p.generation_id = e.generation_id AND p.feature_id = e.feature_id
           LEFT JOIN route_tile_sections a ON a.group_id = e.group_id AND a.feature_id = e.feature_id
          CROSS JOIN LATERAL (SELECT ST_Transform(p.line, 3857) AS line OFFSET 0) t
          WHERE e.generation_id = {generation}"
    )
    .insert()
    .await?;
    db::query!("ANALYZE route_tile_lines, route_tile_boxes, route_tile_labels")
        .statement()
        .await?;

    Ok(())
}

/// Draws the tiles of one zoom into `route_tile_zoom`, numbered from 1 and not yet compressed.
async fn draw_zoom(zoom: u8) -> laravel::Result<()> {
    let across = 1_i32 << zoom;
    let step = WORLD_M / f64::from(across) / f64::from(EXTENT);
    let Drawn { tolerance, smallest } = drawn(zoom);
    let (tolerance, smallest) = (tolerance * step, smallest * step);
    let margin = f64::from(BUFFER) / f64::from(EXTENT);
    let zoom = i32::from(zoom);

    db::query!("TRUNCATE route_tile_zoom").statement().await?;
    db::query!(
        "INSERT INTO route_tile_zoom (n, x, y, tile)
         WITH kept AS MATERIALIZED (
             SELECT group_id, route, activity, name, number, place, boat, grade, part, parts, position, length_m,
                    ST_Simplify(line, {tolerance}::float8, true) AS line
               FROM route_tile_lines
              WHERE ({zoom}::int >= 10 OR name IS NOT NULL OR number IS NOT NULL)
                AND greatest(ST_XMax(line) - ST_XMin(line), ST_YMax(line) - ST_YMin(line)) >= {smallest}::float8),
         reach AS MATERIALIZED (
             SELECT DISTINCT b.group_id, b.part, x, y
               FROM route_tile_boxes b
              CROSS JOIN LATERAL generate_series(
                    greatest(0, floor(b.west * {across}::int - {margin}::float8)::int),
                    least({across}::int - 1, floor(b.east * {across}::int + {margin}::float8)::int)) x
              CROSS JOIN LATERAL generate_series(
                    greatest(0, floor(b.north * {across}::int - {margin}::float8)::int),
                    least({across}::int - 1, floor(b.south * {across}::int + {margin}::float8)::int)) y)
         SELECT row_number() OVER (), r.x, r.y,
                ST_AsMVT(f.*, {LAYER}::text, {EXTENT}::int, 'geom' ORDER BY r.group_id, r.part)
           FROM reach r
           JOIN kept k ON k.group_id = r.group_id AND coalesce(k.part, -1) = coalesce(r.part, -1)
          CROSS JOIN LATERAL (
                SELECT k.route, k.activity, k.name, k.number, k.place, k.boat, k.grade, k.part, k.parts,
                       coalesce(k.position, k.part + 1) AS position, k.length_m,
                       ST_AsMVTGeom(k.line, ST_TileEnvelope({zoom}::int, r.x, r.y), {EXTENT}::int, {BUFFER}::int,
                                    true) AS geom
                OFFSET 0) f
          WHERE f.geom IS NOT NULL
          GROUP BY r.x, r.y"
    )
    .insert()
    .await?;

    Ok(())
}

#[derive(FromRow)]
struct Raw {
    x: i32,
    y: i32,
    tile: Vec<u8>,
}

/// Compresses what was drawn of one zoom and stores it: how many tiles, and of how many bytes.
async fn store(generation: i64, zoom: u8) -> laravel::Result<(i64, i64)> {
    let zoom = i16::from(zoom);
    let (mut tiles, mut bytes) = (0_i64, 0_i64);
    loop {
        let after = tiles;
        let last = after + BATCH_TILES;
        let batch = db::query!("SELECT x, y, tile FROM route_tile_zoom WHERE n > {after} AND n <= {last} ORDER BY n")
            .select_as::<Raw>()
            .await?;
        if batch.is_empty() {
            return Ok((tiles, bytes));
        }
        // Compressing would hold up every other request of the thread.
        let batch = blocking(move || {
            batch
                .into_iter()
                .map(|raw| Ok((raw.x, raw.y, gzip(&raw.tile)?)))
                .collect::<Result<Vec<_>, Failure>>()
        })
        .await?;
        tiles += i64::try_from(batch.len())?;
        bytes += batch.iter().map(|(_, _, tile)| tile.len()).sum::<usize>() as i64;
        let rows: Vec<_> = batch
            .into_iter()
            .map(|(x, y, tile)| values! { generation_id: generation, z: zoom, x: x, y: y, tile: tile })
            .collect();
        db::table("route_tiles").insert(rows).await?;
    }
}

/// As small as it gets: a tile is compressed once and sent for a year.
fn gzip(tile: &[u8]) -> Result<Vec<u8>, Failure> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(tile)?;

    Ok(encoder.finish()?)
}

/// What the publication that is shown was made by, and what was asked of its tiles.
#[derive(FromRow)]
struct Shown {
    parser_version: i32,
    derivation_version: i32,
    token: String,
    tile: Option<Vec<u8>>,
}

/// The token of the tiles that are shown, or `None` when nothing is published, the catalogue is closed or what is
/// shown has no tiles.
pub async fn shown() -> Result<Option<String>, Failure> {
    let shown = db::query!(
        "SELECT p.parser_version, p.derivation_version, s.token, NULL::bytea AS tile
           FROM route_publication_pointer h
           JOIN route_publications p ON p.id = h.publication_id AND p.kind <> 'closed'
           JOIN route_tile_sets s ON s.generation_id = p.generation_id
          WHERE h.source = {SOURCE}"
    )
    .select_as::<Shown>()
    .await
    .map_err(failure)?
    .pop();

    Ok(shown
        .filter(|shown| is_readable(shown.parser_version, shown.derivation_version))
        .map(|shown| shown.token))
}

/// What is at a tile's address.
#[derive(Debug)]
pub enum Stored {
    /// The token is not that of what is shown.
    Gone,
    /// No route is there.
    Empty,
    /// The gzip of a vector tile.
    Tile(Vec<u8>),
}

/// The tile `z/x/y` of the set with this token, **only while its generation is the published one**. One statement, so
/// that it sees one state of the catalogue, and every part of it is found by a key.
pub async fn tile(token: &str, z: u8, x: u32, y: u32) -> Result<Stored, Failure> {
    // A token is 32 hexadecimal digits. Anything else is no set's, and is not for the database to read: it takes no
    // NUL in a text.
    if token.len() != 32 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Ok(Stored::Gone);
    }
    let (z, x, y) = (i16::from(z), i64::from(x), i64::from(y));
    let shown = db::query!(
        "SELECT p.parser_version, p.derivation_version, s.token, t.tile
           FROM route_publication_pointer h
           JOIN route_publications p ON p.id = h.publication_id AND p.kind <> 'closed'
           JOIN route_tile_sets s ON s.generation_id = p.generation_id AND s.token = {token}
           LEFT JOIN route_tiles t
             ON t.generation_id = s.generation_id AND t.z = {z} AND t.x = {x}::int AND t.y = {y}::int
          WHERE h.source = {SOURCE}"
    )
    .select_as::<Shown>()
    .await
    .map_err(failure)?
    .pop();

    Ok(
        match shown.filter(|shown| is_readable(shown.parser_version, shown.derivation_version)) {
            None => Stored::Gone,
            Some(Shown { tile: None, .. }) => Stored::Empty,
            Some(Shown { tile: Some(tile), .. }) => Stored::Tile(tile),
        },
    )
}
