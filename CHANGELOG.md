# Traxim File Generator - changelog

Newest first. A push to `main` deploys automatically, so each entry says whether it has been pushed.
Earlier history is in the git log and in the Controller repo's `documentation/FILE_GENERATOR_AGENT_ACCESS.md`.

## December 2026: compact section list for agents, and the agent's suggested sections (9 Dec 2026, Edward, pushed 9 Dec with Derek's go-ahead)

- **Why (Derek, Praha - Dresden; and the agent that ran it).** 159 sections came back as about 95,000 characters
  (about 600 per section): the agent had to save the result to a file and filter it with scripts, which an agent in an
  ordinary chat cannot do. Derek also wants the agent's recommended sections ticked on the map, with the user still choosing.
- **Compact list (`GET /internal/agent/sessions/:id`, `agentSessions.js`):** above 30 sections the agent gets, by default,
  number, name, kind (`line` / `service` / `way`), length_km and leg numbers: about a quarter of the size (15,700 against
  62,000 characters for 159 test sections). New optional query parameters: `sections=compact|full`, `section_offset`,
  `section_limit` (max 500), `section_search` (text in name, ref, from, to, operator, network) and
  `section_numbers=3,7,12` (full details for just those). The response has `sections_shown` (format, total, matching,
  offset, count, more) and, when useful, `sections_note` saying how to get more. Lists of 30 or fewer, and the map page's
  data (`?detail=map`), are unchanged: full and complete.
- **Suggestion (`POST /internal/agent/sessions/:id/suggest`, `suggestAgentSections`):** body `{ section_numbers, reasons }`
  (reasons in the same order, or keyed by number, as the Controller sends them; up to 300 characters each). Only while the session awaits a choice;
  calling again replaces it; an empty list clears it. It never records a choice: `generator_confirm_sections` still needs
  the user's own reply. Shown to the agent as `suggestion` and on the map data as `suggested_section_numbers`.
- **Map page (`osm-workflow.js`):** with a suggestion, only the suggested sections start ticked, each marked "suggested by
  the agent" (agent cyan) with its reason, a line saying it is only a suggestion, and an "Agent's suggestion" button beside
  Select all / Deselect all to go back to it. Without one, the page is as before (all ticked).
- **Needs the Controller (Diesel) to reach agents:** new arguments on `generator_get_session` passed through as the query
  parameters above, and a new tool `generator_suggest_sections`. Until then the compact list (default above 30 sections)
  already reaches agents; the rest waits. Controller side done by Diesel (be70856, 735ce3b), deployed by Derek 9 Dec. Briefing: workspace folder,
  "Briefing - File Generator section list for agents (Edward to Diesel and James, 9 Dec 2026).md".
- **Tests:** `test/agent-api.test.js` (159-section stand-in: compact default and size, full, paging, search, numbers, bad
  queries; suggestion stored, replaced, cleared, validated, owner only, never a choice, refused once chosen; short lists
  unchanged); `test/web-page.test.js` (the suggestion button, the starting ticks). 169 pass.
- **Deploy:** push to `main`. No npm step.

## December 2026: "Select all" and "Deselect all" for the section list (9 Dec 2026, Edward, pushed 9 Dec with Derek's go-ahead)

- **Why (Derek, Praha - Dresden).** The section search found 159 sections (railway lines and the train-service routes over
  them); the network needed 7, so 152 had to be unticked one by one.
- **`osm-workflow.js`:** two buttons above the section list, in both places it appears: the normal workflow (Step 2) and the
  agent's map page (only while the user can still choose). Each changed box fires its own `change` event, so the map lines,
  the Generate button and the "Use these N sections" count follow through the list's normal handler
  (`setAllSectionTicks`). Ticking runs from the bottom of the list up so section 1 is drawn on top, as when the list is first
  shown. `styles.css`: `.section-bulk-actions`.
- **Tests:** `test/web-page.test.js` (both buttons, wired in both lists, untick and tick through the change events, order).
  162 pass. Checked in the browser on the normal workflow with a made-up list of 12 sections.
- **Deploy:** push to `main`. No server or Controller change.

## December 2026: OpenStreetMap and Copernicus attribution on everything we produce (5 Dec 2026, Edward, pushed by Derek 5 Dec, commit 82e9792)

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
