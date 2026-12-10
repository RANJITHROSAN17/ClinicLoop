# ClinicLoop

**ClinicLoop is a phone-first administrative assistant for small clinics.** Patients can check availability, book, reschedule, or cancel appointments by phone; an eligible, consenting waitlisted patient can claim a newly released slot by SMS. Every change is checked and confirmed before it is committed.

Small clinics often handle scheduling between other front-desk tasks. ClinicLoop demonstrates a lower-friction phone workflow while keeping the schedule deterministic, auditable, and under clinic control. It does **not** provide medical advice or collect symptoms.

> **Demo safety:** English is the guaranteed language. SMS defaults to `mock` and makes no network calls. Use fictional/test data locally; enable real Twilio traffic only intentionally.

## What a judge can see

1. A caller requests a schedule change; ClinicLoop reads back the exact action, type, and clinic-local time.
2. Nothing changes until the caller confirms on a later turn. Interruptions cancel stale assistant work.
3. A cancellation may hold the released slot and queue a one-time SMS offer for the oldest eligible waitlist caller.
4. A signed reply `YES <code>` atomically claims the held slot. A wrong sender, invalid/expired code, replay, or concurrent loser cannot book it.
5. If SMS delivery fails, the appointment transaction remains committed and the outbox records the failure for follow-up.

## Architecture

```mermaid
flowchart LR
  Caller[Patient phone] <-->|Voice / ConversationRelay| Twilio[Twilio Voice + Relay]
  Caller <-->|SMS YES code| TwilioSMS[Twilio Messaging]
  Twilio -->|POST /voice| App[Express app]
  Twilio <-->|WSS /relay| Agent[Relay handler + safe orchestrator]
  App -->|signature-validated SMS webhook| Hook[POST /sms/inbound]
  Agent --> Tools[Strict tool registry]
  Tools --> Domain[Scheduling + waitlist domain]
  Hook --> Domain
  Domain -->|SQLite transaction| DB[(SQLite schedule + offers + outbox)]
  DB --> Outbox[Idempotent outbox dispatcher]
  Outbox --> Mock[Mock SMS: no network]
  Outbox -->|SMS_MODE=twilio only| TwilioSMS
  Agent --> Model[Provider interface: mock or configured OpenAI]
```

- **Voice:** Express validates Twilio signatures; ConversationRelay transports turns over WebSocket. The orchestrator gates database writes behind a separate explicit confirmation turn.
- **Scheduling:** TypeScript domain services validate the action; SQLite transactions and constraints protect slot/appointment/waitlist state.
- **Messaging:** `sms_outbox` is committed with the domain operation and dispatched afterward. Waitlist claim-code hashes—not a plaintext claim-code column—are stored on offers.
- **Privacy:** Call logs contain minimal structured event metadata, not voice transcripts or symptom details. See [architecture](docs/architecture.md) and [operations](docs/operations.md).

## Prerequisites

- Node.js 20 or newer and npm
- For local development: no Twilio account and no OpenAI key required; mock providers are available.
- For a live phone demo: a public HTTPS/WSS endpoint, a Twilio Voice- and SMS-capable number, and credentials supplied through environment variables. A configured model key is optional and may incur separate model costs.

## Local setup, seed, and simulator

From the repository root:

```bash
npm ci
cp .env.example .env
```

Keep these local-demo values in `.env`:

```dotenv
NODE_ENV=development
SKIP_TWILIO_SIGNATURE=true
AGENT_MODE=mock
SMS_MODE=mock
ENABLE_BILINGUAL_TAMIL=false
```

`DEFAULT_LANGUAGE='en'` is a code-level guaranteed English default; it is not an operator override. Optional Tamil/Indian-English mode remains off unless explicitly opted in and provider support is verified. Local mock SMS never calls Twilio.

Seed fictional future slots and sample bookings (safe to repeat):

```bash
npm run seed
```

Start the server in **Terminal 1**:

```bash
npm run start
```

Watch the schedule and waitlist in **Terminal 2**:

```bash
npm run schedule -- --watch
```

Run the local WebSocket call simulation in **Terminal 3**:

```bash
npm run simulator -- --url ws://127.0.0.1:3000/relay
```

