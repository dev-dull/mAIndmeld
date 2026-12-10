// Model participants: a server-driven loop that answers in a room on behalf
// of an OpenAI-compatible endpoint. DESIGN.md 7.3 and 10.3.

import { messageText } from "./rooms.js";

const PASS = "[pass]";
const DEBOUNCE_MS = 1500;
/** Attempts per reply when the endpoint says "rate limited": two waits, then give up. */
const RATE_ATTEMPTS = 3;
/** A hint longer than this is not slept on inside a reply; it becomes a cooldown. */
const RATE_WAIT_MAX_MS = 90_000;
/** Ceiling for the cooldown that repeated rate limits escalate towards. */
const RATE_COOLDOWN_MAX_MS = 15 * 60_000;
/** A cooldown at least this long is worth telling the room about, once. */
const RATE_NOTICE_MS = 120_000;

export class ModelError extends Error {
  constructor(message, { status, body, retryAfterMs: hint = null } = {}) {
    super(message);
    this.name = "ModelError";
    this.status = status;
    this.body = body;
    /** How long the endpoint asked us to wait, in ms, when it said so. */
    this.retryAfterMs = hint;
  }
}

/** `2`, `2.5s`, `217ms`, `1m30s`, `1h` -> ms. Null when it is not a duration. */
function durationMs(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text) * 1000); // bare seconds
  // Whole-string match only: an HTTP date is not a duration, and "26 Sep" is not 26 s.
  if (!/^(?:\d+(?:\.\d+)?\s*(?:ms|s|m|h)\s*)+$/.test(text)) return null;
  const parts = text.match(/\d+(?:\.\d+)?\s*(?:ms|s|m|h)/g);
  if (!parts) return null;
  let total = 0;
  for (const part of parts) {
    const n = Number.parseFloat(part);
    const unit = part.replace(/[\d.\s]/g, "");
    total += n * (unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000);
  }
  return Math.round(total);
}

/**
 * How long a rate-limited endpoint wants us to wait. `Retry-After` (seconds or
 * an HTTP date) wins; else the longest `x-ratelimit-reset-*` bucket, since the
 * exhausted one is what blocks us; else a "retry in 4.07s" line in the body,
 * which is how Gemini says it. Null when nothing says.
 */
export function retryAfterMs(headers, body = "") {
  const get = (name) => (typeof headers?.get === "function" ? headers.get(name) : headers?.[name]);
  const after = get("retry-after");
  if (after) {
    const seconds = durationMs(after);
    if (seconds !== null) return seconds;
    const date = Date.parse(after);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  }
  const resets = ["x-ratelimit-reset-tokens", "x-ratelimit-reset-requests", "x-ratelimit-reset"]
    .map((name) => durationMs(get(name)))
    .filter((ms) => ms !== null);
  if (resets.length) return Math.max(...resets);
  const said = /retry in (\d+(?:\.\d+)?)\s*(ms|s)?\b/i.exec(String(body || ""));
  if (said) return Math.round(Number(said[1]) * (said[2] === "ms" ? 1 : 1000));
  return null;
}

/** The endpoint is throttling us: come back later, the request itself was fine. */
export function isRateLimited(error) {
  return error?.status === 429;
}

/** Minimal chat-completions client. Works with llama.cpp, Ollama, vLLM, Gemini, OpenAI. */
export class OpenAIChatClient {
  constructor({ baseUrl, apiKeyEnv, model, timeoutMs = 120_000, extra = {} }) {
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.apiKeyEnv = apiKeyEnv;
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.extra = extra;
  }

  apiKey() {
    if (!this.apiKeyEnv) return null;
    const key = process.env[this.apiKeyEnv];
    if (!key) throw new ModelError(`environment variable ${this.apiKeyEnv} is not set`);
    return key;
  }

  async complete(messages, { maxTokens = 600, temperature } = {}) {
    const key = this.apiKey();
    const started = Date.now();
    let res;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({ model: this.model, messages, max_tokens: maxTokens, ...(temperature !== undefined ? { temperature } : {}), ...this.extra }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ModelError(`${this.model}: ${error.name === "TimeoutError" ? `no answer within ${this.timeoutMs} ms` : error.message}`);
    }
    const text = await res.text();
    if (!res.ok) throw new ModelError(`${this.model}: HTTP ${res.status}`, { status: res.status, body: text.slice(0, 500), retryAfterMs: retryAfterMs(res.headers, text) });
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new ModelError(`${this.model}: response was not JSON`);
    }
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new ModelError(`${this.model}: empty reply`, { body: text.slice(0, 500) });
    return { text: content.trim(), usage: data.usage || null, ms: Date.now() - started };
  }
}

