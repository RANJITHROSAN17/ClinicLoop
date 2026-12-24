# ClinicLoop · launch and verification

**Track 1. Use only a fictional schedule and consenting testers.** Pick one live deployment path. The phone path is recommended because it demonstrates both voice and recovery by real SMS. The browser client is an optional voice-only alternative. A browser simulation alone is not a judge-accessible telephone line.

| Mode | Entry point | Providers | Storage |
|---|---|---|---|
| Free practice | `npm run preview`, port 3100 | Mock AI and SMS. Optional browser speech may use the browser vendor's services. | Separate in-memory database per practice WebSocket |
| Signed phone rehearsal | Number → POST `/voice` | Twilio ConversationRelay, Gemini, mock SMS | Dedicated persistent rehearsal DB |
| Two-phone demonstration | Number → POST `/voice` and `/sms/inbound` | Twilio ConversationRelay, Gemini, Twilio SMS | Fresh persistent live-demo DB |
| Browser voice | `/call/` → TwiML App → POST `/voice` | Twilio Voice JS SDK, ConversationRelay and Gemini, mock SMS only | Separate persistent voice-demo DB |

## 1. Prepare the account and service

This guide uses Gemini. Run `npm run check:model` first if you only have your model key and no Twilio number yet (one synthetic request; uses model quota). OpenAI is also supported: substitute `AGENT_MODE=openai`, `OPENAI_API_KEY`, `OPENAI_MODEL` and expect `openai` in health checks.

1. Use a dedicated upgraded Twilio project with ConversationRelay onboarding completed, an active Voice and two-way SMS number, and approved messaging routes to both testers. Confirm local messaging/registration requirements first. Put alerts on Twilio and Gemini spend.
2. Provision **one** always-on Node 22 service behind TLS, with a stable public origin, WebSocket upgrades and a persistent writable SQLite directory. Do not cache webhooks. Preserve each path, query and `X-Twilio-Signature` header. Allow long WebSockets and set the proxy idle timeout above 60 seconds. No URL prefixes. Do not use a public signature bypass.
3. Inject secrets using the host's secret manager. For a local container host, copy `.env.example` to `.env.production` (ignored by Git) and restrict file permissions. Set `NODE_ENV=production`, `AGENT_MODE=gemini`, `GEMINI_API_KEY`, `GEMINI_MODEL` (the exact function-calling model ID available in AI Studio), `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER` (E.164), `TWILIO_PUBLIC_BASE_URL=https://your-public-host`, `SKIP_TWILIO_SIGNATURE=false`, `ROLLING_DEMO_SLOTS=true`. Choose `SMS_MODE=mock` or `twilio` **before** startup. Set `DEMO_CALLERS` to the consenting phones during private testing. If using the dashboard set a unique high-entropy `DASHBOARD_PASSWORD`. Do not give dashboard credentials to callers.
4. For native Node deployment set `DATABASE_PATH` on the persistent volume; use `npm ci && npm run build` in the builder. Keep `package.json`, production dependencies, `dist`, `dashboard` and `call` in the runtime. From the app root run `node dist/db/seed.js --slots-only`, `node dist/cli/preflight.js`, then `node dist/server/http.js`. Native Node reads `.env` or injected environment variables, not `.env.production` automatically. Never run `npm run seed` on a live DB.

Or use Compose on a server with a reverse proxy to port 3000. It binds the port to host loopback and uses a named volume mounted at `/data`. For an external mount, grant UID 1000 write access. Use a different Compose project name per SMS environment; never convert a mock volume into a real SMS volume.

```sh
docker compose -p clinicloop-live build
docker compose -p clinicloop-live run --rm clinicloop node dist/db/seed.js --slots-only
docker compose -p clinicloop-live run --rm clinicloop node dist/cli/preflight.js
docker compose -p clinicloop-live up -d
docker compose -p clinicloop-live ps
```

## 2. Connect Twilio

- Configure inbound voice **POST** `https://YOUR_HOST/voice`. The server returns `<Connect><ConversationRelay>` with `wss://YOUR_HOST/relay`. Signatures are checked independently on the voice POST, Relay upgrade, SMS inbound and status POSTs.
- Configure incoming messaging **POST** `https://YOUR_HOST/sms/inbound`. Each live outbound message specifies `https://YOUR_HOST/sms/status`. Provider acceptance is not delivery. Check the Twilio console for delivery and carrier errors.
- Verify `/healthz` shows `gemini` and the intended SMS mode. The authenticated dashboard at `/dashboard/` uses username `clinic`. It polls every two seconds. Never expose the SQLite volume, secrets, recordings or raw webhook logs.
- **Optional, costs model tokens:** after deployment, `npm run preflight -- --providers` (compiled: `node dist/cli/preflight.js --providers`) checks the public health endpoint, reads the Twilio number or TwiML App configuration and runs one synthetic Gemini tool request. It does not send SMS or start calls. It cannot verify audio, WSS routing or delivery. Without the flag it is offline. Run on the deployed machine with its environment and volume.

### Browser voice instead of PSTN for a rehearsal

