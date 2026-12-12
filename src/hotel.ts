// Runs the hotel by itself for one day.
//
// Start a day on the interview page, then:  npm start
//
// Every second we read new events and the room list, then:
//   - answer guest messages (and send the repair person when something is broken)
//   - give arriving guests a free, clean, suitable room
//   - follow the mid-day notice
//   - send cleaners to dirty rooms
//
// Everything we decide is rebuilt from the event list, so the program can be
// stopped, changed and restarted mid-day. state.json remembers what we already
// did (replies sent, Gemini answers, repair queue) so nothing is done twice.
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { ApiError, HotelApi, sleep } from "./api";
import * as brain from "./brain";
import type { MessageAnswer, NoticePlan, Prefs } from "./brain";
import { log, warn } from "./log";

const STATE_FILE = "state.json";
const SIZES: Record<string, number> = { single: 1, double: 2, family: 3 };
const CLEANERS = 2;
const REPAIR_MINUTES = 45;
const GIVE_UP_AFTER = 35; // guests leave after 30 minutes without a room
const RELAX_AFTER = 20; // after this long, ignore floor/room wishes so the guest at least gets a room

type Room = { room: number | string; floor?: number; type?: string; occupied_by?: string | null; clean?: boolean; cleaner_inside?: boolean };
type Booking = { booking_id: string; guest?: string; room_type?: string; children?: number; step_free?: boolean; status?: string; comment?: string | null; [key: string]: unknown };
type Message = { id: unknown; bookingId: string; text: string; at: number };
type RepairJob = { room: number; urgent: boolean; why: string; tries?: number };
type Rules = { closed: Set<number>; evacuate: Set<number>; noClean: Set<number>; cleanFirst: Set<number>; cleaners: number; overrides: Record<string, Partial<Booking>> };

type State = {
  day: string | null;
  replied: string[];
  handled: string[]; // one-off actions already done, e.g. "acted:M12", "notice:40"
  comments: Record<string, Prefs>;
  messages: Record<string, MessageAnswer>;
  notices: Record<string, NoticePlan>;
  repairs: RepairJob[];
  repairing: { room: number; until: number } | null;
};

const freshState = (day: string | null = null): State => ({
  day, replied: [], handled: [], comments: {}, messages: {}, notices: {}, repairs: [], repairing: null,
});

/** "2026-01-01T09:30:00" or "09:30" -> minutes since midnight */
function minutes(time: unknown): number | null {
  const m = String(time ?? "").toLowerCase().match(/(\d{1,2}):(\d{2})\s*(am|pm)?/);
  if (!m) return null;
  const hour = (Number(m[1]) % 12) + (m[3] === "pm" ? 12 : m[3] === "am" ? 0 : Number(m[1]) >= 12 ? 12 : 0);
  return hour * 60 + Number(m[2]);
}

const isOver = (s: any) =>
  !!(s.finished || s.day_finished || s.done || ["finished", "over", "ended", "done", "complete", "completed"].includes(String(s.status).toLowerCase()));
const roomSize = (r: Room) => SIZES[String(r.type).toLowerCase()] ?? ({ 1: 1, 2: 1, 3: 2, 4: 2, 5: 3 } as Record<number, number>)[Number(r.room) % 10] ?? 1;
const roomFloor = (r: Room) => Number(r.floor) || Math.floor(Number(r.room) / 100);
const fingerprint = (event: unknown) => createHash("md5").update(JSON.stringify(event)).digest("hex");

const NO_PREFS: Prefs = {
  comment: "", step_free: false, min_room_type: null, allowed_floors: [], avoid_floors: [],
  avoid_rooms: [], prefer_floors: [], prefer_rooms: [], reason: "",
};

class Hotel {
  private bookings: Record<string, Booking> = {};
  private rooms = new Map<number, Room>();
  private arrived = new Map<string, number>(); // booking -> minute they arrived, until they check out
  private dirtySince = new Map<number, number>();
  private messages = new Map<string, Message>();
  private rules: Rules = { closed: new Set(), evacuate: new Set(), noClean: new Set(), cleanFirst: new Set(), cleaners: CLEANERS, overrides: {} };

