# Operations, safety, and submission audit

## Runtime and failure fallbacks

| Failure | Expected behavior / operator action |
|---|---|
| Invalid or missing Twilio signature | Reject the request; check the exact configured public HTTPS URL and webhook method/path. Do not enable signature bypass on a public deployment. |
| Relay disconnect, malformed frame, or caller interruption | End/ignore malformed work safely; abort the active turn on interrupt and discard stale model output. Caller can repeat the request or reach clinic staff. |
| Model unavailable or tool response invalid | The turn fails closed: no mutation without a valid proposal, verified exact read-back, and later explicit yes. Use `AGENT_MODE=mock` for a local presentation fallback. |
| Ambiguous date, time, caller intent, ownership, or consent | Ask one short clarifying question. Do not infer identity, permission, or clinical facts. |
| Slot was taken or state changed concurrently | SQLite constraints/transaction reject the losing write. Read the schedule again and offer another available slot or staff assistance. |
| SMS provider send fails | Appointment/waitlist transaction stays committed. Outbox row becomes `failed`, attempt count and a masked log event remain visible. Inspect health/outbox state and retry deliberately; do not repeat the appointment mutation. |
| Claim code wrong, sender mismatch, malformed, expired, or replayed | Do not book. An expired offer releases the hold and rolls forward to the next eligible caller. Tell the caller to contact staff if the next offer does not arrive. |
| Database unavailable or schedule viewer errors | Stop live calls; preserve the database and logs for diagnosis. Restore service before resuming. The schedule CLI is read-only and refreshes at its configured interval. |

`GET /healthz` provides basic application and outbox counts. It is not a substitute for database backups, provider dashboards, or a production-grade alerting system. M5 remains a single-instance hackathon build; process restarts invalidate outstanding in-memory confirmation challenges.

## Administrative-only privacy boundaries

- Collect only caller number from verified call context and the minimum administrative scheduling data needed: appointment type, time window, confirmation, and SMS consent.
- Do not ask for or store symptoms, diagnosis, medication, treatment, insurance, or other clinical details. Medical/triage questions are refused with a clinic-staff or appropriate-professional fallback.
- Do not record or print conversation transcripts. Call logs are structured event metadata. Phone numbers are masked in dispatcher logs; protect the SQLite file, which necessarily contains operational contact/schedule data and outbox message bodies.
- Waitlist messaging is opt-in. Use fictional or specifically consented test contacts for demos; get consent before adding any number to a live waitlist.
- Do not paste credentials, webhook signatures, message contents, claim codes, or personal contact data into tickets, public chat, screenshots, or source control.
- Keep production access limited to authorized clinic operators. Define retention, deletion, consent, and applicable privacy/legal obligations with the clinic before any real-patient use. The hackathon demo is not a clinical system or a compliance certification.

## Twilio cost and promotional-credit guardrails

- `SMS_MODE=mock` is the safe default and performs no network calls. Keep it for local setup, automated tests, and rehearsals.
- A real call or message may incur charges even when an account has trial or promotional credit. Credits, eligibility, country coverage, expiry, and rate limits are account-specific and can change; verify current terms in the Twilio Console rather than assuming a promo code applies.
- Use a dedicated demo number/project, a spending limit or alert if available, and verified test destinations. Check voice/SMS country permissions and the number's capabilities before recording.
- Set `SMS_MODE=twilio` only for a rehearsed live path. Keep message volume low; do not loop, load-test, or repeatedly send offers to real numbers.
- In trial accounts, destination verification, trial notices, and restrictions may affect what judges hear or receive. Test the exact numbers and countries in advance. Have the no-network simulator ready as fallback.
- The app's mock transport protects local runs, but `AGENT_MODE=gemini` or `AGENT_MODE=auto` with an OpenAI key can still incur model-provider charges. Use `AGENT_MODE=mock` when a deterministic zero-model-cost rehearsal is required.

## Language and provider verification

The guaranteed default is `DEFAULT_LANGUAGE=en`; the normal ConversationRelay speech locale remains `en-US`. `ENABLE_BILINGUAL_TAMIL` is false unless explicitly requested. Tamil (`ta-IN`) and Indian English (`en-IN`) are selectable with keypad 2 and 1 respectively only when `CONVERSATION_RELAY_BILINGUAL_VERIFIED=true` is also set by an operator after verifying **both** STT recognition and TTS voice support for both locales on the exact Twilio account/provider. Verify real language switching and pronunciation with a test call. Also configure the provider and voice profiles in the [launch guide](launch.md). These flags do not discover provider capabilities or automatically provision a voice. Judges should keep both variables unset/false to avoid unsupported-voice errors.

## Demo-number continuity: February 4–16, 2027

Keep the same demo number reachable throughout the judging window **Feb 4–16, 2027**:

- [ ] Assign an owner and backup who can access the Twilio project and deploy.
- [ ] Confirm number rental/ownership, voice and SMS capabilities, account status, payment method, and any trial/promo expiry extend beyond Feb 16, 2027.
- [ ] Keep the public hostname, TLS certificate, server process, and webhook routes stable; monitor `/healthz` and the provider console daily while judging is active.
- [ ] Rehearse an inbound call and a consented inbound `YES <code>` on Feb 3, then check the number at the start and end of each judging day.
- [ ] Keep a separate local mock walkthrough and a screen recording available if provider/network availability fails. Clearly label a mock as a simulation; never suggest it was a live call.
- [ ] Avoid rotating the public number or changing webhook URLs mid-review. If an emergency change is required, update and test both voice and messaging webhooks before announcing the new number.

## Credential handling and rotation

1. Keep `.env` out of Git. Use a secret manager/environment injection for `TWILIO_AUTH_TOKEN`, `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER`, and any model key. `.env.example` contains placeholders only.
2. Use separate development and demo Twilio projects/numbers where possible. Grant the smallest required access and do not expose credentials in browser code or screenshots.
3. If a secret appears in a commit, chat, recording, or log, treat it as compromised: revoke/rotate it immediately in the provider console, update the deployment secret, restart/redeploy, and verify webhook signatures/outbound delivery. Deleting the visible copy alone is insufficient.
4. For planned rotation, prepare the replacement secret securely, update the environment, restart, make a signed webhook and a low-volume test message, then revoke the old credential. Preserve the stable number and callback URLs.
5. Remove local `.env` and generated databases before sharing a workspace or public archive. Keep only `.env.example`; do not upload SQLite files, WAL/SHM sidecars, customer data, or provider exports.

## Submission audit checklist

- [ ] `npm ci` completes from the committed lockfile.
- [ ] `npm test` passes, including full call-to-cancellation-to-SMS-claim lifecycle coverage.
- [ ] `npx tsc --noEmit` passes.
- [ ] README commands, Mermaid diagram, architecture, judge guide, and all five judging criteria are current.
- [ ] Demo video is 2:45 target and strictly under 3:00; it starts on a live call, not a title slide.
- [ ] Final Git review uses `git status --short --untracked-files=all` and `git diff --check`; no `.env`, secrets, database, WAL/SHM, recordings, or unrelated artifacts are staged.
- [ ] Confirm `ENABLE_BILINGUAL_TAMIL=false` for judging unless provider verification was completed.
- [ ] Confirm the live demo number and account are available through Feb 16, 2027, and verify the judging window against the [official rules](https://twilio.devpost.com/rules). A local mock is not live judge access.
