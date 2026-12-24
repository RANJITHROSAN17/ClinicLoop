# ClinicLoop — turn a cancellation into someone else’s appointment

**Track 1: The Voice AI Agent**

## Devpost form fields — paste ready

| Field | Value |
|---|---|
| **Project name** (47/60 chars) | `ClinicLoop — Every Cancellation Finds a Patient` |
| **Elevator pitch** (196/200 chars) | `A voice AI receptionist for small clinics, built on Twilio. Patients book, move or cancel by phone — every cancelled slot is recovered by SMS to the right waitlisted patient. No app, no phone tag.` |
| **Thumbnail** (3:2, 1500×1000, 121 KB) | Upload [`assets/devpost-thumbnail.jpg`](assets/devpost-thumbnail.jpg) — use the JPEG; Devpost can reject PNGs whose downloaded copy lost its extension |
| **Built with tags** | `twilio` `conversationrelay` `twilio-voice-sdk` `programmable-messaging` `gemini` `typescript` `node.js` `express` `sqlite` `websocket` |
| **Try it links** | Site `https://ranjithrosan17.github.io/ClinicLoop/` · Judge guide `https://ranjithrosan17.github.io/ClinicLoop/judges.html` · Live walkthrough `https://ranjithrosan17.github.io/ClinicLoop/judge/` |
| **Testing access** (private field) | Paste the “Judge testing access” block from [submission.md](submission.md#judge-testing-access--fill-in-privately-in-devpost) **after** filling in the tested phone number and the /call/ link with its Basic-auth credentials. |
| **Video** | Public YouTube URL — public visibility (private/unlisted are rejected), only the first 3 minutes are reviewed. **Interim (ready now):** upload [`assets/demo-video.mp4`](assets/demo-video.mp4) (1:46, 720p, narrated walkthrough: intro → cancellation→recovery chain → Twilio voice card → patient view → staff console → judge links) to YouTube as Public and paste that URL to complete the draft. **Before final submit:** replace it with the real-call recording per [demo-script.md](demo-script.md) — real call audio in the first 10–15 seconds. |
| **Image gallery** (up to 15, 3:2, ≤5 MB each) | Upload in this order: [`assets/gallery-1-staff-console.jpg`](assets/gallery-1-staff-console.jpg) (staff console, offer held) → [`assets/gallery-2-patient-visit.jpg`](assets/gallery-2-patient-visit.jpg) (patient booking + visit card) → [`assets/devpost-thumbnail.jpg`](assets/devpost-thumbnail.jpg) (brand artwork). All are exact 1500×1000 JPEGs. |

**Short pitch:** A shift changes. One caller cancels by voice, a second patient moves their visit earlier, and a third takes the freed time. ClinicLoop connects them — over a phone call and a text message, with no app and no account.

**Try it now:** [Product site](https://ranjithrosan17.github.io/ClinicLoop/) · [Judge guide](https://ranjithrosan17.github.io/ClinicLoop/judges.html) · [Live in-browser recovery walkthrough](https://ranjithrosan17.github.io/ClinicLoop/judge/) · MIT-licensed source: [github.com/RANJITHROSAN17/ClinicLoop](https://github.com/RANJITHROSAN17/ClinicLoop)

## Project Story — paste into Devpost "About the project"

```markdown
## Inspiration

Every day, small clinics lose care capacity to a simple failure: someone cancels, the slot sits empty, and a waitlisted patient who could have used that time never hears about it. Front-desk staff are too busy to call down a waitlist, so the time is wasted and the other patient keeps waiting.

Patients describe the modern booking experience just as consistently: you can't reschedule without starting over, you never know whether a booking actually went through, you get no visibility while you wait, and when the software fails there is no human to fall back on.

ClinicLoop started from one question: what if a cancellation automatically became someone else's appointment — handled by a phone call and a single text message, with no app, no account, and no phone queue?

## What it does

ClinicLoop is a voice AI receptionist for small clinics. Callers book, move, or cancel appointments in plain words. The assistant reads back the exact action and local time, and nothing is written until the caller says a separate "yes" — if the caller interrupts mid-read-back, the pending action is discarded. "Repeat" replays the confirmation word for word, and a return call can ask "Am I still booked?" and get an answer from the live database, not from memory of the previous call.

When a slot opens, the oldest eligible waitlisted patient gets a 15-minute hold and a one-time SMS offer. The reply is one word and a code: **YES** books the opening; **MOVE** brings a later visit earlier without double-booking, freeing the old time for the next patient; **PASS** skips just this opening without losing the place in line. Only a reply from the invited number, with the correct code, inside the window, can claim it — a forwarded code, a wrong sender, a late reply, or a simultaneous second claim can never create a duplicate booking. An unanswered offer rolls to the next eligible caller automatically. **One cancellation, two patients helped** — and the dashboard counts new bookings separately from earlier visits, so recovery is reported honestly, never inflated.

Staff get a live console: the day's schedule, held offers with countdowns, an activity log — and the ability to search the waitlist and offer a specific opening to a specific caller. Patients get an immediate confirmation text, their live queue position ("you're #2 in line"), one-tap rescheduling, and a visible front-desk line as a human fallback.

## How we built it

- **Twilio ConversationRelay** answers the call: speech recognition, text-to-speech, and turn-taking stream over a signed WebSocket to my agent server. Interruptions are real-time — when a caller talks over the assistant, the pending action is invalidated server-side, not just stopped in audio.
- **Twilio Programmable Messaging** carries the recovery loop: waitlist offers and confirmations go out through an idempotent outbox with leases and visible retries; `YES` / `MOVE` / `PASS` replies return to a signed inbound webhook, and delivery receipts are tracked through the signed status webhook. Every Twilio request is signature-validated.
- **Twilio Voice SDK** powers a browser call page, so judges can place a real call to the same assistant from the hosted trigger link, with a short-lived token and rate limits.
- Behind ConversationRelay, Gemini (with an OpenAI option) proposes actions through strict read tools. Deterministic TypeScript and SQLite own every write — ownership, availability, consent, confirmation, expiry, and the claim-code transaction. **The model cannot write to the database.**
- The same engine powers the voice agent, the patient chat, the staff console, and the hosted walkthrough, so behavior is identical everywhere: 121 automated tests, plus `npm run verify:twilio`, which proves the Twilio wiring offline — 11 signed-webhook checks plus browser-call auth checks, including rejection of forged signatures.

## Challenges we ran into

- **Interruption is a safety problem, not an audio problem.** Stopping speech isn't enough: the server must also discard the pending proposal, because a caller who talks over the read-back may not have heard the time they were confirming.
- **Fairness invariants.** Exactly one outstanding offer per slot; simultaneous claims must produce exactly one winner; an unanswered offer must roll forward with no inbound message at all. These are enforced in the transaction layer, not the prompt.
- **Identical behavior without a server.** The static, no-server walkthrough judges can open instantly must mirror the live server engine exactly — same guards, same notices, same ordering.

## Accomplishments that we're proud of

- **The full loop works end to end:** one short cancellation call books a stranger into the freed slot — proven in 121 automated tests, including simultaneous claims producing exactly one winner and unanswered offers rolling forward on their own.
- **The Twilio wiring is provable offline:** `npm run verify:twilio` passes 11 signed-webhook checks plus browser-call auth checks, including rejection of forged signatures — judges don't have to take the integration on faith.
- **Interruption safety:** talk over the confirmation read-back and the pending action is discarded server-side. The appointment you didn't hear can't be booked by accident.
- **Honest metrics:** the dashboard separates new bookings from earlier visits, so "slots recovered" is never inflated.
- **Instant judge access:** everything can be tested in the browser with no server — and the hosted walkthrough mirrors the live engine exactly, guard for guard.

## What we learned

Voice UX is a state-machine problem wearing a prompt's clothes. The hard parts aren't what the assistant says — they're when state changes, who is allowed to change it, and how the system recovers when a human simply doesn't reply. And trust is a feature: a confirmation text, a visible queue position, and a human phone number on the page did more for patient confidence than any model upgrade.

## What's next for ClinicLoop — Every Cancellation Finds a Patient

Appointment reminder texts, booking for family members under staff guidance, more language packs (en-IN voice is already supported by configuration), calendar-of-record integrations, and — for production — identity verification, consent and privacy review, and retention controls. Tambaram Care Clinic is fictional; ClinicLoop is a scheduling system, never a medical service.
```

## Additional info page — paste ready (private: judges & organizers)

| Field | Value |
|---|---|
| **Upload a File** (optional, ≤35 MB) | [`assets/field-guide.pdf`](assets/field-guide.pdf) — printable 2-page caller-test guide |
| **Existed before?** | Paste the paragraph in “Existed before” below |
| **Code repository URL** (required) | `https://github.com/RANJITHROSAN17/ClinicLoop` — public, MIT license detectable in the repo About section |
| **Working demo URL** (required) | `https://ranjithrosan17.github.io/ClinicLoop/` |
| **Testing instructions** | Paste the block in “Testing instructions” below |
| **Phone number / trigger link** (required, private) | Run `npm run judge-access` on the deployed environment — it validates the config and prints the exact paste-ready text (dial-in number and/or the Basic-auth `/call/` link). Paste the output here only; never commit it or provider keys. Keep the number/backend active through judging. See [launch.md](launch.md#judge-access-for-the-devpost-field-dial-in-number-andor-browser-call). |
| **Submitter Type** (required) | **Individual** |
| **Organization name** | Leave blank — submitting as an individual (Tambaram Care Clinic is fictional) |
| **Main technology requirement** (required) | Paste the paragraph in “Technology requirement” below |
| **Affiliation declaration** (required) | Select **No** — “Do you work for Twilio?” → No |
| **Architectural Diagram** (optional, ≤35 MB) | [`assets/architecture-diagram.png`](assets/architecture-diagram.png) |

**Existed before:** An earlier browser-only prototype of the cancellation-recovery rehearsal existed before this period. During the submission period I built the complete system around it: the Twilio ConversationRelay voice agent with interruption-safe confirmations, the Programmable Messaging SMS loop (signed webhooks, idempotent outbox, YES/MOVE/PASS one-time claim codes), the Voice SDK browser call page, the deterministic TypeScript booking engine on SQLite, the staff console (live schedule, waitlist search, targeted offers), patient trust features (confirmation texts, live queue position, human fallback), the hosted judge walkthrough and guide, a narrated demo video, 121 automated tests, and offline Twilio verification (`npm run verify:twilio` — 11 signed-webhook checks plus browser-call auth checks, including rejection of forged signatures).

**Technology requirement:** ClinicLoop is built on three Twilio products. (1) **ConversationRelay** is the voice agent: it answers calls and streams speech recognition, text-to-speech, and turn-taking over a signed WebSocket to our Node.js server; caller interruptions invalidate the pending action server-side, so an appointment can never be confirmed on a time the caller talked over. (2) **Programmable Messaging** carries the recovery loop: waitlist offers and confirmations go out by SMS through an idempotent outbox with leases and retries, patient replies (YES / MOVE / PASS plus a one-time code) return through a signed inbound webhook, and delivery receipts arrive via the signed status webhook — every Twilio request is signature-validated. (3) The **Voice SDK** powers the browser call page (`/call/`), so judges can call the same assistant from a hosted link using short-lived tokens and rate limits. Behind the voice boundary, an LLM (Gemini, with an OpenAI option) proposes actions through strict read-only tools, while deterministic TypeScript + SQLite own every write — the model cannot write to the database. `npm run verify:twilio` proves the wiring offline: 11 signed-webhook checks plus browser-call auth checks pass.

**Testing instructions:**

```
ClinicLoop is a fictional scheduling demo (Tambaram Care Clinic) — please use no real patient or medical information. English; clinic times are India time (IST). Normal carrier call/SMS charges may apply.

START IN YOUR BROWSER — no setup (mirrors the live engine exactly):
• Judge guide (3 minutes): https://ranjithrosan17.github.io/ClinicLoop/judges.html
• Live three-patient walkthrough: https://ranjithrosan17.github.io/ClinicLoop/judge/

BY PHONE — dial-in number and browser-call link with credentials are in the private phone field on this page:
1. Ask: "What general consultations are open tomorrow morning?" Choose a time, interrupt the read-back with "Actually, can we do the following morning?", and confirm only after hearing the corrected time. Nothing is written until you say a separate yes.
2. Say "Check my schedule." Hang up and call back from the same phone — your booking persists.
3. Say "Cancel my appointment." First say "No" and check nothing changed; ask again and say "Yes" after the full read-back to clean up.
4. Optional, with a second consenting phone: before cancelling, ask that phone to join the SMS waitlist for a general consultation covering the booked time, with explicit SMS consent. When the first caller cancels and the slot is offered by text, reply YES + the code to book it (MOVE brings a later visit earlier; PASS skips just this opening).

[SMS live regions — fill in after deployment.]
```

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
