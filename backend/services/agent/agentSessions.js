/**
 * Agent sessions: the File Generator workflow driven by an AI agent through
 * the Traxim Controller's MCP connector (decided 15 Oct 2026).
 *
 *   1. createAgentSession   waypoints -> background job: resolve waypoints,
 *                           work out the search boxes, find the sections
 *   2. getAgentSessionState the numbered section list (and later progress)
 *   3. confirmAgentSections the USER's choice, made in the chat, recorded
 *      confirmAgentSectionsFromMap  ...or made by the user on the map page
 *                           ("Use these sections"), recorded with source map
 *   4. startAgentGeneration one combined job: geometry, then infrastructure
 *                           (Regions.csv and Speedboards.csv are written by the geometry step)
 *   5. getAgentJobStatus    progress; outputs list when done
 *   6. streamAgentOutputs   outputs-only ZIP (Infrastructure, Regions, Speedboards, Geometry.kmz,
 *                           Geometry/), names date-stamped per run
 *
 * Every function takes the caller's user id (from the Controller, see
 * utils/internalAuth.js) and only ever touches that user's own sessions:
 * anything else answers 404 "not found", exactly like a missing session.
 *
 * The network-facing pieces are in `deps` so tests can replace them.
 */

import path from 'path';
import fsSync from 'fs';
import archiver from 'archiver';
import jobQueue from '../../utils/jobQueue.js';
import {
  createSession,
  deleteSession,
  getTempFilesDir,
  isValidSessionId,
  listSessionIdsSync,
  readSessionMetadataSync,
  updateAgentMetadataSync,
  updateSessionMetadata
} from '../../utils/tempFiles.js';
import { geocodePlace, reverseGeocodePlace } from '../osm/geocoding.js';
import { queryRailwaySections } from '../osm/sections.js';
import { isGeometryCsvFile } from '../regions/generator.js';
import {
  buildGeometrySegments,
  enrichConfirmedSections,
  mergeSearchBboxes,
  parseMaxGradientPercent,
  readMapOverlays,
  runGeometryGeneration,
  runInfrastructureGeneration
} from '../generation/pipeline.js';
import { makeOutputStamp, safeFileBase, stampedName } from '../../utils/outputNames.js';
import { ATTRIBUTION_FILE_NAME, ATTRIBUTION_TEXT, AGENT_ATTRIBUTION_NOTE } from '../../utils/attribution.js';
import { groupWarnings } from '../../utils/warningKinds.js';
import { computeSearchBboxes } from './searchBoxes.js';
import { legLabels, summariseSections, shortenWarnings, summariseGeometry, summariseSpeedboards } from './sectionSummary.js';
import { agentLimits, generationStarts, sessionCreations } from './limits.js';

/** Replaceable in tests (no network, no real generation). */
export const deps = {
  geocodePlace,
  reverseGeocodePlace,
  queryRailwaySections,
  runGeometryGeneration,
  runInfrastructureGeneration,
  // Nominatim's usage policy allows about one request per second.
  pauseBetweenWaypointsMs: 1100,
  sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms))
};

export class AgentError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const NOT_FOUND = 'Session not found, or it has expired (sessions are deleted after 24 hours).';
const SPACING_DEFAULT = 25;
const SPACING_MIN = 10;
const SPACING_MAX = 100;
const MAX_LABEL = 100;
const MAX_PLACE = 200;
const MAX_USER_REPLY = 1000;
const MAX_CONFIRMED_BY = 200;
const MAX_SUGGESTION_REASON = 300; // the Controller allows up to 300 (Diesel, 9 Dec 2026)
// Above this many sections the agent gets the compact list by default
// (December 2026: Praha - Dresden found 159 sections, about 95,000
// characters in full; an agent in an ordinary chat cannot read that much).
const COMPACT_SECTIONS_ABOVE = 30;
const MAX_SECTION_LIMIT = 500;
const MAX_SECTION_SEARCH = 100;

// ── Helpers ─────────────────────────────────────────────────────────────────

function sessionPathOf(sessionId) {
  return path.join(getTempFilesDir(), sessionId);
}

function isExpired(meta) {
  return meta && meta.expiresAt && new Date(meta.expiresAt).getTime() < Date.now();
}

