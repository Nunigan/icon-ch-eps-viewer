"""Shared constants and run-archive helpers for the pipeline and the dashboard."""

from __future__ import annotations

import datetime as dt
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("ENSRAIN_DATA", ROOT / "data"))

# Horizons and run cadence as documented by MeteoSwiss (checked 2026-12):
# https://opendatadocs.meteoswiss.ch/e-forecast-data/e2-e3-numerical-weather-forecasting-model
MODELS = {
    "ch1": {
        "label": "ICON-CH1-EPS",
        "collection": "ogd-forecasting-icon-ch1",
        "constants": "horizontal_constants_icon-ch1-eps.grib2",
        "horizon_h": 33,
        "cadence_h": 3,
        "delay_h": 2.0,  # typical publication delay after initialisation
        # Web Mercator pixel size; ground size is dx*cos(lat), i.e. ~1.0 km at 47N.
        "dx": 1500.0,
    },
    "ch2": {
        "label": "ICON-CH2-EPS",
        "collection": "ogd-forecasting-icon-ch2",
        "constants": "horizontal_constants_icon-ch2-eps.grib2",
        "horizon_h": 120,
        "cadence_h": 6,
        "delay_h": 3.5,
        "dx": 3000.0,  # ~2.05 km on the ground at 47N
    },
}

# All three are accumulated since the start of the run, in kg m-2 (= mm of water).
# ICON-CH resolves convection explicitly, so there are no separate convective
# rain/snow fields: RAIN_GSP and SNOW_GSP are the full rain and snowfall.
#
# SNOWLMT is different: an instantaneous height (m above sea level) where snow
# turns to rain, defined via the wet-bulb temperature. It is undefined (GRIB
# bitmap) where the whole air column is cold enough for snow; that is kept as
# its own "snow to the ground" value (GROUND_U16), not as missing data.
_ACCUM = {"kind": "accum", "units": "mm", "scale": 0.05,
          "thresholds": [1, 5, 10, 20, 40, 80], "stats": ["mean", "median", "p10", "p90"]}
VARIABLES = {
    "rain": {"param": "RAIN_GSP", "label": "Rain", **_ACCUM},
    "snow": {"param": "SNOW_GSP", "label": "Snow (water equivalent)", **_ACCUM},
    "total": {"param": "TOT_PREC", "label": "Total precipitation", **_ACCUM},
    "snowlimit": {"param": "SNOWLMT", "label": "Snowfall limit", "kind": "instant",
                  "units": "m", "scale": 1,
                  # probability that the limit is BELOW these heights
                  "thresholds": [400, 600, 800, 1000, 1200, 1500, 2000],
                  "stats": ["median", "p10", "p90"]},
}
WINDOWS_H = [1, 3, 6, 24, 48, 72, 96, 120]  # windows longer than the run are skipped
THRESHOLDS_MM = [1, 5, 10, 20, 40, 80]
STATS = ["mean", "median", "p10", "p90"]

# Precipitation is stored as uint16 in steps of SCALE mm (max 3276.7 mm).
SCALE = 0.05
NODATA_U16 = 65535
GROUND_U16 = 65534  # snowfall limit: snow down to the ground
NODATA_U8 = 255
# Pixels removed along the domain edge (lateral boundary zone of the model).
BOUNDARY_PX = 12

RUN_FMT = "%Y%m%dT%H%MZ"
_RUN_RE = re.compile(r"^(ch[12])_(\d{8}T\d{4}Z)\.zarr\.zip$")


def run_id(ref_time: dt.datetime) -> str:
    return ref_time.astimezone(dt.timezone.utc).strftime(RUN_FMT)


def parse_run_id(rid: str) -> dt.datetime:
    return dt.datetime.strptime(rid, RUN_FMT).replace(tzinfo=dt.timezone.utc)


def run_path(model: str, ref_time: dt.datetime) -> Path:
    """data/<model>/<YYYY-MM-DD>/<model>_<YYYYMMDDTHHMM>Z.zarr.zip"""
    ref_time = ref_time.astimezone(dt.timezone.utc)
    return (
        DATA_DIR
        / model
        / ref_time.strftime("%Y-%m-%d")
        / f"{model}_{run_id(ref_time)}.zarr.zip"
    )


def list_runs(model: str) -> list[tuple[str, Path]]:
    """Stored runs of a model as (run_id, path), newest first."""
    out = []
    base = DATA_DIR / model
    if base.is_dir():
        for p in base.glob("*/*.zarr.zip"):
            m = _RUN_RE.match(p.name)
            if m and m.group(1) == model:
                out.append((m.group(2), p))
    return sorted(out, reverse=True)
