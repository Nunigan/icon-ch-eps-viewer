/* Dashboard logic: Leaflet map on swisstopo tiles, fields coloured in the browser. */
'use strict';

// ---------------------------------------------------------------- constants

const TZ = 'Europe/Zurich';
// swisstopo WMTS, Web Mercator. Template, layer ids, formats and coverage taken
// from https://wmts.geo.admin.ch/EPSG/3857/1.0.0/WMTSCapabilities.xml
const WMTS = 'https://wmts.geo.admin.ch/1.0.0/{layer}/default/current/3857/{z}/{x}/{y}.{ext}';
const SWISSTOPO_BOUNDS = [[45.398181, 5.140242], [48.230651, 11.47757]];
const BORDER_LAYER = 'ch.swisstopo.swissboundaries3d-kanton-flaeche.fill';
const ATTR_SWISSTOPO = '© <a href="https://www.swisstopo.admin.ch" target="_blank">swisstopo</a>';
const ATTR_METEO = 'Forecast: <a href="https://opendatadocs.meteoswiss.ch" target="_blank">MeteoSwiss</a>';
const ATTR_NE = 'Background: Natural Earth';

// Class lower bounds in mm; the last class is open-ended. Below the first bound
// the field is transparent.
const MM_BOUNDS = [0.1, 0.5, 1, 2, 5, 10, 15, 20, 30, 40, 50, 60, 80, 100, 150];
const RAIN_COLORS = ['#d6e9f8', '#a8d3f0', '#6fb2e4', '#3d8bd1', '#1f5fb4', '#2e9e4f', '#7cc242',
  '#d9d927', '#f5b31a', '#f07f17', '#e3451c', '#c21c2c', '#a3178a', '#7a1fa2', '#3d1466'];
const SNOW_COLORS = ['#e3f3fb', '#c2e2f5', '#9dcdee', '#77b3e5', '#5596d8', '#3f78c8', '#3a5bb5',
  '#4544a6', '#5a379e', '#722c97', '#8b2490', '#a51f86', '#bd2378', '#8a1560', '#5c0d45'];
const PROB_BOUNDS = [1, 10, 20, 30, 40, 50, 60, 70, 80, 90];
const PROB_COLORS = ['#ffffd9', '#edf8b1', '#c7e9b4', '#7fcdbb', '#41b6c4', '#1d91c0', '#225ea8',
  '#253494', '#081d58', '#2b0a3d'];

// Snowfall limit in m above sea level: low (cold colours) to high (warm colours).
const H_BOUNDS = [0, 200, 400, 600, 800, 1000, 1200, 1400, 1600, 1800, 2000, 2500, 3000];
const H_COLORS = ['#5e2a8c', '#3b3fa0', '#2f6fbf', '#3d9bd1', '#5cc0c9', '#7ed0a2', '#a9db7c',
  '#d4e25f', '#f3dc4e', '#f7b942', '#f08a3a', '#e2572f', '#c22b2b'];
const GROUND = 65534, GROUND_COLOR = '#f4b8e4';   // snow down to the ground

const PRODUCT_LABEL = {
  mean: 'ensemble mean', median: 'ensemble median', p10: '10th percentile',
  p90: '90th percentile', prob: 'exceedance probability', member: 'single member',
};
const VAR_SHORT = { rain: 'Rain', snow: 'Snow', total: 'Total precipitation', snowlimit: 'Snowfall limit' };
const VAR_BUTTON = { rain: 'Rain', snow: 'Snow', total: 'Total', snowlimit: 'Snow limit' };
const VAR_NOTE = {
  rain: 'Liquid precipitation only (RAIN_GSP).',
  snow: 'Snowfall in mm water equivalent (SNOW_GSP). Rule of thumb: 1 mm is about 1 cm of fresh snow.',
  total: 'Rain + snow + graupel (TOT_PREC).',
  snowlimit: 'Height above sea level where snow turns to rain (SNOWLMT), at the valid time. "To ground" means the whole air column is cold enough for snow. It says nothing about whether precipitation falls: compare with rain and snow.',
};

// ---------------------------------------------------------------- state

const S = {
  catalog: null, model: 'ch2', run: null, vari: 'rain', product: 'mean', thr: 5, member: 0,
  window: 6, lead: 6, opacity: 0.75, view: 'map', playing: false, point: null,
};
let meta = null;          // metadata of the selected run
let current = null;       // {key, data} of the field on the map
let renderToken = 0;
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- time helpers

const dtParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ, weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
});
function parts(date) {
  const o = {};
  for (const p of dtParts.formatToParts(date)) o[p.type] = p.value;
  return o;
}
const fmtDay = (d) => { const p = parts(d); return `${p.weekday} ${p.day}.${p.month}.`; };
const fmtTime = (d) => { const p = parts(d); return `${p.hour}:${p.minute}`; };
const fmtFull = (d) => { const p = parts(d); return `${p.weekday} ${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute} ${p.timeZoneName}`; };
const tzName = (d) => parts(d).timeZoneName;
const refDate = () => new Date(meta.ref_time);
const validDate = (lead) => new Date(refDate().getTime() + lead * 3600e3);
function fmtPeriod(lead, win) {
  const a = validDate(lead - win), b = validDate(lead);
  const sameDay = fmtDay(a) === fmtDay(b);
  return `${fmtDay(a)} ${fmtTime(a)} – ${sameDay ? '' : fmtDay(b) + ' '}${fmtTime(b)} ${tzName(b)}`;
}
function fmtAge(ms) {
  const m = Math.max(0, Math.round(ms / 60e3));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m % 60} min` : `${m} min`;
}

// ---------------------------------------------------------------- colour scales

function hexToABGR(hex, alpha = 255) {
  const n = parseInt(hex.slice(1), 16);
  return ((alpha << 24) | ((n & 255) << 16) | (n & 0xff00) | (n >> 16)) >>> 0;
}
function buildLut(size, nodata, toValue, bounds, colors) {
  const lut = new Uint32Array(size);
  let k = -1;
  for (let i = 0; i < size; i++) {
    if (i === nodata) { lut[i] = 0; continue; }
    const v = toValue(i);
    while (k + 1 < bounds.length && v >= bounds[k + 1] - 1e-9) k++;
    lut[i] = k < 0 ? 0 : hexToABGR(colors[k]);
  }
  lut[nodata] = 0;
  return lut;
}
const luts = {};
// Per-variable metadata (older stores keep scale and thresholds run-wide).
const vinfo = () => meta.variables[S.vari] || {};
const isInst = () => vinfo().kind === 'instant';
const vScale = () => vinfo().scale ?? meta.scale;
const vThresholds = () => vinfo().thresholds ?? meta.thresholds;
const minLead = () => (isInst() ? 0 : S.window);
const mmUnit = () => (S.vari === 'snow' ? 'mm w.e.' : 'mm');

function valueScale() {   // colour scale of the member values of the current variable
  if (isInst()) return { kind: 'm', bounds: H_BOUNDS, colors: H_COLORS, ground: true };
  return { kind: 'mm', bounds: MM_BOUNDS, colors: S.vari === 'snow' ? SNOW_COLORS : RAIN_COLORS };
}
function scaleFor() {
  if (S.product === 'prob') return { kind: 'prob', bounds: PROB_BOUNDS, colors: PROB_COLORS };
  return valueScale();
}
function lutOf(sc) {
  const id = sc.kind === 'prob' ? 'prob' : sc.kind === 'm' ? 'height' : (S.vari === 'snow' ? 'snow' : 'rain') + vScale();
  if (!luts[id]) {
    if (sc.kind === 'prob') luts[id] = buildLut(256, 255, (i) => i, sc.bounds, sc.colors);
    else if (sc.kind === 'm') {
      luts[id] = buildLut(65536, 65535, (i) => i, sc.bounds, sc.colors);
      luts[id][GROUND] = hexToABGR(GROUND_COLOR);
    } else {
      const k = vScale();
      luts[id] = buildLut(65536, 65535, (i) => i * k, sc.bounds, sc.colors);
    }
  }
  return luts[id];
}
const lutFor = () => lutOf(scaleFor());
function titleText() {
  const v = VAR_SHORT[S.vari];
  const who = S.product === 'member' ? memberName(S.member).toLowerCase() : PRODUCT_LABEL[S.product];
  if (isInst()) return S.product === 'prob' ? `Probability of snowfall limit below ${S.thr} m, or snow to the ground` : `${v} · ${who}`;
  if (S.product === 'prob') return `Probability of ${v.toLowerCase()} > ${S.thr} mm in ${S.window} h`;
  return `${v} · ${who} · ${S.window} h total`;
}
function valueLegendTitle() {
  if (isInst()) return 'Snowfall limit, m above sea level';
  return S.vari === 'snow' ? `Snowfall, mm water equivalent in ${S.window} h (about cm of fresh snow)`
    : `${VAR_SHORT[S.vari]}, mm in ${S.window} h`;
}
function legendTitle() {
  if (S.product !== 'prob') return valueLegendTitle();
  if (isInst()) return `Probability of limit below ${S.thr} m or snow to the ground (%)`;
  return `Probability of > ${S.thr} mm ${S.vari === 'snow' ? 'w.e. ' : ''}in ${S.window} h (%)`;
}
// Accumulations are valid for a period, the snowfall limit for an instant.
function validText(lead) {
  if (!isInst()) return fmtPeriod(lead, S.window);
  const d = validDate(lead);
  return `${fmtDay(d)} ${fmtTime(d)} ${tzName(d)}`;
}
const memberName = (m) => (m === 0 ? 'Control' : `Member ${m}`);

// ---------------------------------------------------------------- map

const map = L.map('map', { zoomControl: false, minZoom: 5, maxZoom: 14, zoomSnap: 0.5, attributionControl: false })
  .setView([46.8, 8.25], 8);
L.control.zoom({ position: 'topright' }).addTo(map);
// Added first so it sits at the very bottom, below the legend and the scale bar.
const attribution = L.control.attribution({ prefix: false }).addTo(map);
L.control.scale({ imperial: false, position: 'bottomright' }).addTo(map);
attribution.addAttribution(`${ATTR_SWISSTOPO} · ${ATTR_METEO} · ${ATTR_NE}`);

map.createPane('fallback').style.zIndex = 150;
map.createPane('rain').style.zIndex = 350;
map.createPane('borders').style.zIndex = 380;
for (const p of ['fallback', 'rain', 'borders']) map.getPane(p).style.pointerEvents = 'none';

// Neutral background for the part of the model domain that swisstopo does not
// cover: country outlines and lakes from Natural Earth, drawn below the tiles.
const fallbackRenderer = L.canvas({ pane: 'fallback', padding: 0.3 });
fetch('vendor/fallback_map.json').then((r) => r.json()).then((fb) => {
  L.geoJSON(fb.land, {
    pane: 'fallback', renderer: fallbackRenderer, interactive: false,
    style: { fillColor: '#eceeed', fillOpacity: 1, color: '#9aa3ab', weight: 1 },
  }).addTo(map);
  L.geoJSON(fb.lakes, {
    pane: 'fallback', renderer: fallbackRenderer, interactive: false,
    style: { fillColor: '#cfd8dc', fillOpacity: 1, color: '#aab4bb', weight: 0.5 },
  }).addTo(map);
});

function swisstopoLayer(layer, ext, opts = {}) {
  return L.tileLayer(WMTS, {
    layer, ext, bounds: SWISSTOPO_BOUNDS, crossOrigin: 'anonymous', maxNativeZoom: 18,
    maxZoom: 14, ...opts,
  });
}
let basemap = null;
function setBasemap(layer) {
  if (basemap) map.removeLayer(basemap);
  basemap = swisstopoLayer(layer, 'jpeg').addTo(map);
}
// Kept faint so the borders orient without competing with the field.
const BORDER_OPACITY = 0.55;
map.getPane('borders').style.filter = 'saturate(0.6)';
const borders = swisstopoLayer(BORDER_LAYER, 'png', { pane: 'borders', opacity: BORDER_OPACITY });

// The rain field is a <canvas> stretched over its Web Mercator bounds. The grid
// is regular in EPSG:3857, so a linear stretch is an exact georeference.
const CanvasOverlay = L.ImageOverlay.extend({
  _initImage() {
    const el = this._image = this._url;
    L.DomUtil.addClass(el, 'leaflet-image-layer');
    if (this._zoomAnimated) L.DomUtil.addClass(el, 'leaflet-zoom-animated');
    if (this.options.className) L.DomUtil.addClass(el, this.options.className);
    el.onselectstart = L.Util.falseFn;
    el.onmousemove = L.Util.falseFn;
  },
});
const rainCanvas = document.createElement('canvas');
let rainLayer = null;
function setupOverlay() {
  const g = meta.grid;
  rainCanvas.width = g.nx; rainCanvas.height = g.ny;
  if (rainLayer) map.removeLayer(rainLayer);
  const [s, w, n, e] = g.bounds_latlon;
  rainLayer = new CanvasOverlay(rainCanvas, [[s, w], [n, e]], {
    pane: 'rain', opacity: S.opacity, className: 'rain-canvas', interactive: false,
  }).addTo(map);
}
function paint(canvas, data, w, h, lut) {
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(w, h);
  const px = new Uint32Array(img.data.buffer);
  for (let i = 0; i < px.length; i++) px[i] = lut[data[i]];
  ctx.putImageData(img, 0, 0);
}

// ---------------------------------------------------------------- data access

const fieldCache = new Map();   // url -> Promise<TypedArray>
let cacheBytes = 0;
function fieldUrl(lead) {
  const q = new URLSearchParams({
    model: S.model, run: S.run, v: meta.v, var: S.vari, product: S.product, window: S.window, lead,
  });
  if (S.product === 'prob') q.set('thr', S.thr);
  if (S.product === 'member') q.set('member', S.member);
  return `api/field?${q}`;
}
function getField(lead) {
  const url = fieldUrl(lead);
  if (fieldCache.has(url)) return fieldCache.get(url);
  const isProb = S.product === 'prob';
  const p = fetch(url).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.arrayBuffer();
  }).then((buf) => {
    cacheBytes += buf.byteLength;
    return isProb ? new Uint8Array(buf) : new Uint16Array(buf);
  });
  p.catch(() => fieldCache.delete(url));
  fieldCache.set(url, p);
  // Keep at most ~300 MB of fields; drop the oldest first.
  if (cacheBytes > 300e6) {
    for (const [k, v] of fieldCache) {
      if (cacheBytes < 200e6 || k === url) break;
      fieldCache.delete(k);
      v.then((a) => { cacheBytes -= a.byteLength; }, () => {});
    }
  }
  return p;
}

async function render() {
  if (!meta) return;
  const token = ++renderToken;
  updateLabels();
  const url = fieldUrl(S.lead);
  let data;
  try { data = await getField(S.lead); } catch (e) { console.error(e); return; }
  if (token !== renderToken) return;
  paint(rainCanvas, data, meta.grid.nx, meta.grid.ny, lutFor());
  current = { url, data, prob: S.product === 'prob' };
  updateReadout();
  if (S.view === 'stamps') renderStamps();
  updatePlumeMarker();
  // Warm the cache for the next frames so stepping and playback stay smooth.
  for (let k = 1; k <= 2; k++) if (S.lead + k < meta.leads) getField(S.lead + k).catch(() => {});
}

// ---------------------------------------------------------------- labels, legend, readout

function updateLabels() {
  const run = refDate();
  const html = `<div class="t">${titleText()}</div>
    <div>Valid ${validText(S.lead)}</div>
    <div class="r">${S.catalog[S.model].label} · run ${fmtFull(run)} · +${S.lead} h</div>`;
  $('info').innerHTML = html;
  $('leadlabel').innerHTML = `<b>+${S.lead} h</b> ${validText(S.lead)}`;
  $('legend').innerHTML = legendHtml(scaleFor(), legendTitle());
  $('varnote').textContent = VAR_NOTE[S.vari] || '';
}

function legendHtml(sc, title) {
  const cells = sc.bounds.map((b, i) => `<div><i style="background:${sc.colors[i]}"></i><span>${b}</span></div>`).join('');
  const ground = sc.ground ? `<div class="gnd"><i style="background:${GROUND_COLOR}"></i><span>to ground</span></div>` : '';
  return `<div class="lt">${title}</div><div class="bar">${ground}${cells}</div>`;
}

function updateAge() {
  const el = $('age');
  if (!meta) { el.textContent = ''; return; }
  const m = S.catalog[S.model];
  const ageMs = Date.now() - refDate().getTime();
  const latest = m.runs[0].id === S.run;
  let txt = `Initialised ${fmtFull(refDate())}, ${fmtAge(ageMs)} ago.`;
  let cls = 'note';
  if (!latest) { txt += ' An newer stored run exists.'; cls = 'note warn'; }
  else if (ageMs / 3600e3 > m.cadence_h + m.delay_h + 0.5) {
    txt += ' A newer run is probably available: fetch it.'; cls = 'note warn';
  }
  el.textContent = txt.replace('An newer', 'A newer'); el.className = cls;
}
setInterval(updateAge, 30e3);

let hoverLatLng = null;
function gridIndex(latlng) {
  const g = meta.grid, p = L.CRS.EPSG3857.project(latlng);
  const i = Math.round((p.x - g.x0) / g.dx), j = Math.round((g.y0 - p.y) / g.dx);
  return (i < 0 || j < 0 || i >= g.nx || j >= g.ny) ? -1 : j * g.nx + i;
}
function fmtValue(raw, prob) {
  if (prob) return raw === 255 ? null : `${raw} %`;
  if (raw === 65535) return null;
  if (isInst()) return raw === GROUND ? 'snow to the ground' : `${raw} m`;
  const mm = raw * vScale();
  return `${mm < 10 ? mm.toFixed(1) : mm.toFixed(0)} ${mmUnit()}`;
}
function updateReadout() {
  const el = $('readout');
  if (!hoverLatLng || !current || S.view !== 'map') { el.hidden = true; return; }
  const idx = gridIndex(hoverLatLng);
  const v = idx < 0 ? null : fmtValue(current.data[idx], current.prob);
  el.hidden = false;
  el.innerHTML = `<b>${v ?? 'outside model domain'}</b> &nbsp;${hoverLatLng.lat.toFixed(3)}° N, ${hoverLatLng.lng.toFixed(3)}° E`;
}
map.on('mousemove', (e) => { hoverLatLng = e.latlng; updateReadout(); });
map.on('mouseout', () => { hoverLatLng = null; updateReadout(); });

// ---------------------------------------------------------------- controls

function seg(id, items, value, onPick) {
  const el = $(id);
  el.innerHTML = '';
  for (const it of items) {
    const b = document.createElement('button');
    b.textContent = it.label; b.disabled = !!it.disabled;
    if (it.value === value) b.className = 'on';
    b.onclick = () => onPick(it.value);
    el.appendChild(b);
  }
}

function buildControls() {
  const cat = S.catalog;
  seg('model', Object.keys(cat).map((m) => ({ value: m, label: cat[m].label.replace('ICON-', '').replace('-EPS', '') + (cat[m].runs.length ? '' : ' (none)') })),
    S.model, (m) => { S.model = m; S.run = null; selectRun(); });
  const runSel = $('run');
  runSel.innerHTML = '';
  cat[S.model].runs.forEach((r, i) => {
    const o = document.createElement('option');
    o.value = r.id;
    o.textContent = `${fmtFull(new Date(r.ref_time))}${i === 0 ? ' (latest stored)' : ''}`;
    runSel.appendChild(o);
  });
  if (S.run) runSel.value = S.run;
  $('empty').hidden = !!meta;
  if (!meta) { $('info').innerHTML = ''; $('legend').innerHTML = ''; $('leadlabel').textContent = ''; updateAge(); return; }

  seg('var', Object.keys(VAR_SHORT).filter((v) => v in meta.variables).map((v) => ({ value: v, label: VAR_BUTTON[v] })),
    S.vari, (v) => { S.vari = v; fitToVariable(); buildControls(); render(); refreshPlume(); });
  seg('window', [1, 3, 6, 24, 48, 72, 96, 120].map((w) => ({ value: w, label: `${w}`, disabled: isInst() || !meta.windows.includes(w) })),
    isInst() ? null : S.window, (w) => { S.window = w; clampLead(); buildControls(); render(); drawPlume(); });
  seg('thr', vThresholds().map((t) => ({ value: t, label: `${t}` })), S.thr,
    (t) => { S.thr = t; buildControls(); render(); });
  $('thrfield').querySelector('label').textContent = isInst() ? 'Limit below (m above sea level)' : `Threshold (mm${S.vari === 'snow' ? ' water equiv.' : ''})`;
  $('product').querySelector('option[value=mean]').disabled = isInst();
  $('product').querySelector('option[value=prob]').textContent = isInst() ? 'Probability below a height' : 'Exceedance probability';
  $('thrfield').hidden = S.product !== 'prob';
  $('memberfield').hidden = S.product !== 'member';
  const ms = $('member');
  if (ms.options.length !== meta.members) {
    ms.innerHTML = '';
    for (let m = 0; m < meta.members; m++) ms.add(new Option(memberName(m), m));
  }
  ms.value = S.member;
  $('product').value = S.product;
  const lead = $('lead');
  lead.min = minLead(); lead.max = meta.leads - 1; lead.value = S.lead;
  updateAge();
}

function clampLead() {
  S.lead = Math.min(Math.max(S.lead, minLead()), meta.leads - 1);
}
// Keep product and threshold valid when the variable (or run) changes.
function fitToVariable() {
  if (isInst() && S.product === 'mean') S.product = 'median';
  const th = vThresholds();
  if (!th.includes(S.thr)) S.thr = isInst() ? 1000 : 5;
  if (!th.includes(S.thr)) S.thr = th[0];
  clampLead();
}

function selectRun() {
  const runs = S.catalog[S.model].runs;
  meta = runs.find((r) => r.id === S.run) || runs[0] || null;
  S.run = meta ? meta.id : null;
  current = null;
  if (meta) {
    if (!(S.vari in meta.variables)) S.vari = Object.keys(meta.variables)[0];
    if (!meta.windows.includes(S.window)) S.window = meta.windows.includes(6) ? 6 : meta.windows[0];
    if (S.member >= meta.members) S.member = 0;
    fitToVariable();
    setupOverlay();
  } else if (rainLayer) { map.removeLayer(rainLayer); rainLayer = null; }
  buildControls();
  render();
  refreshPlume();
}

async function loadCatalog(preferLatest) {
  const r = await fetch('api/runs');
  if (!r.ok) throw new Error(`Run list failed: HTTP ${r.status}`);
  S.catalog = await r.json();
  if (!S.catalog[S.model].runs.length) {
    const other = Object.keys(S.catalog).find((m) => S.catalog[m].runs.length);
    if (other) S.model = other;
  }
  if (preferLatest) S.run = null;
  selectRun();
}

$('run').onchange = (e) => { S.run = e.target.value; selectRun(); };
$('product').onchange = (e) => { S.product = e.target.value; buildControls(); render(); };
$('member').onchange = (e) => { S.member = +e.target.value; render(); };
$('basemap').onchange = (e) => setBasemap(e.target.value);
$('borders').onchange = (e) => (e.target.checked ? borders.addTo(map) : map.removeLayer(borders));
$('opacity').oninput = (e) => {
  S.opacity = e.target.value / 100;
  $('opacityval').textContent = `${e.target.value} %`;
  if (rainLayer) rainLayer.setOpacity(S.opacity);
  if (S.view === 'stamps') renderStamps();
};
$('lead').oninput = (e) => { S.lead = +e.target.value; render(); };
function step(d) {
  if (!meta) return;
  let l = S.lead + d;
  if (l > meta.leads - 1) l = minLead();
  if (l < minLead()) l = meta.leads - 1;
  S.lead = l; $('lead').value = l;
  return render();
}
$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);

// Playback waits for each frame to be drawn, so it never runs ahead of the data.
async function playLoop() {
  while (S.playing) {
    const t0 = performance.now();
    await step(1);
    await new Promise((r) => setTimeout(r, Math.max(0, 350 - (performance.now() - t0))));
  }
}
$('play').onclick = () => {
  S.playing = !S.playing;
  $('play').textContent = S.playing ? '❚❚' : '▶';
  if (S.playing) playLoop();
};
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'SELECT' || e.target.tagName === 'INPUT') return;
  if (e.key === 'ArrowRight') step(1);
  if (e.key === 'ArrowLeft') step(-1);
  if (e.key === ' ') { e.preventDefault(); $('play').click(); }
});

document.querySelectorAll('#view button').forEach((b) => {
  b.onclick = () => setView(b.dataset.v);
});
function setView(v) {
  S.view = v;
  document.querySelectorAll('#view button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
  $('stamps').hidden = v !== 'stamps';
  updateReadout();
  if (v === 'stamps') renderStamps();
}

// ---------------------------------------------------------------- fetch latest run

let fetchTimer = null;
async function pollFetch() {
  const st = await (await fetch('api/fetch')).json();
  const el = $('fetchstatus');
  const last = st.log.length ? st.log[st.log.length - 1].replace(/^\[[\d:]+\]\s*/, '') : '';
  if (st.running) {
    $('fetch').disabled = true;
    $('fetch').textContent = `Fetching ${S.catalog[st.model].label} …`;
    el.className = 'note'; el.textContent = last;
    if (!fetchTimer) fetchTimer = setInterval(pollFetch, 1500);
    return;
  }
  clearInterval(fetchTimer); fetchTimer = null;
  $('fetch').disabled = false; $('fetch').textContent = 'Fetch latest run';
  if (st.returncode === null) return;
  if (st.returncode === 0) {
    el.className = 'note'; el.textContent = last;
    if (st.model === S.model || !meta) { S.model = st.model; await loadCatalog(true); }
    else await loadCatalog(false);
  } else {
    el.className = 'note bad';
    el.textContent = st.returncode === 2 ? last.replace(/^NO DATA:\s*/, '') : `Fetch failed: ${last}`;
  }
}
$('fetch').onclick = async () => {
  await fetch(`api/fetch?model=${S.model}`, { method: 'POST' });
  pollFetch();
};

// ---------------------------------------------------------------- compositing (export, stamps)

// Draw what the map shows onto a canvas of the map's size. Tiles are requested
// with CORS, so the canvas stays readable.
function composite({ rain, scale = 1 }) {
  const el = $('map'), rect = el.getBoundingClientRect();
  const c = document.createElement('canvas');
  c.width = Math.round(rect.width * scale); c.height = Math.round(rect.height * scale);
  const ctx = c.getContext('2d');
  ctx.scale(scale, scale);
  ctx.fillStyle = getComputedStyle(el).backgroundColor;
  ctx.fillRect(0, 0, rect.width, rect.height);
  const draw = (node, alpha = 1) => {
    const r = node.getBoundingClientRect();
    if (!r.width || !r.height) return;
    ctx.globalAlpha = alpha;
    ctx.drawImage(node, r.left - rect.left, r.top - rect.top, r.width, r.height);
    ctx.globalAlpha = 1;
  };
  const tiles = (layer, alpha) => {
    if (!layer || !map.hasLayer(layer)) return;
    layer.getContainer().querySelectorAll('img.leaflet-tile-loaded').forEach((img) => {
      if (img.complete && img.naturalWidth) draw(img, alpha);
    });
  };
  map.getPane('fallback').querySelectorAll('canvas').forEach((cv) => draw(cv));
  tiles(basemap, 1);
  if (rain && rainLayer) { ctx.imageSmoothingEnabled = false; draw(rainCanvas, S.opacity); ctx.imageSmoothingEnabled = true; }
  ctx.filter = 'saturate(0.6)'; tiles(borders, BORDER_OPACITY); ctx.filter = 'none';
  if (rain && S.point) {
    const p = map.latLngToContainerPoint(S.point);
    ctx.beginPath(); ctx.arc(p.x, p.y, 6, 0, 2 * Math.PI);
    ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 2.5; ctx.strokeStyle = '#1c2530'; ctx.stroke();
  }
  return { canvas: c, ctx, width: rect.width, height: rect.height };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath(); ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = 'rgba(255,255,255,.93)'; ctx.fill();
  ctx.strokeStyle = '#d9dee4'; ctx.lineWidth = 1; ctx.stroke();
}

function exportCanvas() {
  const { canvas, ctx, width, height } = composite({ rain: true, scale: 2 });
  const font = (px, bold) => `${bold ? '600 ' : ''}${px}px system-ui, sans-serif`;
  // header
  const lines = [
    [titleText(), font(14, true), '#1c2530'],
    [`Valid ${validText(S.lead)}`, font(13), '#1c2530'],
    [`${S.catalog[S.model].label} · run ${fmtFull(refDate())} · +${S.lead} h`, font(13), '#5b6775'],
  ];
  let w = 0;
  for (const [t, f] of lines) { ctx.font = f; w = Math.max(w, ctx.measureText(t).width); }
  roundRect(ctx, 10, 10, w + 20, 66, 8);
  lines.forEach(([t, f, col], i) => { ctx.font = f; ctx.fillStyle = col; ctx.fillText(t, 20, 30 + i * 18); });
  // legend
  const sc = scaleFor(), cw = 30, gx = sc.ground ? 64 : 0, lw = sc.bounds.length * cw + 20 + gx, ly = height - 78;
  ctx.font = font(11, true);
  const tw = ctx.measureText(legendTitle()).width + 20;
  roundRect(ctx, 10, ly, Math.max(lw, tw), 52, 8);
  ctx.fillStyle = '#1c2530'; ctx.fillText(legendTitle(), 20, ly + 16);
  ctx.font = font(10);
  if (sc.ground) {
    ctx.fillStyle = GROUND_COLOR; ctx.fillRect(20, ly + 23, 50, 12);
    ctx.fillStyle = '#5b6775'; ctx.fillText('to ground', 20, ly + 47);
  }
  ctx.textAlign = 'center';
  sc.bounds.forEach((b, i) => {
    ctx.fillStyle = sc.colors[i]; ctx.fillRect(20 + gx + i * cw, ly + 23, cw, 12);
    ctx.fillStyle = '#5b6775'; ctx.fillText(String(b), 20 + gx + i * cw, ly + 47);
  });
  ctx.textAlign = 'left';
  // attribution
  const attr = 'Basemap © swisstopo · Forecast data: MeteoSwiss · Background: Natural Earth';
  ctx.font = font(11);
  const aw = ctx.measureText(attr).width + 12;
  ctx.fillStyle = 'rgba(255,255,255,.85)'; ctx.fillRect(width - aw, height - 18, aw, 18);
  ctx.fillStyle = '#1c2530'; ctx.fillText(attr, width - aw + 6, height - 5);
  return canvas;
}

$('export').onclick = () => {
  if (!meta) return;
  exportCanvas().toBlob((blob) => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${S.model}_${S.run}_${S.vari}_${S.product}${S.product === 'prob' ? S.thr + 'mm' : ''}${S.product === 'member' ? S.member : ''}_${S.window}h_+${S.lead}h.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }, 'image/png');
};

// ---------------------------------------------------------------- postage stamps

let stampToken = 0;
async function renderStamps() {
  if (!meta) return;
  const token = ++stampToken;
  const g = meta.grid, b = map.getBounds();
  const nw = L.CRS.EPSG3857.project(b.getNorthWest()), se = L.CRS.EPSG3857.project(b.getSouthEast());
  const west = g.x0 - g.dx / 2, north = g.y0 + g.dx / 2;
  const i0 = Math.max(0, Math.floor((nw.x - west) / g.dx)), i1 = Math.min(g.nx, Math.ceil((se.x - west) / g.dx));
  const j0 = Math.max(0, Math.floor((north - nw.y) / g.dx)), j1 = Math.min(g.ny, Math.ceil((north - se.y) / g.dx));
  $('stampshead').innerHTML = `<div class="t">${VAR_SHORT[S.vari]} · all ${meta.members} members${isInst() ? '' : ` · ${S.window} h total`}</div>
    <div>Valid ${validText(S.lead)}</div>
    <div class="r">${S.catalog[S.model].label} · run ${fmtFull(refDate())} · +${S.lead} h · map extent of the main view · click a member to open it on the map</div>
    <div class="legend">${legendHtml(valueScale(), valueLegendTitle())}</div>`;
  const grid = $('stampgrid');
  if (i1 <= i0 || j1 <= j0) { grid.innerHTML = '<p class="note">The current map extent is outside the model domain.</p>'; return; }
  const stride = Math.max(1, Math.ceil((i1 - i0) / 400));
  const q = new URLSearchParams({ model: S.model, run: S.run, v: meta.v, var: S.vari, window: S.window, lead: S.lead, i0, i1, j0, j1, stride });
  const r = await fetch(`api/members?${q}`);
  if (!r.ok || token !== stampToken) return;
  const [m, h, w] = r.headers.get('X-Shape').split(',').map(Number);
  const [ci0, ci1, cj0, cj1] = r.headers.get('X-Crop').split(',').map(Number);
  const data = new Uint16Array(await r.arrayBuffer());
  if (token !== stampToken) return;

  const bg = composite({ rain: false });
  const cw = 440, k = cw / bg.width, ch = Math.round(bg.height * k);
  // where the returned crop sits inside the map view (container pixels)
  const unp = (x, y) => map.latLngToContainerPoint(L.CRS.EPSG3857.unproject(L.point(x, y)));
  const p0 = unp(west + ci0 * g.dx, north - cj0 * g.dx), p1 = unp(west + ci1 * g.dx, north - cj1 * g.dx);
  const lut = lutOf(valueScale());
  const off = document.createElement('canvas');
  if (grid.children.length !== m) {
    grid.innerHTML = '';
    for (let n = 0; n < m; n++) {
      const d = document.createElement('div');
      d.className = 'stamp';
      d.innerHTML = `<canvas></canvas><div class="cap"><b>${memberName(n)}</b><span></span></div>`;
      d.onclick = () => { S.product = 'member'; S.member = n; setView('map'); buildControls(); render(); };
      grid.appendChild(d);
    }
  }
  for (let n = 0; n < m; n++) {
    const sub = data.subarray(n * h * w, (n + 1) * h * w);
    paint(off, sub, w, h, lut);
    const cv = grid.children[n].querySelector('canvas');
    cv.width = cw; cv.height = ch;
    const ctx = cv.getContext('2d');
    ctx.drawImage(bg.canvas, 0, 0, cw, ch);
    ctx.imageSmoothingEnabled = false;
    ctx.globalAlpha = S.opacity;
    ctx.drawImage(off, p0.x * k, p0.y * k, (p1.x - p0.x) * k, (p1.y - p0.y) * k);
    ctx.globalAlpha = 1;
    let max = 0;
    for (let i = 0; i < sub.length; i++) if (sub[i] < GROUND && sub[i] > max) max = sub[i];
    const mm = max * vScale();
    grid.children[n].querySelector('span').textContent = isInst() ? '' : `max ${mm.toFixed(mm < 10 ? 1 : 0)} mm`;
  }
}
map.on('moveend', () => { if (S.view === 'stamps') renderStamps(); });

// ---------------------------------------------------------------- point plume

let pointMarker = null;
let plumeData = null;
map.on('click', (e) => {
  if (!meta) return;
  S.point = e.latlng;
  if (!pointMarker) {
    pointMarker = L.circleMarker(e.latlng, { radius: 6, color: '#1c2530', weight: 2.5, fillColor: '#fff', fillOpacity: 1, interactive: false }).addTo(map);
  } else pointMarker.setLatLng(e.latlng);
  $('plume').hidden = false;
  map.invalidateSize({ pan: false });
  refreshPlume();
});
$('plumeclose').onclick = () => {
  $('plume').hidden = true; S.point = null; plumeData = null; plumeKey = '';
  if (pointMarker) { map.removeLayer(pointMarker); pointMarker = null; }
  map.invalidateSize({ pan: false });
};

// Swiss LV95 coordinates from WGS84 (swisstopo's approximate formulas, ~1 m).
function toLV95(lat, lon) {
  const p = (lat * 3600 - 169028.66) / 10000, l = (lon * 3600 - 26782.5) / 10000;
  return {
    e: 2600072.37 + 211455.93 * l - 10938.51 * l * p - 0.36 * l * p * p - 44.54 * l ** 3,
    n: 1200147.07 + 308807.95 * p + 3745.25 * l * l + 76.63 * p * p - 194.56 * l * l * p + 119.79 * p ** 3,
  };
}
// Real terrain height from swisstopo's height service (Switzerland only).
async function swissHeight(latlng) {
  try {
    const { e, n } = toLV95(latlng.lat, latlng.lng);
    const r = await fetch(`https://api3.geo.admin.ch/rest/services/height?easting=${e.toFixed(1)}&northing=${n.toFixed(1)}&sr=2056`);
    if (!r.ok) return null;
    const h = parseFloat((await r.json()).height);
    return Number.isFinite(h) ? Math.round(h) : null;
  } catch (e) { return null; }
}

