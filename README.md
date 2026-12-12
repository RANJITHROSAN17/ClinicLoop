# ClinicLoop

[MIT license](LICENSE) · Twilio Voice AI Hackathon · Track 1

**Try the fictional walkthrough:** `npm ci` then `npm run preview`. Open the preview on port 3100. Choose **Simulate call → Confirm cancellation → Simulate SMS reply**. The first appointment changes from booked to held to booked by another caller. Choose **Try your own request** to type a different turn, interrupt or reject the proposal. Each practice WebSocket gets its own in-memory schedule. This is a simulation, **not** a live phone call or a judge dial-in endpoint. It never opens your configured database, sends a message or uses a model key. Optional browser speech may be processed by your browser vendor.

[Launch guide and acceptance tests](docs/launch.md) · [Devpost draft](docs/devpost.md) · [Demo script](docs/demo-script.md)

`npm run verify` runs type checking, production compilation, tests and the production dependency audit. `npm run preflight` checks the configured release environment and schedule without placing a call.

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
  Agent --> Model[Provider interface: mock, Gemini or OpenAI]
```

- **Voice:** Express validates Twilio signatures; ConversationRelay transports turns over WebSocket. The orchestrator gates database writes behind a separate explicit confirmation turn.
- **Scheduling:** TypeScript domain services validate the action; SQLite transactions and constraints protect slot/appointment/waitlist state.
- **Messaging:** `sms_outbox` is committed with the domain operation and dispatched afterward. Waitlist claim-code hashes—not a plaintext claim-code column—are stored on offers.
- **Privacy:** Call logs contain minimal structured event metadata, not voice transcripts or symptom details. See [architecture](docs/architecture.md) and [operations](docs/operations.md).

## Prerequisites

- Node.js 22 and npm
- For local development: no Twilio account or model key required; mock providers are available.
- For a live phone demo: a public HTTPS/WSS endpoint, a Twilio Voice- and SMS-capable number, and credentials supplied through environment variables. Production requires an explicit live provider (Gemini or OpenAI). Model quotas and charges are separate.

## Test Gemini before setting up a phone number

Run `npm ci` with Node 22. If you have no `.env`, copy `.env.example` to `.env` once. Edit it privately: set `AGENT_MODE=gemini`, `GEMINI_API_KEY` and `GEMINI_MODEL` (the exact ID of a streaming model supporting function calls from your Google AI Studio project). Keep `SMS_MODE=mock`. Do not paste your key into chat, source files, logs or screenshots. No OpenAI key is needed.

Run `npm run check:model` to send one synthetic availability query to the configured AI. This uses model quota but does not start Twilio, access the schedule, or send SMS. Expect `gemini returned check_slots` and a timing. An error may indicate a model/permission issue, quota limit or unsupported tool request. The server does not switch to a different provider on errors. For the interactive mock preview use `npm run preview`; the preview never sends prompts to Gemini. Use only fictional details for API testing.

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

Continuous integration (`.github/workflows/ci.yml`) runs the production build and these checks after `npm ci` on every push and pull request, using the mock defaults — no secrets required.

## Read-only operations dashboard

On the normal application server, set `DASHBOARD_PASSWORD` to a strong random secret (16+ characters) and open `/dashboard/` over HTTPS with Basic username `clinic`. The route is disabled without the secret. This is **not** the preview server: it polls the app database every two seconds and has no simulator buttons. Keep it private. It shows up to 300 upcoming slots and 300 active waitlist entries, the all-time count of accepted offers, the last 40 operational events and the last observed server turn time (not handset latency). No SMS bodies, claim codes or full numbers are exposed. Use the dashboard or the CLI to watch changes.

## Twilio Voice + SMS setup

Use an upgraded Twilio account with ConversationRelay enabled. Keep signature checks on for all public traffic. Deploy one always-on Node.js 22 instance with persistent SQLite storage, HTTPS and WebSocket upgrades. Supply environment settings privately **before** startup:

- `NODE_ENV=production`, `AGENT_MODE=gemini`, `GEMINI_API_KEY` and `GEMINI_MODEL`. Alternatively use `AGENT_MODE=openai`, `OPENAI_API_KEY` and `OPENAI_MODEL`.
- Use `SMS_MODE=mock` for initial voice checks. Use `SMS_MODE=twilio` only with consenting test participants. **Choose a fresh, dedicated `DATABASE_PATH` for each transport.** A file is pinned to its SMS mode. Live startup rejects unmarked legacy files containing contacts or outbox rows. Do not remove the marker or promote a mock database.
- For a separate live demo, use `npm run seed:demo` (slots only, no contacts) rather than `npm run seed`. `ROLLING_DEMO_SLOTS=true` replenishes the next 30 days on startup and hourly without overwriting bookings. This is a fictional timetable, not a clinic integration.
- Build with `npm ci && npm run build` and run `npm run start:prod` from the repository root. Ship `dist/`, `dashboard/`, package manifests and production dependencies. The compiled slots-only command is `node dist/db/seed.js --slots-only`.


Only use real credentials in a private environment file or secret manager—never commit them.

1. Deploy the app at a stable public HTTPS origin and set `TWILIO_PUBLIC_BASE_URL` to that origin. The matching Relay connection uses WSS.
2. Configure a Voice- and SMS-capable Twilio number. In the number's **Voice** configuration, set the incoming-call webhook to `POST https://YOUR_HOST/voice`.
3. In the number's **Messaging** configuration, set the incoming-message webhook to `POST https://YOUR_HOST/sms/inbound`. The outbound transport requests signed delivery callbacks at `POST /sms/status`; expose that route too. Provider acceptance is not proof of delivery.
4. Set `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID`, and `TWILIO_FROM_NUMBER` in the runtime secret store. Set `SMS_MODE=twilio` to enable outbound SMS, and keep `SKIP_TWILIO_SIGNATURE=false`.
5. Set `NODE_ENV=production`, use HTTPS/WSS, and verify `/healthz`. The app derives the Relay WSS URL from the configured public base URL and validates signed voice, Relay, and inbound SMS requests.
6. With two consenting phones, use A to book a demo slot. From B, request an SMS waitlist for the same type and a window covering the entire slot, explicitly opt in and confirm. Have A cancel and confirm. Check that B receives the offer, then reply from B with the exact `YES <code>` and verify the slot changes owner. Also rehearse an unanswered offer. Never use actual patient data.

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
| **Technology** | TypeScript/ESM, Twilio ConversationRelay, signed webhooks, strict tool schemas, Gemini/OpenAI/mock provider boundary, SQLite transactions, and idempotent outbox dispatch. |
| **Design** | Phone-first natural turns, interrupt handling, concise exact read-back, explicit confirmation gate, live schedule viewer, and actionable SMS handoff. |
| **Impact** | Gives small-clinic front desks a practical way to handle routine scheduling and cancellations while keeping a human fallback for clinical or uncertain requests. |
| **Innovation** | Connects a released slot to an opt-in waitlist through a one-time, sender-bound SMS claim, with expiry rollover and concurrency-safe booking. |
| **Presentation** | A 2:45 live-first demo plan, zero-charge local simulator, visible schedule changes, and clear safety/privacy boundaries; see [demo script](docs/demo-script.md). |

## More

- [Architecture and safety model](docs/architecture.md)
- [Timed 2:45 demo script](docs/demo-script.md)
- [Operations, costs, privacy, and submission audit](docs/operations.md)

## License

MIT. See [`LICENSE`](LICENSE).