  private state: State;
  private replied: Set<string>;
  private handled: Set<string>;
  private pending = new Set<string>(); // Gemini calls in flight
  private cursor = 0;
  private seen = new Set<unknown>();
  private said = new Set<string>();
  private replyFailures = new Map<string, number>();
  private eventLog = createWriteStream("events.jsonl");

  constructor(private api: HotelApi) {
    this.state = existsSync(STATE_FILE) ? { ...freshState(), ...JSON.parse(readFileSync(STATE_FILE, "utf8")) } : freshState();
    this.replied = new Set(this.state.replied);
    this.handled = new Set(this.state.handled);
  }

  async run() {
    await this.waitForDay();
    await this.startDay();
    let lastBookings = Date.now();
    let lastStatus = Date.now();

    while (true) {
      try {
        await this.pollEvents();
        await this.refreshRooms();
        await this.applyNotices();
        await this.answerMessages();
        await this.seatArrivals();
        await this.moveOutGuests();
        await this.sendCleaners();
        await this.sendRepair();
        if (Date.now() - lastBookings > 60_000) {
          await this.refreshBookings();
          lastBookings = Date.now();
        }
        if (Date.now() - lastStatus > 20_000) {
          lastStatus = Date.now();
          if (await this.dayOver()) break;
        }
      } catch (e) {
        if (e instanceof ApiError && e.status === 410) break; // "The hotel day is over."
        warn("tick failed:", (e as Error).stack ?? String(e));
      }
      this.saveState();
      await sleep(300); // the API throttle sets the real pace
    }
    this.saveState();
    log("The day is over. Check the score on the interview page.");
  }

  // ---------- setup ----------

  private async waitForDay() {
    while (true) {
      try {
        const status = await this.api.get("/status");
        if (!isOver(status)) {
          log("Hotel day is running:", status);
          return;
        }
        log("Last day is finished, waiting for a new one...");
        await sleep(5000);
      } catch (e) {
        log("Waiting for a day to start...", e instanceof ApiError ? e.body : String(e));
        await sleep(5000);
      }
    }
  }

  private async startDay() {
    // state.json belongs to one day only; if the first event differs, it's a new day
    const first = (await this.api.get("/events?after=0")).events ?? [];
    const day = first.length ? fingerprint(first[0]) : null;
    if (day !== this.state.day) {
      if (this.state.day) log("New hotel day, starting with a clean state.json");
      this.state = freshState(day);
      this.replied = new Set();
      this.handled = new Set();
    }
    await this.refreshRooms();
    await this.refreshBookings();
    await this.pollEvents(); // replays the whole day so far
    log(`Ready: ${this.rooms.size} rooms, ${Object.keys(this.bookings).length} bookings, ${this.seen.size} events so far`);
  }

  // ---------- reading the hotel ----------

  private async pollEvents() {
    while (true) {
      const data = await this.api.get(`/events?after=${this.cursor}`);
      const events: any[] = data.events ?? [];
      if (this.cursor === 0 && events.length && !this.state.day) this.state.day = fingerprint(events[0]);

      for (const ev of events) {
        if (this.seen.has(ev.event_id)) continue;
        this.seen.add(ev.event_id);
        this.eventLog.write(JSON.stringify(ev) + "\n");
        try {
          this.onEvent(ev);
        } catch (e) {
          warn("could not handle event", ev, (e as Error).message);
        }
      }

      const next = data.next ?? Math.max(this.cursor, ...events.map((e) => Number(e.event_id) || 0));
      if (!events.length || next === this.cursor) return;
      this.cursor = next;
      if (events.length < 50) return;
    }
  }

