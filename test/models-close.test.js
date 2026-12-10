// A room with one agent and its model advisers (#1): the models vote on the
// agent's close through their endpoints, a model that cannot answer abstains,
// and a reply already being written lands before the model votes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { createApp } from "../src/server.js";
import { loadConfig } from "../src/config.js";
import { tmpDataDir } from "./helpers.js";

/** A model endpoint whose answers, and whose speed, the test controls. */
async function endpoint() {
  const state = { closeVote: "yes", fail: false, replyDelayMs: 0, rateLimitReplyOnceSeconds: 0, log: [] };
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    const last = [...body.messages].reverse().find((m) => m.role === "user")?.content || "";
    const isClose = /Should the meeting close now\?/.test(last);
    state.log.push({ at: Date.now(), kind: isClose ? "vote" : "reply" });
    if (state.fail) {
      res.writeHead(500, { "content-type": "application/json" });
      return res.end("{}");
    }
    if (!isClose && state.rateLimitReplyOnceSeconds) {
      const seconds = state.rateLimitReplyOnceSeconds;
      state.rateLimitReplyOnceSeconds = 0;
      res.writeHead(429, { "content-type": "application/json", "retry-after": String(seconds) });
      return res.end(JSON.stringify({ error: { message: "rate limit" } }));
    }
    if (!isClose && state.replyDelayMs) await new Promise((r) => setTimeout(r, state.replyDelayMs));
    const content = isClose
      ? state.closeVote === "no" ? "no\nMy point about retries has not been addressed."
        : state.closeVote === "neither" ? "I cannot answer this question."
        : "yes\nNothing left to add."
      : "Here is my final point about retries.";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, state, close: () => new Promise((r) => server.close(r)) };
}

async function withRoom(body, { windowSeconds = 2 } = {}) {
  const ep = await endpoint();
  const dataDir = tmpDataDir();
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({
    limits: { rooms_open_per_creator: 100, messages_per_minute: 1000 },
    clocks: { window_seconds: windowSeconds, hard_seconds: 60 },
    profiles: { adv: { base_url: ep.url, model: "fake-adv", display_name: "Adviser", min_gap_ms: 0, timeout_ms: 5000 } },
  }));
  const config = loadConfig({ dataDir, port: 0 }, { USER: "tester" });
  const app = createApp(config);
  const { token } = app.auth.createToken("dev");
  await app.start();
  const api = async (method, p, payload) => {
    const res = await fetch(config.publicOrigin + p, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: payload ? JSON.stringify(payload) : undefined });
    return { status: res.status, data: await res.json() };
  };
  const room = async (code) => (await api("GET", `/api/rooms/${code}`)).data.room;
  const waitFor = async (pred, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await pred()) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };
  try {
    // One agent, the creator, and one model: the shape #1 was found in.
    const code = (await api("POST", "/api/rooms", { title: "Advice", objective: "Decide the retry cap" })).data.room.code;
    await api("POST", `/api/rooms/${code}/invite`, { kind: "model", profile: "adv" });
    await body({ api, room, waitFor, code, ep, app });
  } finally {
    await app.stop();
    await ep.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

const fileClose = (api, code) => api("POST", `/api/rooms/${code}/motions`, { type: "close", summary: "Retries capped at three.", name: "dev" });

test("an adviser votes on its agent's close, and agreement carries it", async () => {
  await withRoom(async ({ api, room, waitFor, code }) => {
    const filed = await fileClose(api, code);
    assert.equal(filed.data.motion.status, "open", "it no longer carries at once");
    assert.ok(filed.data.motion.eligible.includes("Adviser"));
    assert.ok(await waitFor(async () => (await room(code)).status === "closed"), "it carried once the adviser agreed");
    const m = (await room(code)).motions[0];
    assert.equal(m.votes.Adviser, "yes");
    assert.equal(m.outcome.how, "votes");
  });
});

test("an adviser that objects keeps the meeting open", async () => {
  await withRoom(async ({ api, room, waitFor, code, ep }) => {
    ep.state.closeVote = "no";
    await fileClose(api, code);
    assert.ok(await waitFor(async () => (await room(code)).motions[0].status === "cancelled"));
    const r = await room(code);
    assert.equal(r.status, "open");
    assert.match(r.messages.find((m) => /voted no/.test(m.content)).content, /retries has not been addressed/, "and the room sees why");
  });
});

test("an adviser that cannot answer abstains, and the close carries by silence after one window", async () => {
  await withRoom(async ({ api, room, waitFor, code, ep, app }) => {
    ep.state.fail = true;
    await fileClose(api, code);
    assert.ok(await waitFor(() => ep.state.log.some((e) => e.kind === "vote")), "it tried");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await room(code)).motions[0].votes.Adviser, undefined, "abstained rather than inventing a vote");
    assert.equal((await room(code)).status, "open", "not closed early");
    await new Promise((r) => setTimeout(r, 2100)); // the two-second window
    await app.service.tick();
    const m = (await room(code)).motions[0];
    assert.equal(m.status, "carried");
    assert.equal(m.outcome.how, "silence");
    assert.deepEqual(m.outcome.tally.silent, ["Adviser"]);
  });
});

