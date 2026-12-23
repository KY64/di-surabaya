"use strict";

/* Route/stop browser for suroboyo-bus-feeder.html.
   Data lives in routes.json next to this page (generated at build time by
   render.js from routes/*.csv) and is fetched lazily: on first use of the
   search box, or immediately when the URL carries ?route=... The route
   list itself is pre-rendered in the HTML, so the page works without it.
   Adding a route means adding its CSV file; the list, search, and transit
   badges adjust automatically. */

let ROUTES = [];
let routesPromise = null;

function ensureRoutes() {
  if (!routesPromise) {
    routesPromise = fetch("routes.json")
      .then((response) => {
        if (!response.ok) throw new Error(`routes.json HTTP ${response.status}`);
        return response.json();
      })
      .then((data) => {
        ROUTES = data;
        buildStopIndex();
        return ROUTES;
      })
      .catch((error) => {
        routesPromise = null;
        throw error;
      });
  }
  return routesPromise;
}

function showRoutesLoadError(error) {
  console.error("Failed to load routes.json", error);
  searchCount.textContent = "Data rute gagal dimuat. Gunakan daftar rute di bawah ini.";
  searchResults.hidden = false;
  routeListView.hidden = true;
  routeDetailView.hidden = true;
}

const searchForm = document.getElementById("stopSearchForm");
const searchInput = document.getElementById("stopSearchInput");
const searchClear = document.getElementById("stopSearchClear");
const searchResults = document.getElementById("searchResults");
const searchCount = document.getElementById("searchCount");
const searchResultList = document.getElementById("searchResultList");
const searchEmpty = document.getElementById("searchEmpty");
const routeListView = document.getElementById("routeListView");
const routeList = document.getElementById("routeList");
const routeDetailView = document.getElementById("routeDetailView");
const backToRoutesBtn = document.getElementById("backToRoutesBtn");
const detailPill = document.getElementById("detailPill");
const detailTitle = document.getElementById("detailTitle");
const detailMeta = document.getElementById("detailMeta");
const directionToggle = document.getElementById("directionToggle");
const legSummary = document.getElementById("legSummary");
const legCount = document.getElementById("legCount");
const stopList = document.getElementById("stopList");

let currentRouteCode = null;
let currentLegId = null;
let highlightedStopKey = null;
let baseView = "list";

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

function makeElement(tagName, className, text) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

function routeByCode(code) {
  return ROUTES.find((route) => route.code === code) || null;
}

function legById(route, legId) {
  if (!route) return null;
  return route.legs.find((leg) => leg.id === legId) || route.legs[0] || null;
}

function uniqueStopCount(route) {
  const names = new Set();
  route.legs.forEach((leg) => leg.stops.forEach((stop) => names.add(normalizeText(stop.name))));
  return names.size;
}

/* One pill color per route code, matching the official route list
   legend (see .pill-* rules in styles.css). */
function pillClass(code) {
  return "route-pill pill-" + String(code).toLowerCase();
}

/* Stops without coordinates (routes whose CSV has no lat/lng columns
   yet) fall back to a Google Maps name search instead of a broken
   "undefined,undefined" coordinate query. */
function mapsUrl(stop) {
  const hasCoords = typeof stop.latitude === "number" && typeof stop.longitude === "number";
  const query = hasCoords
    ? stop.latitude + "," + stop.longitude
    : stop.googleMapsName || stop.name;
  return "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(query);
}

/* ---------- URL state ----------
   ?route=R1&leg=inbound&stop=34 makes a route view shareable and
   keeps the browser back button meaningful. */
function syncUrl(routeCode, legId, stopOrder) {
  const params = new URLSearchParams();
  if (routeCode) params.set("route", routeCode);
  if (routeCode && legId) params.set("leg", legId);
  if (routeCode && stopOrder != null) params.set("stop", String(stopOrder));
  const query = params.toString();
  window.history.pushState(null, "", query ? "?" + query : window.location.pathname);
}

