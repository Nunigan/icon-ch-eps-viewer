# ICON-CH EPS rain and snow dashboard

A local tool that downloads the MeteoSwiss ensemble forecasts ICON-CH1-EPS and
ICON-CH2-EPS from the open-data STAC API and shows rain, snow and snowfall-limit
maps for Switzerland on a swisstopo basemap.

![Snowfall-limit probability with the point forecast panel](screenshots/map_snowfall_limit_probability_plume.png)

- `fetch.py` – data pipeline: latest run → regridded, compact local file with precomputed ensemble statistics
- `app.py` – dashboard on <http://localhost:8050>

## Install

Uses [uv](https://docs.astral.sh/uv/). Python 3.11–3.13 (3.12 recommended).

```bash
uv venv --python 3.12
uv pip install -r requirements.txt
```

No system packages are needed: ecCodes and the ICON GRIB definitions come as wheels.

## Usage

```bash
# download + process the latest run (about 12 min and 4 GB of download for CH2)
uv run python fetch.py --model ch2
uv run python fetch.py --model ch1

# start the dashboard, then open http://localhost:8050
uv run python app.py
```

(`.venv/bin/python fetch.py …` works just as well. If port 8050 is taken:
`uv run python app.py --port 8051`.)

`fetch.py` options:

| Option | Meaning |
|---|---|
| `--model ch1\|ch2` | which model (required) |
| `--keep-days N` | delete stored runs of that model older than N days |
| `--variables rain,snow,total,snowlimit` | subset of variables to fetch (default: all four) |
| `--run 2026-12-08T06:00` | fetch a specific run (UTC) instead of the latest; must still be online |
| `--force` | re-download a run that is already stored |
| `--workers N` | parallel downloads (default 8) |
| `--keep-grib` | keep the raw GRIB2 files in `data/_tmp/` |

A run that is already stored is skipped. Exit code `0` = stored or already there,
`2` = no data available (run still publishing, or older than 24 h: the API then
returns an empty result or HTTP 403), `1` = other error.

### Fetch every new run automatically (cron)

CH2 runs start every 6 h (00/06/12/18 UTC) and are online about 3.5 h later;
CH1 runs start every 3 h and are online about 2 h later. Because runs that are
already stored are skipped, simply polling is safe:

```cron
# m   h  dom mon dow  command
20,50 *  *   *   *    cd /path/to/this/repo && flock -n data/.ch2.lock .venv/bin/python fetch.py --model ch2 --keep-days 14 >> data/fetch_ch2.log 2>&1
5,35  *  *   *   *    cd /path/to/this/repo && flock -n data/.ch1.lock .venv/bin/python fetch.py --model ch1 --keep-days 5  >> data/fetch_ch1.log 2>&1
```

Each run is only downloadable for 24 h, so the archive only grows while this job runs.

## Dashboard

- **Controls:** model, run (latest by default), variable (rain, snow, total,
  snowfall limit), product (mean, median, 10th/90th percentile, exceedance probability,
  single member), threshold, accumulation window (1/3/6/24/48/72/96/120 h; CH1 up to 24 h), lead-time
  slider with play/pause (also ← → and space).
- **Map:** swisstopo basemap (grey national map by default, colour map or aerial
  imagery), cantonal borders (swissBOUNDARIES3D) as a toggle, opacity slider,
  hover readout, colour scale in mm (separate 0–100 % scale for probabilities).
  Model, run time and valid period are shown in Europe/Zurich time.
- **Click on the map:** plume chart for that point with all members, the median
  and the 10–90 % band, per accumulation window and accumulated since run start.
- **All members:** postage-stamp view of every member for the selected time and
  the current map extent. Click a stamp to open that member on the map.
- **Fetch latest run:** runs `fetch.py` for the selected model and reloads. The
  note under the run selector says how old the displayed run is.
- **Export map as PNG:** current map with title, legend and attribution.

## Data notes

Checked against the MeteoSwiss documentation and the live API in December 2026.

| | ICON-CH1-EPS | ICON-CH2-EPS |
|---|---|---|
| Grid spacing | approx. 1 km | approx. 2.1 km |
| Members | 11 (control + 10) | 21 (control + 20) |
| Horizon | 33 h | 120 h |
| New run | every 3 h | every 6 h |
| Online after | about 2 h | about 3.5 h |
| Local grid (EPSG:3857) | 1500 m (about 1.0 km on the ground) | 3000 m (about 2.05 km on the ground) |

- **Variables:** `RAIN_GSP` (rain), `SNOW_GSP` (snowfall, water equivalent) and
  `TOT_PREC` (total = rain + snow + graupel), all in kg m⁻² = mm. Snow is shown in
  mm water equivalent; as a rule of thumb 1 mm is about 1 cm of fresh snow.
- **Snowfall limit:** `SNOWLMT`, the height (m above sea level) where snow turns
  to rain, valid at an instant rather than over a window. It is undefined where
  the whole air column is cold enough for snow; in the December test run that
  was 40–70 % of the domain. The tool keeps this as its own value, "snow to the
  ground", which ranks below every height. (Checked against the model's own
  amounts in that run: where the limit is undefined, 84–94 % of the hourly
  precipitation fell as snow; where it lies above the terrain, 94–99 % as rain.) Consequences: there is no ensemble
  mean for this variable (median and percentiles only), the probability product
  is "limit below X m" (400–2000 m), and the field is regridded by nearest
  neighbour so that no heights are invented between defined and undefined
  cells. The limit exists whether or not precipitation falls, so read it
  together with the rain and snow maps.