/** The session's metadata if it exists, has not expired and belongs to the user; otherwise 404. */
function ownedSession(userId, sessionId) {
  if (!isValidSessionId(sessionId)) throw new AgentError(NOT_FOUND, 404);
  const meta = readSessionMetadataSync(sessionId);
  if (!meta || !meta.agent || meta.agent.ownerId !== userId || isExpired(meta)) {
    throw new AgentError(NOT_FOUND, 404);
  }
  return meta;
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  // No control characters; single line; trimmed and capped.
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

function jobStatusName(status) {
  return status === 'pending' ? 'queued' : status === 'in_progress' ? 'running' : status;
}

function checkActiveJobs(userId) {
  const { maxActiveJobsPerUser } = agentLimits();
  if (jobQueue.countActiveForOwner(userId) >= maxActiveJobsPerUser) {
    throw new AgentError(
      `You already have ${maxActiveJobsPerUser} File Generator job(s) waiting or running. ` +
      `Wait for one to finish (check it with generator_get_job_status or generator_get_session), then try again.`,
      429
    );
  }
}

/**
 * Where a session is in the workflow.
 *   searching | search_failed | awaiting_confirmation | confirmed |
 *   generating | ready | generation_failed | interrupted
 * 'interrupted' means a job was recorded as waiting/running but the service
 * no longer has it (the File Generator restarted: its job list is in memory).
 */
export function deriveState(meta) {
  const agent = meta.agent || {};
  const gen = agent.generation;
  if (gen) {
    if (gen.status === 'queued' || gen.status === 'running') {
      return jobQueue.getJob(gen.jobId) ? 'generating' : 'interrupted';
    }
    if (gen.status === 'completed') return 'ready';
    if (gen.status === 'failed') return 'generation_failed';
  }
  const search = agent.search || {};
  if (search.status === 'queued' || search.status === 'running') {
    return jobQueue.getJob(search.jobId) ? 'searching' : 'interrupted';
  }
  if (search.status === 'failed') return 'search_failed';
  if (agent.confirmation) return 'confirmed';
  return 'awaiting_confirmation';
}

const STATE_EXPLANATIONS = {
  searching: 'Finding the waypoints and searching OpenStreetMap for railway sections. Check again in 15-30 seconds.',
  search_failed: 'The section search failed (see search.error). Start a new session, adjusting the waypoints if the error says so.',
  awaiting_confirmation: 'Sections found. Show the user the numbered list and ask which sections to include. Do not choose for them. They can answer in the chat (then call generator_confirm_sections with their choice) or tick sections on the map page and press "Use these sections" (then generator_get_session shows their choice as confirmed, source "map"). You are NOT told when they press the button (nothing can be pushed into the chat): whenever you offer the map page, ask them to come back and tell you when they have pressed it, and on their next message call generator_get_session to pick up the choice and read it back to them.',
  confirmed: 'The user\'s choice of sections is recorded (see confirmation: the sections, and whether they were chosen in the chat or on the map). Before starting generation, read the chosen sections back to the user (numbers and names) and say where they were chosen; if the user has not already asked you to generate, ask whether to go ahead. Then start generation with generator_generate_files.',
  generating: 'Generating files. Check progress with generator_get_job_status every 15-30 seconds.',
  ready: 'Files are ready. Give the user the download link; never fetch it yourself. If generation.serious_problems is present, tell the user about those problems first: each says which files cannot be used as they are and which are not affected.',
  generation_failed: 'Generation failed (see generation.error). The user can change the selection (generator_confirm_sections) or the waypoints (new session) and try again.',
  interrupted: 'The File Generator restarted while a job was waiting or running, so that job was lost. Start it again (generator_generate_files), or start a new session if this was the section search.'
};

function waypointList(meta) {
  return (meta.geocodedPlaces || []).map((p, i) => ({
    number: i + 1,
    name: p.stationName || p.place,
    lat: p.lat,
    lon: p.lon,
    display_name: p.displayName,
    found_by: p.source
  }));
}

/**
 * The files that go into the download ZIP: `file` is the name in the ZIP,
 * `source` the file on disk (never shown to the agent). Date stamps (see
 * utils/outputNames.js): Regions, Speedboards and the KMZ carry the stamp of the
 * geometry run they came from; Infrastructure carries its own run's stamp
 * (every infrastructure run has a new one); the geometry files keep their
 * names. ATTRIBUTION.txt (the OpenStreetMap / Copernicus notice, see
 * utils/attribution.js) is made from `content`, not read from disk.
 * @param {string} sessionPath
 * @param {{geometry?: string, infrastructure?: string}} stamps
 */
function listOutputFilesSync(sessionPath, stamps = {}) {
  const outputs = [];
  for (const [name, stamp] of [
    ['Infrastructure.csv', stamps.infrastructure],
    ['Regions.csv', stamps.geometry],
    ['Speedboards.csv', stamps.geometry],
    ['Geometry.kmz', stamps.geometry]
  ]) {
    const file = path.join(sessionPath, name);
    if (fsSync.existsSync(file)) outputs.push({ file: stampedName(name, stamp), size_bytes: fsSync.statSync(file).size, source: file });
  }
  const geometryDir = path.join(sessionPath, 'geometry');
  let names = [];
  try { names = fsSync.readdirSync(geometryDir).filter(isGeometryCsvFile).sort(); } catch { /* none */ }
  for (const name of names) {
    const file = path.join(geometryDir, name);
    outputs.push({ file: `Geometry/${name}`, size_bytes: fsSync.statSync(file).size, source: file });
  }
  if (outputs.length > 0) {
    outputs.push({ file: ATTRIBUTION_FILE_NAME, size_bytes: Buffer.byteLength(ATTRIBUTION_TEXT, 'utf8'), content: ATTRIBUTION_TEXT });
  }
  return outputs;
}

function listOutputsSync(sessionPath, stamps) {
  return listOutputFilesSync(sessionPath, stamps).map(({ file, size_bytes }) => ({ file, size_bytes }));
}

/** Which stamp belongs to which files, for the agent. */
function fileStampsView(gen) {
  if (!gen || !gen.outputStamp) return undefined;
  return {
    geometry_regions_kmz: gen.outputStamp,
    infrastructure: gen.infrastructureStamp || null,
    explained: 'Regions, Speedboards, the KMZ and the ZIP name carry the stamp of the geometry run (when it started); Infrastructure carries the stamp of its own run, which was built from that geometry. All the files in this ZIP belong together.'
  };
}

/** The download ZIP's file name: "<label>_<stamp>.zip" (as the Network Editor names its files). */
function zipFileName(meta) {
  const agent = meta.agent || {};
  const gen = agent.generation || {};
  const base = safeFileBase(agent.label || gen.networkName, 'Traxim-files');
  return gen.outputStamp ? `${base}_${gen.outputStamp}.zip` : `${base}.zip`;
}

/** Status name shown to the agent for a generation record. */
function generationStatusName(gen) {
  if (gen.status === 'completed' && Array.isArray(gen.seriousProblems) && gen.seriousProblems.length > 0) {
    return 'completed_with_problems';
  }
  return gen.status;
}

const SERIOUS_PROBLEMS_NOTE = 'Serious problems: the files were made, but the files each problem names (at its start) cannot be used as they are; it also says which files are not affected. ' +
  'Tell the user about each of these first, before anything else, and do not describe the result as a success.';

/**
 * A finished generation's warnings for the agent: every warning the user
 * must see in full (warnings_to_review), then the information notes,
 * shortened. Records from before October 2026 have one shortened list.
 */
function warningsView(gen) {
  const view = {};
  if (Array.isArray(gen.warningsToReview)) {
    view.warnings_to_review = gen.warningsToReview;
    view.warnings_to_review_note = WARNINGS_TO_REVIEW_NOTE;
    if (Array.isArray(gen.notes) && gen.notes.length > 0) view.notes = gen.notes;
    if (gen.notesOmitted) view.notes_omitted = gen.notesOmitted;
  } else if (gen.warnings) {
    view.warnings = gen.warnings;
    if (gen.warningsOmitted) view.warnings_omitted = gen.warningsOmitted;
  }
  return view;
}

const WARNINGS_TO_REVIEW_NOTE = 'Pass on every one of these to the user, in full or clearly summarised by kind with every location kept ' +
  '(platform merges, platforms without numbers, slips, diamonds, link problems, missing speed data, failed data fetches): ' +
  'each is something to check or fix in the files, e.g. in the Network Editor. "notes" are information only and can be skipped or summarised.';

function generationView(gen) {
  if (!gen) return null;
  const view = {};
  if (Array.isArray(gen.seriousProblems) && gen.seriousProblems.length > 0) {
    view.serious_problems = gen.seriousProblems;
    view.serious_problems_note = SERIOUS_PROBLEMS_NOTE;
  }
  Object.assign(view, {
    job_id: gen.jobId,
    status: generationStatusName(gen),
    network_name: gen.networkName,
    spacing_metres: gen.spacingMetres,
    max_gradient_percent: gen.maxGradientPercent,
    queued_at: gen.queuedAt
  });
  if (gen.outputStamp) view.file_stamps = fileStampsView(gen);
  const job = jobQueue.getJob(gen.jobId);
  if (job && (gen.status === 'queued' || gen.status === 'running')) {
    view.status = jobStatusName(job.status);
    view.progress = job.progress;
    if (job.currentStep) view.current_step = job.currentStep;
    const position = jobQueue.queuePosition(gen.jobId);
    if (position) view.queue_position = position;
  } else if (gen.status === 'queued' || gen.status === 'running') {
    view.status = 'lost';
  }
  if (gen.finishedAt) view.finished_at = gen.finishedAt;
  if (gen.error) view.error = gen.error;
  if (gen.summary) view.summary = gen.summary;
  Object.assign(view, warningsView(gen));
  if (gen.outputs) view.outputs = gen.outputs;
  if (gen.zipFileName) view.download_file_name = gen.zipFileName;
  return view;
}

/** The recorded choice, for the agent: which sections, where and by whom. */
function confirmationView(meta) {
  const c = meta.agent && meta.agent.confirmation;
  if (!c) return null;
  const candidates = meta.candidateSections || [];
  const source = c.source || 'chat';
  const view = {
    source,
    source_explained: source === 'map'
      ? 'Chosen by the user on the map page (File Generator, "Use these sections" button).'
      : 'Chosen by the user in the chat with the agent (generator_confirm_sections).',
    section_numbers: c.sectionNumbers,
    sections: (c.sectionNumbers || []).map(n => ({
      number: n,
      name: (candidates[n - 1] && candidates[n - 1].name) || 'Unnamed section'
    })),
    confirmed_at: c.at
  };
  if (c.confirmedBy) view.confirmed_by = c.confirmedBy;
  if (c.userReply) view.user_reply = c.userReply;
  return view;
}

/**
 * Which part of the section list the agent asked for (query of GET
 * /sessions/:id). Every field is optional:
 *   sections=compact|full, section_offset, section_limit,
 *   section_search (text), section_numbers (e.g. "3,7,12").
 * @returns {{format?: string, offset: number, limit: number|null, search: string, numbers: number[]|null}}
 */
export function parseSectionQuery(query = {}) {
  const out = { offset: 0, limit: null, search: '', numbers: null };
  if (query.sections !== undefined) {
    if (!['compact', 'full'].includes(query.sections)) throw new AgentError('sections must be "compact" or "full".');
    out.format = query.sections;
  }
  const whole = (value, name, min, max) => {
    const n = Number(value);
    if (!/^\d+$/.test(String(value)) || n < min || n > max) throw new AgentError(`${name} must be a whole number from ${min} to ${max}.`);
    return n;
  };
  if (query.section_offset !== undefined) out.offset = whole(query.section_offset, 'section_offset', 0, 100000);
  if (query.section_limit !== undefined) out.limit = whole(query.section_limit, 'section_limit', 1, MAX_SECTION_LIMIT);
  if (query.section_search !== undefined) out.search = cleanText(String(query.section_search), MAX_SECTION_SEARCH);
  if (query.section_numbers !== undefined) {
    const parts = String(query.section_numbers).split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length === 0 || parts.length > MAX_SECTION_LIMIT || !parts.every(p => /^\d+$/.test(p))) {
      throw new AgentError('section_numbers must be section numbers separated by commas, e.g. "3,7,12".');
    }
    out.numbers = [...new Set(parts.map(Number))];
  }
  return out;
}

