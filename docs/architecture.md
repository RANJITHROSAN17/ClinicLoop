# ClinicLoop architecture

## System at a glance

```mermaid
flowchart LR
  Patient[Caller / waitlisted patient] <-->|Voice| Voice[Twilio Voice]
  Patient <-->|SMS| Msg[Twilio Messaging]
  Voice -->|POST /voice| Web[Express + signature validation]
  Web -->|TwiML / WSS URL| Relay[ConversationRelay]
  Relay <-->|setup, prompt, interrupt, text| Handler[Relay handler]
  Handler --> Orchestrator[Turn orchestrator]
  Orchestrator <--> Provider[LLM provider interface<br/>mock or configured OpenAI]
  Orchestrator --> Registry[Strict tool registry]
  Registry --> Domain[SchedulingService]
  Msg -->|signed POST /sms/inbound| SmsHook[SMS webhook]
  SmsHook --> Domain
  Domain -->|immediate SQLite transactions| SQLite[(Slots, appointments,<br/>waitlist, offers, sms_outbox)]
  SQLite --> Outbox[Idempotent outbox dispatcher]
  Outbox --> Mock[Mock transport<br/>no network]
  Outbox -->|SMS_MODE=twilio only| Msg
  SQLite --> Viewer[--watch schedule viewer]
```

The product is intentionally split into a conversational boundary and a deterministic administrative core. The model can request read tools or propose an action; validated domain code owns state changes.

## Call and confirmation sequence

1. Twilio sends a signed call webhook to `POST /voice`. The app validates the signature against `TWILIO_PUBLIC_BASE_URL` and returns ConversationRelay TwiML with the configured WSS endpoint.
2. The Relay handler validates frames and provides a server-derived caller identity to the orchestrator. The model cannot supply or override the trusted phone number.
3. The orchestrator checks administrative scope and caller-owned records. It stages one proposal, gets the exact appointment details from the database, reads them back, and asks for a clear yes/no.
4. The first turn does not write. A later explicit affirmative turn is required. The server issues a short-lived, single-use challenge bound to caller, action, and exact target, then calls the scheduling service.
5. Booking/rescheduling/cancellation and the associated waitlist handoff run through SQLite immediate transactions and database constraints. A released future slot is held for at most one active offer. Candidate selection is FIFO among opted-in entries whose appointment type and time window match.
6. Confirmation and offer messages are idempotently recorded in `sms_outbox` after the domain transaction. The dispatcher claims rows with a lease, tracks attempts, masks phone numbers in logs, and does not reverse a committed appointment if a send fails.

## SMS claim sequence

1. The signed Twilio inbound webhook at `POST /sms/inbound` reads `From`, `Body`, and the provider message identifier. It accepts only case-insensitive, whitespace-tolerant `YES <8-hex-code>` messages.
2. The sender must match the E.164 phone on the offer. The service compares the submitted code hash, expiry, and held-slot state inside the claim transaction.
3. The winning transaction books the slot, marks the offer accepted, and marks the waitlist entry booked. SQLite serializes competing writers and the active appointment index permits only one winner.
4. A stable idempotency key queues the confirmation SMS. Replays, invalid codes, wrong senders, expired offers, and concurrent losers do not create a second booking. Expiry releases the hold and atomically offers the slot to the next eligible caller.

## Components and data

| Component | Responsibility |
|---|---|
| Express / `src/server` | HTTP routes, TwiML, WebSocket lifecycle, public-origin signature checks, and inbound SMS validation. |
| `src/agent` | Safe prompt, provider adapter, turn orchestration, confirmation gate, interruption cancellation, and concise responses. |
| `src/tools` | Strict model-facing schemas and a trusted server context for caller identity. |
| `src/domain` | E.164/time validation, short-lived confirmation challenges, scheduling, waitlist selection, expiry, and transactional state changes. |
| `src/services/outbox.ts` | Post-commit dispatch, lease/idempotency handling, retry visibility, and failure isolation. |
| SQLite | UTC slots and appointment history, consented waitlist entries, active offers, and outbox status. |
| `src/cli/schedule.ts` | Read-only terminal schedule/waitlist view, masking caller numbers and refreshing on `--watch`. |

