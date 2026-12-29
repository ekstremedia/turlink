#!/usr/bin/env bash
# The made-up archives for practising the catalogue (`make routes-practice dir=…`; docs/route-catalogue-practice.md
# says in which order to give them and what each answers):
#
#   bin/routes-practice.sh <directory>
#
# Invented trails in the shape of Kartverket's file, written here as text and zipped here, so that it needs no more
# than bash and gzip. An archive's one entry is stored as it is, under a fixed date: the same bytes every time and on
# every machine, so that a file given again really is "unchanged". Nothing is written outside the directory.
set -euo pipefail
unset CDPATH
# Lengths are counted in bytes.
export LC_ALL=C

[ "$#" -eq 1 ] && [ -n "$1" ] || {
    echo "usage: bin/routes-practice.sh <directory>   (make routes-practice dir=…)" >&2
    exit 2
}
mkdir -p -- "$1"
dir=$(cd -- "$1" && pwd -P)

member=Friluftsliv_0000_Norge_25833_TurOgFriluftsruter_GML.gml
crs=urn:ogc:def:crs:EPSG::25833

# One route of one segment, on its own ground, which lies further east the higher its id is.
trail() { # element, id, name, number
    local entry object east=$((262000 + $2 * 100)) north=6650000
    case $1 in
    Fotrute) entry=fotruteInfo object=FotruteInfo ;;
    Skiløype) entry=skiløypeInfo object=SkiløypeInfo ;;
    Sykkelrute) entry=sykkelruteInfo object=SykkelruteInfo ;;
    AnnenRute) entry=annenRuteInfo object=AnnenRuteInfo ;;
    esac
    printf '<gml:featureMember><app:%s gml:id="f">' "$1"
    printf '<app:identifikasjon><app:Identifikasjon><app:lokalId>s%s</app:lokalId>' "$2"
    printf '<app:navnerom>urn:test:trails</app:navnerom><app:versjonId>v1</app:versjonId>'
    printf '</app:Identifikasjon></app:identifikasjon>'
    printf '<app:senterlinje><gml:LineString gml:id="l" srsName="%s" srsDimension="2">' "$crs"
    printf '<gml:posList>%s %s %s %s %s %s</gml:posList></gml:LineString></app:senterlinje>' \
        "$east" "$north" "$((east + 25))" "$((north + 10))" "$((east + 50))" "$((north + 20))"
    printf '<app:%s><app:%s><app:rutenavn>%s</app:rutenavn><app:rutenummer>%s</app:rutenummer>' \
        "$entry" "$object" "$3" "$4"
    printf '<app:vedlikeholdsansvarlig>Testlaget</app:vedlikeholdsansvarlig></app:%s></app:%s>' "$object" "$entry"
    printf '</app:%s></gml:featureMember>\n' "$1"
}

# The publication: walking routes numbered from 1, and one route of each other family.
publication() { # walks, name of route 1, name of route 3, number of route 5, cycle route (yes or no)
    local at name number
    printf '<?xml version="1.0" encoding="UTF-8"?>\n'
    printf '<gml:FeatureCollection '
    printf 'xmlns:app="http://skjema.geonorge.no/SOSI/produktspesifikasjon/TurOgFriluftsruter/20171210" '
    printf 'xmlns:gml="http://www.opengis.net/gml/3.2" gml:id="c">\n'
    printf '<gml:boundedBy><gml:Envelope srsName="%s" srsDimension="2">' "$crs"
    printf '<gml:lowerCorner>-80000 6440000</gml:lowerCorner><gml:upperCorner>1100000 7900000</gml:upperCorner>'
    printf '</gml:Envelope></gml:boundedBy>\n'
    for ((at = 1; at <= $1; at++)); do
        name=Testløypa number=$at
        if [ "$at" -eq 1 ]; then name=$2; fi
        if [ "$at" -eq 3 ]; then name=$3; fi
        if [ "$at" -eq 5 ]; then number=$4; fi
        trail Fotrute "$at" "$name" "$number"
    done
    trail Skiløype 901 Testløypa 901
    if [ "$5" = yes ]; then trail Sykkelrute 902 Testløypa 902; fi
    trail AnnenRute 903 Testløypa 903
    printf '</gml:FeatureCollection>\n'
}

# A number as that many bytes, the lowest first.
bytes() { # number, how many
    local at octal
    for ((at = 0; at < $2; at++)); do
        printf -v octal '%03o' $(($1 >> 8 * at & 255))
        printf '%b' "\\0$octal"
    done
}

# A publication's CRC-32, lowest byte first as a ZIP wants it: what gzip ends with, before the length.
crc() {
    printf '%s' "$1" | gzip -cn | tail -c 8 | head -c 4
}

# The ZIP of one publication: the entry, the directory that lists it and the end record.
archive() { # name, then what publication takes
    local file=$dir/$1.zip gml size
    shift
    gml=$(publication "$@")
    size=${#gml}
    rm -f -- "$file"
    {
        # The entry: its header (version, flags, stored, midnight on 1980-01-01, CRC, both lengths) and itself.
        printf 'PK\003\004'
        bytes 20 2 && bytes 0 2 && bytes 0 2 && bytes 0 2 && bytes 33 2
        crc "$gml"
        bytes "$size" 4 && bytes "$size" 4 && bytes ${#member} 2 && bytes 0 2
        printf '%s%s' "$member" "$gml"
        # The directory: the same again, with where the entry begins.
        printf 'PK\001\002'
        bytes 20 2 && bytes 20 2 && bytes 0 2 && bytes 0 2 && bytes 0 2 && bytes 33 2
        crc "$gml"
        bytes "$size" 4 && bytes "$size" 4 && bytes ${#member} 2
        bytes 0 2 && bytes 0 2 && bytes 0 2 && bytes 0 2 && bytes 0 4 && bytes 0 4
        printf '%s' "$member"
        # The end record: one entry, and how long the directory is and where.
        printf 'PK\005\006'
        bytes 0 2 && bytes 0 2 && bytes 1 2 && bytes 1 2
        bytes $((46 + ${#member})) 4 && bytes $((30 + ${#member} + size)) 4 && bytes 0 2
    } >"$file"
}

# Each edition after `first` is the one a practice has published, with one thing changed.
#       file            walks route 1    route 3    route 5  cycle route
archive first              30 Testløypa  Testløypa        5  yes
archive without-cycling    30 Testløypa  Testløypa        5  no
archive renamed            30 Stien      Testløypa        5  yes
archive renamed-again      30 Stien      Tredje           5  yes
archive fewer-walks        20 Stien      Tredje           5  yes
archive renumbered         30 Stien      Tredje         505  yes
# A damaged download: a copy that was cut off.
rm -f -- "$dir/damaged.zip"
head -c 700 "$dir/first.zip" >"$dir/damaged.zip"

echo "routes: seven made-up archives are in $dir"
echo "routes: docs/route-catalogue-practice.md says in which order to give them, on a practice database only."
