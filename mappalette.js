import { map } from "./map.js";

// Classic is the hosted Liberty style with no paint changes.
// A later palette is one entry: name plus a paint(layer) function.
const MAJOR = new Set(["motorway", "trunk", "primary", "link"]);
const MID = new Set(["secondary", "tertiary"]);
const MINOR = new Set(["minor", "service", "track", "path", "pedestrian", "street", "street_limited"]);
const RAIL = new Set(["rail", "transit"]);

const BUILDING_HEIGHT = [
  "interpolate", ["linear"], ["get", "render_height"],
  0, "#A3B6CE",
  30, "#8FA9C5",
  100, "#7391B6",
];

function isClassGet(node) {
  return Array.isArray(node) && node[0] === "get" && node[1] === "class";
}

// Classes a filter includes. An exclusion match (output false) adds nothing.
function selectedClasses(filter) {
  const out = new Set();
  walk(filter);
  return out;

  function walk(node) {
    if (!Array.isArray(node) || !node.length) return;
    const op = node[0];
    if (op === "==" && isClassGet(node[1]) && typeof node[2] === "string") {
      out.add(node[2]);
      return;
    }
    if (op === "match" && isClassGet(node[1])) {
      let i = 2;
      while (i < node.length - 1) {
        const label = node[i];
        const output = node[i + 1];
        const names = typeof label === "string"
          ? [label]
          : (Array.isArray(label) && label.every((item) => typeof item === "string") ? label : null);
        if (!names || (output !== true && output !== false)) {
          i += 1;
          continue;
        }
        if (output === true) {
          for (const name of names) out.add(name);
        }
        i += 2;
      }
      return;
    }
    for (const child of node) walk(child);
  }
}

function only(classes, bucket) {
  if (!classes.size) return false;
  for (const name of classes) {
    if (!bucket.has(name)) return false;
  }
  return true;
}

// The style names outline layers with "casing". The class comes from the filter.
function sagePaint(layer) {
  const type = layer.type;
  const sourceLayer = layer["source-layer"] || "";
  const classes = selectedClasses(layer.filter);
  const casing = typeof layer.id === "string" && layer.id.includes("casing");

  if (type === "background") return [["background-color", "#82A38D"]];
  if (type === "raster" && layer.source === "ne2_shaded") return [["raster-opacity", 0.5]];

  if (type === "fill" && sourceLayer === "park") return [["fill-color", "#8AAE94"]];
  if (type === "fill" && (sourceLayer === "landcover" || sourceLayer === "landuse")) {
    if (only(classes, new Set(["grass", "park"]))) return [["fill-color", "#8AAE94"]];
    if (only(classes, new Set(["wood", "forest"]))) return [["fill-color", "#6C9580"]];
    if (only(classes, new Set(["farmland"]))) return [["fill-color", "#93A585"]];
  }
  if (type === "fill" && sourceLayer === "landuse") {
    if (only(classes, new Set(["residential", "suburb", "neighbourhood"]))) {
      return [["fill-color", "#B4BCCB"]];
    }
    // landuse track is the sports ground drawn with pitch, not a road.
    if (only(classes, new Set(["pitch", "sport", "track"]))) return [["fill-color", "#7FA98C"]];
  }
  if (type === "fill" && sourceLayer === "water") return [["fill-color", "#449FB9"]];
  if (type === "line" && sourceLayer === "waterway") return [["line-color", "#5DB2CB"]];

  if (type === "line" && sourceLayer === "transportation") {
    if (only(classes, RAIL)) return [["line-color", "#8D98AA"]];
    if (only(classes, MAJOR)) return [["line-color", casing ? "#C9C2A6" : "#E8E2C8"]];
    if (only(classes, MID)) return [["line-color", casing ? "#C4C8CE" : "#E6E6E2"]];
    if (only(classes, MINOR)) return [["line-color", casing ? "#C4C8CE" : "#D9DCE0"]];
    // A ramp layer with no class is painted on top of the classed roads.
    if (!classes.size) return [["line-color", casing ? "#C9C2A6" : "#E8E2C8"]];
  }

  if (sourceLayer === "building" && type === "fill") {
    return [["fill-color", "#8FA9C5"], ["fill-outline-color", "#98ABC4"]];
  }
  if (sourceLayer === "building" && type === "fill-extrusion") {
    return [["fill-extrusion-color", BUILDING_HEIGHT]];
  }

  if (type === "symbol" && sourceLayer === "place") {
    return [["text-color", "#FFFFFF"], ["text-halo-color", "#0A121E"]];
  }
  if (type === "symbol" && sourceLayer === "transportation_name" && layer.paint && Object.prototype.hasOwnProperty.call(layer.paint, "text-color")) {
    return [["text-color", "#FFFFFF"], ["text-halo-color", "#0A121E"]];
  }
  return null;
}

export const PALETTES = [
  { name: "Classic", paint: null },
  {
    name: "Sage",
    paint: sagePaint,
    credit: 'Sage colors after <a href="https://world.nenaj.at/" target="_blank" rel="noopener">nenaj.at</a> / <a href="https://tiny.london/" target="_blank" rel="noopener">tiny.london</a>',
  },
];

const STORAGE_KEY = "mapPalette";
const originals = new Map();

function readName() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (PALETTES.some((palette) => palette.name === saved)) return saved;
  } catch {
    // Storage can be blocked. Sage is the default.
  }
  return "Sage";
}

