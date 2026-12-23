import nunjucks from "nunjucks";
import fs from "node:fs";
import path from "node:path";

/*
 * Build step for di-surabaya.
 *
 * Pages rendered:
 * - index.html                    homepage (data.json: emergency contacts)
 * - suroboyo-bus-feeder.html      transport hub: pre-rendered route list +
 *                                 client-side stop search (routes.js)
 * - suroboyo-bus-feeder/<slug>/   one static page per route (routes/*.csv),
 *                                 both directions pre-rendered as lists
 * - routes.json                   route dataset fetched lazily by the hub
 * - sitemap.xml                   homepage, hub, and every route page
 *
 * Route CSVs are the source of truth for transport content. Validation
 * fails the build on missing required fields, inconsistent route metadata,
 * or non-consecutive stop_order values within a leg, so a bad CSV can never
 * silently publish a broken page. Latitude/longitude columns are optional
 * (some routes have none yet); stops without coordinates get a Google Maps
 * name-search link instead of a coordinate link.
 *
 * File layout: configuration constants first, then small helpers, then the
 * CSV loading pipeline (read -> group -> build), transit-link attachment,
 * JSON-LD builders, page writers, and finally the main flow at the bottom.
 */

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

const { BUS_MAP_FILE_ID, TRAIN_MAP_FILE_ID } = process.env;

const BASE_URL = "https://di-surabaya.com";
const HUB_URL = `${BASE_URL}/suroboyo-bus-feeder.html`;

/* Columns every route CSV row must provide. latitude/longitude are
   deliberately not required: some routes have no coordinates yet. */
const REQUIRED_COLUMNS = [
  "operator",
  "route_code",
  "route_name",
  "leg",
  "stop_order",
  "stop_name",
  "direction",
];

/* Hub/page ordering: Suroboyo Bus routes first, then Feeder Wirawiri. */
const OPERATOR_ORDER = { "Suroboyo Bus": 0, "Feeder Wirawiri": 1 };

/* Two same-name stops count as one transit stop only within this distance. */
const TRANSIT_MAX_DISTANCE_M = 100;

const MONTHS_ID = [
  "Januari", "Februari", "Maret", "April", "Mei", "Juni",
  "Juli", "Agustus", "September", "Oktober", "November", "Desember",
];

const now = new Date();
const lastUpdated = `${now.getDate()} ${MONTHS_ID[now.getMonth()]} ${now.getFullYear()}`;

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