The waitlist offer row holds a SHA-256 claim-code hash. The SMS body must contain the human-readable one-time code to support the reply flow, so the message itself is retained in the outbox under the application's database access controls. Do not expose database files or outbox contents publicly.

## Runtime tuning and reliability

- **SQLite:** file databases open with `foreign_keys = ON`, `busy_timeout = 5000`, `journal_mode = WAL`, and `synchronous = NORMAL` (the standard WAL pairing: committed transactions stay durable with far fewer fsyncs than the `FULL` default).
- **Prepared statements:** hot read paths — per-frame call logging, per-turn slot/appointment lookups, outbox dispatch, and `/healthz` counts — compile each SQL text once per database through `src/db/statements.ts` and reuse the statement. Write paths that execute once per user mutation keep inline `prepare()` calls inside their transactions for readability; their cost is dominated by the transaction itself.
- **Index coverage:** the hot queries for availability search, waitlist FIFO matching, and caller-owned appointments are asserted against their `EXPLAIN QUERY PLAN` output in `tests/db-tuning.test.ts`, so a future schema change cannot silently drop an index.
- **WebSocket keepalive:** each Relay connection is pinged every 30 seconds; a connection that misses two pings is terminated, and timers are cleared on socket close and server close so no interval outlives its connection.
- **Provider timeouts:** a real Twilio SMS request is capped at 20 seconds so a hung provider cannot stall the outbox loop or the caller's turn. A timed-out send is recorded as a failed attempt and is never auto-resent, protecting against duplicate messages; reconcile deliberately per the operations checklist.
- **Formatting:** `Intl.DateTimeFormat` instances for clinic-local read-backs and SMS bodies are constructed once per process rather than per message.
- **Continuous integration:** `.github/workflows/ci.yml` runs `npm ci`, `npx tsc --noEmit`, and `npm test` on every push and pull request using mock providers — no secrets and no network calls to Twilio or OpenAI.

## Trust, privacy, and safety boundaries

- The model is not the source of truth for caller identity, availability, appointment IDs, confirmations, or successful writes.
- Writes require an exact read-back and a later affirmative turn. Interruptions discard late model results.
- Tool contracts reject unknown fields; callers cannot pass symptoms or a phone number as mutation arguments.
- Medical advice, triage, medication, and diagnosis are out of scope. The deterministic guardrail refuses these requests and points to clinic staff or an appropriate medical professional.
- The app avoids transcript logging. Call logs contain event metadata only; operational logs mask phone numbers and do not print claim codes or message bodies.
- SMS delivery mode is `mock` by default and has no network path. Real SMS requires explicit `SMS_MODE=twilio` plus configured Twilio secrets.
- Twilio signatures are validated using the configured public base URL, not an untrusted Host header. Signature bypass is for local development only and is rejected in production.

## Language configuration

`src/config/languages.ts` guarantees `DEFAULT_LANGUAGE='en'` and the known-safe ConversationRelay default `en-US`. `ENABLE_BILINGUAL_TAMIL` is false unless explicitly set to true. Bilingual prompts require a second explicit operator attestation (`CONVERSATION_RELAY_BILINGUAL_VERIFIED=true`) after verifying both STT and TTS provider support for `ta-IN` and `en-IN`. The application does not infer provider support or silently change the Relay speech locale. Keep both flags off for judges unless a real end-to-end voice test has passed on the exact account and voices.

## Known deployment limits

- This is a single-instance hackathon implementation. Confirmation challenges are process-local and expire on restart; run one app instance for the demo.
- SQLite is suitable for this controlled demo, not an assumption of multi-region/large-clinic scale.
- Twilio, public tunnel, and optional model availability are external dependencies. The local mock simulator is the no-network fallback.
- `npm test` exercises isolated local databases; use the operations checklist before any live call or SMS demo.