// The panel always shows the selected precipitation type, snow, and the
// snowfall limit for the clicked point.
function plumeVars() {
  const has = (v) => v in meta.variables;
  const main = isInst() ? (has('total') ? 'total' : Object.keys(meta.variables)[0]) : S.vari;
  const list = [main];
  if (has('snow') && main !== 'snow') list.push('snow');
  if (has('snowlimit')) list.push('snowlimit');
  return list;
}

let plumeKey = '';
async function refreshPlume() {
  if (!S.point || !meta) return;
  const vars = plumeVars(), pt = S.point;
  const key = [S.model, S.run, meta.v, pt.lat, pt.lng, vars.join()].join('|');
  if (key === plumeKey && plumeData) { drawPlume(); return; }
  plumeKey = key;
  $('plumetitle').textContent = `${pt.lat.toFixed(3)}° N, ${pt.lng.toFixed(3)}° E`;
  const get = (v) => fetch(`api/point?${new URLSearchParams({ model: S.model, run: S.run, v: meta.v, var: v, lat: pt.lat, lon: pt.lng })}`).then((r) => r.json());
  const [real, ...res] = await Promise.all([swissHeight(pt), ...vars.map(get)]);
  if (key !== plumeKey) return;
  plumeData = res[0].inside ? { vars, data: Object.fromEntries(vars.map((v, i) => [v, res[i]])), terrain: res[0].terrain_m ?? null, real } : null;
  drawPlume();
}

