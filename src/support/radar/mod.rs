//! The precipitation radar on the map: where it has rained or snowed the last hour.
//!
//! MET Norway puts one file every five minutes on its open data server, with the Nordic radars laid together on a grid
//! of 1 km (`grid`). It is made into one picture of mainland Norway, the same for everyone (`picture`), and the last hour's are
//! held while somebody looks (`kept`). So **no request names a place** and no client asks MET.
//!
//! **Dry is said only where the radar sees.** The grid has 0.0 both where it is dry and at places no radar ever sees,
//! so the picture has a mask of our own for those.

pub mod grid;
pub mod kept;
pub mod picture;

use std::collections::BTreeSet;

use serde::Serialize;

/// One of MET's Norwegian radars.
#[derive(Debug, Clone, Copy)]
pub struct Radar {
    /// Its name in MET's files.
    pub code: &'static str,
    /// The place it stands at.
    pub name: &'static str,
    pub lat: f64,
    pub lon: f64,
}

/// The radars there were when the mask was made (`bin/radar-mask.mjs`), with their places from OPERA's list of Europe's
/// radars (read 2026-12-26). When MET gets a radar or takes one down, both have to be made again: see [`strangers`].
pub const RADARS: [Radar; 12] = [
    radar("noand", "Andøya", 69.2414, 16.0028),
    radar("nober", "Berlevåg", 70.5107, 29.0184),
    radar("nobml", "Bømlo", 59.8537, 5.0896),
    radar("nohas", "Hasvik", 70.6052, 22.4430),
    radar("nohfj", "Hafjell", 61.2318, 10.5273),
    radar("nohgb", "Hægebostad", 58.3601, 7.1648),
    radar("nohur", "Hurum", 59.6272, 10.5645),
    radar("norsa", "Rissa", 63.6905, 10.2039),
    radar("norsg", "Rássegálvárri", 69.2186, 23.4398),
    radar("norst", "Røst", 67.5304, 12.0989),
    radar("nosmn", "Sømna", 65.2199, 11.9925),
    radar("nosta", "Stad", 62.1871, 5.1275),
];

const fn radar(code: &'static str, name: &'static str, lat: f64, lon: f64) -> Radar {
    Radar { code, name, lat, lon }
}

/// A Norwegian radar that is out, as it is answered.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Out {
    pub name: String,
    /// `[lon, lat]`. Absent for a radar we do not know: nobody can then tell which places it is missed at.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<[f64; 2]>,
}

/// The Norwegian ones of the radars a file says are missing.
pub fn out(missing: &[String]) -> Vec<Out> {
    norwegian(missing)
        .map(|code| match RADARS.iter().find(|radar| radar.code == code) {
            Some(radar) => Out {
                name: radar.name.to_owned(),
                at: Some([radar.lon, radar.lat]),
            },
            None => Out {
                name: code.to_owned(),
                at: None,
            },
        })
        .collect()
}

/// The Norwegian radars of a file, the missing ones too, that [`RADARS`] lacks, and those it has that the file does not
/// name. With any, the mask is of another set of radars and must be made again.
pub fn strangers(used: &[String], missing: &[String]) -> Vec<String> {
    let known: BTreeSet<&str> = RADARS.iter().map(|radar| radar.code).collect();
    let named: BTreeSet<&str> = norwegian(used).chain(norwegian(missing)).collect();

    known
        .symmetric_difference(&named)
        .map(|code| (*code).to_owned())
        .collect()
}

/// A radar's code begins with its country's.
fn norwegian(codes: &[String]) -> impl Iterator<Item = &str> {
    codes.iter().map(String::as_str).filter(|code| code.starts_with("no"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codes(text: &str) -> Vec<String> {
        text.split(',').map(str::to_owned).collect()
    }

    #[test]
    fn a_norwegian_radar_that_is_out_is_named_with_its_place() {
        assert_eq!(
            out(&codes("nosta,selul,noxyz")),
            [
                Out {
                    name: "Stad".to_owned(),
                    at: Some([5.1275, 62.1871])
                },
                Out {
                    name: "noxyz".to_owned(),
                    at: None
                },
            ]
        );
        assert_eq!(out(&codes("fiuta,selek")), []);
    }

    #[test]
    fn another_set_of_radars_than_the_masks_is_told() {
        let eleven = codes("norsg,noand,nober,nobml,nohas,nohgb,nohur,nohfj,norsa,norst,nosmn,fianj");
        assert_eq!(strangers(&eleven, &codes("nosta,selul")), Vec::<String>::new());
        assert_eq!(strangers(&eleven, &codes("selul")), ["nosta"]);
        assert_eq!(strangers(&eleven, &codes("nosta,noxyz")), ["noxyz"]);
    }
}
