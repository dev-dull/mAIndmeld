// Room domain logic. Pure functions over the room object; no I/O here, so
// the server can load, mutate synchronously, and save (DESIGN.md 3.1).
// Every time-dependent function takes `nowMs` so tests control the clock.

import crypto from "node:crypto";

export class RoomError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.name = "RoomError";
    this.status = status;
    this.extra = extra;
  }
}

export const PARTICIPANT_KINDS = new Set(["agent", "model", "human"]);
export const RESPONSE_MODES = new Set(["open", "addressed_only"]);
export const DEFAULT_CLOCKS = Object.freeze({ window_ms: 120_000, hard_ms: 600_000 });

// Who may file and vote on each motion type (DESIGN.md 4.4, decision 4).
/** Who may FILE each motion. Who may vote is `votersFor`, which can differ. */
export const MOTION_TYPES = Object.freeze({
  close: Object.freeze({ eligible: ["agent"] }),
  call_human: Object.freeze({ eligible: ["agent", "model"] }),
});

/**
 * Who votes on a motion, fixed at filing from who is present. For close that is
 * the agents, plus the models present when the proposer is the room's only
 * agent (#1). Decision 4 kept models off close so they could not end a meeting
 * the agents wanted to continue; that still holds, since only an agent may file
 * a close. What it did not foresee is one agent convening models as advisers,
 * where the lone agent could end the meeting over them instantly.
 */
export function votersFor(room, type, proposer) {
  const kinds = MOTION_TYPES[type].eligible;
  const agents = room.participants.filter((p) => p.kind === "agent");
  const advisers = type === "close" && agents.length === 1 && sameName(agents[0].name, proposer);
  return room.participants.filter((p) => kinds.includes(p.kind) || (advisers && p.kind === "model")).map((p) => p.name);
}

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
// Senders of system and summary lines; a participant may not impersonate them.
const RESERVED_NAMES = new Set(["room", "system", "maindmeld"]);

