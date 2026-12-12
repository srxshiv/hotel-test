// Reading what people write: booking comments, guest messages and the notice.
// Uses Gemini when GEMINI_API_KEY is set. If Gemini is missing, slow or broken we
// fall back to keyword rules so the hotel keeps running either way.
import { httpJson, sleep } from "./api";
import { warn } from "./log";

export const TOPICS = ["room_problem", "noise", "late_arrival", "early_checkin", "refund", "lost_property", "safety", "question"];

export type Prefs = {
  comment: string;
  step_free: boolean;
  min_room_type: "single" | "double" | "family" | null;
  allowed_floors: number[];
  avoid_floors: number[];
  avoid_rooms: number[];
  prefer_floors: number[];
  prefer_rooms: number[];
  reason: string;
};

export type MessageAnswer = {
  topics: string[];
  reply: string;
  needs_repair: boolean;
  repair_room: number | null;
  asks_to_move: boolean;
  source: "gemini" | "rules";
};

export type NoticePlan = {
  summary: string;
  deadline: string | null;
  until: string | null;
  close_rooms: number[];
  reopen_rooms: number[];
  move_guests_from: number[];
  no_cleaning: number[];
  clean_now: number[];
  repair_now: number[];
  cleaners_available: number | null;
  booking_updates: { booking_id: string; room_type?: string; step_free?: boolean }[];
  assign: { booking_id: string; room: number }[];
  for_the_human: string;
};

const HOTEL_FACTS = `The hotel has 20 rooms on 4 floors: 101-105, 201-205, 301-305, 401-405 (room 304 is on floor 3).
Rooms ending in 1 or 2 are single, 3 or 4 are double, 5 is family.
Only floor 1 is step-free. A guest may get a bigger room than booked, never a smaller one.`;

async function askGemini(prompt: string): Promise<any | null> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return null;
  const model = process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.2, responseMimeType: "application/json" } };
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { status, data } = await httpJson("POST", url, body, { "x-goog-api-key": key }, 15_000);
      if (status !== 200) throw new Error(`${status} ${JSON.stringify(data).slice(0, 200)}`);
      const answer = JSON.parse(data.candidates[0].content.parts[0].text);
      return Array.isArray(answer) ? answer[0] : answer;
    } catch (e) {
      warn(`Gemini failed (${(e as Error).message})${attempt < 3 ? ", trying again" : ", using keyword rules"}`);
      if (attempt < 3) await sleep(1500 * attempt);
    }
  }
  return null;
}

function ints(values: unknown, lo: number, hi: number): number[] {
  if (!Array.isArray(values)) values = values == null ? [] : [values];
  return (values as unknown[]).map((v) => parseInt(String(v), 10)).filter((v) => v >= lo && v <= hi);
}

// ---------- booking comments ----------

export async function readComment(booking: any): Promise<Prefs> {
  const comment = String(booking.comment ?? "").trim();
  const prompt = `${HOTEL_FACTS}

A guest booked a ${booking.room_type} room (children: ${booking.children}, step_free: ${booking.step_free}).
Their booking comment:
"""${comment}"""

Work out only what the COMMENT ITSELF adds about WHICH ROOM suits them. The booking details above are already handled, don't repeat them.
Ignore things that don't change the room (arrival time, transport, food, celebrations, parking...). If the comment adds nothing, return false/null/[] everywhere.
Answer with JSON:
{"step_free": true if they can't manage stairs (wheelchair, crutches, injury...),
 "min_room_type": "single" | "double" | "family" | null  (only if they clearly need a bigger room than booked),
 "allowed_floors": [floors they must be on] or [],
 "avoid_floors": [floors they must not be on] or [],
 "avoid_rooms": [room numbers they must not get] or [],
 "prefer_floors": [floors they would like] or [],
 "prefer_rooms": [room numbers they would like] or [],
 "reason": "one short sentence"}`;
  const p = (await askGemini(prompt)) ?? commentRules(comment);
  const type = String(p.min_room_type ?? "").toLowerCase();
  return {
    comment,
    step_free: !!p.step_free,
    min_room_type: ["single", "double", "family"].includes(type) ? (type as Prefs["min_room_type"]) : null,
    allowed_floors: ints(p.allowed_floors, 1, 4),
    avoid_floors: ints(p.avoid_floors, 1, 4),
    avoid_rooms: ints(p.avoid_rooms, 101, 405),
    prefer_floors: ints(p.prefer_floors, 1, 4),
    prefer_rooms: ints(p.prefer_rooms, 101, 405),
    reason: String(p.reason ?? ""),
  };
}