- **Accumulation:** rain, snow and total are accumulated since the start of the run (GRIB
  `stepType=accum`, zero at lead 0). `fetch.py` verifies this for every run and
  differences the accumulations to get totals per window.
- **Regridding:** the files are on the native icosahedral ICON grid. They are
  remapped with `meteodatalab.operators.regrid.iconremap` (barycentric linear
  interpolation) straight to a regular Web Mercator grid, the projection of the
  basemap tiles, so the browser can draw the field as a plain image without any
  further warping. Cell coordinates come from the `horizontal_constants` file.
- **Domain edge:** MeteoSwiss notes that values at the lateral boundary of the
  domain "may be random"; they show up as a stripe of spurious precipitation, so
  a rim of 12 pixels is masked.
- **Statistics per run and window:** ensemble mean, median, 10th and 90th
  percentile (linear interpolation between members, as `numpy.percentile`), and
  the share of members exceeding 1, 5, 10, 20, 40 and 80 mm. The control run
  counts as an ordinary member.
- **Storage:** one zipped Zarr v3 store per run,
  `data/<model>/<YYYY-MM-DD>/<model>_<YYYYMMDDTHHMM>Z.zarr.zip` (about 1.4 GB for
  CH2 and 0.3 GB for CH1 with all three variables). Values are `uint16` in steps of 0.05 mm,
  probabilities `uint8` percent. Chunks are one field per lead time (statistics)
  and 128 × 128 pixel tiles of all members per lead time (member data), so a map
  frame, a point time series and the postage stamps each read only what they show.

## Why FastAPI + Leaflet instead of Dash / Panel / Streamlit

The dashboard is mostly a map with a time slider, so the map library drives the
choice. Leaflet handles tile layers plus a raster overlay natively, and with a
thin FastAPI backend the browser can do the work that has to be instant:

- The server sends each field as raw numbers (0.6 MB for CH2); the browser
  colours them on a canvas. That gives an exact hover readout, smooth animation,
  live opacity and a real PNG export without a server round trip per mouse move,
  which the callback model of Dash/Panel/Streamlit would require.
- Streamlit reruns the script on every interaction and Dash/Panel wrap Leaflet
  through extra component layers that make canvas overlays, compositing for the
  PNG export and the postage stamps awkward.
- It still starts with one command, has no build step, and Leaflet is vendored
  in `static/vendor/`, so only the map tiles need the internet.

## Sources and terms

- Forecast data: **MeteoSwiss** open data, ICON-CH1/CH2-EPS
  (<https://opendatadocs.meteoswiss.ch/e-forecast-data/e2-e3-numerical-weather-forecasting-model>).
  Free to use; the source must be cited ("Source: MeteoSwiss").
- Basemap and cantonal borders: **© swisstopo**, WMTS at
  `https://wmts.geo.admin.ch/1.0.0/{layer}/default/current/3857/{z}/{x}/{y}.{jpeg|png}`
  (layer names, formats and coverage taken from the
  [EPSG:3857 capabilities](https://wmts.geo.admin.ch/EPSG/3857/1.0.0/WMTSCapabilities.xml);
  docs at <https://docs.geo.admin.ch/visualize-data/wmts.html>). No API key.
  [Terms of use](https://www.swisstopo.admin.ch/en/terms-of-use-free-geodata-and-geoservices):
  free including commercial use, source reference mandatory, access may be
  restricted on excessive use.
- swisstopo tiles cover roughly 5.1–11.5° E, 45.4–48.2° N. Outside that, the map
  shows a neutral background of country outlines and lakes from
  [Natural Earth](https://www.naturalearthdata.com/) (public domain,
  `static/vendor/fallback_map.json`).

## Disclaimer

This is an unofficial visualisation of MeteoSwiss open data. It is not a
MeteoSwiss product and not a weather warning service; for warnings use the
official MeteoSwiss channels.

## Licence

The code is released under the [MIT License](LICENSE).

Third-party material in this repository:

- `static/vendor/leaflet.js`, `leaflet.css`: [Leaflet](https://leafletjs.com) 1.9.4,
  BSD 2-Clause (`static/vendor/LEAFLET-LICENSE`).
- `static/vendor/fallback_map.json`: derived from Natural Earth (public domain).

The forecast data and the map tiles are not part of this repository and are
subject to the MeteoSwiss and swisstopo terms linked above.

## Contributing

Issues and pull requests are welcome. Please describe what you changed and how
you checked it (which model and run, and a screenshot for anything visual).