function applyUrlState(moveFocus) {
  const params = new URLSearchParams(window.location.search);
  const routeCode = params.get("route");
  if (!routeCode) {
    baseView = "list";
    showView(searchInput.value.trim() ? "search" : "list");
    return;
  }
  ensureRoutes()
    .then(() => {
      if (!routeByCode(routeCode)) {
        baseView = "list";
        showView(searchInput.value.trim() ? "search" : "list");
        return;
      }
      const legId = params.get("leg");
      const stopOrder = params.get("stop");
      const highlightKey = stopOrder != null ? routeCode + ":" + (legId || "outbound") + ":" + stopOrder : null;
      openRoute(routeCode, legId, highlightKey, moveFocus, false);
    })
    .catch(showRoutesLoadError);
}

/* Indeks halte: nama ternormalisasi -> semua kemunculan (rute, leg, urutan).
   Dipakai untuk pencarian dan badge transit lintas rute. Dibangun setelah
   routes.json selesai dimuat. */
let stopIndex = new Map();

function buildStopIndex() {
  stopIndex = new Map();
  ROUTES.forEach((route) => {
    route.legs.forEach((leg) => {
      leg.stops.forEach((stop) => {
        const key = normalizeText(stop.name);
        if (!stopIndex.has(key)) stopIndex.set(key, []);
        stopIndex.get(key).push({ routeCode: route.code, legId: leg.id, legLabel: leg.label, leg: leg.leg, stop: stop });
      });
    });
  });
}

/* Transit matching is name-based, but a shared name alone is not enough:
   different stops can share a name (e.g. "Ngemplak" exists in two far-apart
   places). When both stops carry coordinates, they must also be within
   TRANSIT_MAX_DISTANCE_M to count as the same transit stop. Stops without
   coordinates (routes whose CSV has no lat/lng yet) fall back to name-only. */
const TRANSIT_MAX_DISTANCE_M = 100;

function distanceMeters(a, b) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const earthR = 6371000;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return 2 * earthR * Math.asin(Math.sqrt(h));
}

function hasCoords(stop) {
  return typeof stop.latitude === "number" && typeof stop.longitude === "number";
}

/* Nearest occurrence of stop's name in routeCode that is a genuine transit
   point for stop, or null when every same-name occurrence is too far away. */
function transitOccurrenceInRoute(stop, routeCode) {
  const occurrences = (stopIndex.get(normalizeText(stop.name)) || []).filter(
    (occurrence) => occurrence.routeCode === routeCode
  );
  if (!hasCoords(stop)) return occurrences.length ? occurrences[0] : null;
  let nearest = null;
  let nearestDistance = Infinity;
  for (const occurrence of occurrences) {
    if (!hasCoords(occurrence.stop)) return occurrence;
    const distance = distanceMeters(stop, occurrence.stop);
    if (distance < nearestDistance) {
      nearest = occurrence;
      nearestDistance = distance;
    }
  }
  return nearestDistance <= TRANSIT_MAX_DISTANCE_M ? nearest : null;
}

function otherRouteCodesForStop(stop, ownCode) {
  const occurrences = stopIndex.get(normalizeText(stop.name)) || [];
  const codes = [];
  occurrences.forEach((occurrence) => {
    if (occurrence.routeCode === ownCode || codes.includes(occurrence.routeCode)) return;
    if (transitOccurrenceInRoute(stop, occurrence.routeCode)) {
      codes.push(occurrence.routeCode);
    }
  });
  return codes;
}

function stopTypeLabel(stopType) {
  if (stopType === "Terminus") return "Terminus";
  if (stopType === "Transit Stop") return "Transit";
  if (stopType === "One-way Stop") return "Satu arah";
  return stopType || "";
}

function showView(view) {
  const searching = normalizeText(searchInput.value) !== "";
  const effective = view === "search" || searching && view !== "detail" ? "search" : view;
  searchResults.hidden = effective !== "search";
  routeListView.hidden = effective !== "list";
  routeDetailView.hidden = effective !== "detail";
}