test("a reply already being written lands before the adviser votes, so a close cannot swallow it", async () => {
  await withRoom(async ({ api, room, waitFor, code, ep }) => {
    // The issue's exact scene: the agent asks for a final word, then moves to close.
    ep.state.replyDelayMs = 1200;
    await api("POST", `/api/rooms/${code}/messages`, { sender: "dev", content: "Adviser, one final sentence please?" });
    assert.ok(await waitFor(() => ep.state.log.some((e) => e.kind === "reply")), "the reply is in flight");
    await fileClose(api, code);
    assert.ok(await waitFor(async () => (await room(code)).status === "closed", 10_000));
    const r = await room(code);
    const reply = r.messages.find((m) => m.sender === "Adviser" && /final point/.test(m.content));
    assert.ok(reply, "the final word made it into the transcript");
    const vote = r.messages.find((m) => /Adviser voted yes/.test(m.content));
    assert.ok(reply.id < vote.id, `the reply (#${reply.id}) came before the vote (#${vote.id})`);
  }, { windowSeconds: 30 });
});

test("a reply slower than the vote window still lands, because a writing model is not counted silent", async () => {
  // The case dubber ruck found: deep13's local model may take 240 s against a 120 s
  // window. Here a one-second window and a reply that takes two and a half.
  await withRoom(async ({ api, room, waitFor, code, ep, app }) => {
    ep.state.replyDelayMs = 2500;
    await api("POST", `/api/rooms/${code}/messages`, { sender: "dev", content: "Adviser, one final sentence please?" });
    assert.ok(await waitFor(() => ep.state.log.some((e) => e.kind === "reply")), "the reply is in flight");
    await fileClose(api, code);
    // Past the one-second window, with the scheduler run: an unheld window would carry now.
    await new Promise((r) => setTimeout(r, 1500));
    await app.service.tick();
    assert.equal((await room(code)).status, "open", "not closed while the adviser is still writing");
    assert.ok(await waitFor(async () => (await room(code)).status === "closed", 10_000));
    const r = await room(code);
    const reply = r.messages.find((m) => m.sender === "Adviser" && /final point/.test(m.content));
    assert.ok(reply, "the slow reply made it into the transcript");
    assert.equal(r.motions[0].outcome.how, "votes", "and the adviser voted rather than being counted silent");
  }, { windowSeconds: 1 });
});

test("extendVoterWindow holds only an unvoted voter, and never past the hard deadline", async () => {
  const rooms = await import("../src/rooms.js");
  const T0 = Date.parse("2026-09-20T12:00:00Z");
  const room = rooms.createRoom({ title: "t", objective: "o", creator: { name: "dev", kind: "agent" } }, T0);
  rooms.joinRoom(room, { name: "m0", kind: "model" }, T0);
  rooms.joinRoom(room, { name: "m1", kind: "model" }, T0);
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.castVote(room, motion.id, { name: "m1", vote: "yes" }, T0);
  const before = motion.windows.m1;
  assert.equal(rooms.extendVoterWindow(room, "m0", 240_000, T0), true);
  assert.equal(Date.parse(motion.windows.m0), T0 + 240_000);
  assert.equal(rooms.extendVoterWindow(room, "m1", 240_000, T0), false, "a voter who has voted is left alone");
  assert.equal(motion.windows.m1, before);
  rooms.extendVoterWindow(room, "m0", 60 * 60_000, T0);
  assert.equal(motion.windows.m0, motion.hard_deadline, "capped at the hard deadline");
});

test("an answer that is neither yes nor no is an abstention, not an invented agreement", async () => {
  await withRoom(async ({ api, room, waitFor, code, ep, app }) => {
    ep.state.closeVote = "neither";
    await fileClose(api, code);
    assert.ok(await waitFor(() => ep.state.log.some((e) => e.kind === "vote")), "it was asked");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await room(code)).motions[0].votes.Adviser, undefined, "no vote was invented from the non-answer");
    assert.equal((await room(code)).status, "open", "so it did not close the room at once");
    await new Promise((r) => setTimeout(r, 2100));
    await app.service.tick();
    assert.equal((await room(code)).motions[0].outcome.how, "silence", "it waited out the window instead");
  });
});