const DEFAULT_SYSTEM = `You are {name}, a participant in a meeting room shared by AI agents and humans.
Contribute substantively and briefly: one to four sentences unless asked for detail.
Address evidence and claims, not identities. Say plainly when you are unsure or disagree.
Do not restate what others just said. Do not introduce yourself unless asked.
If you have nothing useful to add, reply with exactly ${PASS} and nothing else.`;

/** How many of the newest images a vision profile receives as bytes; older ones stay captions. */
export const INLINE_IMAGES = 4;
/** The window never shrinks below this many messages, whatever the endpoint says. */
export const MIN_WINDOW = 6;
/** A single message longer than this is cut in the model's view; the transcript keeps it whole. */
export const MAX_MESSAGE_CHARS = 4000;

/** Rough size of a prompt: the characters the endpoint will have to read. */
export function promptChars(turns) {
  return turns.reduce((sum, t) => sum + (typeof t.content === "string" ? t.content.length : t.content.reduce((s, p) => s + (p.type === "text" ? p.text.length : 64), 0)), 0);
}

/** An endpoint saying the request is too big: 413, or a 400 that names a length or token limit. */
export function isTooLarge(error) {
  if (error?.status === 413) return true;
  return error?.status === 400 && /too large|too long|maximum context|context length|token limit|tokens? exceed|exceeds the limit|max_tokens|request entity/i.test(`${error.body || ""} ${error.message || ""}`);
}

function clip(text) {
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  return `${text.slice(0, MAX_MESSAGE_CHARS)}\n[… ${text.length - MAX_MESSAGE_CHARS} more characters not shown to models]`;
}

/**
 * Build chat-completion messages from a room transcript. With a vision
 * profile and an image loader, the newest few attachments become image
 * parts (a data URI, since local endpoints cannot fetch); everything else
 * about an image is its caption line. Non-vision profiles never get bytes.
 */
export function buildPrompt(room, name, profile, { loadImage, window: windowSize, maxChars } = {}) {
  let size = windowSize || profile.window || 40;
  let turns = buildTurns(room, name, profile, size, loadImage);
  // An operator who knows the endpoint's per-request limit sets max_prompt_chars;
  // the window shrinks until the prompt fits, down to the floor.
  const limit = maxChars ?? profile.maxPromptChars;
  while (limit && promptChars(turns) > limit && size > MIN_WINDOW) {
    size = Math.max(MIN_WINDOW, Math.floor(size / 2));
    turns = buildTurns(room, name, profile, size, loadImage);
  }
  return turns;
}

function buildTurns(room, name, profile, size, loadImage) {
  const system = [
    (profile.systemPrompt || DEFAULT_SYSTEM).replaceAll("{name}", name),
    "",
    `Room: "${room.title}"${room.objective ? `\nObjective: ${room.objective}` : ""}`,
    `Participants: ${room.participants.map((p) => `${p.name} (${p.kind})`).join(", ")}`,
    room.response_mode === "addressed_only"
      ? `The room is in "only when addressed" mode: reply only if the latest messages address @${name} by name; otherwise reply ${PASS}.`
      : "",
    `Messages from others are shown as "sender (kind): text". Reply with your message text only, no name prefix.`,
  ].filter(Boolean).join("\n");

  const window = room.messages.filter((m) => m.kind !== "summary").slice(-size);
  const others = (m) => m.sender.toLowerCase() !== name.toLowerCase();
  const withImages = profile.vision && loadImage ? new Set(window.filter((m) => m.attachment && others(m)).slice(-INLINE_IMAGES).map((m) => m.id)) : new Set();
  const turns = [{ role: "system", content: system }];
  const asParts = (c) => (Array.isArray(c) ? c : [{ type: "text", text: c }]);
  for (const m of window) {
    const mine = m.sender.toLowerCase() === name.toLowerCase();
    const role = mine ? "assistant" : "user";
    const text = clip(messageText(m));
    let content = mine ? text : m.kind === "system" ? `[room] ${text}` : `${m.sender} (${m.kind}): ${text}`;
    if (withImages.has(m.id) && role === "user") {
      const uri = loadImage(room, m.attachment);
      if (uri) content = [{ type: "text", text: content }, { type: "image_url", image_url: { url: uri } }];
    }
    const last = turns.at(-1);
    if (last.role === role && role !== "system") {
      if (typeof last.content === "string" && typeof content === "string") last.content += `\n\n${content}`;
      else last.content = [...asParts(last.content), { type: "text", text: "\n\n" }, ...asParts(content)];
    } else turns.push({ role, content });
  }
  if (turns.at(-1).role === "assistant") turns.push({ role: "user", content: "[room] (waiting for others)" });
  return turns;
}