/* Case/diacritic-insensitive name key, used for stop counting and matching. */
function normalizeName(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

/* URL slug per route: "R1" -> "r1", numeric feeder "13" -> "fd-13". */
function routeSlug(code) {
  return code.startsWith("R") ? code.toLowerCase() : `fd-${code}`;
}

/* Display code for titles: feeder routes are written "FD 13" in prose. */
function displayCode(code) {
  return code.startsWith("R") ? code : `FD ${code}`;
}

function stopTypeLabel(stopType) {
  if (stopType === "Terminus") return "Terminus";
  if (stopType === "Transit Stop") return "Transit";
  if (stopType === "One-way Stop") return "Satu arah";
  return stopType || "";
}

/* Visible stop notes are cleaned up at build time:
   - fixed English facility phrases are replaced with Indonesian equivalents
     (ordered longest-first so specific phrases win over single words);
   - compass direction words (Northbound, ...) and "loop" are stripped
     entirely, because travel direction is already conveyed by the
     Berangkat/Pulang leg labels and a bare "loop" adds no stop-specific
     information — a note that was only such words becomes empty and is
     not rendered. */
const NOTES_REPLACEMENTS = [
  ["Intercity bus station", "Terminal bus antarkota"],
  ["Major feeder hub", "Hub utama feeder"],
  ["Train station", "Stasiun kereta"],
  ["Limited: Sat-Sun", "Terbatas: Sabtu–Minggu"],
  ["One-way stop", "Satu arah"],
];

const DIRECTION_WORDS = ["Northbound", "Southbound", "Eastbound", "Westbound", "Loop", "loop"];

/* Notes that add nothing for passengers are dropped at build time: vague
   fragments left over from loop/direction notes, and internal jargon about
   data provenance or lane sides. The CSV data itself is left untouched. */
const DROP_NOTES_EXACT = new Set([
  "Downtown",
  "Near UNESA",
  "Lidah Kulon",
  "Turnaround",
  "Western turnaround",
  "Western terminus",
  "Port",
  "UNAIR Kampus C",
  "Route destination/turnaround",
]);

const DROP_NOTES_PREFIXES = [
  "Leg ",
  "Leg(",
  "(west/",
  "(east/",
  "Top transit pill",
  "Corrected order",
  "Spelled STEISIA",
  "Named Pasar Atom",
  "Outbound toward",
  "Return toward",
  "Terminus (Google Maps",
  "ITATS 2 direction",
];

function isDroppedNote(note) {
  return (
    DROP_NOTES_EXACT.has(note) ||
    DROP_NOTES_PREFIXES.some((prefix) => note.startsWith(prefix))
  );
}

/* Kept notes are translated to Indonesian. Terms already common in
   Indonesian transit language ("Park and Ride", "halte integrasi",
   "feeder") are left as-is. */
const NOTES_TRANSLATIONS = [
  ["Paired with", "Berpasangan dengan"],
  ["paired with", "berpasangan dengan"],
  ["Pedestrian link to", "Jalan kaki ke"],
  ["pedestrian link to", "jalan kaki ke"],
  ["Kota Lama terminus", "Terminus Kota Lama"],
  ["Adjacent to", "Di samping"],
  ["Hospital stop in", "Halte rumah sakit di"],
  ["Intercity/feeder terminal", "Terminal antarkota/feeder"],
  ["Near Benowo station", "Dekat Stasiun Benowo"],
  ["Near Kandangan station", "Dekat Stasiun Kandangan"],
  ["Near Tandes station", "Dekat Stasiun Tandes"],
  ["Surabaya Kota station", "Stasiun Surabaya Kota"],
  ["Near ", "Dekat "],
  [" station", " stasiun"],
];

function localizeNotes(notes) {
  let localized = notes;
  for (const [english, indonesian] of NOTES_REPLACEMENTS) {
    localized = localized.split(english).join(indonesian);
  }
  for (const word of DIRECTION_WORDS) {
    localized = localized.split(word).join("");
  }
  localized = localized
    .replace(/\s{2,}/g, " ")
    .replace(/^\s*;\s*/, "")
    .replace(/\s+;/g, ";")
    .trim();
  if (localized) localized = localized.charAt(0).toUpperCase() + localized.slice(1);
  if (!localized || isDroppedNote(localized)) return "";
  for (const [english, indonesian] of NOTES_TRANSLATIONS) {
    localized = localized.split(english).join(indonesian);
  }
  return localized;
}

function hasCoords(stop) {
  return typeof stop.latitude === "number" && typeof stop.longitude === "number";
}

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

/* Stops without coordinates fall back to a Google Maps name search instead
   of a broken "undefined,undefined" coordinate query. */
function mapsUrl(stop) {
  const query = hasCoords(stop)
    ? `${stop.latitude},${stop.longitude}`
    : stop.googleMapsName || stop.name;
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`;
}

/* JSON that is safe to inline in a <script> tag: "<" must not appear raw. */
function jsonForHtml(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

/* ------------------------------------------------------------------ */
/* CSV parsing                                                         */
/* ------------------------------------------------------------------ */

/* Minimal CSV parser: handles quoted fields, "" escapes, and CRLF. */
function parseCsv(text, fileName) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new Error(`${fileName}: unterminated quoted field`);
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  const [header, ...body] = rows.filter((r) => !(r.length === 1 && r[0] === ""));
  const records = body.map((cells, index) => {
    if (cells.length !== header.length) {
      throw new Error(
        `${fileName} line ${index + 2}: expected ${header.length} columns, got ${cells.length}`,
      );
    }
    return Object.fromEntries(header.map((name, i) => [name, cells[i]]));
  });
  return { header, records };
}

/* ------------------------------------------------------------------ */
/* Route loading: read files -> group records -> build route objects   */
/* ------------------------------------------------------------------ */

function toStop(record, fileName, line) {
  const order = Number(record.stop_order);
  if (!Number.isInteger(order) || order <= 0) {
    throw new Error(`${fileName} line ${line}: stop_order must be a positive integer, got "${record.stop_order}"`);
  }
  const latitude = record.latitude ? Number(record.latitude) : null;
  const longitude = record.longitude ? Number(record.longitude) : null;
  if ((record.latitude && latitude === null) || (record.longitude && longitude === null)) {
    throw new Error(`${fileName} line ${line}: latitude/longitude must be numeric`);
  }
  const stop = {
    order,
    name: record.stop_name,
    googleMapsName: record.google_maps_name || "",
    latitude,
    longitude,
    isTerminal: String(record.is_terminal).toLowerCase() === "true",
    stopType: record.stop_type || "",
    typeLabel: stopTypeLabel(record.stop_type || ""),
    notes: localizeNotes(record.notes || ""),
  };
  stop.mapsUrl = mapsUrl(stop);
  return stop;
}

/* Read every CSV in the routes directory into one flat list of records,
   each tagged with its source file and line number for error messages. */
function readRouteRecords(routesDir) {
  const files = fs
    .readdirSync(routesDir)
    .filter((name) => name.endsWith(".csv"))
    .sort();
  if (files.length === 0) throw new Error(`no route CSVs found in ${routesDir}`);

  const entries = [];
  for (const file of files) {
    const { header, records } = parseCsv(fs.readFileSync(path.join(routesDir, file), "utf8"), file);
    for (const column of REQUIRED_COLUMNS) {
      if (!header.includes(column)) throw new Error(`${file}: missing required column "${column}"`);
    }
    records.forEach((record, index) => {
      entries.push({ record, fileName: file, line: index + 2 });
    });
  }
  return entries;
}

/* Group validated records into intermediate routes keyed by route code,
   each holding its legs keyed by the CSV leg text. */
function groupRecords(entries) {
  const routesByCode = new Map();

  for (const { record, fileName, line } of entries) {
    for (const column of REQUIRED_COLUMNS) {
      if (!record[column]) throw new Error(`${fileName} line ${line}: "${column}" is empty`);
    }

    const code = record.route_code;
    let route = routesByCode.get(code);
    if (!route) {
      route = {
        code,
        name: record.route_name,
        operator: record.operator,
        legsByText: new Map(),
      };
      routesByCode.set(code, route);
    }
    if (route.operator !== record.operator || route.name !== record.route_name) {
      throw new Error(
        `${fileName} line ${line}: route ${code} metadata "${record.operator} / ${record.route_name}" conflicts with earlier "${route.operator} / ${route.name}"`,
      );
    }

    let leg = route.legsByText.get(record.leg);
    if (!leg) {
      leg = { text: record.leg, direction: record.direction, stops: [] };
      route.legsByText.set(record.leg, leg);
    }
    if (leg.direction !== record.direction) {
      throw new Error(`${fileName} line ${line}: leg "${record.leg}" mixes directions ${leg.direction} and ${record.direction}`);
    }
    leg.stops.push(toStop(record, fileName, line));
  }

  return routesByCode;
}

/* Sort one leg's stops, verify stop_order is consecutive, and derive the
   leg endpoints from the actual first/last stops (the leg label text does
   not always agree with the stop list). */
function buildLeg(leg, routeCode) {
  leg.stops.sort((a, b) => a.order - b.order);
  for (let i = 1; i < leg.stops.length; i++) {
    if (leg.stops[i].order !== leg.stops[i - 1].order + 1) {
      throw new Error(
        `route ${routeCode} leg "${leg.text}": stop_order must be consecutive, got ${leg.stops[i - 1].order} then ${leg.stops[i].order}`,
      );
    }
  }
  const isOutbound = leg.direction === "Outbound";
  return {
    id: isOutbound ? "outbound" : "inbound",
    label: isOutbound ? "Berangkat" : "Pulang",
    direction: leg.direction,
    leg: leg.text,
    from: leg.stops[0].name,
    to: leg.stops[leg.stops.length - 1].name,
    stops: leg.stops,
  };
}

function buildRoute(route) {
  const legs = [...route.legsByText.values()].map((leg) => buildLeg(leg, route.code));
  const uniqueNames = new Set();
  legs.forEach((leg) => leg.stops.forEach((stop) => uniqueNames.add(normalizeName(stop.name))));
  const slug = routeSlug(route.code);
  return {
    code: route.code,
    displayCode: displayCode(route.code),
    slug,
    url: `suroboyo-bus-feeder/${slug}/`,
    absoluteUrl: `${BASE_URL}/suroboyo-bus-feeder/${slug}/`,
    name: route.name,
    operator: route.operator,
    uniqueStopCount: uniqueNames.size,
    legs,
  };
}

function routeSortKey(code) {
  // R-prefixed Suroboyo Bus codes first (R1, R2, ...), then numeric feeder codes.
  return code.startsWith("R") ? [0, parseInt(code.slice(1), 10)] : [1, parseInt(code, 10)];
}

function compareRoutes(a, b) {
  const rankA = OPERATOR_ORDER[a.operator] ?? 2;
  const rankB = OPERATOR_ORDER[b.operator] ?? 2;
  if (rankA !== rankB) return rankA - rankB;
  if (rankA === 2 && a.operator !== b.operator) return a.operator.localeCompare(b.operator);
  const [groupA, numA] = routeSortKey(a.code);
  const [groupB, numB] = routeSortKey(b.code);
  if (groupA !== groupB) return groupA - groupB;
  return numA - numB;
}

function loadRoutes(routesDir) {
  const routesByCode = groupRecords(readRouteRecords(routesDir));
  const routes = [...routesByCode.values()].map(buildRoute);
  routes.sort(compareRoutes);
  return routes;
}

/* ------------------------------------------------------------------ */
/* Transit links                                                       */
/* ------------------------------------------------------------------ */

/* Index every stop occurrence by normalized name, for transit matching. */
function buildStopIndex(routes) {
  const stopIndex = new Map();
  for (const route of routes) {
    for (const leg of route.legs) {
      for (const stop of leg.stops) {
        const key = normalizeName(stop.name);
        if (!stopIndex.has(key)) stopIndex.set(key, []);
        stopIndex.get(key).push({ route, leg, stop });
      }
    }
  }
  return stopIndex;
}

/* Transit links from one stop to other routes serving the same stop.
   Mirrors the hub's client-side rule in routes.js: same normalized name in
   another route counts only when both stops carry coordinates within
   TRANSIT_MAX_DISTANCE_M (name-only fallback when either side has none).
   Per other route, the nearest qualifying occurrence wins. */
function transitLinksForStop(stop, occurrences, ownCode) {
  const chosenByRoute = new Map();
  for (const occurrence of occurrences) {
    if (occurrence.route.code === ownCode) continue;
    const otherCode = occurrence.route.code;
    let chosen = chosenByRoute.get(otherCode);
    if (!chosen) {
      chosen = { occurrence: null, distance: Infinity };
      chosenByRoute.set(otherCode, chosen);
    }
    if (!hasCoords(stop) || !hasCoords(occurrence.stop)) {
      if (!chosen.occurrence) chosen.occurrence = occurrence;
    } else {
      const distance = distanceMeters(stop, occurrence.stop);
      if (distance < chosen.distance) {
        chosen.distance = distance;
        chosen.occurrence = occurrence;
      }
    }
  }

  return [...chosenByRoute.values()]
    .filter(
      (entry) =>
        entry.occurrence &&
        (!hasCoords(stop) ||
          !hasCoords(entry.occurrence.stop) ||
          entry.distance <= TRANSIT_MAX_DISTANCE_M),
    )
    .map((entry) => ({
      code: entry.occurrence.route.code,
      displayCode: entry.occurrence.route.displayCode,
      href: `../${entry.occurrence.route.slug}/#stop-${entry.occurrence.leg.id}-${entry.occurrence.stop.order}`,
    }));
}

