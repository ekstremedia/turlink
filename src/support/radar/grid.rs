//! MET's radar file: what is asked of `thredds.met.no` and how the answer is read (licence NLOD and CC BY 4.0,
//! <https://thredds.met.no/thredds/catalog.html>).
//!
//! A file is NetCDF-4, which is HDF5, 12 MB with 17 fields. The rain is one of them, 1.6 MB, so the file is **read in
//! parts**: its start, where the rain lies, and the rain. The reader asks for the bytes it needs; those that are not
//! here yet are fetched and it starts again ([`Parts`]). MET asks for no parallel sessions, so the parts are asked for
//! one after another.
//!
//! **A file that is not as it was is a source that failed**, never a picture in the wrong place: the grid's size,
//! corners and projection, the unit and the time are checked before the rain is fetched.

use std::ops::Range;
use std::sync::{Arc, Mutex, PoisonError};

use hdf5_reader::error::Error as Hdf5Error;
use hdf5_reader::storage::{Storage, StorageBuffer};
use hdf5_reader::{Hdf5File, OpenOptions};
use laravel::http::client;
use laravel::stream::TryStreamExt;
use laravel::task;
use laravel::time::{SignedDuration, Timestamp};

/// The grid: cells of 1 km, columns eastwards and rows southwards.
pub const COLUMNS: usize = 1694;
pub const ROWS: usize = 2134;
/// The middle of the first cell and of the last one, in metres of the grid's projection.
pub const FIRST: (f64, f64) = (-796_000.0, 1_125_000.0);
const LAST: (f64, f64) = (897_000.0, -1_008_000.0);
pub const CELL_M: f64 = 1_000.0;
const PROJECTION: &str = "+proj=lcc +lat_0=63 +lon_0=15 +lat_1=63 +lat_2=63 +no_defs +R=6.371e+06";
const RAIN: &str = "lwe_precipitation_rate";
const UNIT: &str = "mm/h";

const FILES: &str = "https://thredds.met.no/thredds/fileServer/remotesensing/reflectivity-nordic/latest/\
    yrwms-nordic.mos.pcappi-0-dbz.noclass-clfilter-novpr-clcorr-block.nordiclcc-1000.";

/// What is fetched at the least, so that the many small reads of a file's structure become three.
const BLOCK: u64 = 64 * 1024;
/// A file has been read in four parts. Many more is a file that has changed, and MET is not to be asked on and on.
const MOST_PARTS: usize = 10;
/// The rain, unpacked: more than it can be packed.
const LARGEST_PART: u64 = (ROWS * COLUMNS * size_of::<f32>()) as u64;
const TIMEOUT: SignedDuration = SignedDuration::from_secs(15);

/// One file's rain.
#[derive(Debug)]
pub struct Rain {
    /// Millimetres an hour for each cell, row by row. What is not a number from 0 and up to [`NO_VALUE`] is no value.
    pub rates: Vec<f32>,
    /// The radars it is made of, and those that should have been in it, by their codes.
    pub used: Vec<String>,
    pub missing: Vec<String>,
}

/// From here a rate is none: MET writes 9.96921e36 where no radar reaches.
pub const NO_VALUE: f32 = 1e30;