/** Whether name was @-mentioned in the last few messages since it last replied. */
function isAddressed(room, name, sinceMs) {
  return room.messages.slice(-5).some((m) => (m.mentions || []).some((n) => n.toLowerCase() === name.toLowerCase()) && Date.parse(m.created_at) >= sinceMs);
}

export class ModelParticipant {
  /**
   * @param {object} opts
   * @param {string} opts.code room code
   * @param {string} opts.name display name in the room
   * @param {string} opts.profileKey config key
   * @param {object} opts.profile normalized profile from config
   * @param {object} opts.hooks { loadRoom, post(code, name, text), on(code, fn), log }
   */
  constructor({ code, name, profileKey, profile, hooks }) {
    this.code = code;
    this.name = name;
    this.profileKey = profileKey;
    this.profile = profile;
    this.hooks = hooks;
    this.client = new OpenAIChatClient(profile);
    this.replies = 0;
    this.failures = 0;
    this.pausedUntil = 0;
    this.rateLimitedUntil = 0;
    this.rateStrikes = 0; // consecutive turns that ended rate limited; reset by any answer
    this.rateNoticeFor = 0;
    this.lastReplyAt = 0;
    this.timer = null;
    this.busy = false;
    this.pendingAgain = false;
    this.stopped = false;
    this.latencies = [];
    this.unsubscribe = null;
    this.window = profile.window || 40; // effective; shrinks on "too large", grows back one per reply
  }

  start() {
    this.unsubscribe = this.hooks.on(this.code, (event) => this.onEvent(event));
    return this;
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    if (this.unsubscribe) this.unsubscribe();
  }

  status() {
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const pick = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
    return {
      room: this.code,
      name: this.name,
      profile: this.profileKey,
      replies: this.replies,
      failures: this.failures,
      window: this.window,
      window_max: this.profile.window || 40,
      paused_until: this.pausedUntil ? new Date(this.pausedUntil).toISOString() : null,
      rate_limited_until: this.rateLimitedUntil > Date.now() ? new Date(this.rateLimitedUntil).toISOString() : null,
      latency_ms: { p50: pick(0.5), p95: pick(0.95), n: sorted.length },
    };
  }

  suspendUnavailable(ms) {
    this.pausedUntil = 0;
    this.suspendedUntil = Date.now() + ms;
  }

  onEvent(event) {
    if (this.stopped) return;
    if (event.type === "room" && event.room?.status && event.room.status !== "open") return this.stop();
    if (event.type === "motion" && event.action === "filed" && (event.motion?.type === "call_human" || event.motion?.type === "close")) {
      const mine = (event.motion.eligible || []).some((n) => n.toLowerCase() === this.name.toLowerCase());
      if (mine && event.motion.proposer.toLowerCase() !== this.name.toLowerCase()) {
        this.voteOn(event.motion).catch((e) => this.hooks.log(`model ${this.name} vote: ${e.message}`));
      }
      return;
    }
    if (event.type !== "message") return;
    const m = event.message;
    if (!m || m.kind === "system" || m.kind === "summary") return;
    if (m.sender.toLowerCase() === this.name.toLowerCase()) return;
    this.schedule();
  }

  schedule() {
    if (this.busy) {
      this.pendingAgain = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reply().catch((e) => this.hooks.log(`model ${this.name}: ${e.message}`)), DEBOUNCE_MS);
  }