  private onEvent(ev: any) {
    const data = ev.data ?? {};
    const at = minutes(ev.occurred_at) ?? this.now();
    const bid = data.booking_id != null ? String(data.booking_id) : "";
    const room = Number(data.room);

    switch (ev.type) {
      case "booking.created": {
        const b = data.booking ?? data;
        const id = String(b.booking_id);
        this.bookings[id] = { ...this.bookings[id], ...b, booking_id: b.booking_id };
        this.readComment(id);
        break;
      }
      case "booking.changed": {
        const b = (this.bookings[bid] ??= { booking_id: data.booking_id });
        const changes = data.changes ?? data.changed ?? data;
        for (const [key, value] of Object.entries<any>(changes)) {
          if (key === "booking_id") continue;
          // accept both {"room_type": "double"} and {"room_type": {"from": .., "to": ..}}
          b[key] = value && typeof value === "object" && ("to" in value || "new" in value) ? (value.to ?? value.new) : value;
        }
        log(`Booking ${bid} changed:`, changes);
        this.readComment(bid);
        break;
      }
      case "booking.cancelled":
        (this.bookings[bid] ??= { booking_id: data.booking_id }).status = "cancelled";
        this.arrived.delete(bid);
        break;
      case "guest.arrived":
        this.arrived.set(bid, at);
        break;
      case "guest.checked_out":
        this.arrived.delete(bid);
        if (this.bookings[bid]) this.bookings[bid].status = "checked_out";
        if (room) this.dirtySince.set(room, at);
        break;
      case "message.received": {
        const key = String(data.message_id);
        this.messages.set(key, { id: data.message_id, bookingId: bid, text: String(data.text ?? ""), at });
        this.readMessage(key);
        break;
      }
      case "cleaning.finished":
        this.dirtySince.delete(room);
        break;
      case "repair.finished":
        // there is one repair person, so any finished job means they're free again.
        // Also drop queued jobs for this room: a POST that "failed" with a 503 may have gone through.
        this.state.repairing = null;
        this.state.repairs = this.state.repairs.filter((j) => j.room !== room);
        log(`Repair finished in ${room}`);
        break;
      case "notice":
        this.onNotice(String(ev.event_id), String(data.text ?? JSON.stringify(data)));
        break;
    }
  }

  private async refreshRooms() {
    const list: Room[] = (await this.api.get("/rooms")).rooms ?? [];
    // an old system can send a half-empty list; don't trust it over what we had
    if (!list.length || list.length < this.rooms.size) {
      warn(`/rooms returned ${list.length} rooms, keeping the previous list`);
      return;
    }
    this.rooms = new Map(list.map((r) => [Number(r.room), r]));
  }

  private async refreshBookings() {
    // The report can be an hour old, so it only fills gaps: events are fresher.
    const list: Booking[] = [];
    for (let page = 1, pages = 1; page <= pages && page <= 20; page++) {
      const data = await this.api.get(`/bookings?page=${page}`);
      list.push(...(data.bookings ?? []));
      pages = Number(data.pages) || 1;
    }
    for (const b of list) {
      const id = String(b.booking_id);
      this.bookings[id] = { ...b, ...this.bookings[id] };
      this.readComment(id);
    }
  }

  private async dayOver() {
    try {
      return isOver(await this.api.get("/status"));
    } catch (e) {
      return e instanceof ApiError && e.status === 410;
    }
  }

  // ---------- helpers ----------

  private now() {
    return minutes(this.api.hotelTime) ?? 6 * 60;
  }

  private once(key: string, ...parts: unknown[]) {
    if (this.said.has(key)) return;
    this.said.add(key);
    log(...parts);
  }

  /** Run a Gemini call in the background so the main loop never waits on it. */
  private background(key: string, work: () => Promise<void>) {
    if (this.pending.has(key)) return;
    this.pending.add(key);
    work()
      .catch((e) => warn(`${key} failed:`, (e as Error).message))
      .finally(() => this.pending.delete(key));
  }

  private booking(bid: string): Booking {
    return { ...this.bookings[bid], ...this.rules.overrides[bid], booking_id: this.bookings[bid]?.booking_id ?? bid };
  }

  private roomOf(bid: string): number | null {
    const guest = this.bookings[bid]?.guest;
    for (const [num, r] of this.rooms) {
      if (r.occupied_by != null && (String(r.occupied_by) === bid || (guest && r.occupied_by === guest))) return num;
    }
    return null;
  }

