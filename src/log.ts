import { appendFileSync } from "node:fs";

let clock = "--:--";

export function setClock(hotelTime: string) {
  clock = hotelTime.match(/\d{1,2}:\d{2}/)?.[0] ?? hotelTime;
}

function write(prefix: string, parts: unknown[]) {
  const text = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  const line = `${clock} ${prefix}${text}`;
  console.log(line);
  appendFileSync("run.log", line + "\n");
}

export const log = (...parts: unknown[]) => write("", parts);
export const warn = (...parts: unknown[]) => write("WARN ", parts);