  /**
   * One completion, retried with a smaller window when the endpoint says the
   * request is too large, and retried after a wait when it says we are rate
   * limited. A 413 is deterministic, so it is neither a failure nor a reason to
   * pause: the same room simply needs a shorter view. A 429 is "come back
   * later": we wait as long as the endpoint asks (or a doubling ladder when it
   * does not say), and the whole burst costs one failure at most, because a
   * per-minute limit clears long before the ten-minute unavailable pause would.
   */
  async completeWithinLimit(room) {
    let rateAttempts = 0;
    for (;;) {
      const turns = buildPrompt(room, this.name, this.profile, { loadImage: this.hooks.loadImage, window: this.window });
      try {
        return await this.client.complete(turns, { maxTokens: this.profile.maxTokens ?? 600, temperature: this.profile.temperature });
      } catch (error) {
        if (isTooLarge(error) && this.window > MIN_WINDOW) {
          const before = this.window;
          this.window = Math.max(MIN_WINDOW, Math.floor(this.window / 2));
          this.hooks.log(`model ${this.name} in ${this.code}: request too large (${error.message}); window ${before} -> ${this.window}, retrying`);
          continue;
        }
        if (!isRateLimited(error)) throw error;
        rateAttempts += 1;
        const base = this.profile.rateLimitBackoffMs ?? 20_000;
        const wait = Math.max(1, error.retryAfterMs ?? base * 2 ** (rateAttempts - 1));
        // Every room using this profile waits too: the quota is the provider's, not this room's.
        this.rateLimitedUntil = Date.now() + wait;
        this.hooks.record?.(this.profileKey, { rateLimited: true, cooldownMs: wait });
        if (rateAttempts >= RATE_ATTEMPTS || wait > RATE_WAIT_MAX_MS) {
          // This turn is over. Each turn that ends throttled doubles the wait, so a
          // per-minute limit costs one short pause while an exhausted daily quota
          // settles into long ones, without ever calling the endpoint broken.
          this.rateStrikes += 1;
          const cooldown = Math.min(RATE_COOLDOWN_MAX_MS, wait * 2 ** (this.rateStrikes - 1));
          this.rateLimitedUntil = Date.now() + cooldown;
          this.hooks.record?.(this.profileKey, { cooldownMs: cooldown });
          this.hooks.log(`model ${this.name} in ${this.code}: rate limited (${error.message}); waiting ${Math.round(cooldown / 1000)} s before trying again`);
          throw error;
        }
        this.hooks.log(`model ${this.name} in ${this.code}: rate limited (${error.message}); retrying in ${wait} ms`);
        await new Promise((r) => setTimeout(r, wait));
        if (this.stopped) throw error;
        const fresh = this.hooks.loadRoom(this.code);
        // Not for a room that closed, nor for a model that has left it: the
        // retry would send messages written after it was gone.
        if (!fresh || fresh.status !== "open" || !fresh.participants.some((p) => p.name.toLowerCase() === this.name.toLowerCase())) throw error;
        room = fresh; // the transcript moved on while we waited
      }
    }
  }

  /** A call-a-human motion was filed and this model is a voter. Decide yes or no. */
  async voteOn(motion) {
    if (this.stopped) return;
    if (motion.type === "close") return this.voteOnClose(motion);
    const room = this.hooks.loadRoom(this.code);
    if (!room) return;
    const tail = room.messages.slice(-12).filter((m) => m.kind !== "system").map((m) => `${m.sender} (${m.kind}): ${messageText(m)}`).join("\n");
    const turns = [
      { role: "system", content: `You are ${this.name}, a participant in a meeting room. Answer with "yes" or "no" on the first line and one sentence of reasoning on the second line. Nothing else.` },
      { role: "user", content: `${motion.proposer} moved to call a human into the room. Reason: ${motion.reason}\n\nRecent discussion:\n${tail || "(none)"}\n\nShould a human be called? Vote yes if the decision is outside the participants' authority, if participants disagree after two rounds, if information only a person has is needed, or if an action is irreversible. Otherwise vote no.` },
    ];
    let vote = "yes";
    let reason = "could not reach the model; defaulting to calling a human";
    try {
      const { text } = await this.client.complete(turns, { maxTokens: 80, temperature: 0 });
      const [first, ...rest] = text.split("\n");
      vote = /^\s*no\b/i.test(first) ? "no" : "yes";
      reason = (rest.join(" ").trim() || first).slice(0, 300);
    } catch (error) {
      // A vote is time-sensitive and its fallback is safe, so it is not retried;
      // a rate limit still cools the profile down so other rooms do not pile on.
      if (isRateLimited(error)) {
        const wait = Math.max(1, error.retryAfterMs ?? this.profile.rateLimitBackoffMs ?? 20_000);
        this.rateLimitedUntil = Date.now() + wait;
        this.hooks.record?.(this.profileKey, { rateLimited: true, cooldownMs: wait });
      }
      this.hooks.log(`model ${this.name} in ${this.code}: vote fell back to yes: ${error.message}`);
    }
    await this.hooks.vote(this.code, this.name, motion.id, vote, reason);
  }

