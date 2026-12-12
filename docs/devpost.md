# ClinicLoop — turn a cancellation into someone else’s appointment

**Track:** The Voice AI Agent<br>
**Short pitch:** A shift changes. One caller cancels, a second moves a visit earlier, and a third can take the freed time. ClinicLoop connects them by phone and text.

## What it does

A small clinic's front desk has two jobs when someone cancels: update the schedule and find another patient who can actually use that time. ClinicLoop handles both. Callers can ask about openings, book, move or cancel an appointment. The assistant reads back the exact action and local time. An interruption invalidates the proposal. Nothing is booked until the caller confirms.

When a slot opens, the oldest eligible opt-in entry gets a temporary hold and a one-time SMS offer. If that person already has a later visit, they can move it forward without booking twice. Their old time can then go to someone else. A person who cannot make it can pass immediately instead of blocking the queue. Only a reply from the selected number with the correct code can claim it. If time runs out, another eligible caller gets a chance. The dashboard reports earlier visits separately from newly booked openings.

A return call answers a practical question: “Am I still booked?” ClinicLoop reads the current schedule rather than relying on the last conversation. A caller can leave the waitlist without cancelling an existing appointment. For people fitting a visit around work or school pickup, the search checks that the whole scheduled visit fits the time window.

## How we built it

Twilio Voice answers the call. ConversationRelay handles speech recognition, synthesis and interruptions over a signed WebSocket. Gemini selects read tools and proposes changes. TypeScript and SQLite check ownership, availability, consent and confirmation; the model cannot execute database writes. Twilio Messaging carries the offer and reply. A background worker manages expiry and delivery independently of the voice turn.

## What we learned

Stopping speech is only half of interruption handling. A caller who interrupts a read-back may not have heard the time. The server also has to invalidate the pending action. We added regression tests for this, for unanswered offers rolling forward without an inbound message, and for simultaneous claims.

## Limits and next steps

This is a fictional scheduling demo, not a medical service. Caller-number association is not strong patient authentication. Real deployment would require identity verification, consent and privacy review, retention controls and integration with the clinic’s scheduling system.

---

**Submission owner checklist — not pitch text**

- Confirm registration, eligibility and official rules; verify the final implementation is published to the public MIT-licensed [repository](https://github.com/RANJITHROSAN17/ClinicLoop).
- Provide the tested, funded phone number and dialing instructions privately in Devpost testing access. Add any necessary judge-only login, never provider keys. Verify access from an unrelated phone.
- Record a real call in the first 10–15 seconds using the [script](demo-script.md). Publish a public YouTube video strictly under three minutes. Check playback while signed out. Do not substitute a simulated call.
- Include the [architecture](architecture.md) and only report metrics observed during the [live checks](launch.md). Keep the number active for judging. Submit before January 26, 2027, 6:30 am IST (per supplied brief).
