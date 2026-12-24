<p align="center">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/License-MIT-087a70?style=flat-square"></a>
  <a href=".github/workflows/ci.yml"><img alt="CI workflow status" src="https://github.com/RANJITHROSAN17/ClinicLoop/actions/workflows/ci.yml/badge.svg"></a>
  <a href="package.json"><img alt="Node.js 22" src="https://img.shields.io/badge/Node.js-22-22585c?style=flat-square"></a>
  <a href="tsconfig.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-3178c6?style=flat-square&logo=typescript&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://github.com/RANJITHROSAN17/ClinicLoop/archive/9effff2f24d83e4af1afafb5067d766d5c26b762.zip"><strong>↓ Download ClinicLoop for laptop (ZIP)</strong></a> &nbsp;·&nbsp; <a href="#windows-quick-start">Windows setup</a>
</p>

[![ClinicLoop — Turn a cancellation into someone else’s appointment. The demo dashboard shows the 9:30 AM opening held for a waitlisted caller.](docs/assets/clinicloop.png)](#try-the-demo)

<p align="center">
  <strong>Open-source voice scheduling and SMS waitlist recovery for small clinics.</strong><br>
  Patients call to book, move or cancel. The next eligible person can claim an opening by text. No app required.
</p>

<p align="center">
  <a href="https://ranjithrosan17.github.io/ClinicLoop/"><strong>Try in browser</strong></a> &nbsp;·&nbsp;
  <a href="https://ranjithrosan17.github.io/ClinicLoop/judges.html"><strong>For judges</strong></a> &nbsp;·&nbsp;
  <a href="#try-the-demo">Run locally</a> &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a> &nbsp;·&nbsp;
  <a href="docs/architecture.md">Architecture</a> &nbsp;·&nbsp;
  <a href="docs/launch.md">Deploy</a> &nbsp;·&nbsp;
  <a href="LICENSE">MIT license</a>
</p>

**Track 1 · Twilio Voice AI Hackathon** — [Submission kit](docs/submission.md) · [Judge field guide](docs/assets/field-guide.pdf) · [50-second simulated walkthrough](docs/assets/rehearsal.mp4) · [Devpost copy](docs/devpost.md)

## One cancellation, two patients helped

A 9:30 appointment opens up. The receptionist could call down a list, leave messages and wait for someone to call back. ClinicLoop connects the cancellation and the replacement booking in one workflow.

| What happens | What the front desk sees |
| :--- | :--- |
| **1 · Cancel by voice.** The caller hears the exact appointment and confirms on a separate turn. | The original booking stays in place until confirmation. |
| **2 · Offer by text.** The oldest eligible waitlist request with SMS consent gets the first offer. | The opening is **held** for up to 15 minutes, not offered to everyone at once. |
| **3 · Claim by reply.** The recipient sends `YES <code>` from the number that received the offer. | The slot is **booked** by the new caller. **Slots recovered** increases by one. |

**What if the first person already has a later appointment?** ClinicLoop offers a move, not a second booking. Their later visit stays booked unless they reply `MOVE <code>`. The clinic can then offer the freed time to the next eligible caller. `PASS <code>` skips just this opening without losing a place on the waitlist. An unanswered offer expires and the slot rolls forward or reopens.

In the three-caller rehearsal, B gets a visit **24 hours earlier** and C claims B’s old time. That is **one new booking and one earlier visit**, not two recovered appointments. These are fictional scheduling outcomes, not attendance, cost savings or clinical results.

### Everyday calls to try

- **“Did my booking go through?”** Check the next visit and waitlist status associated with the calling number. A temporary hold is not a booking.
- **“Take me off the waiting list and keep my appointment.”** Confirm the withdrawal separately. Any current offer rolls forward; booked visits stay intact. `PASS` skips one opening instead.
- **“I have to leave by 9:45 am.”** Search checks the entire scheduled visit against the requested window. A 9:30–10 visit does not fit. This cannot guarantee on-time care.

These are English examples for the Node agent. Use fictional details only. Caller ID is not patient authentication. See the [daily scenario test plan](docs/submission.md#everyday-scenario-review).

## Try it in the browser

![Patient assistant — a fictional visit booked in chat with a separate confirmation](docs/assets/patient-preview.png)

**[Open the ClinicLoop site](https://ranjithrosan17.github.io/ClinicLoop/)** — the full patient experience for the fictional Tambaram Care Clinic. Book by chat or choose a visit type, date and time; review and confirm to update **Your visit**. **Voice mode** uses browser speech for dictation and spoken replies, not a telephone call. Waitlisted callers see incoming SMS offers with one-tap `YES` / `MOVE` / `PASS` replies and a live hold countdown. From the home page, **Watch a live recovery** runs the two-phone walkthrough and the three-caller A/B/C handoff, and **Front-desk dashboard** opens the simulated operations console — live schedule with held-slot countdowns, waitlist in priority order, voice agent panel and recovery numbers. A **Built on Twilio** section shows how the real call and text loop is wired, and the front-desk console keeps only two tabs — **Today** and **Waitlist**. Each view has its own fictional schedule, not a shared clinic record. Refresh to reset. It does not run the server, use AI keys or send messages. The site publishes from `main` at the repository root, without a build command or secrets. Optional speech input may be processed by your browser vendor.

**For the full scheduling engine**, run the Node preview. From a checkout of this repository, use **Node.js 22** and npm. No `.env`, phone number, API key or paid account is required.

```sh
npm ci
npm run preview
```

Open **[localhost:3100](http://localhost:3100)** and select **Simulate call → Confirm cancellation → Simulate SMS reply**. Watch the first appointment go from **Booked → Held → Booked** with a different masked caller number.

To test a correction, choose **Try your own request** and type `Book a follow-up tomorrow`, then `Repeat`, then `No`. Check that the schedule hasn't changed.

> **Demo scope:** The preview runs the scheduling logic against a separate in-memory database per session. Voice and SMS are simulated. It never opens your configured schedule or contacts Twilio or an AI provider. Optional browser speech features may use your browser vendor’s services. Use fictional details only.

### Windows quick start

1. [Download the rehearsal ZIP](https://github.com/RANJITHROSAN17/ClinicLoop/archive/9effff2f24d83e4af1afafb5067d766d5c26b762.zip) and select **Extract All** in File Explorer. This is a pinned source snapshot, not an installer.
2. Install Node.js 22. Open the extracted folder containing `package.json` in VS Code and select **Terminal → New Terminal**.
3. In PowerShell, run:

```powershell
npm.cmd ci
npm.cmd run judge
```

Open **[localhost:3200](http://localhost:3200)** on the same laptop. No keys are needed for the default rehearsal. Phone A books, Phone B joins the waitlist, then A cancels. Reply from B with the code shown in its simulated SMS. Stop the server with **Ctrl+C**.

**Try the patient view:** With `npm.cmd run judge` (or `npm.cmd run judge:gemini` after private setup), open [localhost:3200/patient](http://localhost:3200/patient). The same interface now uses a fresh in-memory SQLite schedule and the selected agent. The optional Gemini mode can send messages to Google and consume quota. Only use fictional information. This is separate from the deployed Twilio telephone entry point and is not a production login or patient portal.

**Try the three-caller scenario:** [Open the recovery rehearsal](http://localhost:3200/?chain=1) with the same server running. It starts with two fictional bookings and two waitlist opt-ins. Cancel and confirm on A. On B select **Use MOVE → Send**, then on C select **Use YES → Send**. Start over and try **Use PASS** on B instead. The Node version uses SQLite; the Pages version demonstrates the same handoff with browser-only rules.

For optional Gemini setup, see [the laptop guide](docs/development.md#optional-use-gemini-from-your-laptop-without-twilio). Gemini requests consume quota; calls and texts remain simulated.

## How it works

**The model proposes a change. The server decides whether it can be made.** Gemini or OpenAI can request availability, look up the caller’s appointments or prepare a confirmation. Neither has a tool that directly writes a booking.

```mermaid
flowchart TD
    A[Caller] <-->|Voice| B[Twilio ConversationRelay]
    B <-->|Signed WebSocket| C[Conversation orchestrator]
    C <-->|Read tools and proposals| D[Gemini or OpenAI]
    C -->|Confirmed action| E[Scheduling and waitlist rules]
    E <-->|Transaction| F[(SQLite schedule and SMS outbox)]
    F -->|Queued offer| G[SMS dispatcher]
    G --> H[Twilio Messaging]
    H <-->|Offer and reply| I[Waitlisted caller]
    H -->|Signed inbound SMS| E
```

### What happens when something goes wrong?

| Failure case | Behavior | Inspect the evidence |
| :--- | :--- | :--- |
| The caller interrupts a read-back. | The pending confirmation is cleared. A late “yes” cannot approve it. | [Relay tests](tests/integration/conversation-relay.test.ts) |
| The model invents a slot ID. | The server checks the proposal against earlier tool results before staging it. | [Voice tests](tests/voice-readiness.test.ts) |
| A code is forwarded, expired or used twice. | Sender, deadline and offer state are checked before the replacement booking commits. | [Waitlist tests](tests/waitlist.test.ts) |
| SMS delivery fails after cancellation. | The cancellation stands. The outbox and delivery receipts distinguish acceptance from delivery. | [Messaging tests](tests/integration/operations.test.ts) |

Follow a complete [cancellation and handoff test](tests/integration/cancellation-handoff.test.ts), inspect the [scheduling rules](src/domain/scheduling.ts), or read the [architecture notes](docs/architecture.md).

## Run and verify

| Goal | Start here |
| :--- | :--- |
| Exercise the WebSocket server and watch the schedule change | [Local development](docs/development.md) · `npm run simulator` |
| Check types, compile, run the test suite and audit production dependencies | `npm run verify` · [CI workflow](.github/workflows/ci.yml) |
| Verify the Twilio webhook contract locally (signed /voice TwiML, SMS inbound/status, dashboard auth) with mock providers | `npm run verify:twilio` · no credentials or phone traffic |
| Test one synthetic tool request without Twilio | [Model configuration](.env.example) · `npm run check:model` uses model quota |
| Deploy with Node.js or Docker and connect a Twilio number | [Launch guide](docs/launch.md) · [Compose configuration](compose.yaml) |
| Verify configuration and database integrity without calling providers | `npm run preflight` in the configured release environment |
| Rehearse the two-phone demo | [2:45 walkthrough](docs/demo-script.md) · [Live acceptance checks](docs/launch.md#3-record-evidence-before-releasing) |

### Deployment and privacy boundaries

ClinicLoop is an open-source scheduling system shipped with a fictional clinic timetable, not a clinical records system. It handles scheduling, not medical advice. Caller ID is not strong identity verification. Do not use real patient data.

- **Telephony:** Live calls need an upgraded Twilio account with ConversationRelay, signed HTTPS/WSS endpoints and a configured model. Two-way recovery also needs an SMS-capable number and consenting testers. Local tests do not verify carrier delivery, speech quality or call latency.
- **Data separation:** SMS defaults to mock. Use a fresh, dedicated SQLite volume for live SMS and seed only empty slots with `npm run seed:demo`. Never promote a rehearsal database.
- **Staff access:** The optional read-only `/dashboard/` is disabled until a password is set. Serve it over HTTPS. It masks caller numbers and omits SMS bodies and claim codes.
- **Languages:** English is the default. Tamil and Indian English are opt-in and require verification of both speech recognition and synthesis with the configured providers.

See [operations, privacy and cost controls](docs/operations.md) before enabling provider traffic. Keep credentials in a private environment file or secret manager.

---

Built for the **Twilio Voice AI Hackathon · Track 1** &nbsp;·&nbsp; [MIT licensed](LICENSE) &nbsp;·&nbsp; [Submission notes](docs/devpost.md)