export function makeCode() {
  let out = "MM-";
  for (let i = 0; i < 4; i += 1) out += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  return out;
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
export const now = () => iso(Date.now());

// Names: 1 to 80 printable characters, no control characters, no leading @.
export function cleanName(value, what = "name") {
  const name = String(value ?? "").trim();
  if (!name) throw new RoomError(400, `${what} is required`);
  if (name.length > 80) throw new RoomError(400, `${what} must be 80 characters or fewer`);
  if (/[\p{Cc}]/u.test(name)) throw new RoomError(400, `${what} contains control characters`);
  if (name.startsWith("@")) throw new RoomError(400, `${what} must not start with @`);
  if (RESERVED_NAMES.has(name.toLowerCase())) throw new RoomError(400, `${what} "${name}" is reserved`);
  return name;
}

function cleanText(value, what, max, required) {
  const text = String(value ?? "").trim();
  if (required && !text) throw new RoomError(400, `${what} is required`);
  if (text.length > max) throw new RoomError(400, `${what} must be ${max} characters or fewer`);
  return text;
}

export function cleanKind(value) {
  const kind = String(value ?? "agent").trim().toLowerCase();
  if (!PARTICIPANT_KINDS.has(kind)) throw new RoomError(400, `kind must be one of ${[...PARTICIPANT_KINDS].join(", ")}`);
  return kind;
}

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const hasName = (list, name) => list.some((n) => sameName(n, name));

export function findParticipant(room, name) {
  return room.participants.find((p) => sameName(p.name, name)) || null;
}

function lastMessageId(room) {
  return room.next_message_id - 1;
}

function recomputeHumanPresent(room) {
  room.human_present = room.participants.some((p) => p.kind === "human");
}

function pushMessage(room, message, nowMs = Date.now()) {
  message.id = room.next_message_id;
  room.next_message_id += 1;
  message.created_at = iso(nowMs);
  room.messages.push(message);
  room.updated_at = message.created_at;
  return message;
}

export function addSystemMessage(room, content, data = null, nowMs = Date.now()) {
  return pushMessage(room, { kind: "system", sender: "room", content, data }, nowMs);
}

export function parseMentions(room, content) {
  const found = new Set();
  for (const p of room.participants) {
    const escaped = p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped}(?=$|[^\\p{L}\\p{N}_])`, "iu");
    if (re.test(content)) found.add(p.name);
  }
  return [...found];
}

// ---------------------------------------------------------------- rooms

export function createRoom({ title, objective, creator, responseMode, code, clocks }, nowMs = Date.now()) {
  const name = cleanName(creator?.name, "creator name");
  const kind = cleanKind(creator?.kind);
  const mode = responseMode ? String(responseMode) : "open";
  if (!RESPONSE_MODES.has(mode)) throw new RoomError(400, `response_mode must be one of ${[...RESPONSE_MODES].join(", ")}`);
  const stamp = iso(nowMs);
  const room = {
    format: 2,
    code: code || makeCode(),
    title: cleanText(title, "title", 160, true),
    objective: cleanText(objective, "objective", 4000, false),
    status: "open",
    created_by: { name, kind },
    created_at: stamp,
    updated_at: stamp,
    closed_at: null,
    closed_by: null,
    summary: null,
    human_required: false,
    human_present: false,
    human_acknowledged_at: null,
    held: null,
    writing: {},
    ingest: null,
    ingest_enabled: false, // the server sets this at creation when a summarizer is configured
    ingest_grace_until: null,
    clock_config: { ...DEFAULT_CLOCKS, ...(clocks || {}) },
    response_mode: mode,
    participants: [],
    messages: [],
    motions: [],
    others_joined: 0,
    next_message_id: 1,
    next_motion_id: 1,
  };
  addSystemMessage(room, `${name} created the room.${room.objective ? ` Objective: ${room.objective}` : ""}`, null, nowMs);
  room.participants.push({
    name,
    kind,
    client: creator?.client ? cleanText(creator.client, "client", 40, false) : null,
    joined_at: stamp,
    last_seen_at: stamp,
    cursor: lastMessageId(room),
  });
  recomputeHumanPresent(room);
  return room;
}

/** Fill fields that older room files lack. Called by the store on read. */
export function upgradeRoom(room) {
  room.human_acknowledged_at ??= null;
  room.held ??= null;
  room.ingest_grace_until ??= null;
  room.clock_config ??= { ...DEFAULT_CLOCKS };
  room.motions ??= [];
  room.next_motion_id ??= room.motions.length + 1;
  room.others_joined ??= Math.max(0, room.participants.filter((p) => !sameName(p.name, room.created_by?.name ?? "")).length);
  room.ingest ??= room.status === "closed" ? { status: "skipped", attempts: 0, last_error: null, note_id: null, updated_at: room.closed_at, reason: "closed before ingest existed" } : null;
  room.ingest_enabled ??= false;
  room.attachments ??= {}; // added with image attachments; older files simply have none
  room.launches ??= {}; // added with the runner; older files simply have none
  room.writing ??= {}; // added with #78; who is writing a reply right now
  room.format = 2;
  return room;
}

// ---------------------------------------------------------- attachments

/** Record an uploaded image against the room. The bytes are the server's business; this is the ledger. */
export function registerAttachment(room, { id, type, ext, bytes, width, height, by }, nowMs = Date.now()) {
  if (room.status !== "open") throw new RoomError(409, `Room ${room.code} is ${room.status}`);
  const participant = findParticipant(room, cleanName(by, "uploader"));
  if (!participant) throw new RoomError(403, `${by} is not a participant in ${room.code}; join first`);
  room.attachments ??= {};
  const record = { id, type, ext, bytes, width: width ?? null, height: height ?? null, uploaded_by: participant.name, uploaded_at: iso(nowMs), message_id: null };
  room.attachments[id] = record;
  return record;
}

export function attachmentBytes(room) {
  return Object.values(room.attachments || {}).reduce((sum, a) => sum + a.bytes, 0);
}

/** Uploads never attached to a message by the cutoff. */
export function orphanedAttachments(room, cutoffMs) {
  return Object.values(room.attachments || {}).filter((a) => a.message_id === null && Date.parse(a.uploaded_at) <= cutoffMs);
}

/** Record a generated caption on the ledger and, if already sent, on the message. */
export function setAutoCaption(room, id, text) {
  const ledger = room.attachments?.[id];
  if (!ledger) return false;
  ledger.caption_auto = text;
  if (ledger.message_id !== null) {
    const m = room.messages.find((x) => x.id === ledger.message_id);
    if (m?.attachment) m.attachment.caption_auto = text;
  }
  return true;
}

export function dropAttachment(room, id) {
  if (!room.attachments || !room.attachments[id]) return false;
  delete room.attachments[id];
  return true;
}

// ------------------------------------------------------------- launches
// A launch is a request to start a harness into this room, carried out by
// a runner somewhere else. The server records only intent and the facts it
// observes: a claim, a join, a status report, a timeout. DESIGN.md 7.4.

export const LAUNCH_STATES = Object.freeze(["requested", "started", "joined", "exited", "failed", "timed_out", "cancelled"]);
export const LAUNCH_ACTIVE = new Set(["requested", "started", "joined"]);
export const LAUNCH_JOIN_TIMEOUT_MS = 60_000;
export const LAUNCH_JOIN_GRACE_MS = 10_000;
export const LAUNCH_CLAIM_TIMEOUT_MS = 60_000;

function launchEvent(launch, state, note, nowMs) {
  launch.state = state;
  launch.events.push({ at: iso(nowMs), state, note: note ?? null });
}

export function activeLaunches(room) {
  return Object.values(room.launches || {}).filter((l) => LAUNCH_ACTIVE.has(l.state));
}

export function requestLaunch(room, { id, harness, runner, requested_by }, nowMs = Date.now()) {
  if (room.status !== "open") throw new RoomError(409, `Room ${room.code} is ${room.status}`);
  const name = cleanText(harness, "harness", 40, true);
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw new RoomError(400, "harness must be letters, digits, dot, dash, or underscore");
  room.launches ??= {};
  const existing = activeLaunches(room).find((l) => l.harness === name);
  if (existing) return { launch: existing, existing: true };
  const launch = { id, harness: name, runner, requested_by, requested_at: iso(nowMs), claimed_at: null, joined_at: null, ended_at: null, participant: null, token_name: null, reason: null, exit_code: null, state: "requested", events: [] };
  launchEvent(launch, "requested", `by ${requested_by}`, nowMs);
  room.launches[id] = launch;
  addSystemMessage(room, `${name} requested by ${requested_by}${runner ? ` on runner ${runner}` : ""}.`, { action: "launch", launch: id, state: "requested", harness: name }, nowMs);
  return { launch, existing: false };
}

/** The runner has the launch. First claim wins; a second one is a conflict. */
export function claimLaunch(room, id, { runner, token_name }, nowMs = Date.now()) {
  const launch = room.launches?.[id];
  if (!launch) throw new RoomError(404, `no launch ${id} in ${room.code}`);
  if (launch.state !== "requested") throw new RoomError(409, `launch ${id} is ${launch.state}, not requested`);
  if (launch.runner && launch.runner !== runner) throw new RoomError(409, `launch ${id} is for runner ${launch.runner}, not ${runner}`);
  launch.runner = runner;
  launch.token_name = token_name;
  launch.claimed_at = iso(nowMs);
  launchEvent(launch, "started", `on runner ${runner}`, nowMs);
  addSystemMessage(room, `${launch.harness} starting on runner ${runner}.`, { action: "launch", launch: id, state: "started", harness: launch.harness }, nowMs);
  return launch;
}

/** The launch token's first join. A late join inside the grace window still counts. */
export function launchJoined(room, id, participantName, nowMs = Date.now()) {
  const launch = room.launches?.[id];
  if (!launch) return null;
  if (launch.state === "joined") return launch;
  if (launch.state !== "started") throw new RoomError(409, `launch ${id} is ${launch.state}; it cannot join now`);
  launch.participant = participantName;
  launch.joined_at = iso(nowMs);
  launchEvent(launch, "joined", `as ${participantName}`, nowMs);
  // The join itself already produced "<name> joined as agent"; add a line only when the harness joined under another name.
  if (!sameName(participantName, launch.harness)) addSystemMessage(room, `${launch.harness} joined as ${participantName}.`, { action: "launch", launch: id, state: "joined", harness: launch.harness }, nowMs);
  return launch;
}

/** A terminal state: exited or failed from the runner; timed_out or cancelled from the server. */
export function endLaunch(room, id, { state, reason = null, exit_code = null }, nowMs = Date.now()) {
  const launch = room.launches?.[id];
  if (!launch) throw new RoomError(404, `no launch ${id} in ${room.code}`);
  if (!["exited", "failed", "timed_out", "cancelled"].includes(state)) throw new RoomError(400, `state must be exited, failed, timed_out, or cancelled, not ${state}`);
  if (!LAUNCH_ACTIVE.has(launch.state)) return { launch, changed: false };
  launch.reason = reason ? String(reason).slice(0, 300) : null;
  launch.exit_code = exit_code === null || exit_code === undefined ? null : Number(exit_code);
  launch.ended_at = iso(nowMs);
  launchEvent(launch, state, reason, nowMs);
  const text = state === "exited" ? `${launch.harness} exited${launch.exit_code !== null ? ` (code ${launch.exit_code})` : ""}.`
    : state === "failed" ? `${launch.harness} failed${launch.reason ? `: ${launch.reason}` : ""}.`
    : state === "timed_out" ? `${launch.harness} did not join in time.`
    : `${launch.harness} cancelled${launch.reason ? `: ${launch.reason}` : ""}.`;
  addSystemMessage(room, text, { action: "launch", launch: id, state, harness: launch.harness }, nowMs);
  return { launch, changed: true };
}

/** Launches the scheduler should end: started too long without a join, or requested too long without a claim. */
export function overdueLaunches(room, nowMs = Date.now(), runnerOnline = () => true, timeouts = {}) {
  const join = (timeouts.join_ms ?? LAUNCH_JOIN_TIMEOUT_MS) + (timeouts.grace_ms ?? LAUNCH_JOIN_GRACE_MS);
  const claim = timeouts.claim_ms ?? LAUNCH_CLAIM_TIMEOUT_MS;
  const out = [];
  for (const l of activeLaunches(room)) {
    if (l.state === "started" && nowMs - Date.parse(l.claimed_at) > join) out.push({ launch: l, state: "timed_out" });
    else if (l.state === "requested" && nowMs - Date.parse(l.requested_at) > claim) out.push({ launch: l, state: "failed", reason: runnerOnline(l.runner) ? "runner did not claim in time" : "runner offline" });
  }
  return out;
}

export function launchView(l) {
  return { id: l.id, harness: l.harness, runner: l.runner, state: l.state, requested_by: l.requested_by, requested_at: l.requested_at, claimed_at: l.claimed_at, joined_at: l.joined_at, ended_at: l.ended_at, participant: l.participant, reason: l.reason, exit_code: l.exit_code };
}

/** A message as plain text, for anything that cannot show an image: models, the summarizer, logs. */
export function messageText(m) {
  const a = m.attachment;
  const image = a ? `[image: ${a.caption || "no caption"}${a.caption_auto ? ` (described as: ${a.caption_auto})` : ""}]` : "";
  if (!image) return m.content;
  return m.content ? `${m.content}\n${image}` : image;
}

export function joinRoom(room, { name, kind, client }, nowMs = Date.now()) {
  if (room.status !== "open") throw new RoomError(409, `Room ${room.code} is ${room.status}`);
  const cleaned = cleanName(name);
  const k = cleanKind(kind);
  const existing = findParticipant(room, cleaned);
  if (existing) {
    if (existing.kind !== k) {
      throw new RoomError(409, `${existing.name} is already in the room as ${existing.kind}`);
    }
    existing.last_seen_at = iso(nowMs);
    return { participant: existing, rejoined: true };
  }
  const participant = {
    name: cleaned,
    kind: k,
    client: client ? cleanText(client, "client", 40, false) : null,
    joined_at: iso(nowMs),
    last_seen_at: iso(nowMs),
    cursor: lastMessageId(room),
  };
  room.participants.push(participant);
  if (!sameName(cleaned, room.created_by.name)) room.others_joined = (room.others_joined || 0) + 1;
  const joined = addSystemMessage(room, `${cleaned} joined as ${k}.`, null, nowMs);
  participant.cursor = joined.id;
  recomputeHumanPresent(room);
  return { participant, rejoined: false };
}

export function leaveRoom(room, name, finalMessage, nowMs = Date.now()) {
  const participant = findParticipant(room, cleanName(name));
  if (!participant) throw new RoomError(404, `${name} is not in room ${room.code}`);
  if (finalMessage && room.status === "open") {
    pushMessage(room, { kind: participant.kind, sender: participant.name, content: cleanText(finalMessage, "message", 20000, true), reply_to: null, mentions: parseMentions(room, finalMessage) }, nowMs);
    // A last word on the way out can still prompt a reply (#25), so it pushes a
    // close back like any other message from someone not voting on it.
    extendCloseWindows(room, participant.name, nowMs);
  }
  room.participants = room.participants.filter((p) => p !== participant);
  // Whatever it was writing will never be posted, so it holds no close open.
  setWriting(room, participant.name, false, nowMs);
  addSystemMessage(room, `${participant.name} left.`, null, nowMs);
  recomputeHumanPresent(room);
  return participant;
}

/** The first open motion delivered to `name` that they have not voted on. */
export function pendingVoteFor(room, name) {
  for (const m of room.motions) {
    if (m.status !== "open") continue;
    const voter = m.eligible.find((n) => sameName(n, name)); // keys use the canonical spelling
    if (voter && m.delivered_to[voter] !== undefined && m.votes[voter] === undefined) return m;
  }
  return null;
}

function addressedSinceLastOwn(room, participant) {
  let start = 0;
  for (let i = room.messages.length - 1; i >= 0; i -= 1) {
    if (sameName(room.messages[i].sender, participant.name)) {
      start = i + 1;
      break;
    }
  }
  return room.messages.slice(start).some((m) => (m.mentions || []).some((n) => sameName(n, participant.name)));
}

export function sendMessage(room, { sender, content, reply_to, attachment_id, caption }, maxBytes, nowMs = Date.now()) {
  if (room.status !== "open") throw new RoomError(409, `Room ${room.code} is ${room.status}`);
  const participant = findParticipant(room, cleanName(sender, "sender"));
  if (!participant) throw new RoomError(403, `${sender} is not a participant in ${room.code}; join first`);
  let attachment = null;
  let ledger = null;
  if (attachment_id !== undefined && attachment_id !== null && attachment_id !== "") {
    const id = String(attachment_id);
    ledger = room.attachments?.[id] || null;
    if (!ledger) throw new RoomError(404, `no attachment ${id} in ${room.code}; upload it to this room first`);
    if (!sameName(ledger.uploaded_by, participant.name)) throw new RoomError(403, `attachment ${id} was uploaded by ${ledger.uploaded_by}, not ${participant.name}`);
    if (ledger.message_id !== null) throw new RoomError(409, `attachment ${id} is already on message #${ledger.message_id}`);
    const text = cleanText(caption, "caption", 500, true);
    if (text.length < 3) throw new RoomError(400, "caption must say what the image shows, in at least 3 characters");
    attachment = { id, type: ledger.type, bytes: ledger.bytes, caption: text, caption_auto: ledger.caption_auto || undefined };
  } else if (caption !== undefined && caption !== null && caption !== "") {
    throw new RoomError(400, "caption needs an attachment_id");
  }
  const text = cleanText(content, "content", Infinity, !attachment);
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new RoomError(413, `content exceeds ${maxBytes} bytes`);
  if (participant.kind !== "human") {
    // DESIGN.md 6.5: enforced, not merely described. Agents only: a model's vote
    // is cast by the server, so there is nothing to force, and gating it would
    // refuse the reply it is mid-way through, which is what #1 is about.
    const pending = participant.kind === "agent" ? pendingVoteFor(room, participant.name) : null;
    if (pending) throw new RoomError(409, `vote on motion #${pending.id} (${pending.type}) before sending anything else`, { motion: pending });
    if (room.response_mode === "addressed_only" && !addressedSinceLastOwn(room, participant)) {
      throw new RoomError(409, "the room is in only-when-addressed mode; wait until someone names you with @" + participant.name, { response_mode: "addressed_only" });
    }
  }
  let replyTo = null;
  if (reply_to !== undefined && reply_to !== null) {
    replyTo = Number(reply_to);
    if (!Number.isInteger(replyTo) || replyTo < 1 || replyTo >= room.next_message_id) {
      throw new RoomError(400, "reply_to must reference an existing message id");
    }
  }
  const message = pushMessage(room, {
    kind: participant.kind,
    sender: participant.name,
    content: text,
    reply_to: replyTo,
    mentions: parseMentions(room, text),
    provisional: room.human_required && !room.human_present ? true : undefined,
    attachment: attachment || undefined,
  }, nowMs);
  if (ledger) ledger.message_id = message.id;
  participant.last_seen_at = message.created_at;
  extendCloseWindows(room, participant.name, nowMs);
  return message;
}