/** "line" (railway line relation), "service" (train service route) or "way" (single named way). */
function shortKind(summary) {
  if (/^railway line/.test(summary.kind)) return 'line';
  if (/^single named way/.test(summary.kind)) return 'way';
  return 'service';
}

/**
 * The section list for the agent: compact by default when it is long, and
 * optionally filtered and paged (December 2026). The full list stays
 * available (sections=full), and full details are given for sections asked
 * for by number.
 * @param {Array} all - summariseSections() output, every section
 * @param {ReturnType<typeof parseSectionQuery>} query
 */
function sectionsListView(all, query) {
  let matching = all;
  if (query.numbers) {
    const unknown = query.numbers.filter(n => n < 1 || n > all.length);
    if (unknown.length) throw new AgentError(`Section number(s) ${unknown.join(', ')} not on the list (valid numbers: 1 to ${all.length}).`);
    matching = query.numbers.slice().sort((a, b) => a - b).map(n => all[n - 1]);
  }
  if (query.search) {
    const needle = query.search.toLowerCase();
    matching = matching.filter(s => [s.name, s.ref, s.from, s.to, s.operator, s.network]
      .some(v => typeof v === 'string' && v.toLowerCase().includes(needle)));
  }
  const format = query.format || (query.numbers ? 'full' : (all.length > COMPACT_SECTIONS_ABOVE ? 'compact' : 'full'));
  const offset = Math.min(query.offset, matching.length);
  const page = query.limit ? matching.slice(offset, offset + query.limit) : matching.slice(offset);
  const sections = format === 'compact'
    ? page.map(s => ({
      number: s.number,
      name: s.name,
      kind: shortKind(s),
      ...(s.length_km != null ? { length_km: s.length_km } : {}),
      legs: (s.found_on_leg_numbers || [])
    }))
    : page.map(({ found_on_leg_numbers, ...rest }) => rest);
  const shown = {
    format,
    total: all.length,
    matching: matching.length,
    offset,
    count: sections.length,
    more: offset + sections.length < matching.length
  };
  if (query.search) shown.search = query.search;
  if (query.numbers) shown.numbers = query.numbers;
  let note = null;
  if (format === 'compact') {
    note = 'Compact list: kind "line" = a railway line (infrastructure relation), "service" = a train service route ' +
      'over the track, "way" = a single named way; length_km = track mapped; legs = numbers in "legs". ' +
      'For full details (ref, from/to, operator, OSM link) ask for particular sections with section_numbers, ' +
      'or the whole list with sections="full".';
  }
  if (shown.more) {
    note = `${note ? note + ' ' : ''}Showing ${sections.length} of ${matching.length}: ask for the rest with section_offset=${offset + sections.length}.`;
  }
  return { sections, shown, note };
}

