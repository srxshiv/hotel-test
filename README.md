# hotel-run

A program that runs a 20-room hotel for one day through the hotel API.

## Run it

```bash
npm install
cp .env.example .env      # fill in HOTEL_API_KEY and GEMINI_API_KEY
# start a day on the interview page, then:
npm start
```

To call the API by hand during the day:

```bash
npm run cli -- rooms
npm run cli -- assign B12 304
npm run cli -- clean 203
```

## How it works

`src/hotel.ts` runs a loop. Each pass reads new events and the room list, then:

1. **Messages**: Gemini reads each message and gives back topics, a reply, and whether something needs repair or the guest wants another room. `escalate` is not left to the model. It is true exactly when the topics include `refund` or `safety`. Before a reply is sent, it is checked for anything that sounds like a refund promise. If it has one, a safe template reply is sent instead.
2. **Arrivals**: every guest who has arrived and has no room gets the best free, clean room:
   - never smaller than booked
   - floor 1 for step-free guests
   - follows what Gemini read from the booking comment (floors, rooms to avoid, needs a bigger room)
   - avoids bigger rooms than needed, and keeps floor 1 free for guests who need it

   If a guest has waited 20 minutes, the floor and room wishes from the comment are dropped so they still get a room before they leave at 30.
3. **Notice**: Gemini turns the notice into a plan: rooms to close, rooms to empty, cleaning and repair changes. The program carries it out and prints anything it can't do, so I can act by hand.
4. **Cleaning**: up to 2 cleaners. Rooms a waiting guest could use are cleaned first, then the room that has been dirty longest. Occupied rooms are never cleaned.
5. **Repairs**: one repair person and a queue. Urgent jobs go first. A room waiting for repair is not given to new guests.

Guests are moved only when they ask or when the notice says a room must be emptied.

`src/brain.ts` holds the Gemini prompts. If Gemini is missing or fails, keyword rules take over so the day keeps running. `src/api.ts` keeps requests under 5 a second and retries timeouts, 429s and 5xx errors, because the system is old.

The program rebuilds everything from the event list when it starts. `state.json` records what has already been done (replies, Gemini answers, the repair queue), so it can be stopped, changed and restarted mid-day without replying twice. `run.log` has every decision and `events.jsonl` has the raw events, for checking a practice run afterwards.