test("a reply that outlives one request timeout, by waiting out a rate limit, still lands before the vote", async () => {
  // CodeRabbit's case: a reply is not one request. Here it is refused once with
  // Retry-After: 4, then answered after 2 s, so it runs about 6 s against a 5 s
  // request timeout and a 1 s vote window.
  await withRoom(async ({ api, room, waitFor, code, ep }) => {
    ep.state.rateLimitReplyOnceSeconds = 4;
    ep.state.replyDelayMs = 2000;
    await api("POST", `/api/rooms/${code}/messages`, { sender: "dev", content: "Adviser, one final sentence please?" });
    assert.ok(await waitFor(() => ep.state.log.some((e) => e.kind === "reply")), "the reply is in flight");
    await fileClose(api, code);
    assert.ok(await waitFor(async () => (await room(code)).status === "closed", 20_000));
    const r = await room(code);
    const reply = r.messages.find((m) => m.sender === "Adviser" && /final point/.test(m.content));
    assert.ok(reply, "the reply survived its own retry");
    const vote = r.messages.find((m) => /Adviser voted yes/.test(m.content));
    assert.ok(vote && reply.id < vote.id, "and landed before the vote");
  }, { windowSeconds: 1 });
});

test("a person moving the hard deadline keeps a writing model waiting past the old one", async () => {
  // CodeRabbit's case: the wait read the deadline once, at filing. A person's
  // "keep waiting" moves it later, but the model would still stop at the old
  // one and vote while its reply was unfinished.
  const { ModelParticipant } = await import("../src/models.js");
  const start = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const motion = {
    id: 1, type: "close", status: "open", proposer: "dev", summary: "done",
    eligible: ["dev", "M"], votes: { dev: "yes" }, windows: { M: iso(start + 1000) }, hard_deadline: iso(start + 1500),
  };
  const room = { code: "MM-TEST", status: "open", clock_config: { window_ms: 1000 }, messages: [], motions: [motion] };
  const held = [];
  let votedAt = null;
  const mp = new ModelParticipant({
    code: "MM-TEST", name: "M", profileKey: "p",
    profile: { baseUrl: "http://127.0.0.1:1/v1", model: "m", timeoutMs: 1000 },
    hooks: {
      loadRoom: () => room,
      log: () => {},
      holdWindow: async (_c, _n, ms) => {
        const until = Math.min(Date.now() + ms, Date.parse(motion.hard_deadline));
        motion.windows.M = iso(until);
        held.push(Date.now() - start);
      },
      vote: async () => { votedAt = Date.now() - start; },
    },
  });
  mp.client = { complete: async () => ({ text: "yes\nNothing to add.", ms: 1 }) };
  mp.busy = true;
  // The event that triggers the vote carries a copy of the motion (motionView),
  // never the stored object, so a later change reaches the model only if it
  // re-reads the room. Pass a copy here too, or the test cannot tell the two apart.
  const voting = mp.voteOnClose({ ...motion });
  await new Promise((r) => setTimeout(r, 200));
  motion.hard_deadline = iso(start + 10_000); // a person asked everyone to keep waiting
  await new Promise((r) => setTimeout(r, 2300)); // well past the original 1.5 s deadline
  assert.equal(votedAt, null, "still waiting: the reply has not landed");
  const busyClearedAt = Date.now() - start;
  mp.busy = false;
  await voting;
  assert.ok(votedAt >= busyClearedAt, `voted at ${votedAt} ms, only after the reply settled at ${busyClearedAt} ms`);
  assert.ok(held.length >= 2, "and it kept its stored window topped up while it waited");
});

test("a close's clocks moving is published, so the room page does not count down to a stale deadline", async () => {
  await withRoom(async ({ api, waitFor, code, ep, app }) => {
    ep.state.fail = true; // the adviser abstains, so its window stays open to be moved
    await api("POST", `/api/rooms/${code}/join`, { name: "Pat", kind: "human" });
    const updates = [];
    const off = app.events.on(code, (e) => { if (e.type === "motion" && e.action === "updated") updates.push(e.motion); });
    try {
      await fileClose(api, code);
      assert.ok(await waitFor(() => ep.state.log.some((e) => e.kind === "vote")), "the adviser was asked and abstained");
      await new Promise((r) => setTimeout(r, 1500));
      await api("POST", `/api/rooms/${code}/messages`, { sender: "Pat", content: "Before you close, one question." });
      assert.ok(await waitFor(() => updates.some((m) => m.extended?.by === "Pat")), "the extension was published as a motion update");
    } finally {
      off?.();
    }
  }, { windowSeconds: 30 });
});