/** The agent's suggestion, if one was made (generator_suggest_sections). */
function suggestionView(meta) {
  const s = meta.agent && meta.agent.suggestion;
  if (!s || !Array.isArray(s.sectionNumbers) || s.sectionNumbers.length === 0) return null;
  const candidates = meta.candidateSections || [];
  return {
    section_numbers: s.sectionNumbers,
    sections: s.sectionNumbers.map(n => ({
      number: n,
      name: (candidates[n - 1] && candidates[n - 1].name) || 'Unnamed section',
      ...(s.reasons && s.reasons[n] ? { reason: s.reasons[n] } : {})
    })),
    suggested_at: s.at,
    note: 'A suggestion only: nothing is chosen until the user confirms, in the chat (generator_confirm_sections with ' +
      'their own reply) or on the map page ("Use these sections"), where the suggested sections are ticked to start with.'
  };
}

/**
 * Agent-facing state of one session (no server paths, no large data).
 * @param {object} meta - session.json
 * @param {{map?: boolean, sectionQuery?: object}} [options]
 *   map: also return map data for the session view page (the full section list, never paged);
 *   sectionQuery: which part of the section list to return (parseSectionQuery)
 */
async function stateView(meta, { map = false, sectionQuery = null } = {}) {
  const agent = meta.agent || {};
  const state = deriveState(meta);
  const legs = legLabels(meta.geocodedPlaces || []);
  const view = {
    session_id: meta.id,
    label: agent.label || null,
    state,
    what_next: STATE_EXPLANATIONS[state],
    created_at: meta.createdAt,
    expires_at: meta.expiresAt,
    waypoints_requested: agent.waypointsRequested || [],
    waypoints: waypointList(meta),
    legs: legs.map((label, i) => ({ number: i + 1, label })),
    search: {
      status: agent.search ? (state === 'interrupted' && !agent.generation ? 'lost' : agent.search.status) : null,
      ...(agent.search && agent.search.error ? { error: agent.search.error } : {}),
      ...(agent.search && agent.search.overpassFailures ? { overpass_failures: agent.search.overpassFailures } : {})
    },
    sections: [],
    suggestion: suggestionView(meta),
    confirmation: confirmationView(meta),
    generation: generationView(agent.generation)
  };
  if (agent.search && agent.search.status === 'done') {
    const all = summariseSections(meta.candidateSections || [], legs);
    const total = all.reduce((sum, s) => sum + (s.length_km || 0), 0);
    if (map) {
      // The map page shows and ticks every section: always the whole, full list.
      view.sections = all.map(({ found_on_leg_numbers, ...rest }) => rest);
    } else {
      const listed = sectionsListView(all, sectionQuery || parseSectionQuery());
      view.sections = listed.sections;
      view.sections_shown = listed.shown;
      if (listed.note) view.sections_note = listed.note;
    }
    view.sections_found = all.length;
    view.sections_total_length_km = Math.round(total * 10) / 10;
    if (all.length === 0) {
      view.what_next = 'No railway sections were found between these waypoints. Start a new session with waypoints closer to (or on) the railway line.';
    }
  }
  if (map) {
    const overlays = await readMapOverlays(sessionPathOf(meta.id));
    view.map = {
      waypoints: view.waypoints,
      search_bboxes: meta.searchBboxes || [],
      sections: (meta.candidateSections || []).map((s, i) => ({
        number: i + 1,
        name: s.name || 'Unnamed section',
        geometry: s.geometry || []
      })),
      geometry_lines: overlays.geometryLines,
      corridor_polygons: overlays.corridorPolygons,
      suggested_section_numbers: view.suggestion ? view.suggestion.section_numbers : []
    };
  }
  return view;
}

// ── 1. Create a session and search for sections ─────────────────────────────

function validateWaypoints(waypoints) {
  const { maxWaypoints } = agentLimits();
  if (!Array.isArray(waypoints) || waypoints.length < 2) {
    throw new AgentError('Give at least 2 waypoints, in route order.');
  }
  if (waypoints.length > maxWaypoints) {
    throw new AgentError(`At most ${maxWaypoints} waypoints per session. For a longer route, use fewer waypoints or split it into several sessions.`);
  }
  return waypoints.map((w, i) => {
    const n = i + 1;
    if (!w || typeof w !== 'object') throw new AgentError(`Waypoint ${n}: give either {"place": "..."} or {"lat": ..., "lon": ...}.`);
    const hasCoords = w.lat !== undefined || w.lon !== undefined;
    if (hasCoords) {
      const lat = Number(w.lat);
      const lon = Number(w.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        throw new AgentError(`Waypoint ${n}: lat must be -90..90 and lon -180..180 (decimal degrees).`);
      }
      const name = cleanText(w.name, MAX_PLACE);
      return name ? { lat, lon, name } : { lat, lon };
    }
    const place = cleanText(w.place, MAX_PLACE);
    if (!place) throw new AgentError(`Waypoint ${n}: give either {"place": "..."} or {"lat": ..., "lon": ...}.`);
    return { place };
  });
}

async function resolveWaypoint(w, index) {
  if (w.place) {
    const found = await deps.geocodePlace(w.place);
    if (!found) {
      return { error: `Waypoint ${index + 1}: could not find "${w.place}". Use a more specific name (e.g. the station's full name and town) or give lat/lon.` };
    }
    return { place: w.place, ...found };
  }
  const reverse = await deps.reverseGeocodePlace(w.lat, w.lon);
  const label = w.name || (reverse ? reverse.label : `Pinned (${w.lat.toFixed(4)}, ${w.lon.toFixed(4)})`);
  return {
    place: label,
    lat: w.lat,
    lon: w.lon,
    displayName: reverse ? reverse.displayName : `Pinned at ${w.lat.toFixed(5)}, ${w.lon.toFixed(5)}`,
    source: 'coordinates'
  };
}

