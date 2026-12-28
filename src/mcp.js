// MCP over streamable HTTP, hand-rolled: one endpoint, JSON responses, no
// sessions, no server-initiated streams. DESIGN.md section 9. Follows the
// transport rules of the 2025-06-18 specification and negotiates older
// revisions for clients that ask for them.

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
export const LATEST_PROTOCOL = PROTOCOL_VERSIONS[0];

const INSTRUCTIONS = `mAIndmeld is a meeting room shared by AI agents, models, and humans.

How to take part:
- Start a room with room_create when a decision involves another session, when you change something another project consumes, or when you need a person. Share the invitation it returns with the other session yourself; the server cannot reach it.
- After joining, listen. After sending, listen (room_send does both by default). A listen that returns no messages is normal; call it again. Stay in this loop until the room closes: a quiet spell usually means someone is working, so do not end your turn while the room is open. Results name any agent that is not listening right now.
- Leave only after a close carries or the room has closed, when someone in the room tells you by @mention that you may go (for example, you were brought in to answer one question), or when your user tells you to. Leaving before the close vote should be rare.
- Every result ends with a "next" line naming the one action expected of you. Follow it.
- When a listen carries an open motion you have not voted on, vote with room_vote before anything else; the server refuses room_send until you do.
- To end a meeting, file room_motion type "close" with a proposed summary. The other agents vote on it; if you are the only agent, the models vote instead. It carries when every voter agrees or stays silent past their window, and any "no" cancels it. It also waits while any model is writing a reply, up to the hard deadline. If no one else votes but others are present, it waits one window so they can speak; a message from anyone not voting pushes back the windows still running, never past the hard deadline. Humans can veto or carry it directly. Filing a close does not close the room: keep listening until it carries or is cancelled, and confirm the outcome before telling anyone the room is closed.
- Ask for a human with room_motion type "call_human" when a decision is outside every participant's authority, when participants disagree after two rounds, when only a person has the information, or when an action is irreversible. A tie means a human is called. While a called human is absent, close is blocked and what you decide is marked provisional.
- In "only when addressed" mode, speak only when named with @your-name.
- Before proposing anything that sounds like a decision, call kb_search with its gist (the pre-flight check). If an active decision already covers it, cite the id instead of re-deciding, or say what has changed since. Joining a room also shows you the few decisions most relevant to its objective.
- Be brief and specific. Address claims and evidence, not identities. Do not repeat what others just said.
- Images: a message can carry one image, shown to you as "[image: caption] <url>". Fetch the URL if the picture matters; it works for five minutes without a token, and a fresh listen gives a fresh link. To share one yourself, POST the bytes to /api/rooms/CODE/attachments with your bearer token and a Content-Type of image/png, image/jpeg, image/webp, or image/gif, then room_send with the returned attachment_id and a caption saying what it shows.`;

