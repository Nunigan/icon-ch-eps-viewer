#!/usr/bin/env python
"""Local dashboard for the stored ICON-CH1/CH2-EPS rain and snow runs.

    python app.py            # then open http://localhost:8050

The server only hands out the fields a view needs (one 2-D field per map frame,
one small tile column per clicked point); colouring happens in the browser.
"""

from __future__ import annotations

import argparse
import datetime as dt
import math
import subprocess
import sys
import threading
from collections import OrderedDict, deque

import numpy as np
import uvicorn
import zarr
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse, Response
from fastapi.staticfiles import StaticFiles

import common as C

app = FastAPI(title="ICON-CH EPS rain and snow")

# Runs never change once written, so the browser may cache fields for good.
IMMUTABLE = {"Cache-Control": "public, max-age=604800, immutable"}
R_EARTH = 6378137.0


# --------------------------------------------------------------------------
# Run access
# --------------------------------------------------------------------------

_open_lock = threading.Lock()
_open_runs: OrderedDict[tuple, tuple] = OrderedDict()


def open_run(model: str, run: str):
    """Open (and keep open) the zipped Zarr store of a run: (root, attrs)."""
    if model not in C.MODELS:
        raise HTTPException(404, f"Unknown model '{model}'")
    path = dict(C.list_runs(model)).get(run)
    if path is None:
        raise HTTPException(404, f"Run {run} of {model} is not stored locally")
    # The modification time is part of the key so a rebuilt file is reopened.
    key = (model, run, path.stat().st_mtime_ns)
    with _open_lock:
        if key in _open_runs:
            _open_runs.move_to_end(key)
            return _open_runs[key][1:]
        store = zarr.storage.ZipStore(path, mode="r")
        root = zarr.open_group(store, mode="r")
        attrs = dict(root.attrs)
        _open_runs[key] = (store, root, attrs)
        while len(_open_runs) > 6:
            _open_runs.popitem(last=False)[1][0].close()
        return root, attrs


def _check(attrs: dict, var: str, window: int, lead: int) -> None:
    if var not in attrs["variables"]:
        raise HTTPException(404, f"Variable '{var}' is not in this run")
    if _instant(attrs, var):
        if not 0 <= lead < len(attrs["lead_hours"]):
            raise HTTPException(404, f"Lead time +{lead} h is outside the run")
        return
    if window not in attrs["windows_h"]:
        raise HTTPException(404, f"No {window} h window in this run")
    if not window <= lead < len(attrs["lead_hours"]):
        raise HTTPException(404, f"Lead time +{lead} h is outside {window}..{len(attrs['lead_hours']) - 1}")


def _instant(attrs: dict, var: str) -> bool:
    return attrs["variables"][var].get("kind") == "instant"


def _var_meta(attrs: dict, var: str) -> tuple[list, list]:
    """(statistics, thresholds) of a variable; older stores keep them run-wide."""
    info = attrs["variables"][var]
    return info.get("stats", attrs["stats"]), info.get("thresholds", attrs["thresholds_mm"])


def _window_sum(acc, members, lead: int, window: int, ysl=slice(None), xsl=slice(None)) -> np.ndarray:
    """Member totals over the window ending at `lead` (accumulations differenced)."""
    hi = acc[members, lead, ysl, xsl]
    lo = acc[members, lead - window, ysl, xsl]
    out = np.where(hi >= lo, hi - lo, 0).astype(np.uint16)
    out[hi == C.NODATA_U16] = C.NODATA_U16
    return out


# --------------------------------------------------------------------------
# API
# --------------------------------------------------------------------------


