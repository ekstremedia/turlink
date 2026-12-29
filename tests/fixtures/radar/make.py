"""Makes `made-up.nc`, a radar file like MET Norway's with rain that never fell, for `tests/radar_picture.rs`.

The fields, their attributes, types, chunks and packing are those of a real file of 2026-12-25, written by the same netCDF
library, so that its inside is built the same way. The fields nobody reads (lat, lon, reflectivity, the flags) are left out.

Run it only to change the file: python3 -m venv v && v/bin/pip install netCDF4 && v/bin/python tests/fixtures/radar/make.py
"""

from pathlib import Path

import netCDF4
import numpy

COLUMNS, ROWS = 1694, 2134
TIME = 1798242000  # 2026-12-25T23:40:00Z
NO_VALUE = numpy.float32(9.96921e36)

rain = numpy.zeros((ROWS, COLUMNS), dtype="f4")
rain[:, :60] = NO_VALUE
# The cells of Oslo, Lindesnes and Vardø, by the latitudes and longitudes MET's own files have for each cell.
rain[1460, 559] = 3.0
rain[1655, 327] = 0.5
rain[227, 1397] = 12.0

with netCDF4.Dataset(Path(__file__).with_name("made-up.nc"), "w", format="NETCDF4") as file:
    file.Conventions = "CF-1.6"
    file.createDimension("time", None)
    file.createDimension("Xc", COLUMNS)
    file.createDimension("Yc", ROWS)

    time = file.createVariable("time", "i4", ("time",), chunksizes=(1024,))
    time.units = "seconds since 1970-01-01 00:00:00 +00:00"
    time[:] = [TIME]
    east = file.createVariable("Xc", "f4", ("Xc",), zlib=True, complevel=6)
    east.units = "m"
    east[:] = numpy.arange(COLUMNS) * 1000.0 - 796000.0
    north = file.createVariable("Yc", "f4", ("Yc",), zlib=True, complevel=6)
    north.units = "m"
    north[:] = 1125000.0 - numpy.arange(ROWS) * 1000.0

    projection = file.createVariable("projection_lambert", "i4")
    projection.grid_mapping_name = "lambert_conformal_conic"
    projection.latitude_of_projection_origin = 63.0
    projection.longitude_of_central_meridian = 15.0
    projection.standard_parallel = [63.0, 63.0]
    projection.proj4 = "+proj=lcc +lat_0=63 +lon_0=15 +lat_1=63 +lat_2=63 +no_defs +R=6.371e+06"
    mosaic = file.createVariable("mosaic_info", "i4")
    mosaic.nodes = "norsg,noand,nober,nobml,nohas,nohgb,nohur,nohfj,norsa,norst,nosmn,fianj,sevil"
    mosaic.missing_nodes = "nosta,selul"

    rate = file.createVariable(
        "lwe_precipitation_rate",
        "f4",
        ("time", "Yc", "Xc"),
        zlib=True,
        complevel=6,
        chunksizes=(1, ROWS, COLUMNS),
        fill_value=NO_VALUE,
    )
    rate.standard_name = "lwe_precipitation_rate"
    rate.long_name = "Radar Precipitation Rate"
    rate.units = "mm/h"
    rate.coordinates = "lon lat"
    rate.grid_mapping = "projection_lambert"
    rate[0] = rain