function clonePaint(value) {
  if (value == null || typeof value !== "object") return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function styleNotReady(err) {
  return !!(err && typeof err.message === "string" && err.message.indexOf("not done loading") !== -1);
}

function remember(id, prop) {
  const key = id + "\0" + prop;
  if (originals.has(key)) return;
  try {
    originals.set(key, clonePaint(map.getPaintProperty(id, prop)));
  } catch (err) {
    if (styleNotReady(err)) throw err;
    originals.set(key, undefined);
  }
}

function restoreOriginals() {
  for (const [key, value] of originals) {
    if (value === undefined) continue;
    const cut = key.indexOf("\0");
    const id = key.slice(0, cut);
    const prop = key.slice(cut + 1);
    if (!map.getLayer(id)) continue;
    try {
      map.setPaintProperty(id, prop, value);
    } catch (err) {
      if (styleNotReady(err)) throw err;
    }
  }
}

// One idle retry if this call threw because the style was not ready yet.
let idleRetryArmed = false;

function armIdleRetry() {
  if (idleRetryArmed) return;
  idleRetryArmed = true;
  map.once("idle", () => {
    idleRetryArmed = false;
    applyPalette(currentName, true);
  });
}

// Sage's credit rides on one source the attribution control already reads.
// Classic puts that source's own text back, so the style credits stay as they were.
let creditSourceId = "";

function creditSource() {
  if (creditSourceId) {
    try {
      const pinned = map.getSource(creditSourceId);
      if (pinned) return pinned;
    } catch {
      creditSourceId = "";
    }
  }
  const managers = map.style && map.style.tileManagers;
  if (!managers) return null;
  const preferred = managers.openmaptiles;
  const manager = (preferred && (preferred.used || preferred.usedForTerrain) && preferred)
    || Object.values(managers).find((item) => item && (item.used || item.usedForTerrain));
  const chosen = manager || preferred;
  if (!chosen || typeof chosen.getSource !== "function") return null;
  const source = chosen.getSource();
  if (!source) return null;
  creditSourceId = chosen.id || "openmaptiles";
  return source;
}

function stripCredits(text) {
  let out = text || "";
  for (const palette of PALETTES) {
    if (!palette.credit || !out.includes(palette.credit)) continue;
    const at = out.indexOf(palette.credit);
    const before = out.slice(0, at).replace(/\s*\|\s*$/, "");
    const after = out.slice(at + palette.credit.length).replace(/^\s*\|\s*/, "");
    out = [before, after].filter(Boolean).join(" | ");
  }
  return out;
}

function refreshAttribution() {
  const controls = map._controls;
  if (!controls) return;
  for (const control of controls) {
    if (control && typeof control._updateAttributions === "function") {
      control._updateAttributions();
    }
  }
}

function showCredit(credit) {
  let source = null;
  try {
    source = creditSource();
  } catch {
    return;
  }
  if (!source) return;
  const base = stripCredits(typeof source.attribution === "string" ? source.attribution : "");
  const next = credit ? (base ? base + " | " + credit : credit) : base;
  if ((source.attribution || "") !== next) source.attribution = next;
  refreshAttribution();
}

function applyPalette(name, retried) {
  const palette = PALETTES.find((item) => item.name === name) || PALETTES[0];
  showCredit(palette.credit);
  try {
    const style = map.getStyle();
    const layers = style && Array.isArray(style.layers) ? style.layers : [];
    if (!layers.length) return;
    if (!palette.paint) {
      restoreOriginals();
      return;
    }
    for (const layer of layers) {
      if (!layer || !layer.id || !map.getLayer(layer.id)) continue;
      let pairs = null;
      try {
        pairs = palette.paint(layer);
      } catch {
        pairs = null;
      }
      if (!pairs) continue;
      for (const [prop, value] of pairs) {
        remember(layer.id, prop);
        try {
          map.setPaintProperty(layer.id, prop, value);
        } catch (err) {
          if (styleNotReady(err)) throw err;
        }
      }
    }
  } catch {
    if (!retried) armIdleRetry();
  }
}

function showName(name) {
  const first = document.getElementById("map-palette-value");
  const second = document.getElementById("map-palette-value2");
  if (first) first.textContent = name;
  if (second) second.textContent = name;
}

let currentName = readName();

function setPalette(name) {
  const found = PALETTES.find((palette) => palette.name === name) || PALETTES[0];
  currentName = found.name;
  try {
    localStorage.setItem(STORAGE_KEY, currentName);
  } catch {
    // The button still switches for this visit.
  }
  showName(currentName);
  applyPalette(currentName);
}

const toggle = document.getElementById("toggle-map-palette");
if (toggle) {
  toggle.addEventListener("click", () => {
    const index = PALETTES.findIndex((palette) => palette.name === currentName);
    const next = PALETTES[(index + 1) % PALETTES.length];
    setPalette(next.name);
  });
}

showName(currentName);
map.on("style.load", () => {
  applyPalette(currentName);
});
map.on("load", () => {
  applyPalette(currentName);
});
map.on("sourcedata", (event) => {
  if (!event || event.sourceDataType !== "metadata") return;
  const palette = PALETTES.find((item) => item.name === currentName) || PALETTES[0];
  showCredit(palette.credit);
});
applyPalette(currentName);