@app.get("/api/runs")
def api_runs():
    """Stored runs per model, newest first, with the metadata the UI needs."""
    out = {}
    for model, cfg in C.MODELS.items():
        runs = []
        for rid, path in C.list_runs(model):
            try:
                _, attrs = open_run(model, rid)
                runs.append({
                    "id": rid,
                    "ref_time": attrs["ref_time"],
                    "leads": len(attrs["lead_hours"]),
                    "members": attrs["members"],
                    "variables": attrs["variables"],
                    "windows": attrs["windows_h"],
                    "thresholds": attrs["thresholds_mm"],
                    "scale": attrs["scale"],
                    "grid": attrs["grid"],
                    "size_mb": round(path.stat().st_size / 1e6),
                    "v": int(path.stat().st_mtime),  # cache-buster for rebuilt runs
                })
            except Exception:  # unreadable file or foreign layout: skip it
                continue
        out[model] = {
            "label": cfg["label"],
            "cadence_h": cfg["cadence_h"],
            "delay_h": cfg["delay_h"],
            "runs": runs,
        }
    return JSONResponse(out, headers={"Cache-Control": "no-store"})


@app.get("/api/field")
def api_field(model: str, run: str, var: str, product: str, window: int, lead: int,
              thr: float | None = None, member: int | None = None):
    """One 2-D field as raw little-endian bytes (uint16 in steps of `scale` mm,
    or uint8 percent for exceedance probabilities), rows north to south."""
    root, attrs = open_run(model, run)
    _check(attrs, var, window, lead)
    g = root[var]
    stats, thresholds = _var_meta(attrs, var)
    instant = _instant(attrs, var)
    grp = "inst" if instant else f"w{window}"
    if product in stats:
        data = g[f"{grp}/{product}"][lead]
    elif product == "prob":
        if thr not in thresholds:
            raise HTTPException(404, f"No threshold {thr} for '{var}' in this run")
        data = g[f"{grp}/prob"][thresholds.index(thr), lead]
    elif product == "member":
        if member is None or not 0 <= member < attrs["members"]:
            raise HTTPException(404, "Member out of range")
        data = g["val"][member, lead] if instant else _window_sum(g["acc"], member, lead, window)
    else:
        raise HTTPException(404, f"Unknown product '{product}'")
    return Response(np.ascontiguousarray(data).tobytes(), media_type="application/octet-stream",
                    headers=IMMUTABLE)


@app.get("/api/members")
def api_members(model: str, run: str, var: str, window: int, lead: int,
                i0: int = 0, i1: int = 10**9, j0: int = 0, j1: int = 10**9,
                stride: int = Query(1, ge=1, le=16)):
    """All members for the postage-stamp view: window totals cropped to the
    pixel box [i0,i1) x [j0,j1) and block-averaged by `stride`.
    Returns uint16 (member, rows, cols); the shape is in the X-Shape header."""
    stride0 = stride
    root, attrs = open_run(model, run)
    _check(attrs, var, window, lead)
    grid = attrs["grid"]
    i0, i1 = max(0, i0), min(grid["nx"], i1)
    j0, j1 = max(0, j0), min(grid["ny"], j1)
    # whole blocks only
    i1 = i0 + (i1 - i0) // stride * stride
    j1 = j0 + (j1 - j0) // stride * stride
    if i1 <= i0 or j1 <= j0:
        raise HTTPException(404, "Empty crop")
    if _instant(attrs, var):
        # heights are subsampled, not averaged: "to ground" is a category
        d = root[var]["val"][:, lead, j0:j1:stride, i0:i1:stride]
        stride = 1
    else:
        d = _window_sum(root[var]["acc"], slice(None), lead, window, slice(j0, j1), slice(i0, i1))
    if stride > 1:
        m, h, w = d.shape
        blocks = d.reshape(m, h // stride, stride, w // stride, stride).astype(np.float32)
        valid = blocks != C.NODATA_U16
        n = valid.sum(axis=(2, 4))
        mean = np.where(valid, blocks, 0).sum(axis=(2, 4)) / np.maximum(n, 1)
        d = np.where(n > 0, np.rint(mean), C.NODATA_U16).astype(np.uint16)
    headers = dict(IMMUTABLE)
    headers["X-Shape"] = ",".join(map(str, d.shape))
    headers["X-Crop"] = f"{i0},{i0 + d.shape[2] * stride0},{j0},{j0 + d.shape[1] * stride0}"
    return Response(np.ascontiguousarray(d).tobytes(), media_type="application/octet-stream",
                    headers=headers)


@app.get("/api/point")
def api_point(model: str, run: str, var: str, lat: float, lon: float):
    """Accumulation since run start for every member at the grid point nearest
    to (lat, lon): the raw material of the plume chart."""
    root, attrs = open_run(model, run)
    if var not in attrs["variables"]:
        raise HTTPException(404, f"Variable '{var}' is not in this run")
    grid = attrs["grid"]
    x = R_EARTH * math.radians(lon)
    y = R_EARTH * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))
    i = round((x - grid["x0"]) / grid["dx"])
    j = round((grid["y0"] - y) / grid["dx"])
    inside = 0 <= i < grid["nx"] and 0 <= j < grid["ny"]
    instant = _instant(attrs, var)
    terrain = None
    if inside and "hsurf" in root:
        h = int(root["hsurf"][j, i])
        terrain = None if h == -32768 else h
    acc = root[var]["val" if instant else "acc"][:, :, j, i] if inside else None
    if acc is None or (acc == C.NODATA_U16).any():
        return JSONResponse({"inside": False}, headers=IMMUTABLE)
    if instant:
        return JSONResponse({
            "inside": True, "kind": "instant", "ref_time": attrs["ref_time"],
            "terrain_m": terrain,
            "lead_hours": attrs["lead_hours"],
            # [member][lead] in m above sea level; null = snow to the ground
            "val": [[None if v == C.GROUND_U16 else int(v) for v in row] for row in acc],
        }, headers=IMMUTABLE)
    return JSONResponse({
        "inside": True,
        "kind": "accum",
        "terrain_m": terrain,
        "i": i,
        "j": j,
        "ref_time": attrs["ref_time"],
        "lead_hours": attrs["lead_hours"],
        "acc_mm": np.round(acc.astype(np.float64) * attrs["scale"], 2).tolist(),  # [member][lead]
    }, headers=IMMUTABLE)