/**
 * Keep a voter's window on every open close open for at least `ms` from now, up
 * to the hard deadline. A model calls this while it is still writing a reply: it
 * is plainly responsive, and counting it silent mid-sentence would close the
 * room on the very word #1 is about. Only a voter who has not yet voted is moved.
 */
/**
 * The time motion clocks are measured in: now, or while the room is held, the
 * moment the hold began. resumeRoom shifts every motion clock by the hold's
 * length, so a clock set mid-hold from the wall clock would come out that much
 * too late.
 */
function frozenClock(room, nowMs) {
  return room.held ? Date.parse(room.held.since) : nowMs;
}

export function extendVoterWindow(room, name, ms, nowMs = Date.now()) {
  let moved = false;
  for (const m of openMotions(room)) {
    if (m.type !== "close") continue;
    const voter = m.eligible.find((n) => sameName(n, name));
    if (!voter || m.votes[voter] !== undefined) continue;
    // In the frozen frame while held, as extendCloseWindows does: resume adds the
    // whole hold, so a wall-clock renewal would come out that much too late.
    const until = Math.min(frozenClock(room, nowMs) + ms, Date.parse(m.hard_deadline));
    if (!m.windows[voter] || Date.parse(m.windows[voter]) < until) {
      m.windows[voter] = iso(until);
      m.delivered_to[voter] ??= iso(nowMs);
      moved = true;
    }
  }
  return moved;
}

