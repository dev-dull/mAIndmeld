import { test, before, after } from "node:test";
import assert from "node:assert/strict";

import { boot } from "./helpers.js";
import { Presence } from "../src/presence.js";
import { ago } from "../src/mcp.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("Presence: a listen marks listening, a quick re-listen fires no event, the grace then clears it", async () => {
  const changes = [];
  const p = new Presence({ graceMs: 40, onChange: (code, name, on) => changes.push([code, name, on]) });
  assert.equal(p.isListening("MM-A", "Bot"), false);
  const stop1 = p.start("MM-A", "Bot");
  assert.equal(p.isListening("MM-A", "bot"), true, "case-insensitive");
  stop1();
  stop1(); // a second call is a no-op, not a negative count
  await sleep(10);
  const stop2 = p.start("MM-A", "Bot"); // the next listen of the loop, inside the grace
  await sleep(60);
  assert.equal(p.isListening("MM-A", "Bot"), true, "still listening while a listen is open");
  stop2();
  assert.equal(p.isListening("MM-A", "Bot"), true, "within the grace");
  await sleep(60);
  assert.equal(p.isListening("MM-A", "Bot"), false);
  assert.deepEqual(changes, [["MM-A", "Bot", true], ["MM-A", "Bot", false]]);
});

test("Presence: two open listens under one name; forget and drop clear without events", async () => {
  const changes = [];
  const p = new Presence({ graceMs: 20, onChange: (...a) => changes.push(a) });
  const a = p.start("MM-B", "x");
  const b = p.start("MM-B", "x");
  a();
  await sleep(40);
  assert.equal(p.isListening("MM-B", "x"), true, "one listen still open");
  b();
  p.forget("MM-B", "x");
  await sleep(40);
  assert.equal(p.isListening("MM-B", "x"), false);
  assert.deepEqual(changes, [["MM-B", "x", true]], "forget publishes nothing; the leave is its own event");

  const c = p.start("MM-C", "y");
  p.drop("MM-C");
  c();
  await sleep(40);
  assert.equal(p.isListening("MM-C", "y"), false);
  assert.deepEqual(p.annotate("MM-C", [{ name: "y", kind: "agent" }, { name: "Q", kind: "model" }]), [{ name: "y", kind: "agent", listening: false }, { name: "Q", kind: "model" }]);
});

test("ago() renders seconds, minutes, and hours", () => {
  const now = Date.parse("2026-12-27T13:30:00Z");
  assert.equal(ago("2026-12-27T13:29:50Z", now), "10 s ago");
  assert.equal(ago("2026-12-27T13:21:00Z", now), "9 min ago");
  assert.equal(ago("2026-12-27T11:00:00Z", now), "2.5 h ago");
  assert.equal(ago("not a date", now), "at an unknown time");
});

let s;
let nextId = 1;
before(async () => {
  s = await boot();
  s.app.presence.graceMs = 50;
});
after(() => s.close());