async function runSectionSearch({ sessionId, waypoints }, updateProgress) {
  updateAgentMetadataSync(sessionId, agent => {
    agent.search = { ...agent.search, status: 'running', startedAt: new Date().toISOString() };
  });
  try {
    const places = [];
    const errors = [];
    for (let i = 0; i < waypoints.length; i++) {
      updateProgress(Math.floor((i / waypoints.length) * 40), `Finding waypoint ${i + 1} of ${waypoints.length}`);
      if (i > 0 && deps.pauseBetweenWaypointsMs) await deps.sleep(deps.pauseBetweenWaypointsMs);
      const resolved = await resolveWaypoint(waypoints[i], i);
      if (resolved.error) errors.push(resolved.error);
      else places.push(resolved);
    }
    if (errors.length > 0) {
      throw new AgentError(errors.join(' '));
    }

    const bboxes = computeSearchBboxes(places);
    await updateSessionMetadata(sessionId, {
      geocodedPlaces: places,
      lastGeocodeTimestamp: new Date().toISOString()
    });

    updateProgress(45, 'Searching OpenStreetMap for railway sections');
    const { sections, failedBboxCount, totalBboxCount } = await deps.queryRailwaySections(bboxes);

    // Same fields the website's POST /geography/sections stores.
    await updateSessionMetadata(sessionId, {
      candidateSections: sections,
      searchBboxes: bboxes,
      lastSectionQueryTimestamp: new Date().toISOString()
    });

    if (failedBboxCount > 0 && sections.length === 0) {
      throw new AgentError(
        `The OpenStreetMap search failed for ${failedBboxCount} of ${totalBboxCount} legs and found nothing. ` +
        `This is usually a temporary problem with the map data service: try again in a few minutes.`
      );
    }

    updateAgentMetadataSync(sessionId, agent => {
      agent.search = {
        ...agent.search,
        status: 'done',
        finishedAt: new Date().toISOString(),
        ...(failedBboxCount > 0 ? { overpassFailures: { failed_legs: failedBboxCount, total_legs: totalBboxCount } } : {})
      };
    });
    updateProgress(100, 'Section search complete');
    return { sections: sections.length };
  } catch (error) {
    updateAgentMetadataSync(sessionId, agent => {
      agent.search = { ...agent.search, status: 'failed', finishedAt: new Date().toISOString(), error: error.message };
    });
    throw error;
  }
}

/**
 * @param {number} userId
 * @param {{waypoints: Array, label?: string}} body
 */
export async function createAgentSession(userId, body = {}) {
  const waypoints = validateWaypoints(body.waypoints);
  const label = cleanText(body.label, MAX_LABEL) || null;

  const { sessionsPerHour } = agentLimits();
  const allowed = sessionCreations.check(userId, sessionsPerHour);
  if (!allowed.allowed) {
    throw new AgentError(`Limit reached: at most ${sessionsPerHour} new File Generator sessions per hour. Try again in about ${allowed.retryAfterMinutes} minute(s).`, 429);
  }
  checkActiveJobs(userId);

  const session = await createSession({
    agent: {
      ownerId: userId,
      label,
      createdVia: 'traxim-controller',
      waypointsRequested: waypoints,
      search: { status: 'queued', queuedAt: new Date().toISOString() }
    }
  });
  sessionCreations.record(userId);

  const jobId = jobQueue.createJob(
    'agent-section-search',
    { ownerId: userId, sessionId: session.id, waypoints },
    (data, updateProgress) => runSectionSearch(data, updateProgress)
  );
  // The job may already be running; only add the id.
  updateAgentMetadataSync(session.id, agent => { agent.search.jobId = jobId; });

  return stateView(readSessionMetadataSync(session.id));
}

// ── 2. Session state, list, delete ──────────────────────────────────────────

export async function getAgentSessionState(userId, sessionId, { map = false, sectionQuery = null } = {}) {
  return stateView(ownedSession(userId, sessionId), { map, sectionQuery });
}

export async function listAgentSessions(userId) {
  const sessions = [];
  for (const id of listSessionIdsSync()) {
    const meta = readSessionMetadataSync(id);
    if (!meta || !meta.agent || meta.agent.ownerId !== userId || isExpired(meta)) continue;
    sessions.push({
      session_id: id,
      label: meta.agent.label || null,
      state: deriveState(meta),
      created_at: meta.createdAt,
      expires_at: meta.expiresAt,
      waypoints: (meta.geocodedPlaces || []).map(p => p.stationName || p.place),
      sections_found: meta.agent.search && meta.agent.search.status === 'done' ? (meta.candidateSections || []).length : null,
      generation_job_id: meta.agent.generation ? meta.agent.generation.jobId : null
    });
  }
  sessions.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return { sessions };
}

export async function deleteAgentSession(userId, sessionId) {
  const meta = ownedSession(userId, sessionId);
  const state = deriveState(meta);
  if (state === 'searching' || state === 'generating') {
    throw new AgentError('This session has a job waiting or running. Wait until it has finished, then delete it.', 409);
  }
  await deleteSession(sessionId);
  return { deleted: true, session_id: sessionId };
}

// ── 3. Record the user's choice of sections ─────────────────────────────────

/**
 * @param {number} userId
 * @param {string} sessionId
 * @param {{section_numbers: number[], user_reply: string}} body
 */
export async function confirmAgentSections(userId, sessionId, body = {}) {
  const meta = ownedSession(userId, sessionId);
  const state = deriveState(meta);
  if (state === 'searching') throw new AgentError('The section search is still running. Wait for it to finish, show the user the list, then confirm their choice.', 409);
  if (state === 'search_failed') throw new AgentError('The section search failed, so there is nothing to confirm. Start a new session.', 409);
  if (state === 'generating') throw new AgentError('Files are being generated for this session. Wait until generation has finished before changing the selection.', 409);
  if (!meta.agent.search || meta.agent.search.status !== 'done') {
    throw new AgentError('The section search did not finish for this session. Start a new session.', 409);
  }

  const candidates = meta.candidateSections || [];
  if (candidates.length === 0) throw new AgentError('No sections were found in this session, so there is nothing to confirm. Start a new session with different waypoints.', 409);

  const chosen = validSectionNumbers(body.section_numbers, candidates);

  const userReply = cleanText(body.user_reply, MAX_USER_REPLY);
  if (!userReply) {
    throw new AgentError('user_reply is required: quote the user\'s own message in which they chose these sections. Ask the user first; never choose sections on their behalf.');
  }

  await recordConfirmation(sessionId, meta, chosen, { userReply, source: 'chat', confirmedByUserId: userId });
  return stateView(readSessionMetadataSync(sessionId));
}

/**
 * Check a list of section numbers against the session's candidates.
 * @returns {number[]} unique, sorted
 */