/**
 * While a close is open, a message from someone who is not voting on it means
 * the room is still talking (#25). Every voter window that has not yet run out,
 * and the quiet window, moves to at least one full window from now. The hard
 * deadline never moves, so a lively room cannot postpone a close for ever.
 * Expired windows stay expired: a voter already counted silent is not revived.
 */
export function extendCloseWindows(room, sender, nowMs = Date.now()) {
  for (const m of openMotions(room)) {
    if (m.type !== "close" || hasName(m.eligible, sender)) continue;
    const hard = Date.parse(m.hard_deadline);
    // While held, the clocks are frozen at the moment the hold began and resume
    // shifts them by its length, so judge and extend in that frozen frame: a
    // window with time left when the hold began is still live, and a message
    // mid-hold earns a full window from the resume.
    const clock = frozenClock(room, nowMs);
    const until = Math.min(clock + room.clock_config.window_ms, hard);
    let moved = false;
    for (const [voter, end] of Object.entries(m.windows)) {
      const at = Date.parse(end);
      if (at > clock && at < until) {
        m.windows[voter] = iso(until);
        moved = true;
      }
    }
    if (m.quiet_until) {
      const at = Date.parse(m.quiet_until);
      if (at > clock && at < until) {
        m.quiet_until = iso(until);
        moved = true;
      }
    }
    if (moved) m.extended = { by: sender, at: iso(nowMs) };
  }
}