/// Why a file could not be read.
#[derive(Debug, thiserror::Error)]
pub enum Unreadable {
    #[error("MET's radar file is not as it was: {0}")]
    Changed(&'static str),
    #[error("MET's radar file could not be read: {0}")]
    Hdf5(#[from] Hdf5Error),
    #[error("MET answered a part of the radar file with {0}")]
    Answer(String),
}

impl Unreadable {
    /// Whether it is this one file that is wrong, and not MET's answers.
    pub fn is_the_files(&self) -> bool {
        !matches!(self, Self::Answer(_))
    }
}

/// Where the file of a time is. MET has one for every fifth minute, 48 hours back.
pub fn address(at: Timestamp) -> String {
    format!("{FILES}{}.nc", at.strftime("%Y%m%dT%H%M%SZ"))
}

/// The rain at `at`, `None` where MET has no file for that time (or not yet). `user_agent` says who asks.
pub async fn fetch(at: Timestamp, user_agent: &str) -> laravel::Result<Option<Rain>> {
    fetch_in(at, user_agent, BLOCK).await
}

async fn fetch_in(at: Timestamp, user_agent: &str, block: u64) -> laravel::Result<Option<Rain>> {
    let address = address(at);
    let Some(mut file) = Copy::begin(&address, user_agent, block).await? else {
        return Ok(None);
    };

    for _ in 0..MOST_PARTS {
        let parts = Arc::new(Parts::of(&file, block));
        let asked = Arc::clone(&parts);
        let read = task::spawn_blocking(move || read(asked, at)).await?;
        // Whatever the reader made of a part that was missing, the part is fetched first.
        match parts.wanted() {
            Some(range) => file.fetch(&address, user_agent, range).await?,
            None => return Ok(Some(read?)),
        }
    }

    Err(Unreadable::Changed("it takes too many parts").into())
}

/// What is here of the file at an address, all of one and the same writing of it.
struct Copy {
    len: u64,
    modified: Option<String>,
    parts: Vec<(u64, Arc<[u8]>)>,
}

impl Copy {
    /// The file's first `block`, `None` when there is no file.
    async fn begin(address: &str, user_agent: &str, block: u64) -> laravel::Result<Option<Self>> {
        let Some(part) = ask(address, user_agent, 0..block).await? else {
            return Ok(None);
        };

        Ok(Some(Self {
            len: part.of,
            modified: part.modified,
            parts: vec![(0, part.bytes)],
        }))
    }

    async fn fetch(&mut self, address: &str, user_agent: &str, range: Range<u64>) -> laravel::Result<()> {
        if range.end - range.start > LARGEST_PART {
            return Err(Unreadable::Changed("a part is too large").into());
        }
        let part = ask(address, user_agent, range.clone())
            .await?
            .filter(|part| part.of == self.len && part.modified == self.modified)
            .ok_or(Unreadable::Changed("it was written again while it was read"))?;
        self.parts.push((range.start, part.bytes));

        Ok(())
    }
}

/// An answer with a part of a file.
struct Part {
    bytes: Arc<[u8]>,
    /// The length of the whole file.
    of: u64,
    modified: Option<String>,
}

/// One part of the file, or what there is of it before the file ends. `None` for a `404`.
async fn ask(address: &str, user_agent: &str, range: Range<u64>) -> laravel::Result<Option<Part>> {
    let answer = client::get(address)
        .user_agent(user_agent)
        .header("Range", format!("bytes={}-{}", range.start, range.end - 1))
        .timeout(TIMEOUT)
        .stream()
        .await?;
    match answer.status().as_u16() {
        206 => {}
        404 => return Ok(None),
        // A `200` would be the whole file, which is left unread.
        status => return Err(Unreadable::Answer(status.to_string()).into()),
    }
    let content_range = answer.header("Content-Range").unwrap_or_default().to_owned();
    let of = length(&content_range, &range).ok_or(Unreadable::Answer(content_range))?;
    let modified = answer.header("Last-Modified").map(str::to_owned);

    let expected = usize::try_from(range.end.min(of) - range.start)?;
    let mut bytes = Vec::with_capacity(expected);
    let mut chunks = answer.chunks();
    while let Some(chunk) = chunks.try_next().await? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() > expected {
            break;
        }
    }
    if bytes.len() != expected {
        return Err(Unreadable::Answer(format!("{} bytes for {expected}", bytes.len())).into());
    }

    Ok(Some(Part {
        bytes: bytes.into(),
        of,
        modified,
    }))
}

/// The file's length in the `Content-Range` that answers `asked` (`bytes 0-65535/12313121`), `None` for another range.
fn length(content_range: &str, asked: &Range<u64>) -> Option<u64> {
    let (range, of) = content_range.strip_prefix("bytes ")?.split_once('/')?;
    let (first, last) = range.split_once('-')?;
    let (first, last, of): (u64, u64, u64) = (first.parse().ok()?, last.parse().ok()?, of.parse().ok()?);

    (first == asked.start && last.checked_add(1)? == asked.end.min(of)).then_some(of)
}

/// The parts of a file as the HDF5 reader sees them: a file with holes, which remembers the first one it ran into.
struct Parts {
    len: u64,
    block: u64,
    held: Vec<(u64, Arc<[u8]>)>,
    wanted: Mutex<Option<Range<u64>>>,
}

impl Parts {
    fn of(file: &Copy, block: u64) -> Self {
        Self {
            len: file.len,
            block,
            held: file.parts.clone(),
            wanted: Mutex::new(None),
        }
    }