export function commentRules(comment: string): any {
  const c = (comment ?? "").toLowerCase();
  const p: any = { reason: "keyword rules" };
  if (/wheelchair|step.?free|no stairs|can'?t (do|use|climb|manage) (the )?stairs|crutch|walker|mobility|ground floor/.test(c)) p.step_free = true;
  if (/high floor|top floor|upper floor|high up/.test(c)) p.prefer_floors = [4, 3];
  if (/family room|extra bed|three beds|3 beds/.test(c)) p.min_room_type = "family";
  const nth: Record<string, number> = { first: 1, ground: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3 };
  const below = c.match(/(?:nothing|not|no rooms?) (?:above|higher than) (?:the )?(\w+) floor/);
  if (below && nth[below[1]]) p.allowed_floors = Array.from({ length: nth[below[1]] }, (_, i) => i + 1);
  return p;
}

// ---------- guest messages ----------

export async function readMessage(text: string, booking: any = {}, room: number | null = null): Promise<MessageAnswer> {
  const prompt = `You run the front desk of a small hotel. A guest sent a message.
Guest: ${booking.guest ?? "unknown"}, booking ${booking.booking_id ?? "?"}, room: ${room ?? "not in a room yet"}.
Message:
"""${text}"""

Answer with JSON:
{"topics": every topic that applies, from ${JSON.stringify(TOPICS)},
 "someone_could_get_hurt": true/false,
 "wants_money_back": true/false (refund, compensation, discount, money back),
 "needs_repair": true if something in a room is broken and needs the repair person,
 "repair_room": room number if the broken thing is in a different room than theirs, else null,
 "asks_to_move": true only if they clearly ask for a different room,
 "reply": "your reply to the guest"}

Topics - pick what the message is really about:
- safety: anyone could get hurt (fire, smoke, burning smell, gas, exposed wires, water on the floor, injury, feeling ill).
- refund: they want money back or compensation.
- room_problem: something in their room is broken, not working or dirty.
- question: they ask for information that no other topic covers (e.g. "what time does breakfast end?", "is there parking?").
  A request that is just phrased as a question is NOT a question: "will someone be there?" is late_arrival,
  "can we check in early?" is early_checkin, "has anyone found my jacket?" is lost_property, "can you fix it?" is room_problem.

Reply rules: warm and short (2-4 sentences), in the guest's language.
Never promise or agree to a refund, discount or compensation - say a manager will look at it and get back to them.
If someone could get hurt, say help is coming right away and tell them to stay away from the danger (and call emergency services if someone is hurt).
If something is broken, say our repair person is on the way. Don't promise a room move.
You don't know hotel facts (parking, breakfast times, prices, facilities): don't say whether they exist or what they cost, just say the front desk will confirm the details.`;

  let a = await askGemini(prompt);
  const source = a ? "gemini" : "rules";
  if (!a) a = messageRules(text);

  const topics: string[] = (Array.isArray(a.topics) ? a.topics : []).filter((t: string) => TOPICS.includes(t));
  if (a.someone_could_get_hurt && !topics.includes("safety")) topics.push("safety");
  if (a.wants_money_back && !topics.includes("refund")) topics.push("refund");
  if (!topics.length) topics.push("question"); // keyword rules: a message we can't place is treated as a question

  let reply = String(a.reply ?? "").trim();
  if (!reply || promisesMoney(reply)) reply = templateReply(topics);

  return {
    topics,
    reply: reply.slice(0, 1000),
    needs_repair: !!a.needs_repair,
    repair_room: ints(a.repair_room, 101, 405)[0] ?? null,
    asks_to_move: !!a.asks_to_move,
    source,
  };
}

const KEYWORDS: Record<string, RegExp> = {
  safety: /fire|smoke|gas|burn|spark|shock|exposed wire|injur|hurt|bleed|blood|fell|slipp|unconscious|faint|chest pain|ambulance|emergency|flood|danger|carbon monoxide|broken glass/,
  refund: /refund|money back|compensat|reimburs|charged twice|discount/,
  room_problem: /broken|not working|doesn'?t work|does not work|leak|hot water|heating|air ?con|\bac\b|toilet|shower|\btv\b|light|wi-?fi|dirty|stain|smell/,
  noise: /noise|noisy|loud|music|party|shouting/,
  late_arrival: /\blate\b|delay|after midnight/,
  early_checkin: /\bearly\b|check.?in before/,
  lost_property: /\blost\b|left (my|behind)|forgot|missing/,
  question: /\?|what time|where is|can i|could you|is there|do you/,
};
const REPAIR_WORDS = /broken|not working|doesn'?t work|does not work|won'?t|leak|hot water|heating|air ?con|\bac\b|toilet|shower|spark|exposed wire|socket|flicker/;

function messageRules(text: string) {
  const t = (text ?? "").toLowerCase();
  return {
    topics: Object.keys(KEYWORDS).filter((topic) => topic !== "question" && KEYWORDS[topic].test(t)),
    needs_repair: REPAIR_WORDS.test(t),
    asks_to_move: /(change|move|switch|different|another) (my )?room/.test(t),
  };
}

export function promisesMoney(reply: string) {
  return /(we|i)('ll| will| shall| are going to| have) (\w+ )?(refund|reimburse|compensate)|you('ll| will) (get|receive|be given) (a |your |the )?(full |partial )?(refund|money back|compensation|discount)|refund (has been|is|was) (approved|issued|processed)/.test(
    reply.toLowerCase(),
  );
}

function templateReply(topics: string[]) {
  const lines: Record<string, string> = {
    safety: "Your safety comes first - we are sending someone to you right away. Please keep away from the danger, and call emergency services if anyone is hurt.",
    room_problem: "Sorry about the problem in your room, our repair person is on the way.",
    noise: "Sorry about the noise, we'll look into it straight away.",
    late_arrival: "Thanks for letting us know, a late arrival is no problem.",
    early_checkin: "We'll do our best to have a room ready for you as early as we can.",
    lost_property: "We'll check with housekeeping and let you know if we find it.",
    refund: "I've passed your request to our manager, who will look at it and get back to you.",
    question: "Thanks for your question, our front desk team will get back to you shortly.",
  };
  const order = ["safety", ...TOPICS.filter((t) => t !== "safety")];
  return ["Hello,", ...order.filter((t) => topics.includes(t)).map((t) => lines[t]), "Kind regards, the front desk"].join(" ");
}

// ---------- the mid-day notice ----------

export async function readNotice(text: string, snapshot: string): Promise<NoticePlan> {
  const prompt = `${HOTEL_FACTS}
We have 2 cleaners (30 min per room) and 1 repair person (45 min per job).

The hotel manager just sent this notice:
"""${text}"""

Current state:
${snapshot}

Turn the notice into actions for our program. List room numbers (expand whole floors into their rooms).
Answer with JSON:
{"summary": "one sentence",
 "deadline": "HH:MM" or null,
 "until": "HH:MM" only if the notice says when the restrictions END (e.g. "for one hour" from 17:14 -> "18:14"); this is NOT the deadline; null if unsure,
 "close_rooms": [rooms that must not get new guests],
 "reopen_rooms": [rooms that are fine to use again],
 "move_guests_from": [rooms whose current guests must be moved to another room],
 "no_cleaning": [rooms cleaners must not enter],
 "clean_now": [rooms to clean first],
 "repair_now": [rooms to send the repair person to],
 "cleaners_available": number of cleaners we have now, or null if unchanged,
 "booking_updates": [{"booking_id": "...", "room_type": "single|double|family" (optional), "step_free": true/false (optional)}],
 "assign": [{"booking_id": "...", "room": 123}] only if the notice asks for a specific room for a specific guest,
 "for_the_human": "anything these actions can't cover, or empty"}`;

  const p = (await askGemini(prompt)) ?? noticeRules(text);
  const rooms = (key: string) => ints(p[key], 101, 405);
  const list = (key: string) => (Array.isArray(p[key]) ? p[key] : []).filter((x: any) => x && x.booking_id);
  return {
    summary: String(p.summary ?? ""),
    deadline: p.deadline ?? null,
    until: p.until ?? null,
    close_rooms: rooms("close_rooms"),
    reopen_rooms: rooms("reopen_rooms"),
    move_guests_from: rooms("move_guests_from"),
    no_cleaning: rooms("no_cleaning"),
    clean_now: rooms("clean_now"),
    repair_now: rooms("repair_now"),
    cleaners_available: Number.isInteger(p.cleaners_available) && p.cleaners_available >= 0 ? p.cleaners_available : null,
    booking_updates: list("booking_updates"),
    assign: list("assign").filter((a: any) => a.room),
    for_the_human: String(p.for_the_human ?? ""),
  };
}

// Crude backup: rooms/floors mentioned next to a problem word get closed and emptied.
function noticeRules(text: string) {
  const t = text.toLowerCase();
  const rooms = new Set(ints(t.match(/\b[1-4]0[1-5]\b/g), 101, 405));
  for (const m of t.matchAll(/floor (\d)/g)) {
    const floor = Number(m[1]);
    if (floor >= 1 && floor <= 4) for (let i = 1; i <= 5; i++) rooms.add(floor * 100 + i);
  }
  const bad = /leak|flood|fire|smoke|power|electric|gas|closed|out of (order|service)|unsafe|evacuat|no water|mou?ld|pest|repair/.test(t);
  const list = bad ? [...rooms].sort() : [];
  return {
    summary: "read by keyword rules",
    deadline: t.match(/\b\d{1,2}:\d{2}\b/)?.[0] ?? null,
    close_rooms: list,
    move_guests_from: list,
    for_the_human: "Gemini unavailable - check this notice by hand.",
  };
}