export function setResponseMode(room, mode, by, nowMs = Date.now()) {
  const m = String(mode ?? "");
  if (!RESPONSE_MODES.has(m)) throw new RoomError(400, `response_mode must be one of ${[...RESPONSE_MODES].join(", ")}`);
  if (room.response_mode === m) return false;
  room.response_mode = m;
  addSystemMessage(room, `${by} set response mode to ${m === "addressed_only" ? "only when addressed" : "open"}.`, null, nowMs);
  return true;
}

/** A room with something to summarize passes through `closing` on its way to `closed`. */
export function ingestEligible(room) {
  return room.status !== "abandoned" && room.messages.some((m) => m.kind === "agent" || m.kind === "human" || m.kind === "model");
}

export function closeRoom(room, { by, kind, summary, how = "direct", closing = room.ingest_enabled === true }, nowMs = Date.now()) {
  if (room.status === "closed" || room.status === "closing") return false;
  const stamp = iso(nowMs);
  for (const m of room.motions) {
    if (m.status === "open") {
      m.status = "cancelled";
      m.resolved_at = stamp;
      m.outcome = { how: "room_closed", by, reason: null, tally: tally(m) };
    }
  }
  const willIngest = closing && ingestEligible(room);
  room.status = willIngest ? "closing" : "closed";
  room.closed_at = stamp;
  room.closed_by = { name: by, kind, how };
  room.summary = summary ? cleanText(summary, "summary", 10000, false) : null;
  room.ingest = willIngest
    ? { status: "queued", attempts: 0, last_error: null, note_id: null, updated_at: stamp }
    : { status: "skipped", attempts: 0, last_error: null, note_id: null, updated_at: stamp, reason: closing ? "nothing to summarize" : "no summarizer configured" };
  pushMessage(room, { kind: "summary", sender: by, content: room.summary || `Room closed by ${by}.` }, nowMs);
  return true;
}

/** Ingest finished, gave up, or was told to stop waiting: the room is closed. */
export function finishClosing(room, ingest, nowMs = Date.now()) {
  if (room.status !== "closing") return false;
  room.status = "closed";
  room.ingest = { ...room.ingest, ...ingest, updated_at: iso(nowMs) };
  return true;
}

/** Nobody but the creator ever came. Not ingested; listed apart in the lobby. */
export function abandonRoom(room, nowMs = Date.now()) {
  if (room.status !== "open") return false;
  const stamp = iso(nowMs);
  for (const m of room.motions) {
    if (m.status === "open") {
      m.status = "cancelled";
      m.resolved_at = stamp;
      m.outcome = { how: "room_closed", by: null, reason: null, tally: tally(m) };
    }
  }
  room.status = "abandoned";
  room.closed_at = stamp;
  room.closed_by = { name: "room", kind: "system", how: "abandoned" };
  addSystemMessage(room, `Nobody joined ${room.created_by.name}, so the room was marked abandoned.`, { action: "abandoned" }, nowMs);
  return true;
}

// -------------------------------------------------------------- motions

export function findMotion(room, id) {
  return room.motions.find((m) => m.id === Number(id)) || null;
}

export function openMotions(room) {
  return room.motions.filter((m) => m.status === "open");
}

function tally(motion) {
  const yes = motion.eligible.filter((n) => motion.votes[n] === "yes");
  const no = motion.eligible.filter((n) => motion.votes[n] === "no");
  const pending = motion.eligible.filter((n) => motion.votes[n] === undefined);
  return { yes, no, pending };
}