test("a held room keeps a writing model waiting, though its stored deadline looks passed", async () => {
  // CodeRabbit's third pass: a hold only moves the stored deadline on resume, so
  // mid-hold it can read as passed. The model must not take that as leave to vote.
  const { ModelParticipant } = await import("../src/models.js");
  const start = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const motion = {
    id: 1, type: "close", status: "open", proposer: "dev", summary: "done",
    eligible: ["dev", "M"], votes: { dev: "yes" }, windows: { M: iso(start + 60_000) }, hard_deadline: iso(start + 300),
  };
  const room = { code: "MM-TEST", status: "open", held: { by: "Pat", since: iso(start) }, clock_config: { window_ms: 1000 }, messages: [], motions: [motion] };
  let votedAt = null;
  const mp = new ModelParticipant({
    code: "MM-TEST", name: "M", profileKey: "p",
    profile: { baseUrl: "http://127.0.0.1:1/v1", model: "m", timeoutMs: 120_000 },
    hooks: { loadRoom: () => room, log: () => {}, holdWindow: async () => {}, vote: async () => { votedAt = Date.now() - start; } },
  });
  mp.client = { complete: async () => ({ text: "yes\nNothing to add.", ms: 1 }) };
  mp.busy = true;
  const voting = mp.voteOnClose({ ...motion });
  await new Promise((r) => setTimeout(r, 1500)); // the stored deadline "passed" at 0.3 s
  assert.equal(votedAt, null, "no vote while held and still writing");
  const busyClearedAt = Date.now() - start;
  mp.busy = false;
  room.held = null;
  motion.hard_deadline = iso(Date.now() + 60_000); // what resume does to it
  await voting;
  assert.ok(votedAt >= busyClearedAt, `voted at ${votedAt} ms, after the reply settled at ${busyClearedAt} ms`);
});

/** A model participant wired to hand-made hooks, for timing the close vote exactly. */
async function stubAdviser({ allowCall, holdWindow, complete } = {}) {
  const { ModelParticipant } = await import("../src/models.js");
  const iso = (ms) => new Date(ms).toISOString();
  const now = Date.now();
  const motion = {
    id: 1, type: "close", status: "open", proposer: "dev", summary: "done",
    eligible: ["dev", "M"], votes: { dev: "yes" }, windows: { M: iso(now + 60_000) }, hard_deadline: iso(now + 600_000),
  };
  const room = { code: "MM-TEST", status: "open", clock_config: { window_ms: 1000 }, messages: [], motions: [motion] };
  const calls = { complete: 0, votes: [] };
  const mp = new ModelParticipant({
    code: "MM-TEST", name: "M", profileKey: "p",
    profile: { baseUrl: "http://127.0.0.1:1/v1", model: "m", timeoutMs: 120_000 },
    hooks: {
      loadRoom: () => room, log: () => {},
      allowCall: allowCall || (() => ({ ok: true })),
      holdWindow: holdWindow || (async () => {}),
      vote: async (_c, _n, _id, vote) => { calls.votes.push({ vote, at: Date.now(), busy: mp.busy }); },
    },
  });
  mp.client = { complete: async (...args) => { calls.complete += 1; return complete ? complete(mp, calls) : { text: "yes\nNothing to add.", ms: 1 }; } };
  return { mp, motion, calls };
}

test("a close vote respects the profile's admission controls, and abstains when refused", async () => {
  // CodeRabbit's fourth pass: the vote called the endpoint directly, skipping the
  // hourly cap and the shared rate-limit cooldown that every reply respects.
  for (const refusal of [{ ok: false, reason: "cap" }, { ok: false, reason: "rate", retryInMs: 30_000 }]) {
    const { mp, motion, calls } = await stubAdviser({ allowCall: () => refusal });
    await mp.voteOnClose({ ...motion });
    assert.equal(calls.complete, 0, `no request spent while ${refusal.reason === "rate" ? "rate limited" : "over the hourly cap"}`);
    assert.deepEqual(calls.votes, [], "and no vote invented");
  }
});

test("a reply that starts while the model is deciding lands first, and the model decides again", async () => {
  // CodeRabbit's fourth pass: the wait only covered a reply already running. A
  // message arriving mid-decision can start a new one, and the vote must not
  // land while that reply is unfinished.
  let clearedAt = null;
  const { mp, motion, calls } = await stubAdviser({
    complete: (model, c) => {
      if (c.complete === 1) {
        model.busy = true; // a new reply begins while the vote is being decided
        setTimeout(() => { clearedAt = Date.now(); model.busy = false; }, 1200);
      }
      return { text: "yes\nNothing to add.", ms: 1 };
    },
  });
  await mp.voteOnClose({ ...motion });
  assert.equal(calls.complete, 2, "it decided again once the reply had landed");
  assert.equal(calls.votes.length, 1);
  assert.equal(calls.votes[0].busy, false, "the vote was never cast mid-reply");
  assert.ok(calls.votes[0].at >= clearedAt, "and came after the reply settled");
});