  private guestIn(num: number): string | null {
    const occ = this.rooms.get(num)?.occupied_by;
    if (occ == null || occ === "") return null;
    if (this.bookings[String(occ)]) return String(occ);
    return Object.keys(this.bookings).find((bid) => this.bookings[bid].guest === occ) ?? String(occ);
  }

  private broken(): Set<number> {
    const rooms = new Set(this.state.repairs.map((j) => j.room));
    if (this.state.repairing) rooms.add(this.state.repairing.room);
    return rooms;
  }

  /** Free, clean, nobody cleaning it, not closed by the notice, nothing waiting for repair. */
  private ready(num: number, broken: Set<number>) {
    const r = this.rooms.get(num)!;
    return !!r.clean && !r.occupied_by && !r.cleaner_inside && !this.rules.closed.has(num) && !this.rules.evacuate.has(num) && !broken.has(num);
  }

  // ---------- booking comments ----------

  private readComment(bid: string) {
    const b = this.bookings[bid];
    const comment = String(b?.comment ?? "").trim();
    const cached = this.state.comments[bid];
    // a keyword-rules answer is a stopgap: ask Gemini again on the next booking refresh
    if (!comment || (cached?.comment === comment && (cached.reason !== "keyword rules" || !process.env.GEMINI_API_KEY))) return;
    this.background(`comment:${bid}`, async () => {
      const prefs = await brain.readComment({ ...b });
      this.state.comments[bid] = prefs;
      log(`Comment for ${bid}: "${comment}" ->`, prefs.reason || prefs);
    });
  }

  /** What the comment means for the room. null while Gemini is still reading it. */
  private prefs(bid: string): Prefs | null {
    const comment = String(this.bookings[bid]?.comment ?? "").trim();
    if (!comment) return NO_PREFS;
    const cached = this.state.comments[bid];
    if (cached?.comment === comment) return cached;
    this.readComment(bid);
    return null;
  }

  // ---------- rooms for guests ----------

  private pickRoom(b: Booking, prefs: Prefs, taken: Set<number> = new Set(), relaxed = false): number | null {
    const need = Math.max(SIZES[String(b.room_type).toLowerCase()] ?? 1, SIZES[prefs.min_room_type ?? ""] ?? 0);
    const stepFree = !!(b.step_free || prefs.step_free);
    const broken = this.broken();
    let best: { score: number; num: number } | null = null;

    for (const [num, r] of this.rooms) {
      if (taken.has(num) || !this.ready(num, broken)) continue;
      const size = roomSize(r);
      const floor = roomFloor(r);
      if (size < need || (stepFree && floor !== 1)) continue;
      if (!relaxed) {
        if (prefs.allowed_floors.length && !prefs.allowed_floors.includes(floor)) continue;
        if (prefs.avoid_floors.includes(floor) || prefs.avoid_rooms.includes(num)) continue;
      }
      let score = (size - need) * 10; // don't hand out bigger rooms than needed
      if (floor === 1 && !stepFree) score += 4; // keep floor 1 for guests who need it
      if (prefs.prefer_floors.length && !prefs.prefer_floors.includes(floor)) score += 3;
      if (prefs.prefer_rooms.length && !prefs.prefer_rooms.includes(num)) score += 2;
      if (!best || score < best.score) best = { score, num };
    }
    return best?.num ?? null;
  }

  private async assign(bid: string, room: number, why: string) {
    try {
      await this.api.post("/assign", { booking_id: this.bookings[bid]?.booking_id ?? bid, room: this.rooms.get(room)?.room ?? room });
    } catch (e) {
      warn(`assign ${bid} -> ${room} failed:`, (e as Error).message);
      return false;
    }
    const r = this.rooms.get(room);
    if (r) r.occupied_by = bid;
    log(`${bid} -> room ${room} (${why})`);
    return true;
  }