    fn wanted(&self) -> Option<Range<u64>> {
        self.wanted.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }
}

impl Storage for Parts {
    fn len(&self) -> u64 {
        self.len
    }

    fn read_range(&self, offset: u64, len: usize) -> Result<StorageBuffer, Hdf5Error> {
        let end = offset
            .checked_add(len as u64)
            .filter(|end| *end <= self.len)
            .ok_or(Hdf5Error::OffsetOutOfBounds(offset))?;
        let holding = self
            .held
            .iter()
            .find(|(at, bytes)| *at <= offset && end <= at + bytes.len() as u64);
        if let Some((at, bytes)) = holding {
            return StorageBuffer::from_shared(Arc::clone(bytes), (offset - at) as usize, len);
        }
        self.wanted
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get_or_insert(offset..end.max(offset.saturating_add(self.block).min(self.len)));

        Err(Hdf5Error::Other("a part that is not here yet".to_owned()))
    }
}

/// The rain of a file that must be the one of `at`.
fn read(parts: Arc<Parts>, at: Timestamp) -> Result<Rain, Unreadable> {
    // Nothing is read twice, so nothing is worth keeping, and no field we ask for is larger than the rain.
    let options = OpenOptions::default()
        .with_chunk_cache_bytes(0)
        .with_max_chunk_bytes(LARGEST_PART as usize);
    let file = Hdf5File::from_storage_with_options(parts, options)?;

    let mut time = [0_i32];
    file.dataset("time")?.read_into(&mut time)?;
    if i64::from(time[0]) != at.as_second() {
        return Err(Unreadable::Changed("its time"));
    }
    let projection = file.dataset("projection_lambert")?.attribute("proj4")?.read_string()?;
    if projection != PROJECTION {
        return Err(Unreadable::Changed("its projection"));
    }
    if ends(&file, "Xc", COLUMNS)? != (FIRST.0, LAST.0) || ends(&file, "Yc", ROWS)? != (FIRST.1, LAST.1) {
        return Err(Unreadable::Changed("its corners"));
    }
    let mosaic = file.dataset("mosaic_info")?;
    let codes = |name| -> Result<Vec<String>, Unreadable> {
        let list = mosaic.attribute(name)?.read_string()?;

        Ok(list
            .split(',')
            .map(str::trim)
            .filter(|code| !code.is_empty())
            .map(str::to_owned)
            .collect())
    };
    let (used, missing) = (codes("nodes")?, codes("missing_nodes")?);

    let rain = file.dataset(RAIN)?;
    if rain.shape() != [1, ROWS as u64, COLUMNS as u64] {
        return Err(Unreadable::Changed("its size"));
    }
    if rain.attribute("units")?.read_string()? != UNIT {
        return Err(Unreadable::Changed("its unit"));
    }
    let mut rates = vec![0_f32; ROWS * COLUMNS];
    rain.read_into(&mut rates)?;

    Ok(Rain { rates, used, missing })
}

/// The first and the last coordinate along one side of the grid.
fn ends(file: &Hdf5File, side: &str, cells: usize) -> Result<(f64, f64), Unreadable> {
    let side = file.dataset(side)?;
    if side.shape() != [cells as u64] {
        return Err(Unreadable::Changed("its size"));
    }
    let mut along = vec![0_f32; cells];
    side.read_into(&mut along)?;

    Ok((along[0].into(), along[cells - 1].into()))
}

#[cfg(test)]
mod tests {
    use laravel::http::client::{FakeHandler, HttpFake, Request};