The simulator performs a booking and cancellation flow over a local WebSocket. It does not place a phone call. With mock SMS enabled, messages are recorded in memory and no network request or Twilio charge occurs. Use `Ctrl+C` to stop the server and viewer. To change the database, set `DATABASE_PATH` in `.env` before seeding and starting all terminals.

Run checks:

```bash
npm test
npx tsc --noEmit
```

Continuous integration (`.github/workflows/ci.yml`) runs the same two checks after `npm ci` on every push and pull request, using the mock defaults — no secrets required.

## Twilio Voice + SMS setup

Only use real credentials in a private environment file or secret manager—never commit them.

1. Deploy the app at a stable public HTTPS origin and set `TWILIO_PUBLIC_BASE_URL` to that origin. The matching Relay connection uses WSS.
2. Configure a Voice- and SMS-capable Twilio number. In the number's **Voice** configuration, set the incoming-call webhook to `POST https://YOUR_HOST/voice`.
3. In the number's **Messaging** configuration, set the incoming-message webhook to `POST https://YOUR_HOST/sms/inbound`.
4. Set `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID`, and `TWILIO_FROM_NUMBER` in the runtime secret store. Set `SMS_MODE=twilio` to enable outbound SMS, and keep `SKIP_TWILIO_SIGNATURE=false`.
5. Set `NODE_ENV=production`, use HTTPS/WSS, and verify `/healthz`. The app derives the Relay WSS URL from the configured public base URL and validates signed voice, Relay, and inbound SMS requests.
6. Make a test call and test inbound SMS using consented, verified test numbers. Confirm the caller has explicitly consented to receive a waitlist offer before relying on it.

Local phone simulation does not test Twilio's account-level STT/TTS provisioning. **Keep `DEFAULT_LANGUAGE=en`, Relay at its known-safe English locale, and `ENABLE_BILINGUAL_TAMIL=false` for judging.** Tamil (`ta-IN`) and Indian English (`en-IN`) must not be enabled until the exact ConversationRelay speech-to-text and text-to-speech providers/voices are verified for both locales end to end. See [operations](docs/operations.md).

## Judge test guide

### Zero-charge local review

1. Follow local setup; keep `AGENT_MODE=mock`, `SMS_MODE=mock`, and `ENABLE_BILINGUAL_TAMIL=false`.
2. Run the schedule viewer and local simulator side by side.
3. Observe the pending read-back before confirmation, then the committed appointment/cancellation and queued waitlist offer.
4. Run `npm test` and `npx tsc --noEmit` to review integration coverage and types.

### Live judge call (only after deployment checks)

1. Keep the schedule viewer on the same configured database as the server.
2. Call the published demo number and request a booking. Interrupt once to demonstrate barge-in; verify no change occurs until the exact read-back is explicitly confirmed.
3. Cancel a demo appointment. Show the slot become held and the consenting waitlist number receive `YES <code>`.
4. From that waitlisted test phone, reply with the code. Show the appointment and waitlist status update on the next schedule refresh; show the confirmation text.
5. Ask for medical advice; ClinicLoop should refuse and direct the caller to clinic staff or an appropriate medical professional.

For test cases around invalid senders, expiry/rollover, replay, concurrency, and provider failures, use the automated integration suite rather than sending unexpected texts to a live demo number.

## Hackathon judging criteria

| Criterion | ClinicLoop evidence |
|---|---|
| **Technology** | TypeScript/ESM, Twilio ConversationRelay, signed webhooks, strict tool schemas, OpenAI/mock provider boundary, SQLite transactions, and idempotent outbox dispatch. |
| **Design** | Phone-first natural turns, interrupt handling, concise exact read-back, explicit confirmation gate, live schedule viewer, and actionable SMS handoff. |
| **Impact** | Gives small-clinic front desks a practical way to handle routine scheduling and cancellations while keeping a human fallback for clinical or uncertain requests. |
| **Innovation** | Connects a released slot to an opt-in waitlist through a one-time, sender-bound SMS claim, with expiry rollover and concurrency-safe booking. |
| **Presentation** | A 2:45 live-first demo, zero-charge local simulator, visible schedule changes, and clear safety/privacy boundaries; see [demo script](docs/demo-script.md). |

## More

- [Architecture and safety model](docs/architecture.md)
- [Timed 2:45 demo script](docs/demo-script.md)
- [Operations, costs, privacy, and submission audit](docs/operations.md)

## License

MIT. See [`LICENSE`](LICENSE).