/* ---------- Detail rute ---------- */

function openRoute(routeCode, legId, highlightKey, moveFocus, updateUrl = true) {
  const route = routeByCode(routeCode);
  if (!route) return;
  const leg = legById(route, legId);
  currentRouteCode = route.code;
  currentLegId = leg.id;
  highlightedStopKey = highlightKey || null;
  baseView = "detail";
  renderDetail(route, leg);
  showView("detail");
  if (updateUrl) {
    const stopOrder = highlightKey ? highlightKey.split(":")[2] : null;
    syncUrl(route.code, leg.id, stopOrder);
  }
  if (moveFocus) backToRoutesBtn.focus();
  if (highlightedStopKey) {
    const target = stopList.querySelector('[data-stop-key="' + highlightedStopKey + '"]');
    if (target) {
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      target.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "center" });
    }
  }
}

function renderDetail(route, leg) {
  detailPill.className = pillClass(route.code);
  detailPill.textContent = route.code;
  detailTitle.textContent = route.name;
  detailMeta.textContent = route.operator + " · " + uniqueStopCount(route) + " halte · " + route.code;

  directionToggle.textContent = "";
  route.legs.forEach((candidate) => {
    const button = makeElement("button", "direction-button", candidate.label);
    button.type = "button";
    button.dataset.legId = candidate.id;
    button.setAttribute("aria-pressed", candidate.id === leg.id ? "true" : "false");
    button.addEventListener("click", () => {
      currentLegId = candidate.id;
      highlightedStopKey = null;
      renderDetail(route, candidate);
      syncUrl(route.code, candidate.id, null);
    });
    directionToggle.appendChild(button);
  });

  legSummary.textContent = `${leg.label}: ${leg.from} → ${leg.to}`;
  legCount.textContent = leg.stops.length + " pemberhentian · " + leg.label;

  stopList.textContent = "";
  leg.stops.forEach((stop, index) => {
    const isTerminus = index === 0 || index === leg.stops.length - 1 || stop.stopType === "Terminus";
    const stopKey = route.code + ":" + leg.id + ":" + stop.order;
    const item = makeElement("li", "stop-item" + (isTerminus ? " is-terminus" : ""));
    item.dataset.stopKey = stopKey;
    if (stopKey === highlightedStopKey) item.classList.add("is-highlighted");

    const order = makeElement("span", "stop-order", String(stop.order));
    order.setAttribute("aria-hidden", "true");

    const body = makeElement("span", "stop-body");
    body.appendChild(makeElement("span", "stop-name", stop.name));
    if (stop.googleMapsName && normalizeText(stop.googleMapsName) !== normalizeText(stop.name)) {
      body.appendChild(makeElement("span", "stop-google", "Google Maps: " + stop.googleMapsName));
    }
    if (stop.notes) {
      body.appendChild(makeElement("span", "stop-notes", stop.notes));
    }

    const badges = makeElement("span", "stop-badges");
    const typeLabel = stopTypeLabel(stop.stopType);
    if (typeLabel) {
      badges.appendChild(
        makeElement("span", "stop-badge" + (isTerminus ? " is-terminus-badge" : ""), typeLabel)
      );
    }
    if (stop.isTerminal && !isTerminus) {
      badges.appendChild(makeElement("span", "stop-badge is-terminus-badge", "Terminal"));
    }
    otherRouteCodesForStop(stop, route.code).forEach((otherCode) => {
      const cross = makeElement("button", "stop-cross", "Transit ke " + otherCode);
      cross.type = "button";
      cross.setAttribute(
        "aria-label",
        "Buka rute " + otherCode + " di halte " + stop.name
      );
      cross.addEventListener("click", () => {
        const occurrence = transitOccurrenceInRoute(stop, otherCode);
        if (occurrence) {
          openRoute(
            otherCode,
            occurrence.legId,
            otherCode + ":" + occurrence.legId + ":" + occurrence.stop.order,
            true
          );
        }
      });
      badges.appendChild(cross);
    });
    if (badges.childNodes.length) body.appendChild(badges);

    const maps = makeElement("a", "stop-maps", "Maps ↗");
    maps.href = mapsUrl(stop);
    maps.target = "_blank";
    maps.rel = "noopener";
    maps.setAttribute("aria-label", "Lihat " + stop.name + " di Google Maps");

    item.append(order, body, maps);
    stopList.appendChild(item);
  });
}

