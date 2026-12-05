# Traxim File Generator - changelog

Newest first. A push to `main` deploys automatically, so each entry says whether it has been pushed.
Earlier history is in the git log and in the Controller repo's `documentation/FILE_GENERATOR_AGENT_ACCESS.md`.

## December 2026: OpenStreetMap and Copernicus attribution on everything we produce (5 Dec 2026, Edward, NOT pushed)

- **Why (Gordon, CFO/CLO, open point 25, approved by Derek).** The Terms of Use (section 8) tell users the generated files are a
  database derived from OpenStreetMap, supplied under the ODbL, and come with an attribution notice. The Copernicus DEM licence
  (COP-DEM-GLO-30, Art. 6) requires set wording when its data is passed on in modified form; our elevations are sampled and
  interpolated from it. Before this, only the map showed "© OpenStreetMap contributors".
- **`backend/utils/attribution.js` (new):** the notice, the short KML credit and the agent's one-line note, written once. The
  wording is Gordon's and must not change without his approval (`test/attribution.test.js` holds a separate verbatim copy).
  ATTRIBUTION.txt is UTF-8 with a byte-order mark and Windows line endings, so the © signs show correctly in Notepad.
- **ATTRIBUTION.txt in every ZIP, at the top level:** the agent's download ZIP (`streamAgentOutputs`, also listed in the job
  result's `outputs`), the website's Geometry ZIP (`download-geometry`) and the whole-session ZIP (`download-all`).
- **Agent result:** `generator_get_job_status` results now have an `attribution` field (one line). The Controller passes the
  result and the ZIP through unchanged, so no Controller code change was needed; the skill gained one table row (Controller repo).
- **Google Earth (KML/KMZ):** the credit is in the document `<description>`: server KMZ (`Geometry.kmz`, the website's
  server-built KMZ) and the website's two KMZ buttons. The separate centreline converter (the user's own files, not OSM data)
  keeps its old "Generated from CSV files" text: `generateLinesKML` in `lib/io.js` takes the credit as an optional `credit`.
- **Web page:** the credit line under the Step 3 (geometry) and Step 5 (infrastructure) download buttons, with
  "© OpenStreetMap contributors" linked to openstreetmap.org/copyright. The single-file downloads (Regions, Speedboards, KMZ,
  Infrastructure) have no ZIP to carry the notice, so "ATTRIBUTION.txt" in that line links to the new
  `GET /api/file-generator/attribution`, which downloads it.
- **Not changed:** the CSV files themselves (no comment lines added: not every reader is known to skip them). Speedboards.csv
  keeps the `#` comment it always had. The resolver reads only `*.csv` in a scenario's geometry folder
  (`NetworkInitialisation.cs`), and ATTRIBUTION.txt sits outside that folder in the ZIP, so it is never read as track.
- **Tests:** new `test/attribution.test.js` (exact wording, KML credit the same on server and web page, the route, the page);
  `test/agent-api.test.js` extended (ATTRIBUTION.txt in the agent, Geometry and whole-session ZIPs; CSVs in the ZIP byte-for-byte
  the files on disk; KML credit). 159 pass.
- **Deploy:** push to `main` (no npm step, no new dependency). Then upload the rebuilt File Generator skill.
