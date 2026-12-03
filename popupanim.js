import maplibregl from 'maplibre-gl';
import { forgetProfileTree, watchProfileTree } from './markertilt.js';
import { screenCorner } from './screencorners.js';
import { geojson, polygons } from './letall.js';
import { placePoint } from './placeurl.js';
import { clearPlaceQuery, setPlaceQuery } from './appurl.js';

// Animate popup close: play the shrink+fade (.closing class, popupOut keyframes
// in style.css), then let MapLibre actually remove the popup.
const CLOSE_MS = 150;
const originalClose = maplibregl.Popup.prototype.close;
const originalRemove = maplibregl.Popup.prototype.remove;

function releasePopupFaces(popup) {
  const el = typeof popup.getElement === 'function' ? popup.getElement() : null;
  if (el) forgetProfileTree(el);
}

// Back/Forward (historyLayers.js): the minimum a card carries to reopen
// the same post later — its topic, payer and timestamp, plus where the
// popup is anchored.
function popupLayerData(popup) {
  const el = typeof popup.getElement === 'function' ? popup.getElement() : null;
  const card = el && el.querySelector ? el.querySelector('.popup-sheet') : null;
  const ds = card && card.dataset ? card.dataset : {};
  const lngLat = typeof popup.getLngLat === 'function' ? popup.getLngLat() : null;
  return {
    kind: card && card.querySelector && card.querySelector('[id^="polygon-comments-"]')
      ? 'polygon'
      : 'marker',
    topic: ds.viewTopic || '',
    payer: ds.popupPayer || '',
    created: ds.viewCreated || '',
    at: lngLat ? [lngLat.lng, lngLat.lat] : null,
  };
}

// The open card is the node stored on the feature, so the query uses the
// same payer, n, and at that readPlace matches. A live card with no feature
// falls back to the sheet's topic and the media key's number.
function placeFromPopup(popup) {
  const el = typeof popup.getElement === 'function' ? popup.getElement() : null;
  const card = el && el.querySelector ? el.querySelector('.popup-sheet') : null;
  if (!card || (card.closest && card.closest('#feed-layout'))) return null;
  const feature = geojson.features.find((item) => item.properties && item.properties.message === card);
  if (feature) {
    return {
      kind: 'marker',
      topic: feature.topicId || '',
      payer: feature.payer || '',
      number: feature.msgNumber,
      at: placePoint('marker', feature.geometry && feature.geometry.coordinates),
    };
  }
  const polygon = polygons.find((item) => item.description === card);
  if (polygon) {
    return {
      kind: 'polygon',
      topic: polygon.topicId || '',
      payer: polygon.payer || '',
      number: polygon.msgNumber,
      at: placePoint('polygon', polygon.coordinates),
    };
  }
  const ds = card.dataset || {};
  if (!ds.viewTopic) return null;
  let number = '';
  const media = card.querySelector('[data-media-key]');
  const key = media && media.dataset.mediaKey;
  const match = key && /^(?:m|p):[^:]+:[^:]+:.+:([^:]+)$/.exec(key);
  if (match) number = match[1];
  const lngLat = typeof popup.getLngLat === 'function' ? popup.getLngLat() : null;
  const polygonCard = card.querySelector && card.querySelector('[id^="polygon-comments-"]');
  return {
    kind: polygonCard ? 'polygon' : 'marker',
    topic: ds.viewTopic || '',
    payer: ds.popupPayer || '',
    number,
    at: lngLat ? placePoint('marker', [lngLat.lng, lngLat.lat]) : '',
  };
}

function rememberPlace(popup) {
  const place = placeFromPopup(popup);
  if (place) setPlaceQuery(place);
}

// Close and the next open land in one turn when a post replaces another.
// The clear waits a frame so the new post's query is the one that stays.
// The draw form keeps its own .popup-sheet on the page. Only a sheet inside
// the map is an open post.
function mapPostOpen() {
  const mapEl = document.getElementById('map');
  return !!(mapEl && mapEl.querySelector('.maplibregl-popup .popup-sheet'));
}

let placeClear = 0;
function forgetPlaceSoon() {
  if (placeClear) cancelAnimationFrame(placeClear);
  placeClear = requestAnimationFrame(() => {
    placeClear = 0;
    if (mapPostOpen()) return;
    clearPlaceQuery();
  });
}

function startClose(popup, original) {
  const el = typeof popup.getElement === 'function' ? popup.getElement() : null;
  const content = el ? el.querySelector('.maplibregl-popup-content') : null;
  if (content && !content.classList.contains('closing')) {
    content.classList.add('closing');
    setTimeout(() => {
      releasePopupFaces(popup);
      original.call(popup);
    }, CLOSE_MS);
    return popup;
  }
  releasePopupFaces(popup);
  original.call(popup);
  return popup;
}

