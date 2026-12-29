//! The publication's ZIP: exactly one member, the national GML file, read as a stream and never written
//! out. Its CRC-32 is checked when the last byte has been read, the bytes are counted as they come out and
//! the clock is checked as they do.

use std::io::{self, Read, Seek, SeekFrom};
use std::time::Instant;

use zip::ZipArchive;

use super::xml::Ceiling;
use super::{Failure, Limits, Reason};

/// The one file the national archive holds.
pub const MEMBER: &str = "Friluftsliv_0000_Norge_25833_TurOgFriluftsruter_GML.gml";

/// The end record of a ZIP without an archive comment, which is what closes the file.
const END_BYTES: u64 = 22;

/// A central directory entry before its name, extra field and comment.
const ENTRY_BYTES: usize = 46;

/// Room for the directory entry of the one member (the national archive's is 137 bytes).
const MAX_DIRECTORY_BYTES: u32 = 4 << 10;

/// Hands `visit` the member of `archive`, and answers what it made of it with the number of bytes that
/// came out. `visit` must read to the end, or a damaged member goes unnoticed.
pub fn read_member<T>(
    mut archive: impl Read + Seek,
    limits: &Limits,
    visit: impl FnOnce(&mut dyn Read) -> Result<T, Failure>,
) -> Result<(T, u64), Failure> {
    let deadline = Instant::now() + limits.read_time;
    check_directory(&mut archive)?;

    let mut archive = ZipArchive::new(archive).map_err(|_| Reason::ArchiveCorrupt)?;
    let member = archive.by_index(0).map_err(|_| Reason::ArchiveCorrupt)?;

    // The whole name is compared, so a path in it is just another unexpected member.
    if member.name_raw() != MEMBER.as_bytes() || !member.is_file() {
        return Err(Reason::ArchiveMember.into());
    }
    if member.size() > limits.max_inflated_bytes {
        return Err(Reason::InflatedTooLarge.into());
    }

    let mut counted = Counted {
        source: member,
        bytes: 0,
        limit: limits.max_inflated_bytes,
        deadline,
    };
    let outcome = visit(&mut counted)?;

    Ok((outcome, counted.bytes))
}

/// Looks at the end of the archive before the ZIP reader does, which builds the whole central directory
/// before it can say how many members there are: millions of entries would be held in memory first. Only a
/// plain end record (no comment, one disk, no ZIP64), declaring one member in a small directory that lies
/// right before it and holds that entry and nothing else, gets that far. The ZIP reader would stop after
/// the declared one and never see a second.
///
/// The directory has to be where the record says, down to its first signature: when a record does not hold,
/// the ZIP reader goes looking for an earlier one, which nothing here has checked.
fn check_directory(archive: &mut (impl Read + Seek)) -> Result<(), Failure> {
    let length = archive.seek(SeekFrom::End(0))?;
    let end_at = length.checked_sub(END_BYTES).ok_or(Reason::ArchiveCorrupt)?;
    let mut end = [0; END_BYTES as usize];
    archive.seek(SeekFrom::Start(end_at))?;
    archive.read_exact(&mut end)?;

    let short = |at: usize| u16::from_le_bytes([end[at], end[at + 1]]);
    let long = |at: usize| u32::from_le_bytes([end[at], end[at + 1], end[at + 2], end[at + 3]]);

    // The signature, and the length of the comment.
    if end[..4] != *b"PK\x05\x06" || short(20) != 0 {
        return Err(Reason::ArchiveCorrupt.into());
    }
    // This disk, the directory's disk, the entries on this disk and the entries.
    if [short(4), short(6), short(8), short(10)] != [0, 0, 1, 1] || long(12) > MAX_DIRECTORY_BYTES {
        return Err(Reason::ArchiveMember.into());
    }

    let (size, offset) = (u64::from(long(12)), u64::from(long(16)));
    if offset + size != end_at || size < ENTRY_BYTES as u64 {
        return Err(Reason::ArchiveCorrupt.into());
    }
    let mut entry = [0; ENTRY_BYTES];
    archive.seek(SeekFrom::Start(offset))?;
    archive.read_exact(&mut entry)?;
    if entry[..4] != *b"PK\x01\x02" {
        return Err(Reason::ArchiveCorrupt.into());
    }
    // The lengths of the name, the extra field and the comment.
    let rest: u64 = [28, 30, 32]
        .map(|at| u64::from(u16::from_le_bytes([entry[at], entry[at + 1]])))
        .iter()
        .sum();
    if size != ENTRY_BYTES as u64 + rest {
        return Err(Reason::ArchiveMember.into());
    }
    archive.rewind()?;

    Ok(())
}

/// Stops the stream at the ceiling, whatever size the archive's header claimed, and at the deadline,
/// however far the reader of it has got.
struct Counted<R> {
    source: R,
    bytes: u64,
    limit: u64,
    deadline: Instant,
}

impl<R: Read> Read for Counted<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if Instant::now() >= self.deadline {
            return Err(io::Error::other(Ceiling(Reason::TimeLimit)));
        }
        let count = self.source.read(buffer)?;
        self.bytes += count as u64;

        if self.bytes > self.limit {
            return Err(io::Error::other(Ceiling(Reason::InflatedTooLarge)));
        }

        Ok(count)
    }
}

#[cfg(test)]
mod tests {
    use std::io::BufReader;
    use std::time::Duration;

    use super::*;
    use crate::support::route_catalogue::gml::Features;

    /// The ZIP reader holds a member to the size its header gives, so no archive reaches this ceiling: it
    /// is what stands if that ever changes, and is driven directly.
    #[test]
    fn a_stream_longer_than_the_ceiling_stops_with_its_reason() {
        let gml = b"<?xml version=\"1.0\"?><gml:FeatureCollection xmlns:gml=\"http://www.opengis.net/gml/3.2\">";
        let counted = |limit| Counted {
            source: &gml[..],
            bytes: 0,
            limit,
            deadline: Instant::now() + Duration::from_secs(60),
        };

        let mut all = Vec::new();
        counted(gml.len() as u64).read_to_end(&mut all).expect("at the ceiling");
        assert_eq!(all, gml);

        let failure = Features::open(BufReader::new(counted(gml.len() as u64 - 1)), &Limits::default())
            .err()
            .expect("over the ceiling");
        assert_eq!(failure.reason, Reason::InflatedTooLarge);
    }
}