function validSectionNumbers(numbers, candidates) {
  if (!Array.isArray(numbers) || numbers.length === 0) {
    throw new AgentError('section_numbers must list the numbers (from the section list) of the sections the user chose, e.g. [1, 3, 4].');
  }
  const chosen = [];
  for (const n of numbers) {
    if (!Number.isInteger(n) || n < 1 || n > candidates.length) {
      throw new AgentError(`Section number ${JSON.stringify(n)} is not on the list (valid numbers: 1 to ${candidates.length}).`);
    }
    if (!chosen.includes(n)) chosen.push(n);
  }
  return chosen.sort((a, b) => a - b);
}

/** Store a confirmed choice (same enrichment as the website's confirm). */
async function recordConfirmation(sessionId, meta, chosen, record) {
  const candidates = meta.candidateSections || [];
  const selected = chosen.map(n => ({ osmId: candidates[n - 1].osmId, osmType: candidates[n - 1].osmType, name: candidates[n - 1].name }));
  const confirmedSections = enrichConfirmedSections(selected, candidates, meta.searchBboxes || []);
  await updateSessionMetadata(sessionId, {
    confirmedSections,
    confirmationTimestamp: new Date().toISOString()
  });
  updateAgentMetadataSync(sessionId, agent => {
    agent.confirmation = { sectionNumbers: chosen, at: new Date().toISOString(), ...record };
    // A new choice replaces any earlier generation result.
    agent.generation = null;
  });
}

/**
 * The second pathway (October 2026): the user ticks sections on the map
 * page (?session=<id>) and presses "Use these sections". Reaches here only
 * through the Controller's browser route (login cookie + ownership), never
 * from an agent token or the MCP connector. Allowed only while the session
 * is waiting for a choice: once sections are chosen (in the chat or on the
 * map) the page shows the choice instead.
 *
 * @param {number} userId
 * @param {string} sessionId
 * @param {{section_numbers: number[], confirmed_by?: string}} body
 *   confirmed_by: who pressed the button (the Controller sends the account's e-mail)
 */
export async function confirmAgentSectionsFromMap(userId, sessionId, body = {}) {
  const meta = ownedSession(userId, sessionId);
  const state = deriveState(meta);
  if (state !== 'awaiting_confirmation') {
    const why = {
      searching: 'The section search is still running. Reload the page in a minute.',
      search_failed: 'The section search failed, so there is nothing to choose. Ask the agent to start again.',
      confirmed: 'Sections have already been chosen for this session (in the chat or on the map). Reload the page to see the choice; to change it, tell the agent in the chat.',
      generating: 'Files are being generated for this session, so the choice can no longer be changed here.',
      ready: 'Files have already been generated for this session, so the choice can no longer be changed here. To change it, tell the agent in the chat.',
      generation_failed: 'Sections were already chosen and generation was tried. To change the choice, tell the agent in the chat.',
      interrupted: 'This session was interrupted by a File Generator restart. Ask the agent to start again.'
    }[state] || 'The sections can no longer be chosen here.';
    throw new AgentError(why, 409);
  }
  const candidates = meta.candidateSections || [];
  if (candidates.length === 0) throw new AgentError('No sections were found in this session, so there is nothing to choose.', 409);
  const chosen = validSectionNumbers(body.section_numbers, candidates);
  const confirmedBy = cleanText(body.confirmed_by, MAX_CONFIRMED_BY) || null;
  await recordConfirmation(sessionId, meta, chosen, { source: 'map', confirmedBy, confirmedByUserId: userId });
  return stateView(readSessionMetadataSync(sessionId), { map: true });
}

/**
 * The agent's SUGGESTION of sections (December 2026, Derek): stored on the
 * session, shown to the agent (`suggestion`) and ticked to start with on the
 * map page. It never records a choice: the user still confirms, in the chat
 * (generator_confirm_sections, which requires their own reply) or on the map
 * ("Use these sections"). Allowed only while the session awaits a choice;
 * calling it again replaces the suggestion; an empty list clears it.
 *
 * @param {number} userId
 * @param {string} sessionId
 * @param {{section_numbers: number[], reasons?: string[]|Object<string,string>}} body
 *   reasons: one short reason per section, either in the same order as
 *   section_numbers or keyed by section number
 */
export async function suggestAgentSections(userId, sessionId, body = {}) {
  const meta = ownedSession(userId, sessionId);
  const state = deriveState(meta);
  if (state !== 'awaiting_confirmation') {
    const why = state === 'searching'
      ? 'The section search is still running. Wait for it to finish, then suggest sections from the list.'
      : 'Sections can only be suggested while the session is waiting for the user\'s choice. ' +
        (state === 'confirmed' || state === 'ready' || state === 'generation_failed' || state === 'generating'
          ? 'The user has already chosen; to change the choice, ask the user and record it with generator_confirm_sections.'
          : 'Start a new session.');
    throw new AgentError(why, 409);
  }
  const candidates = meta.candidateSections || [];
  if (candidates.length === 0) throw new AgentError('No sections were found in this session, so there is nothing to suggest.', 409);

  const numbers = body.section_numbers;
  if (Array.isArray(numbers) && numbers.length === 0) {
    updateAgentMetadataSync(sessionId, agent => { agent.suggestion = null; });
    return { ...(await stateView(readSessionMetadataSync(sessionId))), next_step: 'Suggestion cleared.' };
  }
  if (!Array.isArray(numbers)) {
    throw new AgentError('section_numbers must list the numbers (from the section list) of the sections you suggest, e.g. [1, 3, 4]; an empty list clears the suggestion.');
  }
  const suggested = validSectionNumbers(numbers, candidates);

  const reasons = {};
  const given = body.reasons;
  if (Array.isArray(given)) {
    numbers.forEach((n, i) => {
      const text = cleanText(given[i], MAX_SUGGESTION_REASON);
      if (text && suggested.includes(n)) reasons[n] = text;
    });
  } else if (given && typeof given === 'object') {
    for (const [key, value] of Object.entries(given)) {
      const n = Number(key);
      const text = cleanText(value, MAX_SUGGESTION_REASON);
      if (text && suggested.includes(n)) reasons[n] = text;
    }
  } else if (given !== undefined) {
    throw new AgentError('reasons must be a list of short reasons in the same order as section_numbers, or an object keyed by section number.');
  }

  updateAgentMetadataSync(sessionId, agent => {
    agent.suggestion = { sectionNumbers: suggested, reasons, at: new Date().toISOString() };
  });
  return {
    ...(await stateView(readSessionMetadataSync(sessionId))),
    next_step: 'Suggestion recorded; NOTHING is chosen yet. Tell the user which sections you suggest and why, and that the ' +
      'full list is still available. They confirm in the chat (then call generator_confirm_sections with their own reply) ' +
      'or on the map page, where the suggested sections are ticked to start with and they press "Use these sections".'
  };
}