maplibregl.Popup.prototype.close = function () {
  return startClose(this, originalClose);
};

maplibregl.Popup.prototype.remove = function () {
  return startClose(this, originalRemove);
};

// remove() is an instance arrow, so the prototype wrap above is not what
// popup.remove() calls. Forget the picture, then run that arrow.
const NativePopup = maplibregl.Popup;
function Popup(options) {
  const popup = new NativePopup(options);
  const nativeRemove = popup.remove;
  popup.remove = () => {
    releasePopupFaces(popup);
    forgetPlaceSoon();
    if (window.layerPopupClosed) window.layerPopupClosed(popup);
    return nativeRemove();
  };
  // Back/Forward (historyLayers.js): every popup close — the ×, a map
  // tap, a bulk close — goes through this event.
  popup.on('close', () => {
    forgetPlaceSoon();
    if (window.layerPopupClosed) window.layerPopupClosed(popup);
  });
  return popup;
}
Popup.prototype = NativePopup.prototype;
maplibregl.Popup = Popup;

// One frame for every map popup and for the popup settings card.
// The shell covers the screen. Safe area is padding, not a top or bottom
// offset. A post with more text scrolls inside the frame. The visual
// viewport is the tighter limit while the keyboard is open, because dvh
// does not shrink for the keyboard.
const visualViewport = window.visualViewport;
let scheduled = false;

// The bottom safe area is the home bar's strip (34px on an iPhone).
// Half of it keeps the footer clear of the bar and of the swipe home
// without leaving the whole strip empty under the popup.
const POPUP_BOTTOM = 'calc(env(safe-area-inset-bottom, 0px) * 0.5)';

// Which edges the page reaches: a safe-area inset is only above 0 where
// the page runs under the screen's edge (and so into its corners). In the
// Home Screen app the top stops under the status bar; in Safari the
// bottom may stop at the toolbar.
let insetProbe = null;
function safeInsets() {
  if (!insetProbe) {
    insetProbe = document.createElement('div');
    insetProbe.setAttribute('aria-hidden', 'true');
    insetProbe.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;'
      + 'padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
    document.body.appendChild(insetProbe);
  }
  const cs = getComputedStyle(insetProbe);
  return { top: parseFloat(cs.paddingTop) || 0, bottom: parseFloat(cs.paddingBottom) || 0 };
}

// --screen-r-top / --screen-r-bottom: the screen's corner where the
// popup frame reaches it (style.css rounds the frame to match), portrait
// only. The radius is Auto (a known iPhone) or set by hand in Settings >
// Popups (screencorners.js). The top only where the page runs under the
// screen's top; the bottom where it runs under the bottom, or always when
// set by hand (most Android phones report no bottom safe area even though
// the page reaches the corners). bottomOff: the keyboard is up, so the
// frame ends above it.
function paintScreenCorners(bottomOff = false) {
  const root = document.documentElement.style;
  const { px: corner, manual } = screenCorner();
  const portrait = window.innerHeight >= window.innerWidth;
  if (!corner || !portrait) {
    root.removeProperty('--screen-r-top');
    root.removeProperty('--screen-r-bottom');
    return;
  }
  const inset = safeInsets();
  const px = `${corner}px`;
  if (inset.top > 0) root.setProperty('--screen-r-top', px);
  else root.removeProperty('--screen-r-top');
  if ((inset.bottom > 0 || manual) && !bottomOff) root.setProperty('--screen-r-bottom', px);
  else root.removeProperty('--screen-r-bottom');
}

// A new setting repaints at once, before the guide line reads the vars.
window.addEventListener('screen-corners-changed', () => fitPopupsToViewport());

function fitPopupsToViewport() {
  const layoutH = window.innerHeight;
  const viewH = visualViewport ? visualViewport.height : layoutH;
  const viewW = visualViewport ? visualViewport.width : window.innerWidth;
  const offsetTop = visualViewport ? visualViewport.offsetTop : 0;
  const offsetLeft = visualViewport ? visualViewport.offsetLeft : 0;
  const root = document.documentElement.style;
  const keyboard = layoutH - viewH > 80 || offsetTop > 40;
  // Same width the chat uses between left 0 and right 0. Chips scale from it.
  root.setProperty('--popup-card', `${Math.max(80, viewW - offsetLeft)}px`);
  root.setProperty('--popup-left', `${offsetLeft}px`);
  root.setProperty('--popup-right', '0px');
  if (!keyboard) {
    root.setProperty('--popup-top', 'env(safe-area-inset-top, 0px)');
    root.setProperty('--popup-bottom', POPUP_BOTTOM);
    root.setProperty('--popup-max-h', 'calc(var(--app-h, 100dvh) - var(--popup-top) - var(--popup-bottom))');
    paintScreenCorners();
    clearPopupFit();
    pinSettingsCard();
    return;
  }
  paintScreenCorners(true);
  // Shifted into the visible viewport. dvh stays the full screen, so the
  // covered strip under the keyboard is added by hand.
  const covered = Math.max(0, layoutH - (offsetTop + viewH));
  root.setProperty('--popup-top', `calc(${offsetTop}px + env(safe-area-inset-top, 0px))`);
  root.setProperty('--popup-bottom', `calc(${covered}px + env(safe-area-inset-bottom, 0px))`);
  root.setProperty('--popup-max-h', `max(80px, calc(${viewH}px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)))`);
  clearPopupFit();
  pinSettingsCard();
}