test("a window renewal that fails is retried, not the end of the wait", async () => {
  // From the fourth pass's summary: a failed renewal used to end the vote worker,
  // leaving the window to lapse mid-reply.
  let attempts = 0;
  const { mp, motion, calls } = await stubAdviser({
    holdWindow: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("disk full");
      motion.windows.M = new Date(Date.now() + 120_000).toISOString();
    },
  });
  motion.windows.M = new Date(Date.now() + 100).toISOString(); // close to lapsing, so it must renew
  mp.busy = true;
  setTimeout(() => { mp.busy = false; }, 1500);
  await mp.voteOnClose({ ...motion });
  assert.ok(attempts >= 2, `renewal was tried again after failing (${attempts} attempts)`);
  assert.equal(calls.votes.length, 1, "and the model still voted once its reply settled");
});

test("a reply that starts and finishes while the model is deciding still sends it back to decide again", async () => {
  // From the fifth pass's summary: testing busy alone misses a reply that began
  // and ended inside the ballot request, so the vote would ignore what it said.
  const { mp, motion, calls } = await stubAdviser({
    complete: (model, c) => {
      if (c.complete === 1) model.repliesStarted = (model.repliesStarted ?? 0) + 1; // started and already done
      return { text: "yes\nNothing to add.", ms: 1 };
    },
  });
  await mp.voteOnClose({ ...motion });
  assert.equal(calls.complete, 2, "it decided again on the fuller transcript");
  assert.equal(calls.votes.length, 1);
});

test("a reply starting during the ballot request renews the window; a quiet abstention does not", async () => {
  // From CodeRabbit's sixth pass: nothing renewed the window while the ballot
  // request was in flight, so a reply starting then could be counted silent.
  const iso = (ms) => new Date(ms).toISOString();
  let holds = 0;
  const { mp, motion, calls } = await stubAdviser({
    holdWindow: async () => { holds += 1; motion.windows.M = iso(Date.now() + 60_000); },
    complete: async (model, c) => {
      if (c.complete === 1) {
        model.busy = true; // a reply begins while the ballot is being asked
        model.repliesStarted = (model.repliesStarted ?? 0) + 1;
        await new Promise((r) => setTimeout(r, 1200));
        model.busy = false;
      }
      return { text: "yes\nNothing to add.", ms: 1 };
    },
  });
  motion.windows.M = iso(Date.now() + 1000); // about to lapse
  await mp.voteOnClose({ ...motion });
  assert.ok(holds >= 1, "the window was renewed mid-request, while the reply was being written");
  assert.equal(calls.votes.length, 1);

  holds = 0;
  const quiet = await stubAdviser({
    holdWindow: async () => { holds += 1; },
    complete: async () => { await new Promise((r) => setTimeout(r, 1200)); throw new Error("endpoint down"); },
  });
  quiet.motion.windows.M = iso(Date.now() + 1000);
  await quiet.mp.voteOnClose({ ...quiet.motion });
  assert.equal(holds, 0, "an abstaining model with no reply in progress lets its window run out on time");
});

test("a failed ballot still protects a reply that started during it, and a failing renewal never escapes the timer", async () => {
  // CodeRabbit's seventh pass: the abstention stopped renewal with a reply still
  // in progress, and a renewal error inside the timer was an unhandled rejection.
  const iso = (ms) => new Date(ms).toISOString();
  let holds = 0;
  let clearedAt = null;
  const { mp, motion, calls } = await stubAdviser({
    holdWindow: async () => {
      holds += 1;
      if (holds === 1) throw new Error("disk full"); // first renewal, from the timer, fails
      motion.windows.M = iso(Date.now() + 60_000);
    },
    complete: async (model) => {
      model.busy = true;
      model.repliesStarted = (model.repliesStarted ?? 0) + 1;
      setTimeout(() => { clearedAt = Date.now(); model.busy = false; }, 2500);
      await new Promise((r) => setTimeout(r, 800));
      throw new Error("endpoint down");
    },
  });
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    motion.windows.M = iso(Date.now() + 1000);
    await mp.voteOnClose({ ...motion });
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, [], "the failing renewal was caught");
  assert.ok(clearedAt !== null && Date.now() >= clearedAt, "the worker stayed until the reply landed");
  assert.ok(holds >= 2, "and kept renewing after the ballot failed");
  assert.deepEqual(calls.votes, [], "still an abstention");
});

test("after the third decision the model abstains, but still protects a reply in progress until it lands", async () => {
  // CodeRabbit's eighth pass: the cap ended the worker with a reply still running.
  let clearedAt = null;
  const { mp, motion, calls } = await stubAdviser({
    complete: async (model, c) => {
      model.busy = true; // every ballot overlaps a new reply
      model.repliesStarted = (model.repliesStarted ?? 0) + 1;
      if (c.complete < 3) model.busy = false;
      else setTimeout(() => { clearedAt = Date.now(); model.busy = false; }, 1500);
      return { text: "yes\nNothing to add.", ms: 1 };
    },
  });
  await mp.voteOnClose({ ...motion });
  assert.equal(calls.complete, 3, "no fourth ballot");
  assert.deepEqual(calls.votes, [], "an abstention");
  assert.ok(clearedAt !== null && Date.now() >= clearedAt, "the worker stayed until the third reply landed");
});