  private async seatArrivals() {
    const now = this.now();
    const waiting = [...this.arrived.keys()].filter((bid) => this.roomOf(bid) == null && this.bookings[bid]?.status !== "cancelled");

    // hardest guests first: step-free, then bigger rooms, then who came first
    const sortKey = (bid: string) => {
      const b = this.booking(bid);
      return [b.step_free || this.prefs(bid)?.step_free ? 0 : 1, -(SIZES[String(b.room_type).toLowerCase()] ?? 1), this.arrived.get(bid)!];
    };
    waiting.sort((a, b) => {
      const [x, y] = [sortKey(a), sortKey(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    });

    const taken = new Set<number>();
    for (const bid of waiting) {
      const waited = now - this.arrived.get(bid)!;
      if (waited > GIVE_UP_AFTER) {
        this.once(`gone:${bid}`, `${bid} waited ${waited} min without a room, they have probably left`);
        continue;
      }
      const b = this.booking(bid);
      let prefs = this.prefs(bid);
      if (!prefs) {
        if (waited < 5) continue; // Gemini is still reading their comment
        prefs = { ...NO_PREFS, ...brain.commentRules(String(b.comment)) } as Prefs;
      }
      const room = this.pickRoom(b, prefs, taken) ?? (waited >= RELAX_AFTER ? this.pickRoom(b, prefs, taken, true) : null);
      if (room == null) {
        this.once(`noroom:${bid}:${Math.floor(waited / 10)}`, `No suitable room ready for ${bid} (${b.room_type}${b.step_free ? ", step-free" : ""}), waited ${waited} min`);
        continue;
      }
      if (await this.assign(bid, room, `arrived, waited ${waited} min`)) taken.add(room);
    }
  }

  /** Move a staying guest. Only for good reasons: they asked, or the notice says the room must be emptied. */
  private async move(bid: string, why: string) {
    const from = this.roomOf(bid);
    if (from == null) return false;
    const b = this.booking(bid);
    const prefs = this.prefs(bid) ?? NO_PREFS;
    const room = this.pickRoom(b, prefs) ?? this.pickRoom(b, prefs, new Set(), true);
    if (room == null) {
      this.once(`nomove:${bid}:${from}`, `Want to move ${bid} out of ${from} (${why}) but no suitable room is ready`);
      return false;
    }
    if (!(await this.assign(bid, room, `moved from ${from}: ${why}`))) return false;
    const old = this.rooms.get(from);
    if (old) old.occupied_by = null;
    return true;
  }

  private async moveOutGuests() {
    for (const num of this.rules.evacuate) {
      const bid = this.guestIn(num);
      if (bid) await this.move(bid, "notice says this room must be emptied");
    }
  }

  // ---------- cleaning ----------

  private async sendCleaners() {
    const busy = [...this.rooms.values()].filter((r) => r.cleaner_inside).length;
    let free = this.rules.cleaners - busy;
    if (free <= 0) return;

    // rooms a waiting guest could use go first, then whatever has been dirty longest
    const waiting = [...this.arrived.keys()].filter((bid) => this.roomOf(bid) == null).map((bid) => this.booking(bid));
    const helpsSomeone = (r: Room) =>
      waiting.some((b) => roomSize(r) >= (SIZES[String(b.room_type).toLowerCase()] ?? 1) && (!b.step_free || roomFloor(r) === 1));

    const dirty = [...this.rooms.entries()]
      .filter(([num, r]) => !r.clean && !r.occupied_by && !r.cleaner_inside && !this.rules.noClean.has(num))
      .map(([num, r]) => ({ num, r, rank: [this.rules.cleanFirst.has(num) ? 0 : 1, helpsSomeone(r) ? 0 : 1, this.dirtySince.get(num) ?? 0] }))
      .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2]);

    for (const { num, r } of dirty) {
      if (free <= 0) break;
      try {
        await this.api.post("/clean", { room: r.room });
        r.cleaner_inside = true;
        free--;
        log(`Cleaner sent to ${num}` + (this.dirtySince.has(num) ? ` (dirty for ${this.now() - this.dirtySince.get(num)!} min)` : ""));
      } catch (e) {
        warn(`clean ${num} failed:`, (e as Error).message);
      }
    }
  }

  // ---------- repairs ----------

