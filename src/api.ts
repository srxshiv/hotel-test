// Small client for the hotel API. It's an old system, so we go slowly and retry.
import { setClock, warn } from "./log";

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function httpJson(method: string, url: string, body?: unknown, headers: Record<string, string> = {}, timeoutMs = 10_000) {
  const res = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  try {
    return { status: res.status, data: text ? JSON.parse(text) : {} };
  } catch {
    return { status: res.status, data: { error: text.slice(0, 200), badJson: true } };
  }
}

export class ApiError extends Error {
  constructor(public status: number | null, public body: unknown) {
    super(`${status} ${JSON.stringify(body)}`);
  }
}

export class HotelApi {
  hotelTime: string | null = null;
  private lastCall = 0;
  private gapMs = 220; // stay under 5 requests a second

  constructor(
    private key: string,
    private baseUrl = process.env.HOTEL_BASE_URL ?? "https://ai-interview.azzurrohotels.com/api/hotel/v1",
  ) {}

  async request(method: string, path: string, body?: unknown): Promise<any> {
    for (let attempt = 0; attempt < 4; attempt++) {
      const wait = this.lastCall + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastCall = Date.now();

      let status: number, data: any;
      try {
        ({ status, data } = await httpJson(method, this.baseUrl + path, body, { Authorization: `Bearer ${this.key}` }));
      } catch (e) {
        warn(`${method} ${path}: ${(e as Error).message}, retrying`);
        await sleep(500 * 2 ** attempt);
        continue;
      }

      // rate limited, server trouble, or a GET that came back as garbage: try again
      if (status === 429 || status >= 500 || (method === "GET" && data?.badJson)) {
        warn(`${method} ${path} -> ${status} ${JSON.stringify(data).slice(0, 200)}, retrying`);
        await sleep(500 * 2 ** attempt);
        continue;
      }

      if (data?.hotel_time) {
        this.hotelTime = String(data.hotel_time);
        setClock(this.hotelTime);
      }
      if (status >= 400) throw new ApiError(status, data);
      return data;
    }
    throw new ApiError(null, `${method} ${path}: no good answer after retries`);
  }

  get(path: string) {
    return this.request("GET", path);
  }

  post(path: string, body: unknown) {
    return this.request("POST", path, body);
  }
}