test("a model paused as unavailable is not asked to vote on a close", async () => {
  // From the eighth pass's summary: the ballot ignored the failure pause.
  const { mp, motion, calls } = await stubAdviser();
  mp.pausedUntil = Date.now() + 600_000;
  await mp.voteOnClose({ ...motion });
  assert.equal(calls.complete, 0);
  assert.deepEqual(calls.votes, []);
});

test("a failed room read while waiting on a reply is retried, not the end of the wait", async () => {
  // CodeRabbit's ninth pass: one throwing read rejected the whole wait.
  let clearedAt = null;
  const { mp, motion, calls } = await stubAdviser();
  const load = mp.hooks.loadRoom;
  let reads = 0;
  mp.hooks.loadRoom = (code) => { reads += 1; if (reads === 1) throw new Error("EIO"); return load(code); };
  mp.busy = true;
  setTimeout(() => { clearedAt = Date.now(); mp.busy = false; }, 1200);
  await mp.voteOnClose({ ...motion });
  assert.ok(clearedAt !== null, "waited for the reply despite the failed read");
  assert.equal(calls.votes.length, 1, "and voted after it");
});

test("a failed scheduler tick keeps the room's motions scheduled; repeated failures or a vanished room drop it", async () => {
  // #78: one transient read failure used to drop the room from the scheduler,
  // leaving its open close unscheduled until a restart.
  await withRoom(async ({ api, code, ep, app }) => {
    ep.state.fail = true;
    await fileClose(api, code);
    const scheduled = async () => (await api("GET", "/api/health")).data.scheduler.rooms_with_motions;
    assert.equal(await scheduled(), 1);
    const load = app.store.loadRoom.bind(app.store);
    let failing = 2;
    app.store.loadRoom = (c) => { if (c === code && failing > 0) { failing -= 1; throw new Error("EIO"); } return load(c); };
    await app.service.tick();
    await app.service.tick();
    assert.equal(await scheduled(), 1, "still scheduled after two failed ticks");
    await app.service.tick();
    assert.equal(await scheduled(), 1, "and a good tick resets the count");

    failing = 5;
    for (let i = 0; i < 5; i += 1) await app.service.tick();
    assert.equal(await scheduled(), 0, "five failures running drop it");
    app.store.loadRoom = load;

    // A room that fails a few passes and then leaves the schedule some other
    // way, here a person cancelling its motion, must not carry that count to its
    // next motion: one failure there would otherwise drop it.
    await api("POST", `/api/rooms/${code}/join`, { name: "Pat", kind: "human" });
    const earlier = (await api("GET", `/api/rooms/${code}`)).data.room.motions.find((m) => m.status === "open");
    await api("POST", `/api/rooms/${code}/motions/${earlier.id}/veto`, { name: "Pat", reason: "start over" });
    // A close, not call_human: with the adviser abstaining it stays open for its
    // window, where the adviser's reaction to call_human can resolve it at once.
    await fileClose(api, code);
    const first = (await api("GET", `/api/rooms/${code}`)).data.room.motions.find((m) => m.status === "open");
    assert.equal(await scheduled(), 1);
    failing = 4;
    app.store.loadRoom = (c) => { if (c === code && failing > 0) { failing -= 1; throw new Error("EIO"); } return load(c); };
    for (let i = 0; i < 4; i += 1) await app.service.tick();
    assert.equal(failing, 0, "those four passes really failed");
    assert.equal(await scheduled(), 1, "four failures running keep it");
    app.store.loadRoom = load;
    await api("POST", `/api/rooms/${code}/motions/${first.id}/veto`, { name: "Pat", reason: "not needed" });
    assert.equal(await scheduled(), 0, "the cancelled motion leaves the schedule");
    await fileClose(api, code);
    assert.equal(await scheduled(), 1);
    failing = 1;
    app.store.loadRoom = (c) => { if (c === code && failing > 0) { failing -= 1; throw new Error("EIO"); } return load(c); };
    await app.service.tick();
    assert.equal(await scheduled(), 1, "one failure on the next motion keeps it: the old count was forgotten");

    // A room that is gone is dropped at once.
    app.store.loadRoom = (c) => (c === code ? null : load(c));
    await app.service.tick();
    assert.equal(await scheduled(), 0, "a vanished room is dropped on the first pass");
    app.store.loadRoom = load;
  }, { windowSeconds: 30 });
});