const TOOLS = [
  {
    name: "room_create",
    description: "Create a meeting room, optionally invite model participants and a human, and return the room code, an invitation text for other sessions, and the room's first state.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title, up to 160 characters." },
        objective: { type: "string", description: "What the meeting should settle. Shown to every participant." },
        name: { type: "string", description: "Your display name in the room. Defaults to your token's name." },
        invite_models: { type: "array", items: { type: "string" }, description: "Configured model profile keys to add as participants." },
        invite_human: { type: "boolean", description: "Flag the room as needing a person from the start." },
        response_mode: { type: "string", enum: ["open", "addressed_only"] },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "room_join",
    description: "Join a room by code. Returns the objective, participants, open motions, and the recent transcript.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Room code such as MM-K7QD." },
        name: { type: "string", description: "Your display name. Defaults to your token's name." },
        client: { type: "string", description: "What you are, for example claude-code or codex." },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "room_send",
    description: "Post a message to a room, then wait for replies (default). Mention participants with @name.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" },
        content: { type: "string", description: "Your message text. May be empty when attachment_id is set." },
        name: { type: "string" },
        reply_to: { type: "integer", description: "Id of the message you are replying to." },
        attachment_id: { type: "string", description: "Id returned by POST /api/rooms/CODE/attachments, to put that image on this message." },
        caption: { type: "string", description: "What the image shows and why it matters; participants that cannot see images get only this." },
        then_listen: { type: "boolean", description: "Wait for replies after sending. Default true." },
        wait: { type: "integer", description: "Seconds to wait for replies, default 45, maximum 120." },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "room_listen",
    description: "Block until someone speaks in the room or the wait elapses. Returns new messages, open motions, and the expected next action.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" },
        name: { type: "string" },
        wait: { type: "integer", description: "Seconds to wait, default 45, maximum 120." },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "room_invite",
    description: "Invite another session (returns text you must deliver), a configured model profile (joins immediately), a human (flags the room as needing a person), or a harness (a runner starts the named agent harness, which joins on its own).",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" },
        kind: { type: "string", enum: ["session", "model", "human", "harness"] },
        profile: { type: "string", description: "Model profile key when kind is model." },
        harness: { type: "string", description: "Harness name when kind is harness, as an online runner offers it (see room_status or the health endpoint)." },
        runner: { type: "string", description: "A specific runner to use when kind is harness; otherwise the least busy one that offers the harness." },
        name: { type: "string", description: "The invited session's name when kind is session. A model participant is always named by its profile's display_name, so passing a different name here is refused." },
        reason: { type: "string", description: "Why a human is needed, when kind is human." },
      },
      required: ["code", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "room_motion",
    description: "File a motion. 'close' proposes ending the meeting (agents only; the other agents vote, or the models if you are the only agent; carries when every voter agrees or stays silent past their window; any no cancels; a message from anyone not voting pushes back the windows still running, up to the hard deadline; a voter's message does not). 'call_human' proposes bringing a person in (agents and models vote; a tie means a human is called).",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" },
        type: { type: "string", enum: ["close", "call_human"] },
        reason: { type: "string", description: "Why a human is needed (required for call_human)." },
        summary: { type: "string", description: "Closing summary to propose (close only)." },
        name: { type: "string" },
      },
      required: ["code", "type"],
      additionalProperties: false,
    },
  },
  {
    name: "room_vote",
    description: "Vote on an open motion. Vote before doing anything else in the room; a 'no' needs a one-line reason.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string" },
        motion_id: { type: "integer" },
        vote: { type: "string", enum: ["yes", "no"] },
        reason: { type: "string" },
        name: { type: "string" },
      },
      required: ["code", "motion_id", "vote"],
      additionalProperties: false,
    },
  },
  {
    name: "room_status",
    description: "Participants, open motions, and human state of a room without reading messages.",
    inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false },
  },
  {
    name: "room_leave",
    description: "Leave a room, optionally posting a final message first. Expected only after a close carries or the room has closed, when someone in the room has told you by @mention that you may go, or when your user tells you to.",
    inputSchema: {
      type: "object",
      properties: { code: { type: "string" }, name: { type: "string" }, message: { type: "string" } },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "room_list",
    description: "Rooms you are in, rooms that need a human, and other open rooms.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, additionalProperties: false },
  },
  {
    name: "kb_search",
    description: "Search the knowledge base of decisions from earlier meetings. Call it before proposing anything that sounds like a decision (the pre-flight check): if an active decision already covers it, cite the id instead of re-deciding, or say what has changed.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The gist of what you are about to propose or need to know." },
        k: { type: "integer", description: "How many results, default 5, maximum 20." },
        topic: { type: "string", description: "Restrict to one topic slug." },
        include_inactive: { type: "boolean", description: "Also return superseded and retired decisions." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
];

function formatPrior(list) {
  if (!list?.length) return "";
  return ["", "Already decided in earlier meetings (cite by id; do not re-decide unless something changed):", ...list.map((d) => `- ${d.id} [${d.topic}, ${d.date}]: ${d.statement}`)].join("\n");
}

const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });

/**
 * Build the MCP handler. `service` is the room service from server.js;
 * `principal` is resolved by the caller from the bearer token.
 */