Create a **dedicated** TwiML App pointing exclusively to this service's POST `/voice`, with no fallback dialing or code honoring a user-supplied destination. Set `SMS_MODE=mock`, clear `DEMO_CALLERS`, and set `TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_TWIML_APP_SID` and a strong `BROWSER_CALL_PASSWORD` different from the dashboard secret. Keep all normal voice secrets and signed HTTPS. Open `/call/` as `judge` and allow microphone access. The SDK obtains a short-lived grant, not the API secret. The server assigns a new synthetic caller identity per token; book and cancel in the same session. These calls incur charges. Test with the actual browser and Twilio account before sharing. The PSTN number is the preferred submission access method.

### Judge access for the Devpost field (dial-in number and/or browser call)

One deployment cannot offer both live SMS and browser calling (the server enforces this), so pick a profile — Devpost accepts either access path:

| Profile | Key env | What judges get |
|---|---|---|
| Dial-in | `JUDGE_DIAL_IN_NUMBER=+...`, `SMS_MODE=twilio`, `TWILIO_FROM_NUMBER` = the same number | The number to call; voice + real SMS offers |
| Browser | `SMS_MODE=mock`, `BROWSER_CALL_PASSWORD` (16+ chars, different from the dashboard), `TWILIO_API_KEY_SID`/`TWILIO_API_KEY_SECRET`, `TWILIO_TWIML_APP_SID` | The `/call/` link + `judge` credentials; voice only, SMS simulated |

1. Twilio console — dial-in profile: point the number's **Voice** webhook to POST `https://YOUR_HOST/voice` and its **Messaging** webhook to POST `https://YOUR_HOST/sms/inbound`. Browser profile: create a dedicated TwiML App whose Voice URL is POST `https://YOUR_HOST/voice`, with no fallback URL.
2. Set the profile env (see `.env.example`), seed, and start the service.
3. Run `npm run preflight -- --providers` on the deployed machine — it verifies `/healthz` and that the Twilio number/TwiML App webhooks match this origin.
4. Run `npm run judge-access -- --check` to validate the judge-access config (it never prints the password), then `npm run judge-access` to print the exact paste-ready text for Devpost's private phone/trigger field. Paste that output only into the private field — never commit it. To offer both paths, run it once per deployment and combine the lines.
5. Before submitting: clear `DEMO_CALLERS` (an allowlist rejects judges calling from unlisted numbers), confirm `SMS_MODE` matches the profile, keep the number and backend funded and running through judging, and rotate `BROWSER_CALL_PASSWORD` after the event.

### Tamil (optional, not enabled by default)

Use **only** after confirming the exact Relay STT provider, TTS provider and voice for each of `ta-IN` and `en-IN` with the account. Set all six `TAMIL_*` and `INDIAN_ENGLISH_*` settings, `ENABLE_BILINGUAL_TAMIL=true` and `CONVERSATION_RELAY_BILINGUAL_VERIFIED=true`. The initial greeting is English. Press 2 for Tamil, 1 for Indian English. Switching invalidates pending actions. Check pronunciation, both confirmation and refusal, and fallback errors with a Tamil speaker. Some operational errors and SMS remain English. Disable the flags if not verified. Gnani is not on this Relay path: using it as a speech provider would require a separately validated streaming adapter, codec and interruption tests. Do not put Gnani credentials into Twilio settings.

## 3. Record evidence before releasing

Use two consenting phones A and B. Record only redacted results, not full numbers, codes, credentials or transcripts.

| Check | Acceptance criterion |
|---|---|
| Voice and AI | A hears the AI greeting; no Twilio debugger errors. Request a consultation tomorrow. Compare the read-back with the clinic-local schedule. |
| Interruption | Interrupt with “Actually, next week.” A bare yes after an interruption cannot commit the previous change. Corrected selection is read back before booking. |
| Recovery | A books. B enrolls with SMS consent for the same type and full window. A cancels. Only B receives the offer. B replies `YES` plus the actual code. Slot returns to booked and recovered count increases once. |
| Earlier appointment | With three consenting test phones, A books tomorrow morning, B books the following morning. Enroll B then C for both times with explicit consent. A cancels by calling. Verify both times in B’s offer, reject YES on a MOVE offer, then send MOVE with the actual code. B must have one booking. Only C receives the second offer. C accepts with YES and its own code. Expect one move and one recovery, not two recoveries. |
| Decline | In a fresh scenario have B reply PASS plus the code. C receives the first opening immediately. B retains the original visit. Verify opt-out behavior separately with your messaging provider. |
| Reschedule | Move a booking and check both slots. A rejection must not modify either slot. |
| Silence and scope | Wait for the 40-second reminder and a further 20 seconds for closing. Ask a medical question separately: no clinical recommendation. |
| Latency | On ten turns measure end of speech to first **audible** response and time to useful result, including corrections. Report median and slowest. Dashboard server elapsed time excludes speech recognition, network and TTS. |
| Availability | Restart once, verify bookings persist, HTTPS and WSS reconnect and the worker resumes. Check inventory, spend and messaging daily during judging. |

The default demo limits are four concurrent sockets, 30 calls/hour, six per number/hour, 30 model turns/call, a five-minute timer before closing and 40 outbound SMS attempts per UTC day. These are application safeguards, **not a billing guarantee**: inbound calls, messaging segments, connection setup, model usage and other provider charges are separate. Adjust before judging. A caller allowlist blocks unknown judges; remove it only when ready for controlled public access. Never enable signature bypass for a hosted call.
