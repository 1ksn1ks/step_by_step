// Opens one marker or polygon from a notification link:
//   https://onlyonhbar.com/0.0.1?place=marker&topic=0.0.1&payer=0.0.2&n=4&at=lng,lat
// The path is the topic Meritocracy loads. place, payer, n, and at pick the pin.
// An installed Meritocracy window is the handler for that address
// (manifest launch_handler: navigate-existing). A normal browser visit
// uses the same address.

import maplibregl from 'maplibre-gl';
import { map } from './map.js';
import { geojson, polygons, currentUfoModelInGLTF } from './letall.js';
import { activeMarkerPopups } from './marker.js';
import { activePolygonPopups, addPolygonWithImageFill } from './polygons.js';
import { updateClusters, index } from './marker.js';
import { processTopicMessages, allLoadedMessages, markerPopupNode, polygonPopupNode } from './processallmessages.js';
import { animateMapTo } from './animatemapto.js';
import { popupSideFor } from './popupside.js';
import { applyAllStyles } from './loadprofilepopup.js';
import { CloseALL, changePopupState, closeTransientMapUI } from './cssLogic.js';
import { scene } from './threejs.js';
import { toast } from './toast.js';
import { ringCenter, zoomForPolygon } from './polygonframe.js';
import { setTimeFilterFor, timeFilterFor } from './timefilter.js';
import { handleAllMessages, mapLoadSerial, mapLoadSettled } from './handleallmessages.js';

let opening = false;

function readPlace(href) {
  let url;
  try {
    url = new URL(href);
  } catch (err) {
    return null;
  }
  const kind = url.searchParams.get('place');
  if (kind !== 'marker' && kind !== 'polygon') return null;
  const topic = (url.searchParams.get('topic') || '').trim();
  const payer = (url.searchParams.get('payer') || '').trim();
  const number = (url.searchParams.get('n') || '').trim();
  const at = (url.searchParams.get('at') || '').split(',').map((part) => Number(part.trim()));
  const point = at.length >= 2 && at.slice(0, 2).every((n) => Number.isFinite(n)) ? [at[0], at[1]] : null;
  if (!topic && !point) return null;
  return { kind, topic, payer, number, point, key: url.search };
}

function sameId(a, b) {
  return String(a ?? '') === String(b ?? '');
}

function findMarker(place) {
  return geojson.features.find((feature) => {
    if (place.topic && !sameId(feature.topicId, place.topic)) return false;
    if (place.payer && !sameId(feature.payer, place.payer)) return false;
    if (place.number && !sameId(feature.msgNumber, place.number)) return false;
    return Boolean(place.topic || place.number);
  });
}

function findPolygon(place) {
  return polygons.find((polygon) => {
    if (place.topic && !sameId(polygon.topicId, place.topic)) return false;
    if (place.payer && !sameId(polygon.payer, place.payer)) return false;
    if (place.number && !sameId(polygon.msgNumber, place.number)) return false;
    return Boolean(place.topic || place.number);
  });
}

// A marker is a point, so it keeps one close zoom. Polygon zoom lives in
// polygonframe.js and is shared with the popup number.
export const MARKER_ZOOM = 18;

function hideModel() {
  if (currentUfoModelInGLTF) {
    scene.remove(currentUfoModelInGLTF);
    const crosshair = document.getElementById('crosshair');
    if (crosshair) crosshair.style.display = 'none';
  }
}

function showPopup(lngLat, content, list, zoom) {
  closeTransientMapUI();
  CloseALL();
  const popup = new maplibregl.Popup({ focusAfterOpen: false, anchor: popupSideFor(map, lngLat) })
    .setLngLat(lngLat)
    .setDOMContent(content)
    .addTo(map);
  popup.on('close', () => {
    changePopupState(false);
    if (currentUfoModelInGLTF) {
      scene.add(currentUfoModelInGLTF);
      const crosshair = document.getElementById('crosshair');
      if (crosshair) crosshair.style.display = 'block';
    }
  });
  list.push(popup);
  changePopupState(true);
  applyAllStyles();
  hideModel();
  animateMapTo(map, lngLat, zoom);
}

async function ensureTopic(topicId) {
  if (!topicId) return;
  if (allLoadedMessages.some((entry) => sameId(entry.topicId, topicId))) return;
  const before = polygons.length;
  await processTopicMessages(topicId);
  if (geojson.features.length > 0) {
    index.load(geojson.features);
    updateClusters();
  }
  for (let i = before; i < polygons.length; i++) {
    addPolygonWithImageFill(map, polygons[i]);
  }
}

// The post is older than the filter, so the map never drew it. All draws
// it for this visit only: a reload still has the saved range, or Last 30
// days when nothing was saved. The chip's listener reloads the map; when
// the feed is covering and that listener leaves the map alone, load the
// topic here. Wait until that load's drawings are in, the same promise
// handleAllMessages settles.
async function revealOlder(topic) {
  if (!topic || timeFilterFor(topic) === 'all') return false;
  const serial = mapLoadSerial();
  setTimeFilterFor(topic, 'all', undefined, { persist: false });
  toast.info('Showing All time to open this post');
  if (mapLoadSerial() === serial) await handleAllMessages(topic, { keepView: true });
  else await mapLoadSettled();
  return true;
}

