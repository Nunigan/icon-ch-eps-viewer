#!/usr/bin/env python
"""Download the latest ICON-CH1/CH2-EPS rain and snow run and store it locally.

    python fetch.py --model ch2
    python fetch.py --model ch1 --keep-days 7

Steps: find the latest complete run on the MeteoSwiss STAC API, download the
control and perturbed files of RAIN_GSP (rain), SNOW_GSP (snow), TOT_PREC
(total precipitation) and SNOWLMT (snowfall limit), regrid them from the native ICON grid to
a regular Web Mercator grid, precompute ensemble statistics and write one
zipped Zarr store per run under data/<model>/<date>/.
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import os
import re
import shutil
import sys
import time
import warnings
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from urllib.parse import urlparse

# ecCodes needs the COSMO/ICON definitions before it is first imported.
import eccodes_cosmo_resources

os.environ.setdefault(
    "ECCODES_DEFINITION_PATH", str(eccodes_cosmo_resources.get_definitions_path())
)
os.environ.setdefault("ECCODES_VERSION_CHECK_OFF", "1")

import numpy as np  # noqa: E402
from scipy import ndimage  # noqa: E402
import requests  # noqa: E402
import xarray as xr  # noqa: E402
import zarr  # noqa: E402
from meteodatalab import data_source, grib_decoder, ogd_api  # noqa: E402
from meteodatalab.operators import regrid  # noqa: E402
from pyproj import Transformer  # noqa: E402
from rasterio.crs import CRS  # noqa: E402

import common as C  # noqa: E402

EXIT_NO_DATA = 2
_ASSET_RE = re.compile(r"-(?P<ref>\d{12})-(?P<lead>\d+)-")


class NoDataError(RuntimeError):
    """The requested data is not (or no longer) available from the API."""


def log(msg: str) -> None:
    print(f"[{dt.datetime.now():%H:%M:%S}] {msg}", flush=True)


# --------------------------------------------------------------------------
# Finding and downloading a run
# --------------------------------------------------------------------------


def _asset_key(url: str) -> tuple[dt.datetime, int]:
    m = _ASSET_RE.search(urlparse(url).path)
    if not m:
        raise RuntimeError(f"Unexpected asset name: {urlparse(url).path}")
    ref = dt.datetime.strptime(m["ref"], "%Y%m%d%H%M").replace(tzinfo=dt.timezone.utc)
    return ref, int(m["lead"])


def find_assets(model: str, param: str, ref_time: dt.datetime | None, perturbed: bool) -> dict[int, str]:
    """Asset URLs by lead hour for a complete run (latest if ref_time is None)."""
    cfg = C.MODELS[model]
    leads = [dt.timedelta(hours=h) for h in range(cfg["horizon_h"] + 1)]
    kind = "perturbed members" if perturbed else "control run"
    req = ogd_api.Request(
        collection=cfg["collection"],
        variable=param,
        ref_time="latest" if ref_time is None else ref_time,
        perturbed=perturbed,
        lead_time=leads,
    )
    try:
        urls = ogd_api.get_asset_urls(req)
    except requests.HTTPError as e:
        code = e.response.status_code if e.response is not None else "?"
        raise NoDataError(
            f"The MeteoSwiss STAC API answered HTTP {code} while searching for "
            f"{cfg['label']} {param} ({kind}). Runs are only available for "
            "24 h after publication; try again later."
        ) from e
    except ValueError as e:  # meteodata-lab: max() of an empty list of complete runs
        raise NoDataError(
            f"No complete {cfg['label']} run with all {len(leads)} lead times of "
            f"{param} ({kind}) is available right now (empty API response). A new run may "
            "still be publishing; try again in a few minutes."
        ) from e
    if len(urls) != len(leads):
        when = "latest" if ref_time is None else f"{ref_time:%Y-%m-%d %H:%M} UTC"
        raise NoDataError(
            f"{cfg['label']} run '{when}', {param} ({kind}): expected {len(leads)} files, the "
            f"API returned {len(urls)}. The run is either still publishing or older "
            "than the 24 h availability window."
        )
    out = {}
    for url in urls:
        ref, lead = _asset_key(url)
        if ref_time is not None and ref != ref_time:
            raise RuntimeError(f"API returned run {ref} instead of {ref_time}")
        out[lead] = url
    if len({_asset_key(u)[0] for u in urls}) != 1:
        raise RuntimeError("API returned files from more than one run")
    return out


def download(url: str, target_dir: Path, session: requests.Session) -> Path:
    """Download one asset with SHA-256 verification; finished files are reused."""
    path = target_dir / Path(urlparse(url).path).name
    if path.exists():
        return path
    part = path.with_suffix(path.suffix + ".part")
    for attempt in range(4):
        try:
            with session.get(url, stream=True, timeout=120) as r:
                if r.status_code in (403, 404):
                    raise NoDataError(
                        f"HTTP {r.status_code} for {path.name}: the file is no longer "
                        "downloadable (runs expire 24 h after publication)."
                    )
                r.raise_for_status()
                expected = r.headers.get("x-amz-meta-sha256")
                h = hashlib.sha256()
                with part.open("wb") as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
                        h.update(chunk)
            if part.stat().st_size == 0:
                raise NoDataError(f"Empty response for {path.name} (run expired?).")
            if expected and expected != h.hexdigest():
                raise IOError(f"checksum mismatch for {path.name}")
            part.rename(path)
            return path
        except NoDataError:
            raise
        except (requests.RequestException, IOError) as e:
            if attempt == 3:
                raise RuntimeError(f"Download failed for {path.name}: {e}") from e
            time.sleep(2 * (attempt + 1))
    raise AssertionError("unreachable")


def download_all(urls: list[str], target_dir: Path, workers: int) -> None:
    target_dir.mkdir(parents=True, exist_ok=True)
    session = requests.Session()
    adapter = requests.adapters.HTTPAdapter(pool_maxsize=workers)
    session.mount("https://", adapter)
    done, t0 = 0, time.time()
    with ThreadPoolExecutor(workers) as pool:
        futures = [pool.submit(download, u, target_dir, session) for u in urls]
        try:
            for fut in as_completed(futures):
                fut.result()
                done += 1
                if done % 20 == 0 or done == len(urls):
                    log(f"  downloaded {done}/{len(urls)} files ({time.time() - t0:.0f} s)")
        except BaseException:
            for f in futures:
                f.cancel()
            raise


# --------------------------------------------------------------------------
# Decoding and regridding
# --------------------------------------------------------------------------


def load_cell_coords(model: str, static_dir: Path) -> dict[str, xr.DataArray]:
    """Longitude/latitude of the ICON cell centres from the constants file."""
    cfg = C.MODELS[model]
    static_dir.mkdir(parents=True, exist_ok=True)
    path = static_dir / cfg["constants"]
    if not path.exists():
        log("Downloading horizontal grid constants (cell coordinates)")
        url = ogd_api.get_collection_asset_url(
            f"ch.meteoschweiz.{cfg['collection']}", cfg["constants"]
        )
        download(url, static_dir, requests.Session())
    ds = grib_decoder.load(
        data_source.FileDataSource(datafiles=[str(path)]),
        {"param": ["CLON", "CLAT"]},
        geo_coords=lambda uuid: {},
    )
    return {
        "lon": ds["CLON"].squeeze(drop=True),
        "lat": ds["CLAT"].squeeze(drop=True),
        "uuid": ds["CLON"].attrs.get("uuidOfHGrid"),
    }


def model_terrain(model: str, coords: dict, grid) -> np.ndarray:
    """Model terrain height (HSURF, m above sea level) on the target grid, north first."""
    path = C.DATA_DIR / "_static" / C.MODELS[model]["constants"]
    da = grib_decoder.load(
        data_source.FileDataSource(datafiles=[str(path)]),
        {"param": ["HSURF"]},
        geo_coords=lambda uuid: {"lon": coords["lon"], "lat": coords["lat"]},
    )["HSURF"]
    da = da.squeeze([d for d in da.dims if d != "cell"], drop=True)
    return regrid.iconremap(da, grid).values[::-1, :]


def write_terrain(root, hsurf: np.ndarray) -> None:
    q = np.where(np.isnan(hsurf), -32768, np.rint(np.nan_to_num(hsurf))).astype(np.int16)
    arr = root.create_array("hsurf", shape=q.shape, dtype="int16", chunks=q.shape,
                            compressors=zarr.codecs.BloscCodec(cname="zstd", clevel=5, shuffle="shuffle"),
                            fill_value=-32768, attributes={"units": "m", "long_name": "model terrain height"})
    arr[:] = q


def backfill_terrain(path: Path, model: str) -> None:
    """Add the terrain height to a stored run that was written without it."""
    store = zarr.storage.ZipStore(path, mode="r")
    try:
        has = "hsurf" in zarr.open_group(store, mode="r")
    finally:
        store.close()
    if has:
        return
    coords = load_cell_coords(model, C.DATA_DIR / "_static")
    hsurf = model_terrain(model, coords, target_grid(model, coords))
    store = zarr.storage.ZipStore(path, mode="a")
    try:
        write_terrain(zarr.open_group(store, mode="a"), hsurf)
    finally:
        store.close()
    log(f"Added model terrain height to {path.name}")


def target_grid(model: str, coords: dict) -> regrid.RegularGrid:
    """Regular EPSG:3857 grid covering the model domain.

    Web Mercator is the projection of the basemap tiles, so the regridded field
    can be drawn on the map as a plain image without further warping.
    """
    dx = C.MODELS[model]["dx"]
    tr = Transformer.from_crs("epsg:4326", "epsg:3857", always_xy=True)
    mx, my = tr.transform(coords["lon"].values, coords["lat"].values)
    xmin, xmax = np.ceil(mx.min() / dx) * dx, np.floor(mx.max() / dx) * dx
    ymin, ymax = np.ceil(my.min() / dx) * dx, np.floor(my.max() / dx) * dx
    nx = int(round((xmax - xmin) / dx)) + 1
    ny = int(round((ymax - ymin) / dx)) + 1
    return regrid.RegularGrid(
        CRS.from_string("epsg:3857"), nx, ny, float(xmin), float(xmax), float(ymin), float(ymax)
    )


def load_members(paths: list[Path], param: str, coords: dict) -> xr.DataArray:
    """Decode control + perturbed GRIB files of one lead time: dims (eps, cell)."""
    parts = []
    for p in paths:
        da = grib_decoder.load(
            data_source.FileDataSource(datafiles=[str(p)]),
            {"param": param},
            geo_coords=lambda uuid: {"lon": coords["lon"], "lat": coords["lat"]},
        )[param]
        if coords["uuid"] and da.attrs.get("uuidOfHGrid") != coords["uuid"]:
            raise RuntimeError(f"{p.name}: grid UUID does not match the constants file")
        parts.append(da)
    attrs = parts[0].attrs
    da = xr.concat(parts, dim="eps").sortby("eps")
    da = da.squeeze([d for d in ("ref_time", "lead_time", "z") if d in da.dims])
    da.attrs = attrs  # iconremap needs the GRIB metadata of the field
    return da


def regrid_run(param: str, files: dict[int, list[Path]], coords: dict, grid,
               nearest: bool = False) -> np.ndarray:
    """Regridded fields, shape (member, lead, y, x), north first, NaN outside the domain.

    Default is barycentric linear interpolation. With nearest=True the value of
    the nearest ICON cell is taken instead and undefined cells become -1: used
    for the snowfall limit, where interpolating across undefined cells would
    invent heights.
    """
    leads = sorted(files)
    cube = None
    t0 = time.time()
    for k, lead in enumerate(leads):
        da = load_members(files[lead], param, coords)
        if k == 0:
            units = da.attrs["parameter"]["units"]
            if units != ("m" if nearest else "kg m-2"):
                raise RuntimeError(f"Unexpected {param} units: {units}")
            cube = np.empty((da.sizes["eps"], len(leads), grid.ny, grid.nx), np.float32)
            log(f"  {da.sizes['eps']} members, {da.sizes['cell']} ICON cells -> "
                f"{grid.nx} x {grid.ny} grid at {grid.dx:.0f} m (EPSG:3857)")
        if da.sizes["eps"] != cube.shape[0]:
            raise RuntimeError(f"Lead +{lead} h has {da.sizes['eps']} members")
        if nearest:
            # Same triangulation as iconremap; take the vertex with the largest weight.
            idx, wts = regrid._compute_barycentric_weights(da, grid)
            inside = np.all(idx != 0, axis=-1)
            nn = idx[np.arange(idx.shape[0]), wts.argmax(axis=1)]
            vals = np.nan_to_num(da.values[:, nn], nan=-1.0)
            vals[:, ~inside] = np.nan
            cube[:, k] = vals.reshape(-1, grid.ny, grid.nx)[:, ::-1, :]
        else:
            # Barycentric linear interpolation (weights are computed once and cached).
            out = regrid.iconremap(da, grid)
            cube[:, k] = out.values[:, ::-1, :]  # iconremap rows run south to north
        if (k + 1) % 20 == 0 or k + 1 == len(leads):
            log(f"  regridded {k + 1}/{len(leads)} lead times ({time.time() - t0:.0f} s)")
    return cube


# --------------------------------------------------------------------------
# Statistics and storage
# --------------------------------------------------------------------------


def _quantile_sorted(s: np.ndarray, q: float) -> np.ndarray:
    """Linear-interpolation quantile along axis 0 of a sorted array (numpy default)."""
    pos = q * (s.shape[0] - 1)
    lo = int(np.floor(pos))
    hi = min(lo + 1, s.shape[0] - 1)
    return s[lo] + (s[hi] - s[lo]) * (pos - lo)


def _to_u16(mm: np.ndarray, mask: np.ndarray) -> np.ndarray:
    q = np.rint(np.nan_to_num(mm, nan=0.0) / C.SCALE)
    q = np.clip(q, 0, C.NODATA_U16 - 1).astype(np.uint16)
    q[..., mask] = C.NODATA_U16
    return q


def open_store(path: Path, model: str, ref_time: dt.datetime, variables: list[str],
               n_mem: int, n_lead: int, grid):
    """Create the zipped Zarr store of a run; returns (zip store, root group)."""
    cfg = C.MODELS[model]
    tr = Transformer.from_crs("epsg:3857", "epsg:4326", always_xy=True)
    half = grid.dx / 2
    west, south = tr.transform(grid.xmin - half, grid.ymin - half)
    east, north = tr.transform(grid.xmax + half, grid.ymax + half)
    attrs = {
        "model": model,
        "model_label": cfg["label"],
        "ref_time": ref_time.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "created": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "variables": {v: C.VARIABLES[v] for v in variables},
        "units": "mm",
        "lead_hours": list(range(n_lead)),
        "members": n_mem,  # index 0 is the control run
        "windows_h": [w for w in C.WINDOWS_H if w < n_lead],
        "thresholds_mm": C.THRESHOLDS_MM,
        "stats": C.STATS,
        "scale": C.SCALE,
        "nodata_u16": C.NODATA_U16,
        "nodata_u8": C.NODATA_U8,
        "grid": {
            "crs": "EPSG:3857",
            "nx": grid.nx,
            "ny": grid.ny,
            "dx": grid.dx,
            "x0": grid.xmin,  # centre of the western-most column
            "y0": grid.ymax,  # centre of the northern-most row
            "bounds_latlon": [south, west, north, east],  # outer pixel edges
        },
        "source": "MeteoSwiss, ICON-CH1/CH2-EPS open data (opendatadocs.meteoswiss.ch)",
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.unlink(missing_ok=True)
    store = zarr.storage.ZipStore(path, mode="w")
    return store, zarr.create_group(store, attributes=attrs)


def write_variable(root, name: str, cube: np.ndarray) -> None:
    """Write one variable: member accumulations plus the precomputed statistics."""
    n_mem, n_lead, ny, nx = cube.shape
    # Outside the model domain, plus the lateral boundary zone: MeteoSwiss notes
    # that values at the edge of the domain "may be random" (they show up as a
    # stripe of spurious precipitation), so a rim of BOUNDARY_PX pixels is dropped.
    inside = ~np.isnan(cube).any(axis=(0, 1))
    mask = ~ndimage.binary_erosion(inside, iterations=C.BOUNDARY_PX, border_value=0)
    comp = zarr.codecs.BloscCodec(cname="zstd", clevel=5, shuffle="shuffle")
    vg = root.create_group(name, attributes=C.VARIABLES[name])

    # Accumulation since run start per member. Chunks hold all members of one
    # lead time for a map tile, so both a map field (one lead) and a point
    # time series (one tile per lead) read little data.
    acc = vg.create_array(
        "acc", shape=cube.shape, dtype="uint16", chunks=(n_mem, 1, 128, 128),
        compressors=comp, fill_value=C.NODATA_U16,
    )
    for k in range(n_lead):
        acc[:, k] = _to_u16(cube[:, k], mask)

    t0 = time.time()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        for w in [w for w in C.WINDOWS_H if w < n_lead]:
            g = vg.create_group(f"w{w}")
            arrs = {
                s: g.create_array(
                    s, shape=(n_lead, ny, nx), dtype="uint16", chunks=(1, ny, nx),
                    compressors=comp, fill_value=C.NODATA_U16,
                )
                for s in C.STATS
            }
            prob = g.create_array(
                "prob", shape=(len(C.THRESHOLDS_MM), n_lead, ny, nx), dtype="uint8",
                chunks=(1, 1, ny, nx), compressors=comp, fill_value=C.NODATA_U8,
            )
            # Index k holds the window ending at lead hour k; k < w stays empty.
            for k in range(w, n_lead):
                # The fields are accumulated since run start: difference them.
                d = np.maximum(cube[:, k] - cube[:, k - w], 0.0)
                s = np.sort(d, axis=0)
                arrs["mean"][k] = _to_u16(d.mean(axis=0), mask)
                arrs["median"][k] = _to_u16(_quantile_sorted(s, 0.5), mask)
                arrs["p10"][k] = _to_u16(_quantile_sorted(s, 0.1), mask)
                arrs["p90"][k] = _to_u16(_quantile_sorted(s, 0.9), mask)
                for i, thr in enumerate(C.THRESHOLDS_MM):
                    p = np.rint((d > thr).mean(axis=0) * 100).astype(np.uint8)
                    p[mask] = C.NODATA_U8
                    prob[i, k] = p
            log(f"  {name}: statistics for {w} h windows done ({time.time() - t0:.0f} s)")


def write_instant(root, name: str, cube: np.ndarray) -> None:
    """Write the snowfall limit: member values plus median, percentiles and the
    probability of the limit lying below each threshold height, per lead time.
    In `cube`, -1 means "snow to the ground" and ranks below every height."""
    info = C.VARIABLES[name]
    n_mem, n_lead, ny, nx = cube.shape
    inside = ~np.isnan(cube).any(axis=(0, 1))
    mask = ~ndimage.binary_erosion(inside, iterations=C.BOUNDARY_PX, border_value=0)
    comp = zarr.codecs.BloscCodec(cname="zstd", clevel=5, shuffle="shuffle")
    vg = root.create_group(name, attributes=info)

    def to_u16(m: np.ndarray) -> np.ndarray:
        q = np.clip(np.rint(np.nan_to_num(m, nan=0.0)), 0, C.GROUND_U16 - 1).astype(np.uint16)
        q[m < 0] = C.GROUND_U16
        q[..., mask] = C.NODATA_U16
        return q

    def quantile(s: np.ndarray, q: float) -> np.ndarray:
        pos = q * (n_mem - 1)
        lo = int(np.floor(pos))
        hi = min(lo + 1, n_mem - 1)
        out = s[lo] + (s[hi] - s[lo]) * (pos - lo)
        return np.where(s[lo] < 0, -1.0, out)  # reaches into the "to ground" members

    val = vg.create_array(
        "val", shape=cube.shape, dtype="uint16", chunks=(n_mem, 1, 128, 128),
        compressors=comp, fill_value=C.NODATA_U16,
    )
    g = vg.create_group("inst")
    arrs = {
        s: g.create_array(s, shape=(n_lead, ny, nx), dtype="uint16", chunks=(1, ny, nx),
                          compressors=comp, fill_value=C.NODATA_U16)
        for s in info["stats"]
    }
    prob = g.create_array(
        "prob", shape=(len(info["thresholds"]), n_lead, ny, nx), dtype="uint8",
        chunks=(1, 1, ny, nx), compressors=comp, fill_value=C.NODATA_U8,
    )
    q_of = {"median": 0.5, "p10": 0.1, "p90": 0.9}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        for k in range(n_lead):
            d = cube[:, k]
            val[:, k] = to_u16(d)
            s = np.sort(d, axis=0)
            for stat, arr in arrs.items():
                arr[k] = to_u16(quantile(s, q_of[stat]))
            for i, thr in enumerate(info["thresholds"]):
                p = np.rint((d < thr).mean(axis=0) * 100).astype(np.uint8)
                p[mask] = C.NODATA_U8
                prob[i, k] = p
    log(f"  {name}: member fields and statistics written")


def stored_variables(path: Path) -> set[str]:
    try:
        store = zarr.storage.ZipStore(path, mode="r")
        try:
            return set(zarr.open_group(store, mode="r").attrs.get("variables", {}))
        finally:
            store.close()
    except Exception:
        return set()


# --------------------------------------------------------------------------
# Archive housekeeping
# --------------------------------------------------------------------------


def prune(model: str, keep_days: float) -> None:
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=keep_days)
    for rid, path in C.list_runs(model):
        if C.parse_run_id(rid) < cutoff:
            log(f"Pruning old run {path.name}")
            path.unlink()
            if not any(path.parent.iterdir()):
                path.parent.rmdir()


def fetch(model: str, variables: list[str], ref_time: dt.datetime | None,
          workers: int, force: bool, keep_grib: bool) -> Path:
    cfg = C.MODELS[model]
    params = {v: C.VARIABLES[v]["param"] for v in variables}
    log(f"Searching the latest {cfg['label']} run on the MeteoSwiss STAC API"
        if ref_time is None else f"Searching {cfg['label']} run {ref_time:%Y-%m-%d %H:%M} UTC")
    first = find_assets(model, params[variables[0]], ref_time, perturbed=True)
    ref_time = _asset_key(first[0])[0]
    path = C.run_path(model, ref_time)
    age = (dt.datetime.now(dt.timezone.utc) - ref_time).total_seconds() / 3600
    log(f"Run: {ref_time:%Y-%m-%d %H:%M} UTC ({age:.1f} h old), lead times 0..{cfg['horizon_h']} h")
    if path.exists() and not force and set(variables) <= stored_variables(path):
        backfill_terrain(path, model)
        log(f"Already stored, nothing to do: {path}")
        return path

    # Control run and perturbed members of every variable, for the same run.
    assets = {}
    for v in variables:
        pert = first if v == variables[0] else find_assets(model, params[v], ref_time, True)
        ctrl = find_assets(model, params[v], ref_time, False)
        assets[v] = {lead: (ctrl[lead], pert[lead]) for lead in sorted(pert)}

    tmp_dir = C.DATA_DIR / "_tmp" / f"{model}_{C.run_id(ref_time)}"
    urls = [u for v in variables for pair in assets[v].values() for u in pair]
    log(f"Downloading {len(urls)} GRIB2 files ({', '.join(params.values())})")
    download_all(urls, tmp_dir, workers)

    coords = load_cell_coords(model, C.DATA_DIR / "_static")
    grid = target_grid(model, coords)
    tmp_path = path.with_name(path.name + ".tmp")
    store = None
    try:
        for v in variables:
            log(f"Decoding and regridding {params[v]} ({v})")
            files = {
                lead: [tmp_dir / Path(urlparse(u).path).name for u in pair]
                for lead, pair in assets[v].items()
            }
            instant = C.VARIABLES[v]["kind"] == "instant"
            cube = regrid_run(params[v], files, coords, grid, nearest=instant)
            if store is None:
                store, root = open_store(tmp_path, model, ref_time, variables,
                                         cube.shape[0], cube.shape[1], grid)
                write_terrain(root, model_terrain(model, coords, grid))
            if instant:
                write_instant(root, v, cube)
                del cube
                continue

            # Sanity checks on the accumulation convention before differencing.
            if np.nanmax(cube[:, 0]) > 1e-6:
                raise RuntimeError(f"{params[v]} is not zero at lead 0; accumulation convention changed?")
            step_min = float(np.nanmin(np.diff(cube, axis=1)))
            if step_min < -0.1:
                raise RuntimeError(f"{params[v]} decreases with lead time (min step {step_min:.2f} mm)")
            log(f"  accumulated since run start confirmed; domain max over the run "
                f"{float(np.nanmax(cube[:, -1])):.0f} mm")

            write_variable(root, v, cube)
            del cube
    except BaseException:
        if store is not None:
            store.close()
        tmp_path.unlink(missing_ok=True)
        raise
    store.close()
    tmp_path.rename(path)
    if not keep_grib:
        shutil.rmtree(tmp_dir, ignore_errors=True)
    log(f"Stored {path} ({path.stat().st_size / 1e6:.0f} MB)")
    return path


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", required=True, choices=sorted(C.MODELS))
    ap.add_argument("--variables", default=",".join(C.VARIABLES), metavar="LIST",
                    help=f"comma-separated subset of {','.join(C.VARIABLES)} (default: all)")
    ap.add_argument("--run", metavar="YYYY-MM-DDTHH:MM",
                    help="fetch this run (UTC) instead of the latest; must be younger than 24 h")
    ap.add_argument("--keep-days", type=float, metavar="N",
                    help="delete stored runs of this model older than N days")
    ap.add_argument("--workers", type=int, default=8, help="parallel downloads (default 8)")
    ap.add_argument("--force", action="store_true", help="re-download even if the run is stored")
    ap.add_argument("--keep-grib", action="store_true", help="keep the downloaded GRIB2 files")
    args = ap.parse_args()

    ref_time = None
    if args.run:
        ref_time = dt.datetime.fromisoformat(args.run.rstrip("Z")).replace(tzinfo=dt.timezone.utc)
    variables = [v.strip() for v in args.variables.split(",") if v.strip()]
    if not variables or set(variables) - set(C.VARIABLES):
        ap.error(f"--variables must be a subset of {','.join(C.VARIABLES)}")
    try:
        fetch(args.model, variables, ref_time, args.workers, args.force, args.keep_grib)
    except NoDataError as e:
        log(f"NO DATA: {e}")
        return EXIT_NO_DATA
    finally:
        if args.keep_days is not None:
            prune(args.model, args.keep_days)
    return 0


if __name__ == "__main__":
    sys.exit(main())
