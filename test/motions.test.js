import { test } from "node:test";
import assert from "node:assert/strict";

import * as rooms from "../src/rooms.js";

const T0 = Date.parse("2026-09-20T12:00:00Z");
const sec = (n) => T0 + n * 1000;

function setup({ models = 0, humans = 0 } = {}) {
  const room = rooms.createRoom({ title: "t", objective: "o", creator: { name: "a", kind: "agent" } }, T0);
  rooms.joinRoom(room, { name: "b", kind: "agent" }, T0);
  rooms.joinRoom(room, { name: "c", kind: "agent" }, T0);
  for (let i = 0; i < models; i += 1) rooms.joinRoom(room, { name: `m${i}`, kind: "model" }, T0);
  for (let i = 0; i < humans; i += 1) rooms.joinRoom(room, { name: `h${i}`, kind: "human" }, T0);
  return room;
}

test("filing a close motion: eligibility, one per type, proposer votes yes", () => {
  const room = setup({ models: 1 });
  const { motion, existing } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, T0);
  assert.equal(existing, false);
  assert.deepEqual(motion.eligible, ["a", "b", "c"], "models are not eligible on close");
  assert.deepEqual(motion.votes, { a: "yes" });
  assert.equal(motion.status, "open");
  assert.equal(rooms.fileMotion(room, { type: "close", proposer: "b" }, T0).existing, true);
  assert.throws(() => rooms.fileMotion(room, { type: "close", proposer: "m0" }, T0), /a model may not file a close/);
  assert.throws(() => rooms.fileMotion(room, { type: "explode", proposer: "a" }, T0), /type must be/);
  assert.throws(() => rooms.fileMotion(room, { type: "call_human", proposer: "a" }, T0), /reason is required/);
  assert.match(room.messages.at(-1).content, /moved to close the room: done \(motion #1\)\. Voters: b, c/);
});

test("close carries by unanimity and closes the room; a single no cancels", () => {
  const room = setup();
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "Agreed." }, T0);
  rooms.castVote(room, motion.id, { name: "b", vote: "yes" }, sec(1));
  assert.equal(motion.status, "open");
  rooms.castVote(room, motion.id, { name: "c", vote: "yes" }, sec(2));
  assert.equal(motion.status, "carried");
  assert.equal(motion.outcome.how, "votes");
  assert.equal(room.status, "closed");
  assert.equal(room.closed_by.how, "motion");
  assert.equal(room.summary, "Agreed.");

  const r2 = setup();
  const m2 = rooms.fileMotion(r2, { type: "close", proposer: "a" }, T0).motion;
  assert.throws(() => rooms.castVote(r2, m2.id, { name: "b", vote: "no" }, T0), /reason is required/);
  rooms.castVote(r2, m2.id, { name: "b", vote: "no", reason: "not yet" }, T0);
  assert.equal(m2.status, "cancelled");
  assert.equal(r2.status, "open");
  assert.throws(() => rooms.castVote(r2, m2.id, { name: "c", vote: "yes" }, T0), /is cancelled/);
});

