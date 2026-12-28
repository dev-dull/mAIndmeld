// Who is listening right now (#88). In memory: an open listen dies with the
// process, so after a restart nobody is listening until they listen again.
// A short grace after a listen returns hides the gap before the next one, so
// `onChange` fires only on real transitions, not on every listen loop.

export class Presence {
  constructor({ graceMs = 15_000, onChange = () => {} } = {}) {
    this.graceMs = graceMs;
    this.onChange = onChange;
    this.rooms = new Map(); // code -> Map(lowerName -> { name, active, listening, timer })
  }

  record(code, name) {
    let room = this.rooms.get(code);
    if (!room) this.rooms.set(code, (room = new Map()));
    const key = name.toLowerCase();
    let rec = room.get(key);
    if (!rec) room.set(key, (rec = { name, active: 0, listening: false, timer: null }));
    return rec;
  }

  /** A listen opened. Returns the function that closes it; call it exactly once. */
  start(code, name) {
    const rec = this.record(code, name);
    rec.active += 1;
    clearTimeout(rec.timer);
    rec.timer = null;
    if (!rec.listening) {
      rec.listening = true;
      this.onChange(code, rec.name, true);
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      rec.active -= 1;
      if (rec.active > 0 || this.rooms.get(code)?.get(name.toLowerCase()) !== rec) return;
      rec.timer = setTimeout(() => {
        rec.timer = null;
        if (rec.active > 0 || !rec.listening) return;
        rec.listening = false;
        this.onChange(code, rec.name, false);
      }, this.graceMs);
      rec.timer.unref?.();
    };
  }

  isListening(code, name) {
    return Boolean(this.rooms.get(code)?.get(String(name).toLowerCase())?.listening);
  }

  /** Forget a participant who left; no event, the leave is its own event. */
  forget(code, name) {
    const room = this.rooms.get(code);
    const rec = room?.get(String(name).toLowerCase());
    if (!rec) return;
    clearTimeout(rec.timer);
    room.delete(String(name).toLowerCase());
    if (!room.size) this.rooms.delete(code);
  }

  /** Forget a whole room, as when it closes. */
  drop(code) {
    for (const rec of this.rooms.get(code)?.values() || []) clearTimeout(rec.timer);
    this.rooms.delete(code);
  }

  /** Agents in `room` annotated with listening; others unchanged. */
  annotate(code, participants) {
    return participants.map((p) => (p.kind === "agent" ? { ...p, listening: this.isListening(code, p.name) } : p));
  }

  clear() {
    for (const code of [...this.rooms.keys()]) this.drop(code);
  }
}