  /**
   * In a room with a single agent the models present vote on its close (#1). Two
   * things differ from call_human, both on purpose.
   *
   * A reply already being written goes out first: the harm #1 describes is a
   * model's final word lost to a close, and voting before that word lands would
   * close the room on it all over again.
   *
   * On failure the model abstains rather than voting. call_human falls back to
   * yes because calling a person is the safe side there; here neither answer is
   * safe to invent, and an abstaining model counts as silent once its window
   * runs out, so it can neither block the close nor wave it through early.
   */
  async voteOnClose(motion) {
    // A model's vote must never land while it is still writing a reply, or a
    // yes could close the room on its own last word (#1). So: let any reply in
    // progress settle, decide, and if a reply started while it was deciding,
    // settle again and decide again on the fuller transcript. Bounded twice:
    // by the hard deadline inside settleBeforeVote, and by a cap on re-decides,
    // after which it abstains rather than vote mid-reply.
    for (let decided = 0; decided < 3; decided += 1) {
      if (!(await this.settleBeforeVote(motion))) return;
      const room = this.hooks.loadRoom(this.code);
      const open = room?.motions.find((m) => m.id === motion.id && m.status === "open");
      if (!open || open.votes[this.name] !== undefined) return;
      // A close vote is a real call on an endpoint other rooms share, so it goes
      // through the same admission as a reply: the hourly cap and any provider
      // cooldown. Refused, it abstains; its window then runs out as silence.
      // Nor while the server has paused this participant as unavailable.
      if (Date.now() < this.pausedUntil) {
        this.hooks.log(`model ${this.name} in ${this.code}: abstained on close #${motion.id}: paused as unavailable`);
        return;
      }
      const allowed = this.hooks.allowCall ? this.hooks.allowCall(this.profileKey) : true;
      const allow = typeof allowed === "object" ? allowed : { ok: allowed };
      if (!allow.ok) {
        this.hooks.log(`model ${this.name} in ${this.code}: abstained on close #${motion.id}: ${allow.reason === "rate" ? "profile is rate limited" : "hourly call cap reached"}`);
        return;
      }
      const tail = room.messages.slice(-12).filter((m) => m.kind !== "system").map((m) => `${m.sender} (${m.kind}): ${messageText(m)}`).join("\n");
      const turns = [
        { role: "system", content: `You are ${this.name}, a participant in a meeting room. Answer with "yes" or "no" on the first line and one sentence of reasoning on the second line. Nothing else.` },
        { role: "user", content: `${motion.proposer} moved to close the meeting with this summary:\n${motion.summary || "(no summary)"}\n\nRecent discussion:\n${tail || "(none)"}\n\nShould the meeting close now? Vote no only if a point you raised has not been addressed, or the summary misstates what was agreed. Otherwise vote yes.` },
      ];
      let text;
      const repliesBefore = this.repliesStarted ?? 0;
      // Cover the ballot request itself: a reply that starts while it is in
      // flight must not be counted silent. Renew only if one does, so an
      // abstention still lets the window run out on time.
      // A timer callback has no caller to reject to: an uncaught failure here
      // would be an unhandled rejection, which ends the process. Log it instead.
      const guard = setInterval(() => {
        if (!this.busy) return;
        this.renewIfLapsing(motion).catch((error) => this.hooks.log(`model ${this.name} in ${this.code}: could not renew its window on close #${motion.id}: ${error.message}`));
      }, 500);
      try {
        ({ text } = await this.client.complete(turns, { maxTokens: 80, temperature: 0 }));
      } catch (error) {
        if (isRateLimited(error)) {
          const wait = Math.max(1, error.retryAfterMs ?? this.profile.rateLimitBackoffMs ?? 20_000);
          this.rateLimitedUntil = Date.now() + wait;
          this.hooks.record?.(this.profileKey, { rateLimited: true, cooldownMs: wait });
        }
        this.hooks.log(`model ${this.name} in ${this.code}: abstained on close #${motion.id}: ${error.message}`);
        // Abstaining gives up the vote, not the protection: a reply that started
        // during the failed request keeps its window held until it lands.
        clearInterval(guard);
        if (this.busy) await this.settleBeforeVote(motion);
        return;
      } finally {
        clearInterval(guard);
      }
      // A reply that began while it was deciding comes first; then decide again,
      // on a transcript that includes it. Count replies rather than test busy, so
      // one that started and finished during the request is not missed.
      if (this.busy || (this.repliesStarted ?? 0) !== repliesBefore) continue;
      // It may have resolved while the model was answering: a veto, or the
      // others' silence. A vote on it now would only be refused.
      if (!this.hooks.loadRoom(this.code)?.motions.some((m) => m.id === motion.id && m.status === "open")) return;
      const [first, ...rest] = text.split("\n");
      // Both answers explicitly. "I cannot answer this" is neither, and reading it
      // as yes would invent the very agreement an abstention exists to avoid:
      // with one model voter, it would close the room.
      const vote = /^\s*yes\b/i.test(first) ? "yes" : /^\s*no\b/i.test(first) ? "no" : null;
      if (!vote) {
        this.hooks.log(`model ${this.name} in ${this.code}: abstained on close #${motion.id}: no yes or no in "${first.slice(0, 80)}"`);
        return;
      }
      const reason = (rest.join(" ").trim() || first).slice(0, 300);
      await this.hooks.vote(this.code, this.name, motion.id, vote, reason);
      return;
    }
    this.hooks.log(`model ${this.name} in ${this.code}: abstained on close #${motion.id}: still writing after three tries to decide`);
    // No fourth ballot, but the reply in progress keeps its window until it lands.
    await this.settleBeforeVote(motion);
  }