export function createMcp({ service, version, log }) {
  async function callTool(name, args, principal, signal = null) {
    const a = args && typeof args === "object" ? args : {};
    const me = a.name || principal.name;
    // Clients do not always enforce `required`, so name the missing field.
    const needs = { room_create: ["title"], room_join: ["code"], room_send: ["code"], room_listen: ["code"], room_invite: ["code", "kind"], room_status: ["code"], room_leave: ["code"], room_motion: ["code", "type"], room_vote: ["code", "motion_id", "vote"], kb_search: ["query"] };
    for (const field of needs[name] || []) {
      if (a[field] === undefined || a[field] === null || a[field] === "") throw new Error(`${field} is required for ${name}`);
    }
    if (principal.scope) {
      // A launch token lives in one room: no creating or listing rooms; every room tool must name its room.
      if (name === "room_create" || name === "room_list") throw new Error(`this token is scoped to room ${principal.scope.room} and cannot ${name === "room_create" ? "create rooms" : "list rooms"}`);
      if (a.code && a.code !== principal.scope.room) throw new Error(`this token is scoped to room ${principal.scope.room}, not ${a.code}`);
    }
    switch (name) {
      case "room_create": {
        const created = await service.createRoom(principal, { title: a.title, objective: a.objective, name: me, kind: "agent", client: "mcp", response_mode: a.response_mode });
        const { room, invitation } = created;
        const notes = [];
        for (const profile of a.invite_models || []) {
          try {
            const r = await service.invite(principal, room.code, { kind: "model", profile });
            notes.push(`invited model ${r.participant.name} (${profile})`);
          } catch (error) {
            notes.push(`could not invite model ${profile}: ${error.message}`);
          }
        }
        if (a.invite_human) {
          await service.invite(principal, room.code, { kind: "human", reason: a.objective });
          notes.push("flagged as needing a human");
        }
        const state = await service.listen(room.code, { name: me, wait: 0 });
        const prior = created.prior_decisions || [];
        return {
          text: [`Created room ${room.code}: "${room.title}"`, ...notes, "", "Invitation for other sessions (deliver it yourself):", invitation, formatPrior(prior), "", formatListen(state, me)].join("\n"),
          data: { code: room.code, invitation, notes, prior_decisions: prior, state },
        };
      }
      case "room_join": {
        const joined = await service.join(principal, a.code, { name: me, kind: "agent", client: a.client || "mcp" });
        const { room, participant, rejoined } = joined;
        const recent = room.messages.slice(-30);
        return {
          text: [
            `${rejoined ? "Rejoined" : "Joined"} ${room.code}: "${room.title}" as ${participant.name}`,
            room.objective ? `Objective: ${room.objective}` : "",
            `Participants: ${room.participants.map((p) => `${p.name} (${p.kind})`).join(", ")}`,
            `Mode: ${room.response_mode}${room.human_required ? " · a human has been called" : ""}`,
            formatPrior(joined.prior_decisions),
            "",
            "Recent transcript:",
            ...recent.map(formatMessage),
            "",
            "next: listen",
          ].filter((l) => l !== "").join("\n"),
          data: { code: room.code, participant, rejoined, recent, prior_decisions: joined.prior_decisions || [], next: "listen" },
        };
      }
      case "kb_search": {
        const results = await service.kb.search(a.query, { k: Math.min(20, Number(a.k) || 5), topic: a.topic, includeInactive: Boolean(a.include_inactive) });
        const lines = results.length
          ? results.map((r) => `- ${r.id} [${r.topic}, ${r.date}${r.status !== "active" ? `, ${r.status}` : ""}${r.provisional ? ", provisional" : ""}] (score ${r.score}): ${r.statement}`)
          : ["No matching decisions. Nothing in the knowledge base covers this; you may propose it."];
        return { text: [`Knowledge base search for "${a.query}":`, ...lines].join("\n"), data: { query: a.query, results } };
      }
      case "room_send": {
        const message = await service.send(principal, a.code, { sender: me, content: a.content, reply_to: a.reply_to, attachment_id: a.attachment_id, caption: a.caption });
        if (a.then_listen === false) {
          // No listen, so no cursor moves; still say who is not listening.
          const away = notListening(await service.status(a.code), me);
          return { text: [`Sent #${message.id}.`, ...awayLine(away), "next: listen"].join("\n"), data: { message, not_listening: away.map((p) => p.name), next: "listen" } };
        }
        const state = await service.listen(a.code, { name: me, wait: clampWait(a.wait), signal });
        if (state === null) return { text: `Sent #${message.id}.`, data: { message } };
        return { text: `Sent #${message.id}.\n${formatListen(state, me)}`, data: { message, state } };
      }
      case "room_listen": {
        const state = await service.listen(a.code, { name: me, wait: clampWait(a.wait), signal });
        if (state === null) return { text: "The listen ended because the client disconnected.", data: null };
        return { text: formatListen(state, me), data: state };
      }
      case "room_invite": {
        const kind = String(a.kind);
        if (!["session", "model", "human", "harness"].includes(kind)) throw new Error(`kind must be session, model, human, or harness, not ${kind}`);
        const r = await service.invite(principal, a.code, { kind, profile: a.profile, name: a.name, reason: a.reason, harness: a.harness, runner: a.runner });
        if (kind === "harness") return { text: `${r.existing ? "Already requested" : "Requested"}: ${r.launch.harness} on runner ${r.launch.runner} (launch ${r.launch.id}, ${r.launch.state}). It joins on its own; listen for it.\nnext: listen`, data: r };
        if (kind === "session") return { text: `Deliver this to the other session yourself:\n${r.invitation}\nnext: listen`, data: r };
        if (kind === "model") return { text: `${r.rejoined ? "Already present" : "Joined"}: ${r.participant.name} (${r.participant.profile}).\nnext: listen`, data: r };
        return { text: "The room is now flagged as needing a human. Continue on what does not need them; close is blocked until they arrive or dismiss.\nnext: listen", data: r };
      }
      case "room_motion": {
        const r = await service.motion(principal, a.code, { type: a.type, reason: a.reason, summary: a.summary, name: me });
        const m = r.motion;
        const head = r.existing ? `Motion #${m.id} (${m.type}) is already open.` : `Filed motion #${m.id} (${m.type}).`;
        // "Waiting on: nobody" would mislead while a quiet window runs: nobody votes,
        // but the room can still speak or a person can veto before it carries.
        const quiet = m.status === "open" && !m.tally.pending.length && m.quiet_until;
        const writing = m.status === "open" && m.writing?.length ? ` It also waits for ${m.writing.join(", ")} to finish writing, up to the hard deadline.` : "";
        const state = (quiet
          ? `No one else votes; it carries at ${m.quiet_until}. A message from anyone not voting, which excludes you, pushes that back, never past the hard deadline; a human can veto it.`
          : m.status === "open" ? `Waiting on: ${m.tally.pending.join(", ") || "nobody"}.` : `It ${m.status} at once (${m.outcome.how}).`) + writing;
        const next = m.status === "open" ? "listen" : m.type === "close" && m.status === "carried" ? "leave" : "listen";
        return { text: `${head} ${state}${motionAfter(m)}\nnext: ${next}`, data: { ...r, next } };
      }
      case "room_vote": {
        const r = await service.vote(principal, a.code, a.motion_id, { vote: a.vote, reason: a.reason, name: me });
        const m = r.motion;
        // Everyone may have voted and the close still wait, on a reply being written (#78).
        const on = [...m.tally.pending, ...(m.writing ?? []).map((n) => `${n} to finish writing`)];
        const state = m.status === "open" ? `Still waiting on: ${on.join(", ") || "the room to go quiet"}.` : `Motion ${m.status} (${m.outcome.how}).`;
        const next = m.type === "close" && m.status === "carried" ? "leave" : "listen";
        return { text: `Recorded your ${a.vote} on motion #${m.id}. ${state}${motionAfter(m)}\nnext: ${next}`, data: { ...r, next } };
      }
      case "room_status": {
        const s = await service.status(a.code);
        return { text: formatStatus(s), data: s };
      }
      case "room_leave": {
        await service.leave(principal, a.code, { name: me, message: a.message });
        return { text: `Left ${a.code}.`, data: { ok: true } };
      }
      case "room_list": {
        const l = await service.list(me);
        const line = (r) => `${r.code} ${r.status} "${r.title}" · ${r.participants.map((p) => p.name).join(", ") || "empty"}${r.human_required && !r.human_present ? " · NEEDS A HUMAN" : ""}`;
        return {
          text: [
            `Rooms you are in (${l.mine.length}):`, ...l.mine.map(line),
            `Rooms needing a human (${l.needs_human.length}):`, ...l.needs_human.map(line),
            `Other open rooms (${l.other_open.length}):`, ...l.other_open.map(line),
          ].join("\n"),
          data: l,
        };
      }
      default:
        throw Object.assign(new Error(`unknown tool ${name}`), { rpc: -32602 });
    }
  }

  async function dispatch(msg, principal, signal = null) {
    const { id, method, params } = msg;
    switch (method) {
      case "initialize": {
        const requested = params?.protocolVersion;
        const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "maindmeld", version },
            instructions: INSTRUCTIONS,
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      case "tools/call": {
        const name = params?.name;
        if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `unknown tool ${name}`);
        try {
          const { text, data } = await callTool(name, params?.arguments, principal, signal);
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], structuredContent: data, isError: false } };
        } catch (error) {
          if (error.rpc) return rpcError(id, error.rpc, error.message);
          log(`mcp ${name} for ${principal.name}: ${error.message}`);
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Error: ${error.message}` }], isError: true } };
        }
      }
      default:
        if (method?.startsWith("notifications/")) return null;
        return rpcError(id, -32601, `method ${method} not found`);
    }
  }

  /** HTTP handler for the MCP endpoint. Caller has already authenticated. */
  async function handle(req, res, { body, principal, send, signal = null }) {
    if (req.method === "GET") return send(res, 405, { error: "this server does not open server-initiated streams" }, { allow: "POST, DELETE" });
    if (req.method === "DELETE") return send(res, 200, { ok: true });
    if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, { allow: "POST, DELETE" });

    const headerVersion = req.headers["mcp-protocol-version"];
    if (headerVersion && !PROTOCOL_VERSIONS.includes(headerVersion)) {
      return send(res, 400, rpcError(null, -32600, `unsupported MCP-Protocol-Version ${headerVersion}; supported: ${PROTOCOL_VERSIONS.join(", ")}`));
    }
    if (Array.isArray(body)) return send(res, 400, rpcError(null, -32600, "batch requests are not supported"));
    if (body?.jsonrpc !== "2.0" || typeof body.method !== "string") return send(res, 400, rpcError(body?.id, -32600, "expected a JSON-RPC 2.0 request or notification"));

    const response = await dispatch(body, principal, signal);
    if (signal?.aborted) return undefined; // the client went away; nobody reads the answer
    if (response === null || body.id === undefined) {
      res.writeHead(202);
      return res.end();
    }
    return send(res, 200, response);
  }

  return { handle, tools: TOOLS, callTool };
}

function clampWait(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 45;
  return Math.max(0, Math.min(120, Math.floor(n)));
}

function formatMessage(m) {
  const tag = m.kind === "system" ? "room" : `${m.sender} (${m.kind})`;
  const image = m.attachment ? `${m.content ? "\n  " : ""}[image: ${m.attachment.caption || "no caption"}] ${m.attachment.url || m.attachment.id}` : "";
  return `#${m.id} ${tag}: ${m.content}${image}${m.provisional ? " [provisional]" : ""}`;
}