function quantile(sorted, q) {
  const pos = q * (sorted.length - 1), lo = Math.floor(pos), hi = Math.min(lo + 1, sorted.length - 1);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function niceMax(v) {
  const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000];
  for (const s of steps) if (v <= s * 5) return { max: Math.ceil(v / s) * s || s, step: s };
  return { max: v, step: v / 4 };
}

function seriesStats(series, t0, n) {
  // series[m][t] -> per lead: p10, median, p90, min, max
  const out = { p10: [], med: [], p90: [], min: [], max: [], ground: [] };
  for (let t = 0; t < n; t++) {
    if (t < t0) { for (const k in out) out[k].push(null); continue; }
    // null (snowfall limit: snow to the ground) ranks below every value; a
    // quantile that reaches into those members is itself "to ground" (null).
    const col = series.map((s) => (s[t] === null ? -1 : s[t])).sort((a, b) => a - b);
    const qq = (q) => (col[Math.floor(q * (col.length - 1))] < 0 ? null : quantile(col, q));
    out.p10.push(qq(0.1)); out.med.push(qq(0.5)); out.p90.push(qq(0.9));
    const def = col.filter((v) => v >= 0);
    out.min.push(def.length ? def[0] : null); out.max.push(def.length ? def[def.length - 1] : null);
    out.ground.push(col.length - def.length);
  }
  return out;
}