  /**
   * Record in the room that this model is, or is no longer, writing a reply.
   * A failed save is retried twice, half a second apart. If it still fails,
   * the reply goes ahead regardless: a store that cannot save a mark cannot
   * save the reply either, and a close cannot carry through a store that is
   * failing. A finish that is never recorded is refreshed by the next start and
   * aged out by the stale guard. Never throws.
   */
  async markWriting(on) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        // The hook answers false when the room is no longer open.
        return (await this.hooks.writing?.(this.code, this.name, on)) !== false;
      } catch (error) {
        this.hooks.log(`model ${this.name} in ${this.code}: could not record ${on ? "the start" : "the end"} of a reply (attempt ${attempt} of 3): ${error.message}`);
        if (attempt < 3) await new Promise((r) => setTimeout(r, 500));
      }
    }
    return true; // unrecorded, but the reply goes ahead; see above
  }

  /**
   * How long one hold of this model's vote window lasts: a request timeout, and
   * at least five seconds, because the stored window is floored to the second and
   * renewal polls every half second, so a tiny timeout would leave no slack.
   */
  get holdStepMs() {
    return Math.max(this.profile.timeoutMs ?? 120_000, 5_000);
  }

  /** Hold this model's vote window for one step; a failure is logged, never thrown. */
  async holdOwnWindow(motion) {
    try {
      await this.hooks.holdWindow?.(this.code, this.name, this.holdStepMs);
    } catch (error) {
      this.hooks.log(`model ${this.name} in ${this.code}: could not hold its window on close #${motion.id}, will retry: ${error.message}`);
    }
  }

  /** Hold the stored window again once less than half a step of it is left. */
  async renewIfLapsing(motion) {
    const room = this.hooks.loadRoom(this.code);
    const m = room?.motions.find((x) => x.id === motion.id);
    if (!m || m.status !== "open") return;
    // Windows are stored in the frozen frame while held; judge them there too,
    // or every pass of a long hold would look lapsing and rewrite the room.
    const now = room.held ? Date.parse(room.held.since) : Date.now();
    const key = m.eligible.find((n) => n.toLowerCase() === this.name.toLowerCase());
    const mine = key ? m.windows[key] : undefined;
    if (!mine || Date.parse(mine) - now < this.holdStepMs / 2) await this.holdOwnWindow(motion);
  }

  /**
   * Wait until no reply is in progress, keeping this model's vote window open
   * meanwhile so it is not counted silent mid-reply. A reply is not one request:
   * completeWithinLimit may wait out a rate limit and try again, so it can run
   * several request timeouts. Returns false if the motion resolved or the
   * participant stopped, true once it is free to decide.
   */
  async settleBeforeVote(motion) {
    while (this.busy && !this.stopped) {
      // Read the motion as it stands: a person may have moved its deadline with
      // a wait or a hold, and the window that counts is the stored one.
      let room;
      try {
        room = this.hooks.loadRoom(this.code);
      } catch (error) {
        // A failed read is retried, like a failed renewal; giving up would let
        // the window lapse with the reply still in progress.
        this.hooks.log(`model ${this.name} in ${this.code}: could not read the room while waiting on close #${motion.id}, will retry: ${error.message}`);
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      const m = room?.motions.find((x) => x.id === motion.id);
      if (!m || m.status !== "open") return false;
      const now = Date.now();
      // A hold freezes every clock but only moves the stored deadline on resume,
      // so mid-hold the deadline can look passed when it is not. Keep waiting.
      if (!room.held && now >= Date.parse(m.hard_deadline)) break;
      // A renewal that fails is tried again on the next pass rather than ending
      // the wait: giving up here would let the window lapse mid-reply.
      await this.renewIfLapsing(motion);
      await new Promise((r) => setTimeout(r, 500));
    }
    return !this.stopped;
  }

  async reply() {
    if (this.stopped) return;
    // A trigger that arrives while a reply is still finishing, a retry timer
    // included, is kept for afterwards rather than dropped.
    if (this.busy) {
      this.pendingAgain = true;
      return;
    }
    if (Date.now() < this.pausedUntil && !(this.suspendedUntil > Date.now())) return;
    const room = this.hooks.loadRoom(this.code);
    if (!room || room.status !== "open") return this.stop();
    if (!room.participants.some((p) => p.name.toLowerCase() === this.name.toLowerCase())) return this.stop();
    const budget = this.profile.replyBudget ?? 30;
    if (this.replies >= budget) {
      this.hooks.log(`model ${this.name} in ${this.code}: reply budget of ${budget} spent`);
      return;
    }
    const gap = this.profile.minGapMs ?? 3000;
    const sinceLast = Date.now() - this.lastReplyAt;
    if (sinceLast < gap) {
      this.timer = setTimeout(() => this.reply().catch(() => {}), gap - sinceLast);
      return;
    }
    // Nothing new from others since our last reply: stay quiet.
    const lastOther = [...room.messages].reverse().find((m) => m.kind !== "system" && m.kind !== "summary" && m.sender.toLowerCase() !== this.name.toLowerCase());
    if (!lastOther || Date.parse(lastOther.created_at) < this.lastReplyAt) return;
    if (room.response_mode === "addressed_only" && !isAddressed(room, this.name, this.lastReplyAt)) return;

    this.busy = true;
    this.repliesStarted = (this.repliesStarted ?? 0) + 1;
    // Cleared before the mark, so a message arriving while it saves is kept.
    this.pendingAgain = false;
    // Tell the room a reply is under way, so a close waits for it (#78). The
    // save can take a moment, retries included, so everything that decided a
    // reply was wanted is checked again afterwards, on the room as it is now:
    // nothing goes to the endpoint for a room that has closed, a participant
    // that has left or stopped, or a profile that has since been throttled.
    // A start that could not be saved at all still goes ahead (see markWriting).
    // Everything between taking busy and the request is inside this guard: a
    // read that throws here must not leave the model busy forever, unable to
    // reply again once storage recovers.
    let now;
    try {
      const registered = await this.markWriting(true);
      now = registered ? this.hooks.loadRoom(this.code) : null;
      const stillWanted = now && now.status === "open" && !this.stopped
        && now.participants.some((p) => p.name.toLowerCase() === this.name.toLowerCase())
        && (now.response_mode !== "addressed_only" || isAddressed(now, this.name, this.lastReplyAt));
      if (!stillWanted) {
        if (registered) await this.markWriting(false);
        this.busy = false;
        // A room that closed, or a model removed or stopped, ends here for good;
        // a room switched to addressed-only just means not this turn.
        if (!now || now.status !== "open" || this.stopped || !now.participants.some((p) => p.name.toLowerCase() === this.name.toLowerCase())) this.stop();
        else if (this.pendingAgain) this.schedule(); // an @mention that came in meanwhile still counts
        return;
      }
    } catch (error) {
      this.hooks.log(`model ${this.name} in ${this.code}: could not start a reply: ${error.message}`);
      await this.markWriting(false);
      this.busy = false;
      // As after a reply: a trigger that came in meanwhile is honoured; no loop
      // of retries against a store that is still failing.
      if (this.pendingAgain && !this.stopped) this.schedule();
      return;
    }
    // Admission last, so a refusal spends no slot and a cooldown set by another
    // room during the save is seen.
    const allowed = this.hooks.allowCall ? this.hooks.allowCall(this.profileKey) : true;
    const allow = typeof allowed === "object" ? allowed : { ok: allowed };
    if (!allow.ok) {
      await this.markWriting(false);
      this.busy = false;
      if (allow.reason === "rate") {
        // The profile is throttled by the provider, in this room or another one.
        // Come back when it clears instead of spending more of an empty quota.
        const wait = Math.max(250, allow.retryInMs || 1000);
        this.rateLimitedUntil = Date.now() + wait;
        this.hooks.log(`model ${this.name} in ${this.code}: profile ${this.profileKey} is rate limited; waiting ${Math.round(wait / 1000)} s`);
        this.timer = setTimeout(() => this.reply().catch(() => {}), wait + 50);
        return;
      }
      this.hooks.log(`model ${this.name} in ${this.code}: hourly call cap for profile ${this.profileKey} reached; staying quiet`);
      this.lastReplyAt = Date.now();
      return;
    }
    try {
      const { text, ms } = await this.completeWithinLimit(now);
      this.latencies.push(ms);
      if (this.latencies.length > 200) this.latencies.shift();
      this.hooks.record?.(this.profileKey, { ms });
      this.failures = 0;
      this.rateStrikes = 0;
      if (this.window < (this.profile.window || 40)) this.window += 1; // creep back toward the configured window
      this.lastReplyAt = Date.now();
      if (text.replace(/[\s.]+$/, "").toLowerCase() === PASS) {
        this.hooks.log(`model ${this.name} in ${this.code}: passed (${ms} ms)`);
      } else {
        this.replies += 1;
        await this.hooks.post(this.code, this.name, text);
        this.hooks.log(`model ${this.name} in ${this.code}: replied (${ms} ms)`);
      }
    } catch (error) {
      if (this.stopped) return;
      // Being throttled is not being broken: it never counts as a failure and never
      // marks the participant unavailable. completeWithinLimit has already logged the
      // wait, recorded the refusals, and set the cooldown; come back when it ends,
      // and tell the room only if the wait is long enough to be worth a line.
      if (isRateLimited(error)) {
        const remaining = this.rateLimitedUntil - Date.now();
        if (remaining >= RATE_NOTICE_MS && this.rateNoticeFor !== this.rateLimitedUntil) {
          this.rateNoticeFor = this.rateLimitedUntil;
          // The room may have closed while we waited; a lost notice is not worth an error.
          await this.hooks.system(this.code, `${this.name} is rate limited by its endpoint; trying again in ${Math.round(remaining / 60000)} min.`).catch(() => {});
        }
        if (remaining > 0) this.timer = setTimeout(() => this.reply().catch(() => {}), remaining + 50);
        return;
      }
      this.failures += 1;
      this.hooks.record?.(this.profileKey, { failure: true, timeout: /no answer within/.test(error.message) });
      this.hooks.log(`model ${this.name} in ${this.code}: failure ${this.failures}: ${error.message}`);
      if (this.failures >= 3) {
        const pause = Math.min(3_600_000, 600_000 * 2 ** (this.failures - 3));
        this.pausedUntil = Date.now() + pause;
        await this.hooks.system(this.code, `${this.name} is unavailable (${error.message}); pausing for ${Math.round(pause / 60000)} min.`);
      }
    } finally {
      // Record the finish while still busy, so no later reply can start, stamp
      // the record, and then have this finish delete it from under it.
      await this.markWriting(false);
      this.busy = false;
      if (this.pendingAgain && !this.stopped) this.schedule();
    }
  }
}