// ── 4. Combined generation job ──────────────────────────────────────────────

async function runCombinedGeneration(data, updateProgress) {
  const { sessionId, spacingMetres, networkName, maxNodes, maxGradientPercent } = data;
  const sessionPath = sessionPathOf(sessionId);
  // One date stamp for every file of this run (utils/outputNames.js).
  const outputStamp = makeOutputStamp();
  updateAgentMetadataSync(sessionId, agent => {
    if (agent.generation) {
      agent.generation.status = 'running';
      agent.generation.outputStamp = outputStamp;
    }
  });
  try {
    const meta = readSessionMetadataSync(sessionId);
    const segments = buildGeometrySegments(meta);

    const geometry = await deps.runGeometryGeneration(
      { sessionId, sessionPath, spacingMetres, segments, maxGradientPercent, outputStamp },
      (p, step) => updateProgress(Math.floor(p * 0.6), `Geometry: ${step}`)
    );
    if (!geometry.successfulSections) {
      const reasons = (geometry.results || []).map(r => `${r.section}: ${r.error || 'no result'}`).join('; ');
      throw new AgentError(`Geometry could not be generated for any leg of the route (${reasons}). Check the chosen sections cover the route, or try different waypoints.`);
    }

    const fresh = readSessionMetadataSync(sessionId);
    const infrastructure = await deps.runInfrastructureGeneration(
      {
        sessionId,
        sessionPath,
        confirmedSections: fresh.confirmedSections,
        networkName,
        geometryDir: path.join(sessionPath, 'geometry'),
        bbox: mergeSearchBboxes(fresh.searchBboxes || []),
        maxNodes,
        // Infrastructure gets its own stamp (when its step starts).
        infrastructureStamp: makeOutputStamp()
      },
      (p, step) => updateProgress(60 + Math.floor(p * 0.4), `Infrastructure: ${step}`)
    );

    const allWarnings = [
      ...(geometry.regionsWarning ? [geometry.regionsWarning] : []),
      ...((geometry.speedboards && geometry.speedboards.warnings) || []),
      ...(geometry.results || []).flatMap(r => (r.warnings || []).map(w => `${r.section}: ${w}`)),
      ...(infrastructure.warnings || [])
    ];
    // Warnings the user must see (serious, and "check these": platform
    // merges and numbers, slips, diamonds, no speed data, ...) are kept in
    // full and never shortened; only the information notes are shortened.
    const groups = groupWarnings(allWarnings);
    const warningsToReview = [...groups.serious, ...groups.review];
    const { warnings: notes, omitted: notesOmitted } = shortenWarnings(groups.info, { maxItems: 10, maxChars: 300 });
    // Serious problems are kept apart from the warnings: never shortened,
    // shown first (see describeSeriousProblems in generation/pipeline.js).
    const seriousProblems = Array.isArray(geometry.seriousProblems) ? geometry.seriousProblems : [];
    const summary = {
      settings: {
        spacing_metres: spacingMetres,
        max_gradient_percent: maxGradientPercent,
        network_name: networkName
      },
      routes: summariseGeometry(geometry),
      speedboards: summariseSpeedboards(geometry.speedboards),
      legs_generated: geometry.successfulSections,
      legs_total: geometry.totalSections,
      infrastructure_nodes: infrastructure.nodeCount,
      infrastructure_connections: infrastructure.connectionCount,
      node_limit: maxNodes,
      file_stamps: fileStampsView({ outputStamp, infrastructureStamp: infrastructure.infrastructureStamp })
    };
    const outputs = listOutputsSync(sessionPath, { geometry: outputStamp, infrastructure: infrastructure.infrastructureStamp });
    updateAgentMetadataSync(sessionId, agent => {
      agent.generation = {
        ...agent.generation,
        status: 'completed',
        finishedAt: new Date().toISOString(),
        infrastructureStamp: infrastructure.infrastructureStamp || null,
        seriousProblems,
        summary,
        warningsToReview,
        notes,
        notesOmitted,
        outputs
      };
      agent.generation.zipFileName = zipFileName({ agent });
    });
    return { seriousProblems, summary, warningsToReview, notes, outputs };
  } catch (error) {
    try {
      updateAgentMetadataSync(sessionId, agent => {
        agent.generation = { ...agent.generation, status: 'failed', finishedAt: new Date().toISOString(), error: error.message };
      });
    } catch (metaErr) {
      console.error(`[Agent] Could not record the failure for session ${sessionId}: ${metaErr.message}`);
    }
    throw error;
  }
}

/**
 * @param {number} userId
 * @param {string} sessionId
 * @param {{network_name?: string, spacing_metres?: number}} body
 */