backToRoutesBtn.addEventListener("click", () => {
  baseView = "list";
  syncUrl(null, null, null);
  showView(searchInput.value.trim() ? "search" : "list");
  const trigger = routeList.querySelector('[data-route-code="' + currentRouteCode + '"]');
  if (trigger) trigger.focus();
});

/* ---------- Pencarian halte ---------- */

function renderSearch(query) {
  const normalizedQuery = normalizeText(query);
  searchResultList.textContent = "";
  let matchCount = 0;

  if (normalizedQuery) {
    ROUTES.forEach((route) => {
      route.legs.forEach((leg) => {
        leg.stops.forEach((stop) => {
          const matches =
            normalizeText(stop.name).includes(normalizedQuery) ||
            normalizeText(stop.googleMapsName).includes(normalizedQuery);
          if (!matches) return;
          matchCount += 1;

          const item = makeElement("li");
          const button = makeElement("button", "search-result");
          button.type = "button";
          const stopKey = route.code + ":" + leg.id + ":" + stop.order;
          button.setAttribute(
            "aria-label",
            "Buka rute " + route.code + " di halte " + stop.name
          );

          const pill = makeElement("span", pillClass(route.code), route.code);
          pill.setAttribute("aria-hidden", "true");

          const body = makeElement("span", "search-result-body");
          body.appendChild(makeElement("span", "search-result-name", stop.name));
          body.appendChild(
            makeElement(
              "span",
              "search-result-meta",
              leg.label + " · halte ke-" + stop.order + " · " + stopTypeLabel(stop.stopType)
            )
          );
          if (stop.googleMapsName && normalizeText(stop.googleMapsName) !== normalizeText(stop.name)) {
            body.appendChild(makeElement("span", "search-result-google", "Google Maps: " + stop.googleMapsName));
          }

          const arrow = makeElement("span", "route-row-arrow", "→");
          arrow.setAttribute("aria-hidden", "true");

          button.append(pill, body, arrow);
          button.addEventListener("click", () => openRoute(route.code, leg.id, stopKey, true));
          item.appendChild(button);
          searchResultList.appendChild(item);
        });
      });
    });
  }

  searchEmpty.hidden = matchCount !== 0;
  searchCount.textContent = normalizedQuery
    ? matchCount + " hasil untuk “" + query.trim() + "”"
    : "";
}

function onSearchInput() {
  const query = searchInput.value;
  searchClear.hidden = query === "";
  if (normalizeText(query) === "") {
    showView(baseView);
    return;
  }
  ensureRoutes()
    .then(() => {
      if (searchInput.value !== query) return; // superseded by a newer keystroke
      renderSearch(query);
      showView("search");
    })
    .catch(showRoutesLoadError);
}

/* Warm the routes.json fetch as soon as the user reaches for the search
   box, so typing itself never waits on the network. */
searchInput.addEventListener("focus", () => {
  ensureRoutes().catch(showRoutesLoadError);
});
searchInput.addEventListener("input", onSearchInput);
searchForm.addEventListener("submit", (event) => {
  event.preventDefault();
  onSearchInput();
});
searchClear.addEventListener("click", () => {
  searchInput.value = "";
  searchClear.hidden = true;
  renderSearch("");
  showView(baseView);
  searchInput.focus();
});

window.addEventListener("popstate", () => applyUrlState(false));

/* The route list is pre-rendered in the HTML; routes.json loads lazily
   (first search interaction, or now when the URL names a route). */
renderSearch("");
applyUrlState(false);
    