    use super::*;

    const FILE: &[u8] = include_bytes!("../../../tests/fixtures/radar/made-up.nc");
    /// Small, so that the made-up file, which is shorter than one [`BLOCK`], is read in many parts as a real one is.
    const SMALL: u64 = 2 * 1024;

    fn app() -> laravel::Application {
        crate::testing::configure().create()
    }

    fn at() -> Timestamp {
        "2026-12-25T23:40:00Z".parse().expect("a timestamp")
    }

    /// MET with the made-up file, written at `modified`, which is asked with the start of each part.
    fn met(modified: fn(u64) -> &'static str) -> HttpFake {
        let answer = move |request: &Request| -> FakeHandler {
            let range = request.header("Range").expect("a range").replace("bytes=", "");
            let (first, last) = range.split_once('-').expect("two ends");
            let (first, last): (u64, u64) = (first.parse().expect("a number"), last.parse().expect("a number"));
            let last = last.min(FILE.len() as u64 - 1);

            client::response()
                .status(206)
                .header("Content-Range", &format!("bytes {first}-{last}/{}", FILE.len()))
                .header("Last-Modified", modified(first))
                .body(FILE[first as usize..=last as usize].to_vec())
                .into()
        };

        client::fake().with("thredds.met.no/*", answer).prevent_stray_requests()
    }

    #[laravel::test(app = app)]
    async fn only_the_parts_the_reader_needs_are_asked_for(_app: laravel::Application) {
        let met = met(|_| "Fri, 25 Dec 2026 23:45:42 GMT");
        // More parts than a real file takes, whose first one is thirty times as long: a few at a time, on one copy.
        let address = address(at());
        let mut file = Copy::begin(&address, "tests", SMALL)
            .await
            .expect("an answer")
            .expect("a file");
        let rain = loop {
            let parts = Arc::new(Parts::of(&file, SMALL));
            let read = read(Arc::clone(&parts), at());
            match parts.wanted() {
                Some(range) => file.fetch(&address, "tests", range).await.expect("a part"),
                None => break read.expect("the rain"),
            }
            assert!(met.sent().len() < 40, "it asks on and on");
        };

        assert_eq!(rain.rates[1460 * COLUMNS + 559], 3.0);
        assert!(met.sent().len() > 3, "{} parts", met.sent().len());
    }

    #[laravel::test(app = app)]
    async fn a_file_that_takes_too_many_parts_is_given_up(_app: laravel::Application) {
        let met = met(|_| "Fri, 25 Dec 2026 23:45:42 GMT");
        let refused = fetch_in(at(), "tests", 256).await.expect_err("a refusal");

        assert!(refused.to_string().contains("too many parts"), "{refused}");
        assert_eq!(met.sent().len(), MOST_PARTS + 1);
    }

    #[laravel::test(app = app)]
    async fn a_file_written_again_while_it_is_read_is_refused(_app: laravel::Application) {
        let _met = met(|first| {
            if first == 0 {
                "Fri, 25 Dec 2026 23:45:42 GMT"
            } else {
                "Fri, 25 Dec 2026 23:46:01 GMT"
            }
        });
        let refused = fetch_in(at(), "tests", SMALL).await.expect_err("a refusal");

        assert!(refused.to_string().contains("written again"), "{refused}");
    }

    #[test]
    fn a_content_range_must_be_the_part_that_was_asked_for() {
        assert_eq!(length("bytes 0-65535/12313121", &(0..65_536)), Some(12_313_121));
        assert_eq!(length("bytes 0-99/100", &(0..65_536)), Some(100));
        for wrong in [
            "",
            "bytes */100",
            "bytes 1-99/100",
            "bytes 0-98/100",
            "bytes 0-65535/*",
            "0-99/100",
        ] {
            assert_eq!(length(wrong, &(0..65_536)), None, "{wrong}");
        }
    }
}