/* Attach transitLinks to every stop. Each link points at the stop's anchor
   on the other route's static page. */
function attachTransitLinks(routes) {
  const stopIndex = buildStopIndex(routes);
  for (const route of routes) {
    for (const leg of route.legs) {
      for (const stop of leg.stops) {
        const occurrences = stopIndex.get(normalizeName(stop.name)) || [];
        stop.transitLinks = transitLinksForStop(stop, occurrences, route.code);
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* JSON-LD structured data                                             */
/* ------------------------------------------------------------------ */

function breadcrumbJsonLd(items) {
  return jsonForHtml({
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  });
}

function itemListJsonLd(routes) {
  return jsonForHtml({
    "@context": "https://schema.org",
    "@type": "ItemList",
    numberOfItems: routes.length,
    itemListElement: routes.map((route, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: `${route.displayCode} ${route.name}`,
      url: route.absoluteUrl,
    })),
  });
}

function homeBreadcrumbJsonLd() {
  return breadcrumbJsonLd([
    { name: "Beranda", url: `${BASE_URL}/` },
    { name: "Suroboyo Bus & Feeder", url: HUB_URL },
  ]);
}

/* ------------------------------------------------------------------ */
/* Page writers                                                        */
/* ------------------------------------------------------------------ */

function writeHomepage(data) {
  const html = nunjucks.render("index.njk", {
    BUS_MAP_FILE_ID,
    TRAIN_MAP_FILE_ID,
    data,
  });
  fs.writeFileSync("index.html", html);
}

function groupRoutesByOperator(routes) {
  const groups = [];
  for (const route of routes) {
    let group = groups.find((candidate) => candidate.operator === route.operator);
    if (!group) {
      group = { operator: route.operator, routes: [] };
      groups.push(group);
    }
    group.routes.push(route);
  }
  return groups;
}

function writeHubPage(routes) {
  const html = nunjucks.render("suroboyo-bus-feeder.njk", {
    BUS_MAP_FILE_ID,
    routeGroups: groupRoutesByOperator(routes),
    lastUpdated,
    jsonLd: homeBreadcrumbJsonLd(),
    jsonLdSecond: itemListJsonLd(routes),
  });
  fs.writeFileSync("suroboyo-bus-feeder.html", html);
}

function writeRoutePages(routes) {
  routes.forEach((route, index) => {
    const dir = path.join("suroboyo-bus-feeder", route.slug);
    fs.mkdirSync(dir, { recursive: true });
    const html = nunjucks.render("route.njk", {
      pageTitle: `${route.displayCode} ${route.name} | Di Surabaya`,
      pageDescription: `Rute ${route.displayCode} ${route.operator} ${route.name}: daftar halte berurutan untuk arah berangkat dan pulang, lengkap dengan nama di Google Maps dan catatan tiap halte.`,
      pageUrl: route.absoluteUrl,
      assetBase: "../../",
      isHomepage: false,
      logoHref: "../../index.html",
      logoLabel: "Kembali ke beranda",
      route,
      prevRoute: routes[index - 1] || null,
      nextRoute: routes[index + 1] || null,
      lastUpdated,
      jsonLd: breadcrumbJsonLd([
        { name: "Beranda", url: `${BASE_URL}/` },
        { name: "Suroboyo Bus & Feeder", url: HUB_URL },
        { name: `${route.displayCode} ${route.name}`, url: route.absoluteUrl },
      ]),
    });
    fs.writeFileSync(path.join(dir, "index.html"), html);
  });
}

function writeSitemap(routes) {
  const urls = [`${BASE_URL}/`, HUB_URL, ...routes.map((route) => route.absoluteUrl)];
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map((url) => `  <url><loc>${url}</loc></url>`),
    "</urlset>",
    "",
  ].join("\n");
  fs.writeFileSync("sitemap.xml", xml);
  return urls.length;
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

const data = JSON.parse(fs.readFileSync("data.json"));
const routes = loadRoutes("routes");

/* Route data ships as its own cacheable file, fetched lazily by routes.js
   on the hub page instead of bloating the HTML with inline JSON. Written
   before transit links are attached, and without the per-stop mapsUrl
   values the hub recomputes client-side anyway: the hub only needs the
   raw stop fields to search, render details, and match transit stops. */
const routesForHub = routes.map((route) => ({
  ...route,
  legs: route.legs.map((leg) => ({
    ...leg,
    stops: leg.stops.map(({ mapsUrl, ...stop }) => stop),
  })),
}));
fs.writeFileSync("routes.json", `${JSON.stringify(routesForHub)}\n`);
attachTransitLinks(routes);

writeHomepage(data);
writeHubPage(routes);
writeRoutePages(routes);
const sitemapUrlCount = writeSitemap(routes);

const stopCount = routes.reduce(
  (total, route) => total + route.legs.reduce((sum, leg) => sum + leg.stops.length, 0),
  0,
);
console.log(
  `built index.html, suroboyo-bus-feeder.html, routes.json, ${routes.length} route pages (${stopCount} stops), sitemap.xml (${sitemapUrlCount} URLs)`,
);