test("voting rules: eligible only, no double vote, yes or no", () => {
  const room = setup({ models: 1, humans: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a" }, T0);
  assert.throws(() => rooms.castVote(room, motion.id, { name: "m0", vote: "yes" }, T0), /not an eligible voter/);
  assert.throws(() => rooms.castVote(room, motion.id, { name: "h0", vote: "yes" }, T0), /not an eligible voter/);
  assert.throws(() => rooms.castVote(room, motion.id, { name: "a", vote: "yes" }, T0), /already voted/);
  assert.throws(() => rooms.castVote(room, motion.id, { name: "b", vote: "maybe" }, T0), /yes or no/);
  assert.throws(() => rooms.castVote(room, 99, { name: "b", vote: "yes" }, T0), /no motion #99/);
});

test("silence counts as consent only after delivery, and the hard deadline bounds everything", () => {
  const room = setup();
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a" }, T0);
  // b polls and is delivered; c never polls.
  assert.equal(rooms.deliverMotions(room, "b", sec(10)).length, 1);
  assert.equal(motion.windows.b, "2026-09-20T12:02:10Z");
  assert.equal(rooms.evaluate(room, motion.id, sec(200)), null, "c undelivered: not yet");
  // b's window passed at 130s, c still undelivered; hard deadline at 600s.
  assert.equal(rooms.evaluate(room, motion.id, sec(599)), null);
  const resolved = rooms.evaluate(room, motion.id, sec(600));
  assert.equal(resolved.status, "carried");
  assert.equal(resolved.outcome.how, "hard_deadline");
  assert.deepEqual(resolved.outcome.tally.silent, ["b", "c"]);
  assert.match(room.messages.find((m) => m.data?.action === "resolved").content, /2 silent \(b, c\)/);

  const r2 = setup();
  const m2 = rooms.fileMotion(r2, { type: "close", proposer: "a" }, T0).motion;
  rooms.deliverMotions(r2, "b", sec(1));
  rooms.deliverMotions(r2, "c", sec(1));
  assert.equal(rooms.evaluate(r2, m2.id, sec(120)), null);
  assert.equal(rooms.evaluate(r2, m2.id, sec(121)).outcome.how, "silence");
});

test("call_human: models vote, tie carries, majority no cancels, lone proposer carries at once", () => {
  const room = setup({ models: 1 });
  const { motion } = rooms.fileMotion(room, { type: "call_human", proposer: "b", reason: "billing" }, T0);
  assert.deepEqual(motion.eligible, ["a", "b", "c", "m0"]);
  rooms.castVote(room, motion.id, { name: "a", vote: "no", reason: "we can decide" }, sec(1));
  rooms.castVote(room, motion.id, { name: "m0", vote: "no", reason: "agree with a" }, sec(2));
  rooms.castVote(room, motion.id, { name: "c", vote: "yes" }, sec(3));
  assert.equal(motion.status, "carried", "2 yes vs 2 no is a tie and carries");
  assert.equal(room.human_required, true);
  assert.match(room.messages.at(-1).content, /A human has been called/);

  const r2 = setup();
  const m2 = rooms.fileMotion(r2, { type: "call_human", proposer: "a", reason: "r" }, T0).motion;
  rooms.castVote(r2, m2.id, { name: "b", vote: "no", reason: "no need" }, T0);
  rooms.castVote(r2, m2.id, { name: "c", vote: "no", reason: "no need" }, T0);
  assert.equal(m2.status, "cancelled");
  assert.equal(r2.human_required, false);

  const solo = rooms.createRoom({ title: "t", creator: { name: "only", kind: "agent" } }, T0);
  const m3 = rooms.fileMotion(solo, { type: "call_human", proposer: "only", reason: "alone" }, T0).motion;
  assert.equal(m3.status, "carried");
  assert.equal(m3.outcome.how, "lone_proposer");
  assert.equal(solo.human_required, true);
});

test("close is blocked while a called human is absent; dismiss or presence unblocks", () => {
  const room = setup();
  rooms.fileMotion(room, { type: "call_human", proposer: "a", reason: "r" }, T0);
  rooms.castVote(room, 1, { name: "b", vote: "yes" }, T0);
  rooms.castVote(room, 1, { name: "c", vote: "yes" }, T0);
  assert.equal(room.human_required, true);
  assert.throws(() => rooms.fileMotion(room, { type: "close", proposer: "a" }, T0), /close is blocked/);
  const sent = rooms.sendMessage(room, { sender: "a", content: "deciding anyway" }, 1000, T0);
  assert.equal(sent.provisional, true);
  rooms.joinRoom(room, { name: "Ana", kind: "human" }, T0);
  assert.equal(room.human_present, true);
  assert.doesNotThrow(() => rooms.fileMotion(room, { type: "close", proposer: "a" }, T0));
  rooms.leaveRoom(room, "Ana", null, T0);
  assert.equal(room.human_present, false);

  const r2 = setup({ humans: 1 });
  r2.human_required = true;
  rooms.humanAction(r2, { name: "h0", action: "dismiss" }, T0);
  assert.equal(r2.human_required, false);
  assert.throws(() => rooms.humanAction(r2, { name: "a", action: "dismiss" }, T0), /not a human participant/);
  const ack = rooms.humanAction(r2, { name: "h0", action: "acknowledge" }, T0);
  assert.equal(ack.acknowledged, true);
  assert.ok(r2.human_acknowledged_at);
});

test("sending is blocked for a delivered voter who has not voted; humans are exempt", () => {
  const room = setup({ humans: 1 });
  rooms.fileMotion(room, { type: "close", proposer: "a" }, T0);
  assert.doesNotThrow(() => rooms.sendMessage(room, { sender: "b", content: "not delivered yet, may speak" }, 1000, T0));
  rooms.deliverMotions(room, "b", T0);
  assert.throws(() => rooms.sendMessage(room, { sender: "b", content: "x" }, 1000, T0), /vote on motion #1 \(close\) before/);
  assert.equal(rooms.pendingVoteFor(room, "b").id, 1);
  assert.doesNotThrow(() => rooms.sendMessage(room, { sender: "h0", content: "humans may speak" }, 1000, T0));
  rooms.castVote(room, 1, { name: "b", vote: "yes" }, T0);
  assert.doesNotThrow(() => rooms.sendMessage(room, { sender: "b", content: "voted, may speak" }, 1000, T0));
});

test("addressed-only mode is enforced for agents and models, not humans", () => {
  const room = setup({ humans: 1 });
  rooms.setResponseMode(room, "addressed_only", "h0", T0);
  assert.throws(() => rooms.sendMessage(room, { sender: "b", content: "unprompted" }, 1000, T0), /only-when-addressed/);
  rooms.sendMessage(room, { sender: "h0", content: "@b what do you think?" }, 1000, T0);
  assert.doesNotThrow(() => rooms.sendMessage(room, { sender: "b", content: "I think yes" }, 1000, T0));
  assert.throws(() => rooms.sendMessage(room, { sender: "b", content: "and also" }, 1000, T0), /only-when-addressed/, "one mention, one reply");
  assert.throws(() => rooms.sendMessage(room, { sender: "c", content: "me too" }, 1000, T0), /only-when-addressed/);
});

test("override carries or cancels at once; veto is the cancel of a close", () => {
  const room = setup();
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a" }, T0);
  const vetoed = rooms.overrideMotion(room, motion.id, { by: "Ana", outcome: "cancel", reason: "not done" }, sec(5));
  assert.equal(vetoed.status, "cancelled");
  assert.equal(vetoed.outcome.how, "veto");
  assert.equal(vetoed.outcome.by, "Ana");
  assert.deepEqual(vetoed.outcome.tally.silent, ["b", "c"]);
  assert.equal(room.status, "open");
  const again = rooms.fileMotion(room, { type: "close", proposer: "a" }, sec(6)).motion;
  const carried = rooms.overrideMotion(room, again.id, { by: "Ana", outcome: "carry" }, sec(7));
  assert.equal(carried.outcome.how, "override");
  assert.equal(room.status, "closed");
  assert.equal(room.closed_by.how, "override");
  assert.throws(() => rooms.overrideMotion(room, again.id, { by: "Ana", outcome: "carry" }, sec(8)), /is carried/);
});

test("wait extends windows and the hard deadline; a participant wait targets one voter", () => {
  const room = setup();
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a" }, T0);
  rooms.deliverMotions(room, "b", T0);
  rooms.waitRoom(room, { by: "Ana", seconds: 60 }, sec(10));
  assert.equal(motion.hard_deadline, "2026-09-20T12:11:00Z");
  assert.equal(motion.windows.b, "2026-09-20T12:03:00Z");
  rooms.waitRoom(room, { by: "Ana", target: "b", seconds: 900 }, sec(20));
  assert.equal(motion.windows.b, "2026-09-20T12:18:00Z");
  assert.equal(motion.hard_deadline, "2026-09-20T12:18:00Z", "hard deadline stretches to cover the voter");
  assert.throws(() => rooms.waitRoom(room, { by: "Ana", target: "ghost" }, T0), /not in room/);
  rooms.waitRoom(room, { by: "Ana", target: "ingest", seconds: 120 }, sec(30));
  assert.equal(room.ingest_grace_until, "2026-09-20T12:02:30Z");
  assert.equal(rooms.evaluate(room, motion.id, sec(1000)), null, "still inside the extended deadline");
});

test("hold freezes resolution and resume shifts every clock by the held time", () => {
  const room = setup();
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a" }, T0);
  rooms.deliverMotions(room, "b", T0);
  rooms.deliverMotions(room, "c", T0);
  rooms.holdRoom(room, "Ana", sec(30));
  assert.throws(() => rooms.holdRoom(room, "Bo", sec(31)), /already held/);
  assert.equal(rooms.evaluate(room, motion.id, sec(5000)), null, "held rooms never resolve");
  rooms.castVote(room, motion.id, { name: "b", vote: "yes" }, sec(40));
  rooms.castVote(room, motion.id, { name: "c", vote: "yes" }, sec(41));
  assert.equal(motion.status, "open", "even unanimity waits for resume");
  rooms.resumeRoom(room, "Ana", sec(330));
  assert.equal(motion.hard_deadline, "2026-09-20T12:15:00Z", "600s deadline plus 300s held");
  assert.equal(motion.windows.b, "2026-09-20T12:07:00Z");
  assert.equal(rooms.evaluate(room, motion.id, sec(331)).status, "carried");
  assert.throws(() => rooms.resumeRoom(room, "Ana", sec(400)), /not held/);
});

test("closing a room cancels its open motions, and motionView reports the voter's state", () => {
  const room = setup();
  const { motion } = rooms.fileMotion(room, { type: "call_human", proposer: "a", reason: "r" }, T0);
  rooms.deliverMotions(room, "b", T0);
  const view = rooms.motionView(motion, "b");
  assert.equal(view.your_vote, null);
  assert.equal(view.delivered, true);
  assert.equal(view.eligible_for_you, true);
  assert.deepEqual(view.tally, { yes: 1, no: 0, pending: ["b", "c"] });
  assert.equal(rooms.motionView(motion, "c").delivered, false);
  rooms.closeRoom(room, { by: "Ana", kind: "human", summary: "bye" }, T0);
  assert.equal(motion.status, "cancelled");
  assert.equal(motion.outcome.how, "room_closed");
});

test("upgradeRoom fills the milestone 3 fields on an old room", () => {
  const old = { format: 1, code: "MM-AAAA", participants: [], messages: [], next_message_id: 1 };
  rooms.upgradeRoom(old);
  assert.equal(old.format, 2);
  assert.deepEqual(old.motions, []);
  assert.equal(old.held, null);
  assert.equal(old.clock_config.window_ms, 120_000);
  assert.equal(old.next_motion_id, 1);
});

// ---- #1: a lone agent cannot close over its advisers; #25: talking pushes a close back ----

/** One agent convening models, the shape #1 was found in. */
function advisers({ models = 2, humans = 0 } = {}) {
  const room = rooms.createRoom({ title: "t", objective: "o", creator: { name: "dev", kind: "agent" } }, T0);
  for (let i = 0; i < models; i += 1) rooms.joinRoom(room, { name: `m${i}`, kind: "model" }, T0);
  for (let i = 0; i < humans; i += 1) rooms.joinRoom(room, { name: `h${i}`, kind: "human" }, T0);
  return room;
}
const WIN = 120_000; // the default window_ms
/** The project's clock writes ISO without milliseconds, so compare instants, not strings. */
const at = (isoStr) => (isoStr === undefined ? undefined : Date.parse(isoStr));

test("#1: one agent and two models no longer closes at once; the models vote and their windows start now", () => {
  // The reproduction from the issue, which used to carry as lone_proposer.
  const room = advisers();
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  assert.equal(motion.status, "open", "it waits for the models");
  assert.equal(room.status, "open");
  assert.deepEqual(motion.eligible, ["dev", "m0", "m1"]);
  assert.deepEqual(Object.keys(motion.windows).sort(), ["m0", "m1"], "model windows start at filing");
  assert.equal(at(motion.windows.m0), T0 + WIN);
  assert.equal(motion.quiet_until, undefined, "there are voters, so no separate quiet window");
});

test("#1: a model can object, which cancels; agreement lets it carry early", () => {
  const objected = advisers();
  const a = rooms.fileMotion(objected, { type: "close", proposer: "dev", summary: "done" }, T0).motion;
  rooms.castVote(objected, a.id, { name: "m0", vote: "no", reason: "my point about retries is unaddressed" }, sec(5));
  assert.equal(a.status, "cancelled");
  assert.equal(objected.status, "open");

  const agreed = advisers();
  const b = rooms.fileMotion(agreed, { type: "close", proposer: "dev", summary: "done" }, T0).motion;
  rooms.castVote(agreed, b.id, { name: "m0", vote: "yes" }, sec(5));
  rooms.castVote(agreed, b.id, { name: "m1", vote: "yes" }, sec(6));
  assert.equal(b.status, "carried");
  assert.equal(b.outcome.how, "votes", "no waiting once everyone has agreed");
});

test("#1: a model that never answers is silent after one window, not after the hard deadline", () => {
  const room = advisers();
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.castVote(room, motion.id, { name: "m0", vote: "yes" }, sec(5));
  assert.equal(rooms.evaluate(room, motion.id, T0 + WIN - 1), null, "m1 still has time");
  rooms.evaluate(room, motion.id, T0 + WIN);
  assert.equal(motion.status, "carried");
  assert.equal(motion.outcome.how, "silence");
  assert.deepEqual(motion.outcome.tally.silent, ["m1"]);
});

test("#1: a model still cannot propose ending a meeting", () => {
  const room = advisers();
  assert.throws(() => rooms.fileMotion(room, { type: "close", proposer: "m0", summary: "done" }, T0), /a model may not file a close/);
});

test("#1: with two or more agents, models stay off close exactly as decision 4 says", () => {
  const room = setup({ models: 2 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, T0);
  assert.deepEqual(motion.eligible, ["a", "b", "c"]);
  assert.deepEqual(motion.windows, {}, "no model is delivered anything");
});

test("#1: a model voter may keep talking while its vote is pending; an agent may not", () => {
  const room = advisers();
  rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  // The model's final reply, already being generated when the close was filed.
  assert.doesNotThrow(() => rooms.sendMessage(room, { sender: "m0", content: "one last point on retries" }, 1000, sec(3)));

  // The exemption is for models only: a delivered agent voter is still held to it.
  const many = setup({ models: 1 });
  rooms.fileMotion(many, { type: "close", proposer: "a", summary: "done" }, T0);
  rooms.deliverMotions(many, "b", T0);
  assert.throws(() => rooms.sendMessage(many, { sender: "b", content: "x" }, 1000, sec(3)), /vote on motion #1 \(close\) before/);
});

test("#1 fallback: one agent and a person get a quiet window instead of an instant close", () => {
  const room = advisers({ models: 0, humans: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  assert.equal(motion.status, "open", "the person has a chance to speak");
  assert.equal(at(motion.quiet_until), T0 + WIN);
  assert.equal(rooms.evaluate(room, motion.id, T0 + WIN - 1), null);
  rooms.evaluate(room, motion.id, T0 + WIN);
  assert.equal(motion.status, "carried");
  assert.equal(motion.outcome.how, "quiet");
  assert.match(room.messages.at(-2).content, /carried once the room went quiet/);
});

test("#1 fallback: a person can still veto during the quiet window", () => {
  const room = advisers({ models: 0, humans: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.overrideMotion(room, motion.id, { by: "h0", outcome: "cancel" }, sec(10));
  assert.equal(motion.status, "cancelled");
  assert.equal(motion.outcome.how, "veto");
});

test("#1: a proposer genuinely alone still closes at once", () => {
  const room = rooms.createRoom({ title: "t", objective: "o", creator: { name: "dev", kind: "agent" } }, T0);
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  assert.equal(motion.status, "carried");
  assert.equal(motion.outcome.how, "lone_proposer");
});

test("#25: a non-voter's message moves unexpired windows to a full window from now, never past the hard deadline", () => {
  const room = setup({ models: 1, humans: 1 }); // three agents vote; the model and the person do not
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, T0);
  rooms.deliverMotions(room, "b", T0);
  rooms.deliverMotions(room, "c", T0);
  assert.equal(at(motion.windows.b), T0 + WIN);

  rooms.sendMessage(room, { sender: "m0", content: "before you close, one thing" }, 1000, sec(60));
  assert.equal(at(motion.windows.b), sec(60) + WIN, "pushed to a full window from the message");
  assert.equal(at(motion.windows.c), sec(60) + WIN);
  assert.equal(motion.extended.by, "m0", "the motion says who moved it");
  assert.equal(at(motion.extended.at), sec(60), "and when");

  // Keep the room talking so the window stays live up to the deadline; each
  // message lands inside the window the one before opened.
  const hard = Date.parse(motion.hard_deadline);
  for (const t of [160, 260, 360, 460]) rooms.sendMessage(room, { sender: "m0", content: `still going ${t}` }, 1000, sec(t));
  assert.equal(at(motion.windows.b), sec(460) + WIN, "still short of the deadline");
  // A full window from 560 s would run past the ten-minute deadline, so it stops there.
  rooms.sendMessage(room, { sender: "h0", content: "still here" }, 1000, sec(560));
  assert.equal(at(motion.windows.b), hard, "capped at the hard deadline");
  assert.equal(at(motion.hard_deadline), hard, "and the hard deadline itself never moves");
  rooms.evaluate(room, motion.id, hard);
  assert.equal(motion.status, "carried", "so a lively room still closes");
  assert.equal(motion.outcome.how, "silence");
});

test("#25: an expired window stays expired, and a voter's own message moves nothing", () => {
  const room = setup({ models: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, T0);
  rooms.deliverMotions(room, "b", T0);
  rooms.castVote(room, motion.id, { name: "c", vote: "yes" }, T0);
  rooms.sendMessage(room, { sender: "m0", content: "late" }, 1000, T0 + WIN + 5000);
  assert.equal(at(motion.windows.b), T0 + WIN, "b was already silent; not revived");
  assert.equal(motion.extended, undefined);
  rooms.castVote(room, motion.id, { name: "b", vote: "yes" }, T0 + 1000);
  // c and b are voters; their talk would not extend anything even if they could send.
  assert.equal(motion.status, "carried");
});

test("#25: a person speaking during the quiet window pushes it back", () => {
  const room = advisers({ models: 0, humans: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.sendMessage(room, { sender: "h0", content: "wait, I have a question" }, 1000, sec(100));
  assert.equal(at(motion.quiet_until), sec(100) + WIN);
  rooms.evaluate(room, motion.id, T0 + WIN);
  assert.equal(motion.status, "open", "the original window has passed but the person spoke");
});

test("a wait or a hold carries the quiet window with every other clock", () => {
  const room = advisers({ models: 0, humans: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.waitRoom(room, { by: "h0", seconds: 300 }, sec(10));
  assert.equal(at(motion.quiet_until), T0 + WIN + 300_000);
  rooms.holdRoom(room, "h0", sec(20));
  rooms.resumeRoom(room, "h0", sec(80));
  assert.equal(at(motion.quiet_until), T0 + WIN + 300_000 + 60_000, "shifted by the held minute");
});

test("#25: a last word on leaving pushes a close back too; a voter's departure does not", () => {
  const room = setup({ models: 1, humans: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, T0);
  rooms.deliverMotions(room, "b", T0);
  rooms.leaveRoom(room, "h0", "One more thing before I go.", sec(100));
  assert.equal(at(motion.windows.b), sec(100) + WIN, "the person's parting message extended b");
  assert.equal(motion.extended.by, "h0");
  // Leaving without a word is not talk, and moves nothing.
  const before = motion.windows.b;
  rooms.leaveRoom(room, "m0", null, sec(150));
  assert.equal(motion.windows.b, before);
});

test("#25: a message during a hold extends in the frozen clock, so it earns a full window from the resume", () => {
  // CodeRabbit's case: file at 0, hold at 100, a person speaks at 150, resume at 200.
  // The quiet window had 20 s left when the hold froze it; judged by the wall
  // clock it looked expired, the message was ignored, and the close carried
  // 20 s after resume.
  const room = advisers({ models: 0, humans: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.holdRoom(room, "h0", sec(100));
  rooms.sendMessage(room, { sender: "h0", content: "Wait, one more point." }, sec(150));
  rooms.resumeRoom(room, "h0", sec(200));
  assert.equal(at(motion.quiet_until), sec(200) + WIN, "a full window from the resume, not 20 s");

  // A window that had genuinely lapsed before the hold stays lapsed.
  const lapsed = advisers({ models: 0, humans: 1 });
  const m2 = rooms.fileMotion(lapsed, { type: "close", proposer: "dev", summary: "done" }, T0).motion;
  m2.quiet_until = new Date(sec(90)).toISOString().replace(/\.\d{3}Z$/, "Z");
  rooms.holdRoom(lapsed, "h0", sec(100));
  rooms.sendMessage(lapsed, { sender: "h0", content: "Too late?" }, sec(150));
  assert.equal(at(m2.quiet_until), sec(90), "not revived");
});

test("a model's window renewal during a hold uses the frozen clock, so resume does not double it", () => {
  // CodeRabbit's case: hold at 100, renew for 120 s at 300, resume at 400. The
  // window should end at 520, not 720.
  const room = advisers({ models: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.holdRoom(room, "dev", sec(100));
  rooms.extendVoterWindow(room, "m0", WIN, sec(300));
  rooms.resumeRoom(room, "dev", sec(400));
  assert.equal(at(motion.windows.m0), sec(520), "120 s from the resume, not 320");
});

test("clocks set during a hold, by filing or by a wait, count from the frozen moment", () => {
  // CodeRabbit's ninth pass. Filing: hold at 100, file at 300, resume at 400,
  // and the quiet window should end at 520, not 720.
  const filed = advisers({ models: 1, humans: 1 });
  rooms.holdRoom(filed, "h0", sec(100));
  const a = rooms.fileMotion(filed, { type: "close", proposer: "dev", summary: "done" }, sec(300)).motion;
  rooms.resumeRoom(filed, "h0", sec(400));
  assert.equal(at(a.windows.m0), sec(400) + WIN, "the model's window: one window from the resume");

  // Wait: file at 0, hold at 100, a 60 s wait at 300, resume at 400. The quiet
  // window had 20 s left, plus 60, so it ends at 480, not 660.
  const waited = advisers({ models: 0, humans: 1 });
  const b = rooms.fileMotion(waited, { type: "close", proposer: "dev", summary: "done" }, T0).motion;
  rooms.holdRoom(waited, "h0", sec(100));
  rooms.waitRoom(waited, { by: "h0", seconds: 60 }, sec(300));
  rooms.resumeRoom(waited, "h0", sec(400));
  assert.equal(at(b.quiet_until), sec(480));
});

// ---- #78: a close waits while anyone is writing a reply ----

test("#78: a model that voted yes and is writing again holds the close until its reply lands", () => {
  const room = advisers();
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.castVote(room, motion.id, { name: "m0", vote: "yes" }, sec(5));
  rooms.setWriting(room, "m0", true, sec(6)); // m0 starts another reply after agreeing
  rooms.castVote(room, motion.id, { name: "m1", vote: "yes" }, sec(7));
  assert.equal(motion.status, "open", "everyone agreed, but m0 is still writing");
  rooms.setWriting(room, "m0", false, sec(20));
  assert.ok(rooms.evaluate(room, motion.id, sec(20)));
  assert.equal(motion.status, "carried");
  assert.equal(motion.outcome.how, "votes");
});

test("#78: a model writing after its window lapsed keeps the close from carrying by silence", () => {
  const room = advisers({ models: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.setWriting(room, "m0", true, sec(100)); // it abstained earlier; now it replies
  assert.equal(rooms.evaluate(room, motion.id, sec(130)), null, "window passed at 120, but it is writing");
  rooms.setWriting(room, "m0", false, sec(150));
  rooms.evaluate(room, motion.id, sec(150));
  assert.equal(motion.status, "carried");
  assert.equal(motion.outcome.how, "silence");
});

test("#78: in a room of agents, a model that does not vote still holds the close while it writes", () => {
  const room = setup({ models: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, T0);
  rooms.setWriting(room, "m0", true, sec(1));
  rooms.castVote(room, motion.id, { name: "b", vote: "yes" }, sec(2));
  rooms.castVote(room, motion.id, { name: "c", vote: "yes" }, sec(3));
  assert.equal(motion.status, "open");
  rooms.setWriting(room, "m0", false, sec(9));
  rooms.evaluate(room, motion.id, sec(9));
  assert.equal(motion.status, "carried");
});

test("#78: a no still cancels while someone writes, and the hard deadline still carries", () => {
  const vetoed = advisers();
  const a = rooms.fileMotion(vetoed, { type: "close", proposer: "dev", summary: "done" }, T0).motion;
  rooms.setWriting(vetoed, "m0", true, sec(1));
  rooms.castVote(vetoed, a.id, { name: "m1", vote: "no", reason: "my point is open" }, sec(2));
  assert.equal(a.status, "cancelled", "cancelling swallows nothing, so it does not wait");

  const late = advisers();
  const b = rooms.fileMotion(late, { type: "close", proposer: "dev", summary: "done" }, T0).motion;
  rooms.setWriting(late, "m0", true, sec(1));
  assert.equal(rooms.evaluate(late, b.id, at(b.hard_deadline) - 1000), null, "just before the deadline it waits");
  rooms.evaluate(late, b.id, at(b.hard_deadline));
  assert.equal(b.status, "carried", "at the deadline it carries though m0 is still writing");
});

test("#78: a writing record twice the hard deadline old is ignored, so a lost finish cannot hold every later close", () => {
  const room = advisers({ models: 1 });
  rooms.setWriting(room, "m0", true, T0);
  const later = T0 + 2 * room.clock_config.hard_ms + 1000;
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, later);
  rooms.castVote(room, motion.id, { name: "m0", vote: "yes" }, later + 1000);
  assert.equal(motion.status, "carried");
  assert.deepEqual(rooms.writers(room, later), []);
});

test("#78: setWriting is case-insensitive and idempotent", () => {
  const room = advisers({ models: 1 });
  assert.equal(rooms.setWriting(room, "m0", true, T0), true);
  assert.equal(rooms.setWriting(room, "M0", true, T0), false);
  assert.equal(rooms.setWriting(room, "M0", false, T0), true);
  assert.equal(rooms.setWriting(room, "m0", false, T0), false);
});

test("#78: a person's carry is not held by a writer, and call_human ignores writers", () => {
  const room = advisers({ models: 1, humans: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.setWriting(room, "m0", true, sec(1));
  rooms.overrideMotion(room, motion.id, { by: "h0", outcome: "carry" }, sec(2));
  assert.equal(motion.status, "carried", "a person can end it at once, by choice");

  const asked = advisers({ models: 1 });
  rooms.setWriting(asked, "m0", true, sec(1));
  const call = rooms.fileMotion(asked, { type: "call_human", proposer: "dev", reason: "need a person" }, sec(2)).motion;
  rooms.castVote(asked, call.id, { name: "m0", vote: "yes" }, sec(3));
  assert.equal(call.status, "carried", "calling a person swallows no reply, so it does not wait");
});

test("#78: the motion view names who an open close is waiting on to finish writing", () => {
  const room = advisers({ models: 1 });
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "dev", summary: "done" }, T0);
  rooms.setWriting(room, "m0", true, Date.now());
  assert.deepEqual(rooms.motionView(motion, null, room).writing, ["m0"]);
  assert.equal(rooms.motionView(motion, null).writing, undefined, "only when the room is given");
});

test("#78: a start after an unrecorded finish stamps the record afresh, so a running reply is not aged out", () => {
  const room = setup({ models: 1 });
  rooms.setWriting(room, "m0", true, T0); // its finish was never recorded
  const restart = T0 + 2 * room.clock_config.hard_ms - 5000;
  rooms.setWriting(room, "m0", true, restart); // a later reply starts
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, restart + 10_000);
  rooms.castVote(room, motion.id, { name: "b", vote: "yes" }, restart + 11_000);
  rooms.castVote(room, motion.id, { name: "c", vote: "yes" }, restart + 12_000);
  assert.equal(motion.status, "open", "the old stamp would be stale by now; the fresh one is not");
});

test("#78: a model named __proto__ is recorded like any other", () => {
  const room = setup();
  rooms.joinRoom(room, { name: "__proto__", kind: "model" }, T0);
  assert.equal(rooms.setWriting(room, "__proto__", true, T0), true);
  assert.deepEqual(rooms.writers(room, T0), ["__proto__"]);
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(room)).writing), ["__proto__"], "and it survives a save");
  assert.equal(rooms.setWriting(room, "__proto__", false, T0), true);
  assert.deepEqual(rooms.writers(room, T0), []);
});

test("#78: refreshing a stale record counts as a change, so the page is told; the view takes a clock", () => {
  const room = setup({ models: 1 });
  rooms.setWriting(room, "m0", true, T0);
  assert.equal(rooms.setWriting(room, "m0", true, T0 + 1000), true, "a new stamp is a change");
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, T0 + 2000);
  assert.deepEqual(rooms.motionView(motion, null, room, T0 + 3000).writing, ["m0"], "judged by the clock given");
});

test("#78: a model that leaves mid-reply no longer holds a close open", () => {
  const room = setup({ models: 1 });
  rooms.setWriting(room, "m0", true, sec(1));
  const { motion } = rooms.fileMotion(room, { type: "close", proposer: "a", summary: "done" }, sec(2));
  rooms.castVote(room, motion.id, { name: "b", vote: "yes" }, sec(3));
  rooms.castVote(room, motion.id, { name: "c", vote: "yes" }, sec(4));
  assert.equal(motion.status, "open");
  rooms.leaveRoom(room, "m0", null, sec(5));
  assert.deepEqual(rooms.writers(room, sec(5)), []);
  rooms.evaluate(room, motion.id, sec(5));
  assert.equal(motion.status, "carried");
});