const plumeCharts = [];
function drawPlume() {
  plumeCharts.length = 0;
  const body = $('plumebody');
  body.innerHTML = '';
  $('plumesub').textContent = meta ? `${S.catalog[S.model].label} · run ${fmtFull(refDate())}` : '';
  if (!S.point) return;
  if (!plumeData) {
    $('plumeelev').textContent = '';
    body.innerHTML = '<h3>This point is outside the model domain.</h3>';
    return;
  }
  const { terrain, real } = plumeData;
  const elev = [];
  if (real !== null) elev.push(`<b>${real} m</b> above sea level (swisstopo)`);
  if (terrain !== null) elev.push(real !== null ? `model terrain ${terrain} m` : `<b>${terrain} m</b> above sea level (model terrain)`);
  $('plumeelev').innerHTML = elev.join(' · ');

  const add = (title, series, t0, unit, inst, refLines) => {
    const h = document.createElement('h3'); h.textContent = title;
    const c = document.createElement('div'); c.className = 'chart';
    body.append(h, c);
    plumeCharts.push(lineChart(c, series, t0, series[0].length, unit, inst, refLines));
  };
  const w = S.window;
  for (const v of plumeData.vars) {
    const d = plumeData.data[v];
    if (!d || !d.inside) continue;
    if (d.kind === 'instant') {
      const lines = [];
      if (terrain !== null) lines.push({ value: terrain, label: `model terrain ${terrain} m` });
      if (real !== null && (terrain === null || Math.abs(real - terrain) > 50)) lines.push({ value: real, label: `this point ${real} m` });
      add('Snowfall limit (m above sea level)', d.val, 0, 'm', true, lines);
      const note = document.createElement('p'); note.className = 'note';
      note.textContent = 'Snow reaches this point when the limit is below its height. Gaps in the lines: snow down to the ground.';
      body.append(note);
      continue;
    }
    const unit = v === 'snow' ? 'mm w.e.' : 'mm';
    const acc = d.acc_mm;
    const rolling = acc.map((a) => a.map((x, t) => (t < w ? null : Math.max(0, x - a[t - w]))));
    add(`${VAR_SHORT[v]} per ${w} h (${unit}), by end of period`, rolling, w, unit);
    add(`${VAR_SHORT[v]} accumulated since run start (${unit}${v === 'snow' ? ', about cm of fresh snow' : ''})`, acc, 0, unit);
  }
  updatePlumeMarker();
}

