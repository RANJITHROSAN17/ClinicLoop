# ClinicLoop — turn a cancellation into someone else’s appointment

**Track 1: The Voice AI Agent**

## Devpost form fields — paste ready

| Field | Value |
|---|---|
| **Project name** (47/60 chars) | `ClinicLoop — Every Cancellation Finds a Patient` |
| **Elevator pitch** (196/200 chars) | `A voice AI receptionist for small clinics, built on Twilio. Patients book, move or cancel by phone — every cancelled slot is recovered by SMS to the right waitlisted patient. No app, no phone tag.` |
| **Thumbnail** (3:2, 1500×1000, 378 KB) | Upload [`assets/devpost-thumbnail.png`](assets/devpost-thumbnail.png) |
| **Built with tags** | `twilio` `conversationrelay` `twilio-voice-sdk` `programmable-messaging` `gemini` `typescript` `node.js` `express` `sqlite` `websocket` |
| **Try it links** | Site `https://ranjithrosan17.github.io/ClinicLoop/` · Judge guide `https://ranjithrosan17.github.io/ClinicLoop/judges.html` · Live walkthrough `https://ranjithrosan17.github.io/ClinicLoop/judge/` |
| **Testing access** (private field) | Paste the “Judge testing access” block from [submission.md](submission.md#judge-testing-access--fill-in-privately-in-devpost) **after** filling in the tested phone number and the /call/ link with its Basic-auth credentials. |
| **Video** | Public YouTube URL of the <3:00 edit recorded per [demo-script.md](demo-script.md). |

**Short pitch:** A shift changes. One caller cancels by voice, a second patient moves their visit earlier, and a third takes the freed time. ClinicLoop connects them — over a phone call and a text message, with no app and no account.

**Try it now:** [Product site](https://ranjithrosan17.github.io/ClinicLoop/) · [Judge guide](https://ranjithrosan17.github.io/ClinicLoop/judges.html) · [Live in-browser recovery walkthrough](https://ranjithrosan17.github.io/ClinicLoop/judge/) · MIT-licensed source: [github.com/RANJITHROSAN17/ClinicLoop](https://github.com/RANJITHROSAN17/ClinicLoop)

## What does it do?

A small clinic's front desk has two jobs when someone cancels: update the schedule, and find another patient who can actually use that time. ClinicLoop does both, in one loop.

Callers ask about openings and book, move, or cancel an appointment in plain words. The assistant reads back the exact action and local time — nothing is written until the caller says a separate “yes,” and an interruption invalidates the pending action. “Repeat” replays the last confirmation word for word. A return call answers “Am I still booked?” from the live database, not from memory of the previous call.

When a slot opens, the oldest eligible waitlisted patient gets a 15-minute hold and a one-time SMS offer. The reply is one word and a code: `YES` books the opening; `MOVE` brings a later visit earlier without double-booking, freeing the old time for the next patient; `PASS` skips just this opening without losing the place in line. Only a reply from the invited number, with the correct code, inside the window, can claim it — a forwarded code, a wrong sender, a late reply, or a simultaneous second claim can never create a duplicate booking. An unanswered offer rolls to the next eligible caller automatically.

**One cancellation, two patients helped.** The dashboard counts new bookings separately from earlier visits — recovery is reported honestly, never inflated.

## Who is it for?

Small clinics — like our fictional Tambaram Care Clinic — where the phone is still the front door, staff are too busy to call down a waitlist, and patients range from smartphone users to people on basic phones who want a text message, not an app. The same loop serves a patient whose shift changed, a waitlisted patient who wants to be seen sooner, and a receptionist who needs to see — and trust — every action the assistant takes.

## How does it use Twilio?

- **Twilio ConversationRelay** answers the phone call: speech recognition, text-to-speech, and turn-taking stream over a signed WebSocket to our agent server. Interruptions are real-time — the caller can cut the assistant off mid-sentence and the pending action is discarded server-side, not just stopped in audio.
- **Twilio Programmable Messaging** carries the recovery loop: waitlist offers go out as SMS through an idempotent outbox with leases and visible retries; `YES` / `MOVE` / `PASS` replies return to a signed inbound webhook, and delivery receipts are tracked through the signed status webhook. Every Twilio request is signature-validated.
- **Twilio Voice SDK** powers a browser call page so judges can place a real call to the same assistant from the hosted trigger link, with a short-lived token and rate limits.

Behind ConversationRelay, Gemini (with an OpenAI option) chooses from strict read tools and proposes changes. Deterministic TypeScript and SQLite own every write: ownership, availability, consent, confirmation, expiry, and the claim-code transaction. The model cannot write to the database.

## Why is it different?

Most voice bots answer questions. ClinicLoop completes **work**: a call ends with a committed schedule change, a released slot, an offer delivered, and a stranger booked into the time — two patients better off from one phone call. The safety design is the product, not a footnote: double confirmation before every write, sender-bound one-time codes, holds that expire and roll forward, idempotent messaging, and honest metrics. And the whole Twilio integration is verifiable offline in one command (`npm run verify:twilio`) with computed request signatures — including the rejection of forged ones.

We also built against what patients actually complain about in clinic booking systems: being unable to reschedule without re-booking, never knowing whether the booking went through, no visibility while waiting, and no human fallback when the software fails them. Each is answered in the product — one-tap rescheduling by voice or chat, an immediate confirmation text, a live queue position for waitlisted patients, natural-language requests instead of rigid forms, and a front-desk line that is always visible. Staff get the other half: a live console that can search the waitlist and offer a specific opening to a specific caller, with every held slot and countdown in view.

## What we learned

Stopping speech is only half of interruption handling — the server must also invalidate the pending action, because a caller who interrupts a read-back may not have heard the time. We added regression tests for that, for unanswered offers rolling forward without any inbound message, and for simultaneous claims producing exactly one winner.

## Limits and next steps

Tambaram Care Clinic is fictional. This is a scheduling system, not a medical service; it never gives medical advice. Caller-number association is not strong patient authentication. Real deployment would add identity verification, consent and privacy review, retention controls, and integration with the clinic’s calendar of record. Fictional details only — never share real patient or medical information on the demo line.

---

**Submission owner checklist — not pitch text**

- Confirm registration and eligibility; the implementation is published to the public MIT-licensed [repository](https://github.com/RANJITHROSAN17/ClinicLoop) with the license badge at the top.
- Provide the tested, funded phone number and the `/call/` browser trigger link with judge-only Basic-auth credentials privately in Devpost testing access. Never provider keys. Verify access from an unrelated phone.
- Record a real call in the first 10–15 seconds using the [video script](demo-script.md). Publish a public YouTube video strictly under three minutes. Check playback while signed out. Do not substitute a simulated call.
- Include the [architecture write-up](architecture.md) and only report metrics observed during the [live checks](launch.md). Run `npm run verify:twilio` on the deployed revision as final evidence. Keep the number active for judging. Submit before **January 26, 2027, 6:30 am IST**.