// 'shown' is a popup or the fly a found polygon already did. 'absent'
// means the post is not drawn yet, so a narrower filter can still be widened.
function openMarker(place) {
  const marker = findMarker(place);
  const lngLat = (marker && marker.geometry && marker.geometry.coordinates) || place.point;
  const card = marker && marker.properties && markerPopupNode(marker.properties, marker);
  if (card && lngLat) {
    showPopup(lngLat, card, activeMarkerPopups, MARKER_ZOOM);
    return 'shown';
  }
  return marker ? 'found' : 'absent';
}

function openPolygon(place) {
  const polygon = findPolygon(place);
  const lngLat = (polygon && ringCenter(polygon)) || place.point;
  const zoom = polygon ? zoomForPolygon(polygon) : 8;
  const card = polygon && polygonPopupNode(polygon);
  if (card && lngLat) {
    showPopup(lngLat, card, activePolygonPopups, zoom);
    return 'shown';
  }
  if (polygon && lngLat) {
    animateMapTo(map, lngLat, zoom);
    return 'shown';
  }
  return polygon ? 'found' : 'absent';
}

export async function openLinkedPlace(href) {
  const place = readPlace(href || window.location.href);
  if (!place || opening) return;
  opening = true;
  try {
    // Markers have no area, so they can fly immediately. A polygon's zoom
    // depends on the ring, which is only known once that topic is loaded.
    if (place.kind === 'marker' && place.point) animateMapTo(map, place.point, MARKER_ZOOM);
    if (place.topic) {
      toast.info(place.kind === 'polygon' ? 'Opening polygon…' : 'Opening marker…');
      await ensureTopic(place.topic);
    }
    const open = place.kind === 'polygon' ? openPolygon : openMarker;
    let status = open(place);
    if (status === 'absent' && await revealOlder(place.topic)) status = open(place);
    if (status === 'shown') return;
    if (status === 'absent' && place.kind === 'polygon' && place.point) {
      animateMapTo(map, place.point, 8);
      return;
    }
    if (place.point) return;
    toast.error(place.kind === 'polygon' ? 'That polygon is not on this topic.' : 'That marker is not on this topic.');
  } catch (err) {
    console.error('Open place failed:', err);
    toast.error('Could not open that place.');
  } finally {
    opening = false;
  }
}

// Back/Forward (historyLayers.js): reopen a saved popup from its history
// data — the same pipeline a deep link uses, without touching the URL.
function storedFeature(state) {
  const match = (obj) =>
    sameId(obj.topicId, state.topic) &&
    sameId(obj.payer, state.payer) &&
    sameId(obj.created, state.created);
  return state.kind === 'polygon'
    ? polygons.find(match)
    : geojson.features.find((feature) => feature.properties && match(feature.properties));
}

async function openStoredPlace(state) {
  if (!state || !state.topic) return; // live markers with no topic cannot be reopened
  await ensureTopic(state.topic);
  let feature = storedFeature(state);
  if (!feature && await revealOlder(state.topic)) feature = storedFeature(state);
  if (!feature) return;
  const lngLat = state.kind === 'polygon'
    ? ringCenter(feature)
    : feature.geometry && feature.geometry.coordinates;
  if (!lngLat) return;
  const content = state.kind === 'polygon'
    ? polygonPopupNode(feature)
    : markerPopupNode(feature.properties, feature);
  if (!content) return;
  const zoom = state.kind === 'polygon' ? zoomForPolygon(feature) : MARKER_ZOOM;
  const list = state.kind === 'polygon' ? activePolygonPopups : activeMarkerPopups;
  showPopup(lngLat, content, list, zoom);
}

if (window.defineLayer) {
  window.defineLayer('markerpopup', {
    open: (state) => {
      openStoredPlace(state).catch((err) => console.error('Reopen place failed:', err));
    },
    close: () => {
      // A close Back started must not call layerClosedByUI again: mark
      // each popup so its remove() is ignored by the shared watcher.
      activePolygonPopups.forEach((popup) => {
        popup._hlClosed = true;
        popup.remove();
      });
      activeMarkerPopups.forEach((popup) => {
        popup._hlClosed = true;
        popup.remove();
      });
      changePopupState(false);
    },
  });
}

function arm() {
  const place = readPlace(window.location.href);
  if (!place) return;
  const run = () => openLinkedPlace(window.location.href);
  if (window.__topicsReady) run();
  else window.addEventListener('topics-ready', run, { once: true });
}

arm();

if ('launchQueue' in window) {
  window.launchQueue.setConsumer((params) => {
    if (!params.targetURL) return;
    const place = readPlace(params.targetURL);
    if (!place) return;
    if (window.__topicsReady) openLinkedPlace(params.targetURL);
    else window.addEventListener('topics-ready', () => openLinkedPlace(params.targetURL), { once: true });
  });
}