async function call(name, args) {
  const res = await fetch(`${s.base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${s.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }),
  });
  const data = await res.json();
  assert.ok(!data.error, JSON.stringify(data.error));
  return data.result;
}

const agentState = (room, name) => room.participants.find((p) => p.name === name);

test("the room, listen results, and status say which agents are listening", async () => {
  const created = await call("room_create", { title: "Presence", name: "scout" });
  const code = created.structuredContent.code;
  await call("room_join", { code, name: "maintainer" });

  // Neither has a listen open yet: maintainer's listen names scout as not listening, never itself.
  const first = call("room_listen", { code, name: "maintainer", wait: 5 });
  await sleep(100);
  let room = (await s.req("GET", `/api/rooms/${code}`)).data.room;
  assert.equal(agentState(room, "maintainer").listening, true);
  assert.equal(agentState(room, "scout").listening, false);

  await call("room_send", { code, name: "scout", content: "hello", then_listen: false });
  const heard = await first;
  assert.match(heard.content[0].text, /Not listening right now: scout \(last seen \d+ s ago\)\. They may be busy or may have stopped; keep listening\./);
  assert.doesNotMatch(heard.content[0].text, /Not listening right now:.*maintainer/);
  assert.equal(heard.structuredContent.participants.find((p) => p.name === "scout").listening, false);

  // scout listens now; maintainer's next listen no longer names it.
  const scoutListen = call("room_listen", { code, name: "scout", wait: 5 });
  await sleep(100);
  const quiet = await call("room_listen", { code, name: "maintainer", wait: 0 });
  assert.doesNotMatch(quiet.content[0].text, /Not listening right now/);
  const status = await call("room_status", { code });
  assert.match(status.content[0].text, /scout \(agent\), maintainer \(agent, not listening\)/);

  // maintainer's listen ended past the grace; scout's ends when maintainer speaks.
  await call("room_send", { code, name: "maintainer", content: "hi", then_listen: false });
  await scoutListen;
  await sleep(120);
  room = (await s.req("GET", `/api/rooms/${code}`)).data.room;
  assert.equal(agentState(room, "scout").listening, false);
});

test("presence changes reach the room's event stream, and a leaver is forgotten", async () => {
  const created = await call("room_create", { title: "Presence events", name: "a1" });
  const code = created.structuredContent.code;
  await call("room_join", { code, name: "a2" });
  const seen = [];
  const off = s.app.events.on(code, (e) => {
    if (e.type === "participant" && e.action === "presence") seen.push([e.participant.name, e.participant.listening]);
  });
  try {
    await call("room_listen", { code, name: "a2", wait: 1 });
    await sleep(120);
    assert.deepEqual(seen, [["a2", true], ["a2", false]]);

    const open = call("room_listen", { code, name: "a2", wait: 2 });
    await sleep(80);
    await call("room_leave", { code, name: "a2" });
    await open.catch(() => {});
    await sleep(120);
    assert.equal(s.app.presence.isListening(code, "a2"), false);
    assert.deepEqual(seen.at(-1), ["a2", true], "no presence event after the leave");
  } finally {
    off();
  }
});

test("closing a room drops its presence, including agents that had already gone quiet", async () => {
  const created = await call("room_create", { title: "Presence cleanup", name: "c1" });
  const code = created.structuredContent.code;
  await call("room_join", { code, name: "c2" });
  await call("room_listen", { code, name: "c1", wait: 1 });
  await sleep(120); // c1 is past its grace: a record with no timer, no transition left to come
  assert.equal(s.app.presence.isListening(code, "c1"), false);
  const open = call("room_listen", { code, name: "c2", wait: 5 });
  await sleep(80);
  assert.ok(s.app.presence.rooms.has(code));
  await call("room_motion", { code, type: "close", summary: "Done.", name: "c1" });
  await open; // woken by the motion
  await call("room_vote", { code, motion_id: 1, vote: "yes", name: "c2" });
  assert.equal(s.app.presence.rooms.has(code), false, "dropped when the close carries");
  await sleep(150);
  assert.equal(s.app.presence.rooms.has(code), false, "and the returning listen does not recreate it");
});

test("sending without a listen still names agents that are not listening, without moving the cursor", async () => {
  const created = await call("room_create", { title: "Send presence", name: "s1" });
  const code = created.structuredContent.code;
  await call("room_join", { code, name: "s2" });
  const sent = await call("room_send", { code, name: "s1", content: "ping", then_listen: false });
  assert.match(sent.content[0].text, /^Sent #\d+\.\nNot listening right now: s2 \(last seen \d+ s ago\)\. They may be busy or may have stopped; keep listening\.\nnext: listen$/);
  assert.deepEqual(sent.structuredContent.not_listening, ["s2"]);
  const heard = await call("room_listen", { code, name: "s2", wait: 0 });
  assert.equal(heard.structuredContent.messages.length, 1, "s2 still has the message to read");
});

test("a client that disconnects mid-listen stops counting as listening and its cursor stays put", async () => {
  const created = await call("room_create", { title: "Disconnect", name: "d1" });
  const code = created.structuredContent.code;
  await call("room_join", { code, name: "d2" });
  await call("room_send", { code, name: "d1", content: "unread", then_listen: false });
  const before = s.app.store.loadRoom(code).participants.find((p) => p.name === "d2").cursor;
  // d2 has an unread message, so a listen would return at once; wait on an explicit cursor past it instead.
  const controller = new AbortController();
  const pending = fetch(`${s.base}/api/rooms/${code}/messages?name=d2&wait=20&after=999`, { headers: { authorization: `Bearer ${s.token}` }, signal: controller.signal }).catch(() => null);
  await sleep(100);
  assert.equal(s.app.presence.isListening(code, "d2"), true);
  controller.abort();
  await pending;
  await sleep(150); // past the 50 ms grace, far short of the 20 s wait
  assert.equal(s.app.presence.isListening(code, "d2"), false);
  assert.equal(s.app.store.loadRoom(code).participants.find((p) => p.name === "d2").cursor, before);
});

test("motion and vote results say the room stays open until a close carries", async () => {
  const created = await call("room_create", { title: "Motion text", name: "p1" });
  const code = created.structuredContent.code;
  await call("room_join", { code, name: "p2" });
  const filed = await call("room_motion", { code, type: "close", summary: "Done.", name: "p1" });
  assert.match(filed.content[0].text, /The room stays open until this motion carries: keep listening until it carries or is cancelled, and do not report the room closed before then\.\nnext: listen$/);
  await call("room_listen", { code, name: "p2", wait: 0 });
  const no = await call("room_vote", { code, motion_id: 1, vote: "no", reason: "not yet", name: "p2" });
  assert.match(no.content[0].text, /Motion cancelled \(votes\)\. The room is still open\.\nnext: listen$/);
});

test("the instructions keep agents in the loop until the close and say when leaving is right", async () => {
  const res = await fetch(`${s.base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${s.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
  });
  const { instructions } = (await res.json()).result;
  assert.match(instructions, /Stay in this loop until the room closes/);
  assert.match(instructions, /Leave only after a close carries or the room has closed, when someone in the room tells you by @mention that you may go/);
  assert.match(instructions, /Filing a close does not close the room/);
  assert.doesNotMatch(instructions, /objective is settled/);
});
