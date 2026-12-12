# hotel-run

Runs a small 20-room hotel for a day through the hotel API.

## Setup

```bash
npm install
cp .env.example .env    # add HOTEL_API_KEY and GEMINI_API_KEY
npm start               # start this, then start the day on the website
```

To do things by hand while it runs:

```bash
npm run cli -- rooms
npm run cli -- assign B123 304
npm run cli -- clean 203
```

## How it works

The program runs in a loop, about once a second:

1. Reads new events (bookings, arrivals, messages, the notice) and the room list.
2. Decides what to do.
3. Sends it back to the API.

What it does:

- **Arrivals** - every guest who arrives gets a free, clean room. It is never smaller than what they booked, and it's on floor 1 if they need step-free. It also follows their booking comment (like "high floor please").
- **Comments and messages** - Gemini reads the text. For comments it says which floors or room sizes suit the guest. For messages it picks the topics and writes the reply. The code decides `escalate` (refund or safety = true), and checks that a reply never promises money back.
- **Cleaning** - sends the 2 cleaners to dirty, empty rooms. Rooms a waiting guest needs go first.
- **Repairs** - one repair person and a queue. Safety problems go first.
- **The notice** - Gemini turns it into a plan (rooms to close, guests to move). The code follows it and prints anything it can't do, so I can do it by hand.

If Gemini fails, simple keyword rules take over, so the day keeps going.

The API can be flaky, so requests are rate limited and retried. Duplicate events are skipped. `state.json` remembers what's already done (like replies sent), so the program can be restarted mid-day without doing anything twice.

## Files

- `src/hotel.ts` - main loop and all the decisions
- `src/brain.ts` - Gemini prompts and the backup keyword rules
- `src/api.ts` - API calls, rate limit and retries
- `src/cli.ts` - calling the API by hand