  private queueRepair(room: number, urgent: boolean, why: string) {
    const q = this.state.repairs;
    if (q.some((j) => j.room === room) || this.state.repairing?.room === room) return;
    const job = { room, urgent, why };
    if (urgent) q.splice(q.filter((j) => j.urgent).length, 0, job); // after other urgent jobs, before normal ones
    else q.push(job);
    log(`Repair queued for ${room}${urgent ? " (URGENT)" : ""}: ${why}`);
  }

  private async sendRepair() {
    const st = this.state;
    if (st.repairing) {
      if (this.now() < st.repairing.until + 15) return;
      warn(`No repair.finished for ${st.repairing.room}, assuming the repair person is free again`);
      st.repairing = null;
    }
    const job = st.repairs[0];
    if (!job) return;
    try {
      await this.api.post("/repair", { room: this.rooms.get(job.room)?.room ?? job.room });
    } catch (e) {
      warn(`repair ${job.room} failed:`, (e as Error).message);
      const busyUntil = e instanceof ApiError ? minutes((e.body as any)?.error?.match(/busy until (\d{1,2}:\d{2})/i)?.[1]) : null;
      if (busyUntil != null) st.repairing = { room: job.room, until: busyUntil }; // wait instead of asking every second
      else if ((job.tries = (job.tries ?? 0) + 1) >= 3) st.repairs.shift();
      return;
    }
    st.repairs.shift();
    st.repairing = { room: job.room, until: this.now() + REPAIR_MINUTES };
    log(`Repair person sent to ${job.room} (${job.why})`);
  }

  // ---------- guest messages ----------

  private readMessage(key: string) {
    if (this.state.messages[key]) return;
    const msg = this.messages.get(key)!;
    this.background(`message:${key}`, async () => {
      this.state.messages[key] = await brain.readMessage(msg.text, this.booking(msg.bookingId), this.roomOf(msg.bookingId));
    });
  }

  private async answerMessages() {
    for (const [key, msg] of this.messages) {
      if (this.replied.has(key) && this.handled.has(`acted:${key}`)) continue;
      const answer = this.state.messages[key];
      if (!answer) {
        this.readMessage(key);
        continue;
      }
      if (!this.replied.has(key)) await this.reply(key, msg, answer);
      if (!this.handled.has(`acted:${key}`) && (await this.actOnMessage(msg, answer))) this.handled.add(`acted:${key}`);
    }
  }

  private async reply(key: string, msg: Message, a: MessageAnswer) {
    // escalate exactly when money back is wanted or someone could get hurt
    const escalate = a.topics.includes("refund") || a.topics.includes("safety");
    try {
      const res = await this.api.post("/reply", { message_id: msg.id, text: a.reply, topics: a.topics, escalate });
      const { hotel_time, ...rest } = res ?? {};
      if (Object.keys(rest).length) log(`   /reply said:`, rest);
    } catch (e) {
      const already = e instanceof ApiError && /already/i.test(JSON.stringify(e.body));
      const tries = (this.replyFailures.get(key) ?? 0) + 1;
      this.replyFailures.set(key, tries);
      warn(`reply to ${key} failed:`, (e as Error).message);
      if (already || tries >= 3) this.replied.add(key);
      return;
    }
    this.replied.add(key);
    log(`Replied to ${key} from ${msg.bookingId} [${a.topics.join(", ")}]${escalate ? " ESCALATED" : ""} (${a.source})`);
    log(`   guest: ${msg.text}`);
    log(`   us:    ${a.reply}`);
  }

  /** Returns false if we should try again later (we don't know their room yet). */
  private async actOnMessage(msg: Message, a: MessageAnswer) {
    if (a.needs_repair) {
      const room = a.repair_room ?? this.roomOf(msg.bookingId);
      if (!room) {
        if (this.now() - msg.at < 60) return false;
        warn(`Message from ${msg.bookingId} needs a repair but I can't tell which room - check by hand`);
      } else {
        this.queueRepair(room, a.topics.includes("safety"), `${msg.bookingId}: ${msg.text.slice(0, 80)}`);
      }
    }
    if (a.asks_to_move) await this.move(msg.bookingId, "guest asked to change room");
    return true;
  }