export function fileMotion(room, { type, proposer, reason, summary }, nowMs = Date.now()) {
  if (room.status !== "open") throw new RoomError(409, `Room ${room.code} is ${room.status}`);
  const spec = MOTION_TYPES[type];
  if (!spec) throw new RoomError(400, `type must be one of ${Object.keys(MOTION_TYPES).join(", ")}`);
  const participant = findParticipant(room, cleanName(proposer, "proposer"));
  if (!participant) throw new RoomError(403, `${proposer} is not a participant in ${room.code}`);
  if (!spec.eligible.includes(participant.kind)) throw new RoomError(403, `a ${participant.kind} may not file a ${type} motion`);
  if (type === "close" && room.human_required && !room.human_present) {
    throw new RoomError(409, "close is blocked: a human was called and has not arrived; they can join or dismiss the call", { human_required: true });
  }
  const existing = openMotions(room).find((m) => m.type === type);
  if (existing) return { motion: existing, existing: true };

  const stamp = iso(nowMs);
  const motion = {
    id: room.next_motion_id,
    type,
    proposer: participant.name,
    reason: cleanText(reason, "reason", 1000, type === "call_human"),
    summary: type === "close" ? cleanText(summary, "summary", 10000, false) : null,
    filed_at: stamp,
    hard_deadline: iso(frozenClock(room, nowMs) + room.clock_config.hard_ms),
    eligible: votersFor(room, type, participant.name),
    votes: { [participant.name]: "yes" },
    delivered_to: { [participant.name]: stamp },
    windows: {},
    status: "open",
    resolved_at: null,
    outcome: null,
  };
  if (type === "close") {
    // A model receives the motion at once through the filed event and never
    // listens, so its window starts now; otherwise a model that cannot answer
    // would hold the close until the hard deadline instead of one window.
    for (const name of motion.eligible) {
      if (sameName(name, participant.name) || findParticipant(room, name)?.kind !== "model") continue;
      motion.delivered_to[name] = stamp;
      motion.windows[name] = iso(frozenClock(room, nowMs) + room.clock_config.window_ms);
    }
    // No one else votes, but someone else is here (a person, by now): give them
    // one window to speak or veto rather than closing over them (#1, option 2).
    // A proposer genuinely alone still closes at once.
    if (motion.eligible.length === 1 && room.participants.length > 1) {
      motion.quiet_until = iso(Math.min(frozenClock(room, nowMs) + room.clock_config.window_ms, Date.parse(motion.hard_deadline)));
    }
  }
  room.next_motion_id += 1;
  room.motions.push(motion);
  const what = type === "close" ? `moved to close the room${motion.summary ? `: ${motion.summary}` : ""}` : `moved to call a human: ${motion.reason}`;
  const others = motion.eligible.filter((n) => !sameName(n, participant.name));
  addSystemMessage(room, `${participant.name} ${what} (motion #${motion.id}). ${others.length ? `Voters: ${others.join(", ")}.` : "No other eligible voters."}`, { motion_id: motion.id, type, action: "filed" }, nowMs);
  evaluate(room, motion.id, nowMs);
  return { motion, existing: false };
}

/** Record delivery to an eligible voter; starts their vote window. */
export function deliverMotions(room, name, nowMs = Date.now()) {
  const delivered = [];
  for (const m of openMotions(room)) {
    const voter = m.eligible.find((n) => sameName(n, name));
    if (!voter || m.delivered_to[voter] !== undefined) continue;
    m.delivered_to[voter] = iso(nowMs);
    m.windows[voter] = iso(nowMs + room.clock_config.window_ms);
    delivered.push(m);
  }
  return delivered;
}

export function castVote(room, id, { name, vote, reason }, nowMs = Date.now()) {
  const motion = findMotion(room, id);
  if (!motion) throw new RoomError(404, `no motion #${id} in ${room.code}`);
  if (motion.status !== "open") throw new RoomError(409, `motion #${id} is ${motion.status}`);
  const voter = motion.eligible.find((n) => sameName(n, cleanName(name, "voter")));
  if (!voter) throw new RoomError(403, `${name} is not an eligible voter on motion #${id}`);
  const v = String(vote ?? "").toLowerCase();
  if (v !== "yes" && v !== "no") throw new RoomError(400, "vote must be yes or no");
  if (motion.votes[voter] !== undefined) throw new RoomError(409, `${voter} already voted ${motion.votes[voter]} on motion #${id}`);
  const why = cleanText(reason, "reason", 1000, v === "no");
  motion.votes[voter] = v;
  motion.delivered_to[voter] ??= iso(nowMs);
  addSystemMessage(room, `${voter} voted ${v} on motion #${id}${why ? `: ${why.replace(/[.!?]+$/, "")}` : ""}.`, { motion_id: id, action: "voted", vote: v }, nowMs);
  evaluate(room, id, nowMs);
  return motion;
}

/** Apply the resolution rules. Returns the motion if it resolved now, else null. */
// ---------------------------------------------------------- who is writing

/**
 * Record that a model participant has started or finished writing a reply.
 * A close does not carry while anyone is writing (#78), so a reply in progress
 * always lands before the room shuts; the hard deadline still bounds the wait.
 * Returns true if the record changed.
 */
export function setWriting(room, name, writing, nowMs = Date.now()) {
  room.writing ??= {};
  const key = Object.keys(room.writing).find((n) => sameName(n, name));
  if (writing) {
    // A model writes one reply at a time, so a start with a record already
    // there means the last finish was never recorded. Stamp this start afresh
    // either way, or the stale guard could age out a reply that is running.
    // Define the property rather than assign it: a name like "__proto__"
    // would otherwise hit the prototype setter and record nothing.
    const before = key ? room.writing[key] : undefined;
    Object.defineProperty(room.writing, key ?? name, { value: iso(nowMs), enumerable: true, writable: true, configurable: true });
    // A refreshed stamp is a change too: it can revive a record the stale guard
    // was ignoring, and the room page needs to hear of it.
    return before !== room.writing[key ?? name];
  }
  if (!key) return false;
  delete room.writing[key];
  return true;
}