# --------------------------------------------------------------------------
# "Fetch latest run": run the pipeline as a subprocess
# --------------------------------------------------------------------------


class FetchJob:
    def __init__(self):
        self.lock = threading.Lock()
        self.proc: subprocess.Popen | None = None
        self.model: str | None = None
        self.log: deque[str] = deque(maxlen=200)
        self.returncode: int | None = None
        self.started: str | None = None

    def start(self, model: str) -> bool:
        with self.lock:
            if self.proc is not None and self.proc.poll() is None:
                return False
            self.model, self.returncode = model, None
            self.log.clear()
            self.started = dt.datetime.now(dt.timezone.utc).isoformat()
            self.proc = subprocess.Popen(
                [sys.executable, "-u", str(C.ROOT / "fetch.py"), "--model", model],
                cwd=C.ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
            )
            threading.Thread(target=self._pump, args=(self.proc,), daemon=True).start()
            return True

    def _pump(self, proc: subprocess.Popen) -> None:
        for line in proc.stdout:
            line = line.rstrip()
            if line:
                self.log.append(line)
        self.returncode = proc.wait()

    def status(self) -> dict:
        running = self.proc is not None and self.returncode is None
        return {
            "running": running,
            "model": self.model,
            "returncode": self.returncode,
            "started": self.started,
            "log": list(self.log)[-12:],
        }


job = FetchJob()


@app.post("/api/fetch")
def api_fetch(model: str):
    if model not in C.MODELS:
        raise HTTPException(404, f"Unknown model '{model}'")
    started = job.start(model)
    return {"started": started, **job.status()}


@app.get("/api/fetch")
def api_fetch_status():
    return JSONResponse(job.status(), headers={"Cache-Control": "no-store"})


class RevalidatedStatic(StaticFiles):
    """Static files that the browser re-checks on every load, so an updated
    dashboard is picked up without a hard refresh."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", RevalidatedStatic(directory=C.ROOT / "static", html=True), name="static")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8050)
    args = ap.parse_args()
    print(f"Dashboard: http://localhost:{args.port}", flush=True)
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