function lineChart(host, series, t0, n, unit, inst = false, refLines = []) {
  const W = 412, H = 170, m = { l: 34, r: 8, t: 8, b: 30 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const st = seriesStats(series, t0, n);
  const top = Math.max(1, ...st.max.filter((v) => v !== null), ...refLines.map((r) => r.value * 1.08));
  const { max: ymax, step: ystep } = niceMax(top * 1.02);
  const x = (t) => m.l + (t / (n - 1)) * iw, y = (v) => m.t + ih - (v / ymax) * ih;
  const path = (arr) => {
    let d = '', pen = false;
    arr.forEach((v, t) => { if (v === null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(t).toFixed(1)},${y(v).toFixed(1)}`; pen = true; });
    return d;
  };
  let svg = `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">`;
  // grid and y axis
  for (let v = 0; v <= ymax + 1e-9; v += ystep) {
    svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" stroke="${v === 0 ? '#9aa3ab' : '#e6e9ed'}"/>`
      + `<text x="${m.l - 5}" y="${y(v) + 3}" text-anchor="end">${v}</text>`;
  }
  // x axis: local-time ticks (midnights for long runs, every 6 h for short ones)
  const every = n > 60 ? 24 : 6;
  for (let t = 0; t < n; t++) {
    const d = validDate(t), p = parts(d);
    if (+p.minute !== 0 || +p.hour % every !== 0) continue;
    const mid = +p.hour === 0;
    svg += `<line x1="${x(t)}" x2="${x(t)}" y1="${m.t}" y2="${m.t + ih + (mid ? 16 : 4)}" stroke="${mid ? '#cfd5db' : '#e6e9ed'}"/>`;
    if (every === 6) svg += `<text x="${x(t)}" y="${m.t + ih + 13}" text-anchor="middle">${p.hour}</text>`;
    if (mid && x(t) < W - m.r - 30) svg += `<text x="${x(t) + 3}" y="${m.t + ih + (every === 6 ? 25 : 14)}">${p.weekday} ${p.day}.${p.month}.</text>`;
  }
  // 10-90 % band
  // (one polygon per unbroken stretch where both percentiles are defined)
  let run = [];
  const flush = () => {
    if (run.length > 1) svg += `<path d="M${run.map((t) => `${x(t).toFixed(1)},${y(st.p90[t]).toFixed(1)}`).join('L')}L${run.slice().reverse().map((t) => `${x(t).toFixed(1)},${y(st.p10[t]).toFixed(1)}`).join('L')}Z" fill="rgba(74,127,181,.25)"/>`;
    run = [];
  };
  for (let t = 0; t <= n; t++) {
    if (t < n && st.p10[t] !== null && st.p90[t] !== null) run.push(t); else flush();
  }
  series.forEach((s, i) => { if (i) svg += `<path d="${path(s)}" fill="none" stroke="rgba(74,127,181,.55)" stroke-width="1"/>`; });
  svg += `<path d="${path(series[0])}" fill="none" stroke="#b8621b" stroke-width="1.5" stroke-dasharray="4 3"/>`;
  svg += `<path d="${path(st.med)}" fill="none" stroke="#163a66" stroke-width="2.5" stroke-linejoin="round"/>`;
  refLines.forEach((r, i) => {
    svg += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(r.value)}" y2="${y(r.value)}" stroke="#2f7d3b" stroke-width="1.5" stroke-dasharray="${i ? '2 3' : '7 3'}"/>`
      + `<text x="${i ? m.l + 4 : W - m.r - 3}" y="${y(r.value) - 4}" text-anchor="${i ? 'start' : 'end'}" style="fill:#2f7d3b;font-weight:600">${r.label}</text>`;
  });
  svg += `<line class="now" y1="${m.t}" y2="${m.t + ih}" stroke="#1c2530" stroke-width="1"/>`;
  svg += `<line class="cross" y1="${m.t}" y2="${m.t + ih}" stroke="#5b6775" stroke-dasharray="2 2" visibility="hidden"/>`;
  svg += '</svg><div class="tip" hidden></div>';
  host.innerHTML = svg;
  const el = host.querySelector('svg'), tip = host.querySelector('.tip'), cross = el.querySelector('.cross');
  const leadAt = (ev) => {
    const r = el.getBoundingClientRect();
    const t = Math.round(((ev.clientX - r.left) / r.width * W - m.l) / iw * (n - 1));
    return Math.min(n - 1, Math.max(t0, t));
  };
  const f = (v) => (v === null ? (inst ? 'ground' : '–') : inst || v >= 10 ? v.toFixed(0) : v.toFixed(1));
  el.onmousemove = (ev) => {
    const t = leadAt(ev), d = validDate(t);
    cross.setAttribute('x1', x(t)); cross.setAttribute('x2', x(t)); cross.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.innerHTML = `<b>${fmtDay(d)} ${fmtTime(d)}</b> (+${t} h)<br>Median <b>${f(st.med[t])}</b> ${unit}<br>10–90 %: ${f(st.p10[t])}–${f(st.p90[t])}<br>Min–max: ${f(st.min[t])}–${f(st.max[t])}<br>Control: ${f(series[0][t])}${inst ? `<br>To ground: ${st.ground[t]} of ${series.length} members` : ''}`;
    const left = x(t) / W * host.clientWidth;
    tip.style.left = left > host.clientWidth / 2 ? `${left - tip.offsetWidth - 8}px` : `${left + 8}px`;
  };
  el.onmouseleave = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); };
  el.onclick = (ev) => { S.lead = Math.max(minLead(), leadAt(ev)); $('lead').value = S.lead; render(); };
  return { now: el.querySelector('.now'), x };
}
function updatePlumeMarker() {
  for (const c of plumeCharts) { c.now.setAttribute('x1', c.x(S.lead)); c.now.setAttribute('x2', c.x(S.lead)); }
}

// ---------------------------------------------------------------- start

$('opacityval').textContent = `${$('opacity').value} %`;
setBasemap($('basemap').value);
borders.addTo(map);
loadCatalog(true).then(pollFetch).catch((e) => {
  $('empty').hidden = false;
  $('empty').querySelector('.card').innerHTML = `<h2>Cannot load the run list</h2><p>${e.message}. Is <code>app.py</code> still running?</p>`;
});