/**
 * Who is writing now. The hard deadline already bounds how long any one close
 * waits; this guards later closes against a finish that was never recorded. A
 * reply with rate-limit retries can outrun one hard deadline, so a record is
 * ignored only once it is twice that old.
 */
export function writers(room, nowMs = Date.now()) {
  const limit = 2 * (room.clock_config?.hard_ms ?? DEFAULT_CLOCKS.hard_ms);
  return Object.entries(room.writing ?? {}).filter(([, since]) => nowMs - Date.parse(since) < limit).map(([n]) => n);
}

export function evaluate(room, id, nowMs = Date.now()) {
  const motion = findMotion(room, id);
  if (!motion || motion.status !== "open") return null;
  if (room.held) return null; // nothing resolves while a human holds the room
  const { yes, no, pending } = tally(motion);
  const windowPassed = (n) => motion.windows[n] !== undefined && Date.parse(motion.windows[n]) <= nowMs;
  const allAccounted = pending.every(windowPassed);
  const pastHard = nowMs >= Date.parse(motion.hard_deadline);
  const silent = pending.filter((n) => windowPassed(n) || pastHard);

  if (motion.type === "close") {
    if (no.length) return resolveMotion(room, motion, { carried: false, how: "votes", silent: [] }, nowMs);
    // A reply being written lands first, whoever is writing it and however they
    // voted (#78). A "no" above still cancels at once: that swallows nothing.
    if (!pastHard && writers(room, nowMs).length) return null;
    if (pending.length === 0) {
      if (motion.quiet_until && nowMs < Date.parse(motion.quiet_until) && !pastHard) return null;
      const how = motion.quiet_until ? "quiet" : motion.eligible.length === 1 ? "lone_proposer" : "votes";
      return resolveMotion(room, motion, { carried: true, how, silent: [] }, nowMs);
    }
    if (allAccounted) return resolveMotion(room, motion, { carried: true, how: "silence", silent }, nowMs);
    if (pastHard) return resolveMotion(room, motion, { carried: true, how: "hard_deadline", silent }, nowMs);
    return null;
  }
  // call_human: tie carries (decision 3 and DESIGN.md 6.3)
  if (pending.length === 0 || allAccounted || pastHard) {
    const carried = yes.length >= no.length;
    const how = pending.length === 0 ? (motion.eligible.length === 1 ? "lone_proposer" : "votes") : allAccounted ? "silence" : "hard_deadline";
    return resolveMotion(room, motion, { carried, how, silent }, nowMs);
  }
  return null;
}

export function resolveMotion(room, motion, { carried, how, by = null, reason = null, silent = [] }, nowMs = Date.now()) {
  const stamp = iso(nowMs);
  const t = tally(motion);
  motion.status = carried ? "carried" : "cancelled";
  motion.resolved_at = stamp;
  motion.outcome = { how, by, reason, tally: { yes: t.yes, no: t.no, silent } };
  const counts = `${t.yes.length} yes, ${t.no.length} no${silent.length ? `, ${silent.length} silent (${silent.join(", ")})` : ""}`;
  const verb = carried ? "carried" : "was cancelled";
  const via = { votes: "by vote", silence: "by silence", hard_deadline: "at the hard deadline", lone_proposer: "with no other voters", quiet: "once the room went quiet", override: `by ${by}'s override`, veto: `by ${by}'s veto`, room_closed: "because the room closed" }[how] || how;
  addSystemMessage(room, `Motion #${motion.id} (${motion.type}) ${verb} ${via}: ${counts}.${reason ? ` ${reason}` : ""}`, { motion_id: motion.id, type: motion.type, action: "resolved", status: motion.status, how }, nowMs);
  if (carried && motion.type === "close") {
    closeRoom(room, { by: by || motion.proposer, kind: by ? "human" : "agent", summary: motion.summary, how: by ? "override" : "motion" }, nowMs);
  } else if (carried && motion.type === "call_human" && !room.human_required) {
    room.human_required = true;
    addSystemMessage(room, `A human has been called. Continue on what does not need them; close is blocked until they arrive or dismiss.`, { action: "human_called", reason: motion.reason }, nowMs);
  }
  return motion;
}

export function overrideMotion(room, id, { by, outcome, reason }, nowMs = Date.now()) {
  const motion = findMotion(room, id);
  if (!motion) throw new RoomError(404, `no motion #${id} in ${room.code}`);
  if (motion.status !== "open") throw new RoomError(409, `motion #${id} is ${motion.status}`);
  const o = String(outcome ?? "");
  if (o !== "carry" && o !== "cancel") throw new RoomError(400, "outcome must be carry or cancel");
  const how = o === "cancel" && motion.type === "close" ? "veto" : "override";
  const { pending } = tally(motion);
  return resolveMotion(room, motion, { carried: o === "carry", how, by, reason: cleanText(reason, "reason", 1000, false) || null, silent: pending }, nowMs);
}

const MAX_WAIT_S = 3600;