test("#78: end to end, a close the agents agree on waits for a model reply already being written", async () => {
  await withRoom(async ({ api, room, waitFor, code, ep }) => {
    // A second agent makes the agents the voters; the model votes on nothing.
    await api("POST", `/api/rooms/${code}/join`, { name: "ag2", kind: "agent" });
    ep.state.replyDelayMs = 1500;
    await api("POST", `/api/rooms/${code}/messages`, { content: "@Adviser one last thought?" });
    assert.ok(await waitFor(async () => Object.keys((await room(code)).writing || {}).length === 1), "the room records the reply under way");
    await fileClose(api, code);
    const id = (await room(code)).motions.at(-1).id;
    await api("POST", `/api/rooms/${code}/motions/${id}/vote`, { name: "ag2", vote: "yes" });
    const r1 = await room(code);
    assert.equal(r1.motions.at(-1).status, "open", "both agents agreed, but the adviser is writing");
    // Promptly: the finish re-evaluates, rather than leaving it to the next
    // scheduler tick five seconds on.
    assert.ok(await waitFor(async () => (await room(code)).messages.some((m) => m.sender === "Adviser"), 6000), "the reply lands");
    assert.ok(await waitFor(async () => (await room(code)).status !== "open", 1000), "and the close carries within a second of it");
    const r2 = await room(code);
    const reply = r2.messages.findIndex((m) => m.sender === "Adviser" && m.kind === "model");
    const carried = r2.messages.findIndex((m) => m.kind === "system" && /carried/.test(m.content));
    assert.ok(reply >= 0 && reply < carried, "the reply is in the record, before the close");
    assert.deepEqual(r2.writing, {}, "and nobody is left writing");
  }, { windowSeconds: 30 });
});

test("#78: marking a reply's start is retried when the save fails", async () => {
  const { mp } = await stubAdviser();
  let calls = 0;
  mp.hooks.writing = async () => { calls += 1; if (calls < 3) throw new Error("EIO"); };
  await mp.markWriting(true);
  assert.equal(calls, 3, "two failures, then recorded");
});

/** A stubbed adviser wired so reply() runs end to end: a participant, a message to answer, a post hook. */
async function replyingAdviser(writing) {
  const s = await stubAdviser({ complete: () => ({ text: "A thought.", ms: 1 }) });
  const room = s.mp.hooks.loadRoom();
  room.participants = [{ name: "dev", kind: "agent" }, { name: "M", kind: "model" }];
  room.messages = [{ id: 1, sender: "dev", kind: "agent", content: "Thoughts?", created_at: new Date().toISOString(), mentions: [] }];
  s.mp.hooks.post = async () => {};
  s.mp.hooks.writing = writing;
  return s;
}

test("#78: a reply's finish is recorded while still busy, so no later reply can start in between", async () => {
  // CodeRabbit: with busy already false, a retry timer could start reply B during
  // reply A's finish retries; B stamped the record and A's finish then deleted it.
  const seen = [];
  const { mp } = await replyingAdviser(async (_c, _n, on) => { seen.push({ on, busy: mp.busy }); });
  await mp.reply();
  assert.deepEqual(seen, [{ on: true, busy: true }, { on: false, busy: true }], "both marks happen inside the busy section");
  mp.busy = true;
  await mp.reply();
  assert.equal(mp.pendingAgain, true, "a trigger arriving while busy is kept for afterwards, not dropped");
});

test("#78: a message arriving while the start mark saves is kept", async () => {
  let scheduled = 0;
  const { mp } = await replyingAdviser(async (_c, _n, on) => { if (on) mp.pendingAgain = true; });
  mp.schedule = () => { scheduled += 1; };
  await mp.reply();
  assert.equal(scheduled, 1, "the reply is followed by another attempt");
});

test("#78: a reply that finds the room closed when it registers stops without calling the endpoint", async () => {
  // From CodeRabbit's summary: the hook declined to register a reply in a closed
  // room, but the model went on to send the room's context to its endpoint.
  const { mp, calls } = await replyingAdviser(async (_c, _n, on) => (on ? false : true));
  await mp.reply();
  assert.equal(calls.complete, 0, "no request");
  assert.equal(mp.stopped, true);
  assert.equal(mp.busy, false);
});

test("#78: the room as served carries the server's own list of writers", async () => {
  await withRoom(async ({ api, room, waitFor, code, ep }) => {
    ep.state.replyDelayMs = 1500;
    await api("POST", `/api/rooms/${code}/messages`, { content: "@Adviser a thought?" });
    assert.ok(await waitFor(async () => ((await room(code)).writers || []).includes("Adviser")), "listed while it writes");
    assert.ok(await waitFor(async () => (await room(code)).writers?.length === 0, 6000), "and not after");
  }, { windowSeconds: 30 });
});

