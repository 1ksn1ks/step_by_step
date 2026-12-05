// The address bar follows the current view. The path is the open topic's
// id (/ for the default). Camera and feed live in the hash
// (#feed&map=zoom/lat/lng/bearing/pitch). An open post uses the same
// query placeUrl() builds (place, topic, payer, n, at). replaceState only
// — historyLayers.js owns Back and reads history.state, so that state is
// always passed through.

import { isTopicId, startPath } from './installtarget.js';

export function parseHash(hash) {
  const raw = String(hash == null ? location.hash : hash).replace(/^#/, '');
  if (!raw) return { feed: false, map: null };
  const parts = raw.split('&');
  const feed = parts.includes('feed');
  const mapPart = parts.find((part) => part.startsWith('map='));
  if (!mapPart) return { feed, map: null };
  const bits = mapPart.slice(4).split('/');
  if (bits.length < 5) return { feed, map: null };
  const zoom = Number(bits[0]);
  const lat = Number(bits[1]);
  const lng = Number(bits[2]);
  const bearing = Number(bits[3]);
  const pitch = Number(bits[4]);
  if (![zoom, lat, lng, bearing, pitch].every(Number.isFinite)) return { feed, map: null };
  // Latitude off the globe is not a camera. Longitude wraps into -180..180.
  // Zoom and pitch stay inside the map (-2..19, 0..75) so jumpTo can take them.
  if (lat < -90 || lat > 90) return { feed, map: null };
  let wrappedLng = lng % 360;
  if (wrappedLng > 180) wrappedLng -= 360;
  else if (wrappedLng < -180) wrappedLng += 360;
  return {
    feed,
    map: {
      zoom: Math.min(19, Math.max(-2, zoom)),
      lat,
      lng: wrappedLng,
      bearing,
      pitch: Math.min(75, Math.max(0, pitch)),
    },
  };
}

export function buildHash({ map, feed } = {}) {
  const parts = [];
  if (feed) parts.push('feed');
  if (map && [map.zoom, map.lat, map.lng, map.bearing, map.pitch].every((n) => Number.isFinite(Number(n)))) {
    parts.push([
      'map=' + Number(map.zoom).toFixed(2),
      Number(map.lat).toFixed(5),
      Number(map.lng).toFixed(5),
      String(Math.round(Number(map.bearing))),
      String(Math.round(Number(map.pitch))),
    ].join('/'));
  }
  return parts.length ? '#' + parts.join('&') : '';
}

// While iPhone is about to save the page for Add to Home Screen, the address
// stays the clean start path. Camera, feed, post and topic writers all go
// through setUrl, so they wait. Each field they pass is kept, and the last
// value wins. The next tap in the page writes that once, after the tap
// finishes. Safari's Share button is browser chrome and does not fire this.
let urlWritesPaused = false;
let pendingUrl = null;

function resumeUrlWrites() {
  urlWritesPaused = false;
  const pending = pendingUrl;
  pendingUrl = null;
  if (pending) setUrl(pending);
}

export function pauseUrlWrites() {
  if (urlWritesPaused) return;
  urlWritesPaused = true;
  window.addEventListener('pointerdown', () => {
    queueMicrotask(resumeUrlWrites);
  }, { capture: true, once: true });
}

// path, hash, and query replace only what the caller passes. An unchanged
// address is left alone, so this does not add a Back entry.
export function setUrl({ path, hash, query } = {}) {
  if (urlWritesPaused) {
    if (!pendingUrl) pendingUrl = {};
    if (path !== undefined) pendingUrl.path = path;
    if (hash !== undefined) pendingUrl.hash = hash;
    if (query !== undefined) pendingUrl.query = query;
    return;
  }
  const url = new URL(location.href);
  if (path !== undefined) url.pathname = path || '/';
  if (hash !== undefined) url.hash = hash || '';
  if (query !== undefined) url.search = query || '';
  const next = url.pathname + url.search + url.hash;
  const now = location.pathname + location.search + location.hash;
  if (next === now) return;
  history.replaceState(history.state, '', next);
}

// The open topic, as an id. The default topic is /. A name or slug is never
// written here; startPath already maps the default id to /. A leftover
// ?topic= (older links such as /?topic=0.0.X) is removed with the path,
// unless a post popup is open — a place param owns that topic key. Every
// other param, the hash and history.state stay. replaceState only.
export function writeTopicPath(topicId) {
  const id = String(topicId || '').trim();
  if (!isTopicId(id)) return;
  const path = startPath(id);
  const params = new URLSearchParams(location.search);
  if (params.has('place') || !params.has('topic')) {
    setUrl({ path });
    return;
  }
  params.delete('topic');
  const search = params.toString();
  setUrl({ path, query: search ? '?' + search : '' });
}

export function writeMapCamera(camera) {
  const now = parseHash();
  setUrl({ hash: buildHash({ map: camera, feed: now.feed }) });
}

export function writeFeed(open) {
  const now = parseHash();
  setUrl({ hash: buildHash({ map: now.map, feed: !!open }) });
}

// Same keys placeUrl() sets, on the current page. Other query params stay.
export function setPlaceQuery(place) {
  if (!place) return;
  const params = new URLSearchParams(location.search);
  params.set('place', place.kind === 'polygon' ? 'polygon' : 'marker');
  if (place.topic) params.set('topic', String(place.topic));
  if (place.payer) params.set('payer', String(place.payer));
  else params.delete('payer');
  if (place.number != null && String(place.number) !== '') params.set('n', String(place.number));
  else params.delete('n');
  if (place.at) params.set('at', String(place.at));
  else params.delete('at');
  const search = params.toString();
  setUrl({ query: search ? '?' + search : '' });
}

// Drops the place keys. topic stays when the path is empty, because that
// query is then the community the page loaded. A path already names it.
export function clearPlaceQuery() {
  const params = new URLSearchParams(location.search);
  if (!params.has('place')) return;
  params.delete('place');
  params.delete('payer');
  params.delete('n');
  params.delete('at');
  const pathTopic = location.pathname.split('/').filter(Boolean)[0];
  if (pathTopic) params.delete('topic');
  const search = params.toString();
  setUrl({ query: search ? '?' + search : '' });
}