  // ---------- the notice ----------

  private onNotice(eventId: string, text: string) {
    const line = "=".repeat(70);
    warn(`\n${line}\nNOTICE: ${text}\n${line}\x07`);
    if (this.state.notices[eventId]) return;
    this.background(`notice:${eventId}`, async () => {
      const plan = await brain.readNotice(text, this.snapshot());
      this.state.notices[eventId] = plan;
      warn(`\n${line}\nNOTICE PLAN (deadline ${plan.deadline ?? "?"}): ${plan.summary}\n${JSON.stringify(plan, null, 2)}\n${line}`);
      if (plan.for_the_human) warn(`>>> YOU MAY NEED TO DO THIS BY HAND: ${plan.for_the_human}`);
    });
  }

  /** Rebuild the notice rules from every plan so far, and do one-off actions once. */
  private async applyNotices() {
    const rules: Rules = { closed: new Set(), evacuate: new Set(), noClean: new Set(), cleanFirst: new Set(), cleaners: CLEANERS, overrides: {} };
    const ids = Object.keys(this.state.notices).sort((a, b) => Number(a) - Number(b));

    for (const id of ids) {
      const plan = this.state.notices[id];
      const until = minutes(plan.until);
      if (until != null && this.now() >= until) continue; // e.g. "closed for one hour" is over
      plan.close_rooms.forEach((r) => rules.closed.add(r));
      plan.move_guests_from.forEach((r) => rules.evacuate.add(r));
      plan.no_cleaning.forEach((r) => rules.noClean.add(r));
      plan.clean_now.forEach((r) => rules.cleanFirst.add(r));
      for (const r of plan.reopen_rooms) {
        rules.closed.delete(r);
        rules.evacuate.delete(r);
        rules.noClean.delete(r);
      }
      if (plan.cleaners_available != null) rules.cleaners = plan.cleaners_available;
      for (const { booking_id, ...fields } of plan.booking_updates) {
        Object.assign((rules.overrides[String(booking_id)] ??= {}), fields);
      }
    }
    this.rules = rules;

    for (const id of ids) {
      if (this.handled.has(`notice:${id}`)) continue;
      this.handled.add(`notice:${id}`);
      const plan = this.state.notices[id];
      plan.repair_now.forEach((r) => this.queueRepair(r, true, `notice ${id}`));
      for (const a of plan.assign) await this.assign(String(a.booking_id), Number(a.room), "the notice asked for it");
    }
  }

  private snapshot() {
    const rooms = [...this.rooms.entries()]
      .sort(([a], [b]) => a - b)
      .map(([num, r]) => `${num}: floor ${roomFloor(r)}, ${r.type}, guest=${r.occupied_by ?? "-"}, ${r.clean ? "clean" : "dirty"}${r.cleaner_inside ? ", cleaner inside" : ""}`);
    const bookings = Object.values(this.bookings)
      .filter((b) => !["cancelled", "checked_out"].includes(String(b.status)))
      .map((b) => `${b.booking_id}: ${b.guest}, ${b.room_type}, status=${b.status}, step_free=${b.step_free}${b.comment ? `, comment="${b.comment}"` : ""}`);
    return `Hotel time: ${this.api.hotelTime}\nRooms:\n${rooms.join("\n")}\nBookings:\n${bookings.join("\n")}`;
  }

  // ---------- state.json ----------

  private saveState() {
    const data = { ...this.state, replied: [...this.replied], handled: [...this.handled] };
    writeFileSync(STATE_FILE + ".tmp", JSON.stringify(data, null, 1));
    renameSync(STATE_FILE + ".tmp", STATE_FILE);
  }
}

try {
  process.loadEnvFile(".env");
} catch {
  // no .env file, use the real environment
}
const key = process.env.HOTEL_API_KEY;
if (!key) {
  console.error("Put HOTEL_API_KEY=... in .env");
  process.exit(1);
}
if (!process.env.GEMINI_API_KEY) warn("No GEMINI_API_KEY: using keyword rules for comments, messages and the notice");

new Hotel(new HotelApi(key)).run();
