// Call the hotel API by hand while the day is running.
//   npm run cli -- status | rooms | bookings | events [after]
//   npm run cli -- assign BOOKING ROOM
//   npm run cli -- clean ROOM
//   npm run cli -- repair ROOM
//   npm run cli -- reply MESSAGE_ID "text" topic1,topic2 true|false
import { HotelApi } from "./api";

try {
  process.loadEnvFile(".env");
} catch {}

const api = new HotelApi(process.env.HOTEL_API_KEY ?? "");
const [cmd, ...args] = process.argv.slice(2);
const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : s);

const calls: Record<string, () => Promise<unknown>> = {
  status: () => api.get("/status"),
  rooms: () => api.get("/rooms"),
  bookings: () => api.get("/bookings"),
  events: () => api.get(`/events?after=${args[0] ?? 0}`),
  assign: () => api.post("/assign", { booking_id: num(args[0]), room: num(args[1]) }),
  clean: () => api.post("/clean", { room: num(args[0]) }),
  repair: () => api.post("/repair", { room: num(args[0]) }),
  reply: () => api.post("/reply", { message_id: num(args[0]), text: args[1], topics: args[2].split(","), escalate: args[3] === "true" }),
};

if (!calls[cmd]) {
  console.log("usage: npm run cli -- status|rooms|bookings|events [after]|assign B ROOM|clean ROOM|repair ROOM|reply ID text topics true|false");
  process.exit(1);
}
calls[cmd]()
  .then((res) => console.log(JSON.stringify(res, null, 2)))
  .catch((e) => console.error(e.message));