export async function startAgentGeneration(userId, sessionId, body = {}) {
  const meta = ownedSession(userId, sessionId);
  const state = deriveState(meta);
  if (state === 'generating') throw new AgentError('Files are already being generated for this session. Follow that job with generator_get_job_status.', 409);
  if (state === 'searching') throw new AgentError('The section search is still running. Wait for it, show the user the list and record their choice first.', 409);
  if (state === 'search_failed') throw new AgentError('The section search failed for this session. Start a new session.', 409);
  if (!meta.agent.confirmation || !Array.isArray(meta.confirmedSections) || meta.confirmedSections.length === 0) {
    throw new AgentError('The user has not chosen any sections yet. Show them the numbered section list and ask which to include: record their answer with generator_confirm_sections, or they can tick sections on the map page and press "Use these sections". Then read the choice back to them before generating.', 409);
  }

  let spacingMetres = SPACING_DEFAULT;
  if (body.spacing_metres !== undefined && body.spacing_metres !== null) {
    spacingMetres = Number(body.spacing_metres);
    if (!Number.isFinite(spacingMetres) || spacingMetres < SPACING_MIN || spacingMetres > SPACING_MAX) {
      throw new AgentError(`spacing_metres must be between ${SPACING_MIN} and ${SPACING_MAX} (default ${SPACING_DEFAULT}).`);
    }
  }
  let maxGradientPercent;
  try {
    maxGradientPercent = parseMaxGradientPercent(body.max_gradient_percent);
  } catch (rangeError) {
    throw new AgentError(`max_gradient_percent: ${rangeError.message}`);
  }
  const networkName = cleanText(body.network_name, MAX_LABEL) || 'Railway Network';

  const limits = agentLimits();
  const allowed = generationStarts.check(userId, limits.generationsPerHour);
  if (!allowed.allowed) {
    throw new AgentError(`Limit reached: at most ${limits.generationsPerHour} generations per hour. Try again in about ${allowed.retryAfterMinutes} minute(s).`, 429);
  }
  checkActiveJobs(userId);

  updateAgentMetadataSync(sessionId, agent => {
    agent.generation = { status: 'queued', queuedAt: new Date().toISOString(), networkName, spacingMetres, maxGradientPercent };
  });
  generationStarts.record(userId);
  const jobId = jobQueue.createJob(
    'agent-generation',
    { ownerId: userId, sessionId, spacingMetres, networkName, maxGradientPercent, maxNodes: limits.maxNodes },
    (data, updateProgress) => runCombinedGeneration(data, updateProgress)
  );
  updateAgentMetadataSync(sessionId, agent => { agent.generation.jobId = jobId; });

  const legs = (meta.searchBboxes || []).length;
  return {
    job_id: jobId,
    session_id: sessionId,
    status: jobStatusName((jobQueue.getJob(jobId) || {}).status || 'pending'),
    queue_position: jobQueue.queuePosition(jobId) || undefined,
    network_name: networkName,
    spacing_metres: spacingMetres,
    max_gradient_percent: maxGradientPercent,
    expected_duration: `roughly ${Math.max(1, legs)} to ${Math.max(3, legs * 3)} minutes (geometry about 30-60 s per leg, then 2-5 minutes for infrastructure)`,
    generations_used_this_hour: allowed.used + 1,
    generations_per_hour_limit: limits.generationsPerHour
  };
}

// ── 5. Job status ───────────────────────────────────────────────────────────

function findSessionForJob(userId, jobId) {
  for (const id of listSessionIdsSync()) {
    const meta = readSessionMetadataSync(id);
    if (!meta || !meta.agent || meta.agent.ownerId !== userId || isExpired(meta)) continue;
    if (meta.agent.generation && meta.agent.generation.jobId === jobId) return { meta, kind: 'generation' };
    if (meta.agent.search && meta.agent.search.jobId === jobId) return { meta, kind: 'section_search' };
  }
  return null;
}

export async function getAgentJobStatus(userId, jobId) {
  if (typeof jobId !== 'string' || !/^job-[a-z-]+-\d+-[0-9a-z]+$/.test(jobId)) {
    throw new AgentError('Job not found.', 404);
  }
  const jobMeta = jobQueue.getJobMeta(jobId);
  if (jobMeta && jobMeta.ownerId !== userId) throw new AgentError('Job not found.', 404);

  const found = findSessionForJob(userId, jobId);
  if (!found) throw new AgentError('Job not found. Finished jobs are kept for as long as their session (24 hours).', 404);
  const { meta, kind } = found;
  const record = kind === 'generation' ? meta.agent.generation : meta.agent.search;
  const job = jobQueue.getJob(jobId);

  // Serious problems first, in full (never shortened like the warnings).
  const response = {};
  if (kind === 'generation' && Array.isArray(record.seriousProblems) && record.seriousProblems.length > 0) {
    response.serious_problems = record.seriousProblems;
    response.serious_problems_note = SERIOUS_PROBLEMS_NOTE;
  }
  Object.assign(response, { job_id: jobId, kind, session_id: meta.id, session_expires_at: meta.expiresAt });
  if (record.status === 'completed' || record.status === 'done') {
    response.status = kind === 'generation' ? generationStatusName(record) : 'completed';
  } else if (record.status === 'failed') {
    response.status = 'failed';
    response.error = record.error;
  } else if (job) {
    response.status = jobStatusName(job.status);
    response.progress = job.progress;
    if (job.currentStep) response.current_step = job.currentStep;
    const position = jobQueue.queuePosition(jobId);
    if (position) response.queue_position = position;
  } else {
    response.status = 'lost';
    response.error = kind === 'generation'
      ? 'The File Generator restarted while this job was waiting or running, so it was lost. Start it again with generator_generate_files (the confirmed selection is kept).'
      : 'The File Generator restarted during the section search. Start a new session.';
  }

  if (kind === 'generation' && (response.status === 'completed' || response.status === 'completed_with_problems')) {
    response.summary = record.summary;
    Object.assign(response, warningsView(record));
    response.outputs = record.outputs;
    if (record.zipFileName) response.download_file_name = record.zipFileName;
    response.attribution = AGENT_ATTRIBUTION_NOTE;
  }
  if (kind === 'section_search' && response.status === 'completed') {
    response.next_step = 'Call generator_get_session to see the numbered list of sections.';
  }
  return response;
}

// ── 6. Outputs-only download ────────────────────────────────────────────────

/**
 * Stream the outputs-only ZIP to an HTTP response:
 * Infrastructure_<stamp>.csv, Regions_<stamp>.csv, Speedboards_<stamp>.csv, Geometry_<stamp>.kmz and
 * the geometry CSVs in a Geometry/ folder, and ATTRIBUTION.txt; the ZIP is <label>_<stamp>.zip.
 * Never the OSM caches, *_wayids.csv, *_topology.json,
 * corridor_polygons.json or session.json.
 */
export async function streamAgentOutputs(userId, sessionId, res) {
  const meta = ownedSession(userId, sessionId);
  if (deriveState(meta) !== 'ready') {
    throw new AgentError('The files for this session are not ready (generation has not finished successfully).', 409);
  }
  const sessionPath = sessionPathOf(sessionId);
  const gen = meta.agent.generation;
  const outputs = listOutputFilesSync(sessionPath, { geometry: gen.outputStamp, infrastructure: gen.infrastructureStamp });
  if (outputs.length === 0) throw new AgentError('No output files were found for this session.', 404);

  const fileName = zipFileName(meta);

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Cache-Control', 'no-store');

  const archive = archiver('zip', { zlib: { level: 9 } });
  await new Promise((resolve, reject) => {
    archive.on('error', reject);
    res.on('close', resolve);
    archive.on('end', resolve);
    archive.pipe(res);
    for (const out of outputs) {
      if (typeof out.content === 'string') archive.append(out.content, { name: out.file });
      else archive.file(out.source, { name: out.file });
    }
    archive.finalize();
  });
}