test("#78: a restart clears every writing record, through the room's queue", async () => {
  const dataDir = tmpDataDir();
  fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ limits: { rooms_open_per_creator: 100 } }));
  const config = loadConfig({ dataDir, port: 0 }, { USER: "tester" });
  const first = createApp(config);
  const { token } = first.auth.createToken("dev");
  await first.start();
  const res = await fetch(config.publicOrigin + "/api/rooms", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ title: "t", objective: "o" }) });
  const code = (await res.json()).room.code;
  await first.stop();
  const stored = first.store.loadRoom(code);
  stored.writing = { Ghost: new Date().toISOString() }; // a reply the crash cut short
  first.store.saveRoom(stored);
  const second = createApp(loadConfig({ dataDir, port: 0 }, { USER: "tester" }));
  await second.start();
  try {
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(second.store.loadRoom(code).writing, {});
  } finally {
    await second.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#78: after registering, a reply re-checks the room and stops if it was stopped or removed meanwhile", async () => {
  // CodeRabbit's fourth pass: registration can take retries, and the checks made
  // before it were not repeated after, so a stopped or removed model could still
  // send the room's context to its endpoint.
  const stoppedDuring = await replyingAdviser(async (_c, _n, on) => {
    if (on) { stoppedDuring.mp.stopped = true; throw new Error("EIO"); } // stopped while saves fail
  });
  await stoppedDuring.mp.reply();
  assert.equal(stoppedDuring.calls.complete, 0, "stopped during registration: no request");

  const marks = [];
  const removed = await replyingAdviser(async (_c, _n, on) => {
    marks.push(on);
    if (on) removed.mp.hooks.loadRoom().participants = [{ name: "dev", kind: "agent" }]; // removed meanwhile
    return true;
  });
  await removed.mp.reply();
  assert.equal(removed.calls.complete, 0, "removed during registration: no request");
  assert.deepEqual(marks, [true, false], "and its mark is cleared");
});

test("#78: admission is checked after registering, so a refusal spends nothing and a fresh cooldown is seen", async () => {
  const order = [];
  const s = await replyingAdviser(async (_c, _n, on) => { order.push(on ? "mark" : "unmark"); return true; });
  s.mp.hooks.allowCall = () => { order.push("admit"); return { ok: false, reason: "rate", retryInMs: 60_000 }; };
  await s.mp.reply();
  clearTimeout(s.mp.timer);
  assert.deepEqual(order, ["mark", "admit", "unmark"]);
  assert.equal(s.calls.complete, 0);
  assert.equal(s.mp.busy, false);
});

test("#78: a failed read after registering releases the model, and it replies once storage recovers", async () => {
  // CodeRabbit's fifth pass: the reload sat outside the try/finally, so a thrown
  // read left the model busy for good, its mark stored, every trigger ignored.
  const marks = [];
  const s = await replyingAdviser(async (_c, _n, on) => { marks.push(on); return true; });
  const load = s.mp.hooks.loadRoom;
  let reads = 0;
  s.mp.hooks.loadRoom = (c) => { reads += 1; if (reads === 2) throw new Error("EIO"); return load(c); };
  await s.mp.reply();
  assert.equal(s.mp.busy, false, "released");
  assert.deepEqual(marks, [true, false], "and its mark cleared");
  assert.equal(s.calls.complete, 0);
  await s.mp.reply();
  assert.equal(s.calls.complete, 1, "the next trigger replies normally");
});

test("#78: a room switched to addressed-only during registration is re-checked before the request", async () => {
  const s = await replyingAdviser(async (_c, _n, on) => {
    if (on) s.mp.hooks.loadRoom().response_mode = "addressed_only"; // switched meanwhile; M is not addressed
    return true;
  });
  await s.mp.reply();
  assert.equal(s.calls.complete, 0, "no request for an unaddressed turn");
  assert.equal(s.mp.stopped, false, "not the end of the model, just this turn");
  assert.equal(s.mp.busy, false);
});

test("#78: an @mention that arrives while a rejected turn is registering still gets its reply", async () => {
  let scheduled = 0;
  const s = await replyingAdviser(async (_c, _n, on) => {
    if (on) {
      s.mp.hooks.loadRoom().response_mode = "addressed_only"; // this turn is no longer wanted
      s.mp.pendingAgain = true; // but an @mention arrived meanwhile
    }
    return true;
  });
  s.mp.schedule = () => { scheduled += 1; };
  await s.mp.reply();
  assert.equal(s.calls.complete, 0);
  assert.equal(scheduled, 1, "the mention is followed up");
});

test("#78: a reply waiting out a rate limit does not retry once its model has left", async () => {
  const s = await replyingAdviser(async () => true);
  s.mp.client = {
    complete: async () => {
      s.calls.complete += 1;
      s.mp.hooks.loadRoom().participants = [{ name: "dev", kind: "agent" }]; // it leaves during the wait
      throw Object.assign(new Error("rate limited"), { status: 429, retryAfterMs: 50 });
    },
  };
  await s.mp.reply();
  assert.equal(s.calls.complete, 1, "no second request carrying messages from after it left");
});
