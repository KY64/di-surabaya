# Web

This folder contains the source code of the di-surabaya website. It's built using an HTML templating engine (Nunjucks).

The site has two pages:

- `index.html` — the homepage: transport links, emergency contacts, and official account links.
- `suroboyo-bus-feeder.html` — the Suroboyo Bus & Feeder page: browse routes and stops, search stops, and jump between routes at transit stops.

No HTML is tracked in the repository. The HTML files are generated at build time (and are gitignored); in production, GitHub CI renders them on every deploy.

## Requirements

- [NodeJS](https://nodejs.org/en/download/prebuilt-installer) (includes npm)

## How To Use

### 1. Install dependency

Go to the **Web** folder first, in a terminal we can do

```sh
cd src/Web
```

Install dependency

```sh
npm i
```

### 2. Set environment variable

Two environment variables are used at build time to inject Google Drive map links into the generated HTML:

- `BUS_MAP_FILE_ID`: ID of the Suroboyo Bus & Feeder map file in Google Drive. Used by the "Peta Rute (PDF)" card on the transport page.
- `TRAIN_MAP_FILE_ID`: ID of the Kereta Komuter map file in Google Drive. Used by the Kereta Komuter card on the homepage.

In a terminal, we can set like this for example,

```
export BUS_MAP_FILE_ID=bus-example-id
export TRAIN_MAP_FILE_ID=train-example-id
```

Both variables should be set. The build does not validate them: if one is unset, the build still succeeds but the affected link will point to an invalid Drive URL (`https://drive.google.com/file/d//view`).

### 3. Build the website

The templates are **index.njk** (homepage) and **suroboyo-bus-feeder.njk** (transport page), using [Nunjucks](https://mozilla.github.io/nunjucks/) syntax. They share the `_head.njk`, `_header.njk`, and `_footer.njk` partials. Building the website can be done this way,

```
node render.js
```

Once it's done, we will see **index.html** and **suroboyo-bus-feeder.html** as the output, plus one static page per route under `suroboyo-bus-feeder/<code>/` (for example `suroboyo-bus-feeder/r1/`, `suroboyo-bus-feeder/fd-13/`) and a generated `sitemap.xml` covering all pages. To preview locally, serve this folder with any static server, for example `python3 -m http.server`, then open both pages.

## Data sources

The two pages are fed by two independent data sources:

- **Homepage:** `data.json` — emergency contacts. Entries with `"category": "emergency"` are rendered as the tap-to-call cards on the homepage; the displayed number and the `tel:` link come from the same `number` field.
- **Transport page:** `routes/*.csv` — one CSV file per route (for example `routes/R1-route.csv`, `routes/3-route.csv`). `render.js` parses and validates them at build time, writes the dataset to `routes.json` (fetched lazily by `routes.js` for instant stop search on the hub page), pre-renders the hub route list, and generates one static page per route with both directions listed. The hub route list works without JavaScript; only live search and the in-page detail view require it (and a server to fetch `routes.json` from).

### Adding or editing a route

1. Add or edit a CSV file in `routes/`. One file contains one route.
2. Rebuild with `node render.js`. The build fails with a descriptive error if the data is invalid, so a broken CSV can never be published silently.

CSV columns: `operator`, `route_code`, `route_name`, `leg`, `stop_order`, `stop_name`, `is_terminal`, `stop_type`, `direction`, `google_maps_name`, `latitude`, `longitude`, `notes`.

Rules enforced by the build:

- `operator`, `route_code`, `route_name`, `leg`, `stop_order`, `stop_name`, and `direction` are required and must not be empty.
- A route code must always carry the same `operator` and `route_name`.
- Within one `leg`, `stop_order` values must be consecutive integers (the inbound leg continues the numbering).
- `latitude`/`longitude` are optional. Stops without coordinates get a Google Maps name-search link instead of a coordinate link.

Grouping and naming conventions:

- Routes are grouped by `operator` on the transport page: **Suroboyo Bus** first, then **Feeder Wirawiri**.
- Suroboyo Bus route codes are `R`-prefixed (`R1`, `R2`, `R4`, `R5`); Feeder Wirawiri codes are plain numbers (`2`–`14`).
- Each route has an outbound and an inbound (`Return`) leg. The termini shown on the page are derived from the actual first and last stops of each leg, not from the `leg` text.

Transit links between routes are matched by stop name plus proximity: two stops are treated as the same transit stop only when their normalized names match **and** their coordinates are within 100 m. Stops without coordinates fall back to name-only matching. Different stops that merely share a name (but are far apart) therefore do not produce transit links.

## File layout

- `index.njk`, `suroboyo-bus-feeder.njk`, `route.njk` — page templates (homepage, transport hub, per-route pages)
- `_head.njk`, `_header.njk`, `_footer.njk` — shared partials (page title/description and masthead link target are passed in per page)
- `render.js` — build script: renders both pages, loads `data.json`, parses and validates `routes/*.csv`, writes `routes.json` and `sitemap.xml`
- `routes.js` — client-side route/stop browser for the transport page
- `styles.css` — all styling, including the transport page styles
- `robots.txt` — crawler rules and sitemap pointer
- `assets/logo.svg`, `favicon.ico` — site logo and favicon

## Rationale

di-surabaya is a plain and simple website. The goal of the website is to organize content
with simple representation. This goal can be achieved with just HTML and CSS. However,
some part of the content requires frequent update like the bus and train map. Since the
map file change is beyond control of the website owner, so the owner needs to follow
up the change by updating the map URL.

The change can be done by updating the HTML file, but then it requires a new commit everytime
there is a change. Although the change is simple, when it is done on mobile it becomes a hassle.
The solution is by making the URL stored in an environment variable. Since environment variable
can not be accessed through javascript in a browser, NodeJS is used to achieve this goal.

The NodeJS is used to access the environment variable and inject it to the HTML. Since injecting
value to specific element of HTML is challenging, an HTML template is used to solve this problem.
[Nunjucks](https://mozilla.github.io/nunjucks/) is chosen merely based on convenience.
Other HTML template engine can also solve the same problem and there is no tendency on which one
better rather which one is more comfortable for the owner.

With HTML template engine, it is required to rebuild the website if there is any change. This build
step is done by Github CI which will retrieve the map URL from environment variable and then
run javascript to inject it to the HTML.

Route and stop data follows the opposite mechanism: it is committed as CSV files in `routes/` and rendered at build time, because it changes through deliberate data updates rather than external file replacements. The build validates the CSVs so bad data fails the build instead of publishing a broken page.