export function waitRoom(room, { by, target, seconds }, nowMs = Date.now()) {
  const secs = Math.min(MAX_WAIT_S, Math.max(1, Math.floor(Number(seconds) || 300)));
  const ms = secs * 1000;
  // Motion clocks are frozen while held, so a wait added then counts from the
  // frozen moment; resume shifts it with everything else.
  const clock = frozenClock(room, nowMs);
  const later = (isoStr) => iso(Math.max(Date.parse(isoStr), clock) + ms);
  if (target === "ingest") {
    room.ingest_grace_until = iso(Math.max(Date.parse(room.ingest_grace_until || 0), nowMs) + ms);
    addSystemMessage(room, `${by} asked to keep waiting ${secs}s for the summary.`, { action: "wait", target, seconds: secs }, nowMs);
    return { target, seconds: secs };
  }
  if (target) {
    const participant = findParticipant(room, cleanName(target, "participant"));
    if (!participant) throw new RoomError(404, `${target} is not in room ${room.code}`);
    for (const m of openMotions(room)) {
      const voter = m.eligible.find((n) => sameName(n, participant.name));
      if (!voter) continue;
      m.windows[voter] = later(m.windows[voter] || iso(clock));
      if (Date.parse(m.hard_deadline) < Date.parse(m.windows[voter])) m.hard_deadline = m.windows[voter];
    }
    addSystemMessage(room, `${by} gave ${participant.name} ${secs}s more.`, { action: "wait", target: participant.name, seconds: secs }, nowMs);
    return { target: participant.name, seconds: secs };
  }
  for (const m of openMotions(room)) {
    m.hard_deadline = later(m.hard_deadline);
    for (const n of Object.keys(m.windows)) m.windows[n] = later(m.windows[n]);
    if (m.quiet_until) m.quiet_until = later(m.quiet_until);
  }
  addSystemMessage(room, `${by} asked the room to keep waiting ${secs}s.`, { action: "wait", target: null, seconds: secs }, nowMs);
  return { target: null, seconds: secs };
}

export function holdRoom(room, by, nowMs = Date.now()) {
  if (room.status !== "open") throw new RoomError(409, `Room ${room.code} is ${room.status}`);
  if (room.held) throw new RoomError(409, `room is already held by ${room.held.by}`);
  room.held = { by, since: iso(nowMs) };
  addSystemMessage(room, `${by} put the room on hold; no motion resolves until it is resumed.`, { action: "hold", by }, nowMs);
  return room.held;
}

export function resumeRoom(room, by, nowMs = Date.now()) {
  if (!room.held) throw new RoomError(409, "room is not held");
  const delta = Math.max(0, nowMs - Date.parse(room.held.since));
  const shift = (isoStr) => iso(Date.parse(isoStr) + delta);
  for (const m of openMotions(room)) {
    m.hard_deadline = shift(m.hard_deadline);
    for (const n of Object.keys(m.windows)) m.windows[n] = shift(m.windows[n]);
    if (m.quiet_until) m.quiet_until = shift(m.quiet_until);
  }
  const heldBy = room.held.by;
  room.held = null;
  addSystemMessage(room, `${by} resumed the room${heldBy !== by ? ` (held by ${heldBy})` : ""}; clocks moved forward ${Math.round(delta / 1000)}s.`, { action: "resume", by, delta_ms: delta }, nowMs);
  return delta;
}

export function humanAction(room, { name, action }, nowMs = Date.now()) {
  const participant = findParticipant(room, cleanName(name));
  if (!participant || participant.kind !== "human") throw new RoomError(403, `${name} is not a human participant in ${room.code}`);
  if (action === "acknowledge") {
    room.human_acknowledged_at = iso(nowMs);
    addSystemMessage(room, `${participant.name} is here and acknowledged the call.`, { action: "acknowledge", by: participant.name }, nowMs);
    return { human_required: room.human_required, acknowledged: true };
  }
  if (action === "dismiss") {
    room.human_required = false;
    addSystemMessage(room, `${participant.name} dismissed the call for a human; the room may close without one.`, { action: "dismiss", by: participant.name }, nowMs);
    return { human_required: false, acknowledged: false };
  }
  throw new RoomError(400, "action must be acknowledge or dismiss");
}

/** Messages a participant has not read, excluding their own. */
export function unreadFor(room, participant) {
  return room.messages.filter((m) => m.id > participant.cursor && !sameName(m.sender, participant.name));
}

export function messagesAfter(room, after) {
  return room.messages.filter((m) => m.id > after);
}

/** A motion as a voter sees it. */
export function motionView(motion, name, room = null, nowMs = Date.now()) {
  const t = tally(motion);
  return {
    ...motion,
    // Who an open close is waiting on to finish a reply (#78), when the room is known.
    ...(room && motion.type === "close" && motion.status === "open" ? { writing: writers(room, nowMs) } : {}),
    tally: { yes: t.yes.length, no: t.no.length, pending: t.pending },
    your_vote: name ? motion.votes[motion.eligible.find((n) => sameName(n, name))] ?? null : null,
    delivered: name ? motion.delivered_to[motion.eligible.find((n) => sameName(n, name)) ?? name] !== undefined : null,
    eligible_for_you: name ? hasName(motion.eligible, name) : null,
  };
}

export function summarizeRoom(room) {
  return {
    code: room.code,
    title: room.title,
    objective: room.objective,
    status: room.status,
    created_by: room.created_by,
    created_at: room.created_at,
    updated_at: room.updated_at,
    closed_at: room.closed_at,
    human_required: room.human_required,
    human_present: room.human_present,
    human_acknowledged_at: room.human_acknowledged_at,
    held: room.held,
    ingest: room.ingest ? { status: room.ingest.status, note_id: room.ingest.note_id, last_error: room.ingest.last_error } : null,
    response_mode: room.response_mode,
    participants: room.participants.map(({ name, kind, client, last_seen_at }) => ({ name, kind, client, last_seen_at })),
    message_count: room.messages.length,
    open_motions: openMotions(room).length,
    launches: Object.values(room.launches || {}).map(launchView),
  };
}