// The settings card covers the screen. Inline important beats the stylesheet,
// so the same edge-to-edge frame is written here. Safe area stays padding.
function pinSettingsCard() {
  const card = document.getElementById('popup-settings-card');
  // keyboardlayout.js owns top, height, and bottom while it is pinned.
  if (!card || card.dataset.kbPin === '1') return;
  const set = (prop, value) => card.style.setProperty(prop, value, 'important');
  const wide = window.matchMedia('(orientation: landscape)').matches;
  const layoutH = window.innerHeight;
  const viewH = visualViewport ? visualViewport.height : layoutH;
  const offsetTop = visualViewport ? visualViewport.offsetTop : 0;
  const keyboard = layoutH - viewH > 80 || offsetTop > 40;
  if (keyboard) {
    set('top', `${offsetTop}px`);
    set('bottom', 'auto');
    set('height', `${Math.max(80, viewH)}px`);
  } else {
    set('top', '0px');
    set('bottom', '0px');
    set('height', 'var(--app-h, 100dvh)');
  }
  set('right', wide ? 'env(safe-area-inset-right, 0px)' : '0px');
  set('left', wide ? 'env(safe-area-inset-left, 0px)' : '0px');
  set('transform', 'none');
  set('width', wide ? 'auto' : '100dvw');
  set('max-width', 'none');
  set('max-height', 'none');
}

// Older fits wrote a per-popup top and --fit. Those would pin one post
// to a different size than the shared frame.
function clearPopupFit() {
  document.querySelectorAll('.maplibregl-popup').forEach((el) => {
    if (el.closest('#popup-settings-card')) return;
    if (el.dataset.kbPin === '1') return;
    el.style.removeProperty('top');
    el.style.removeProperty('--fit');
    el.style.removeProperty('height');
  });
}

function scheduleFit() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    fitPopupsToViewport();
  });
}

export function refitPopups() {
  fitPopupsToViewport();
}

function fitIfOpen(popup) {
  const el = typeof popup.getElement === 'function' ? popup.getElement() : null;
  if (el && el.isConnected) fitPopupsToViewport();
}

const originalSetDOMContent = maplibregl.Popup.prototype.setDOMContent;
maplibregl.Popup.prototype.setDOMContent = function (node) {
  const el = typeof this.getElement === 'function' ? this.getElement() : null;
  // Paging and a fresh card drop the picture that was showing.
  if (el && node && node.nodeType === 1 && !el.contains(node)) forgetProfileTree(el);
  const result = originalSetDOMContent.call(this, node);
  fitIfOpen(this);
  // Cached cards are shown again through this call. Follow controls re-read.
  if (node && node.nodeType === 1) {
    watchProfileTree(node);
    document.dispatchEvent(new CustomEvent('follow-popup-open', { detail: node }));
  }
  // Back/Forward: a card swapped into an already-open popup (paging,
  // live-marker walk) refreshes the saved history data.
  if (window.layerPopupOpened && this.isOpen && this.isOpen()) {
    window.layerPopupOpened(this, popupLayerData(this));
    rememberPlace(this);
  }
  return result;
};

const settingsPreview = document.getElementById('popup-settings-preview');
if (settingsPreview) watchProfileTree(settingsPreview);

const originalAddTo = maplibregl.Popup.prototype.addTo;
maplibregl.Popup.prototype.addTo = function (map) {
  const result = originalAddTo.call(this, map);
  fitIfOpen(this);
  // Back/Forward: report the open when the card was set before addTo
  // (the setDOMContent hook covers the other order).
  const el = typeof this.getElement === 'function' ? this.getElement() : null;
  if (el && el.querySelector) {
    if (window.layerPopupOpened && el.querySelector('.popup-sheet')) {
      window.layerPopupOpened(this, popupLayerData(this));
      rememberPlace(this);
    }
  }
  return result;
};

if (visualViewport) {
  visualViewport.addEventListener('resize', scheduleFit);
  visualViewport.addEventListener('scroll', scheduleFit);
}
window.addEventListener('resize', scheduleFit);
scheduleFit();