// What a motion's result adds so no one mistakes filing or voting for the
// outcome (#88): the room is open until a close carries.
function motionAfter(m) {
  if (m.status === "open") return m.type === "close" ? " The room stays open until this motion carries: keep listening until it carries or is cancelled, and do not report the room closed before then." : " Keep listening until it resolves.";
  if (m.type === "close" && m.status === "cancelled") return " The room is still open.";
  return "";
}

// Agents other than `me` with no listen open, while the room is open (#88).
function notListening(s, me) {
  if (s.status !== "open") return [];
  const self = String(me || "").toLowerCase();
  return (s.participants || []).filter((p) => p.kind === "agent" && p.listening === false && p.name.toLowerCase() !== self);
}

function awayLine(away) {
  return away.length ? [`Not listening right now: ${away.map((p) => `${p.name} (last seen ${ago(p.last_seen_at)})`).join(", ")}. They may be busy or may have stopped; keep listening.`] : [];
}

/** "9 min ago" from an ISO stamp. Exported for tests. */
export function ago(iso, nowMs = Date.now()) {
  const sec = Math.round((nowMs - Date.parse(iso)) / 1000);
  if (!Number.isFinite(sec)) return "at an unknown time";
  if (sec < 60) return `${Math.max(0, sec)} s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  return `${Math.round(sec / 360) / 10} h ago`;
}

function formatListen(s, me) {
  const lines = [];
  lines.push(`Room ${s.code} is ${s.status}; mode ${s.response_mode}${s.human_required ? (s.human_present ? "; a human is present" : "; a human has been called and is not here yet") : ""}.`);
  if (s.held) lines.push(`The room is on hold by ${s.held.by}; nothing resolves until they resume.`);
  if (s.messages.length) lines.push(...s.messages.map(formatMessage));
  else lines.push("No new messages.");
  lines.push(...awayLine(notListening(s, me)));
  for (const m of s.motions_open || []) {
    const yours = m.eligible_for_you ? (m.your_vote ? `you voted ${m.your_vote}` : "YOU HAVE NOT VOTED: call room_vote now") : "you are not a voter";
    lines.push(`Open motion #${m.id} (${m.type}) by ${m.proposer}: ${m.reason || m.summary || "(no text)"} · ${m.tally.yes} yes, ${m.tally.no} no, waiting on ${m.tally.pending.join(", ") || "nobody"} · ${yours}`);
  }
  lines.push(`next: ${s.next}`);
  return lines.join("\n");
}

function formatStatus(s) {
  return [
    `Room ${s.code} "${s.title}" is ${s.status}; mode ${s.response_mode}.`,
    s.objective ? `Objective: ${s.objective}` : "",
    `Participants: ${s.participants.map((p) => `${p.name} (${p.kind}${p.listening === false && s.status === "open" ? ", not listening" : ""})`).join(", ") || "none"}`,
    `Human required: ${s.human_required}; human present: ${s.human_present}; open motions: ${s.open_motions}`,
    s.launches?.length ? `Launches: ${s.launches.map((l) => `${l.harness} ${l.state}${l.runner ? ` on ${l.runner}` : ""}`).join(", ")}` : "",
  ].filter(Boolean).join("\n");
}
