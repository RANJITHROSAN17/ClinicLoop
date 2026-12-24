# ClinicLoop — 2:45 judge demo script

**Runtime:** 2 minutes 45 seconds (15-second buffer under the 3:00 cap). Start with the call already ringing; do not open on a slide. Use a prepared demo database, a consenting/verified waitlist test phone, and the same database in the schedule viewer and app. Keep `ENABLE_BILINGUAL_TAMIL=false` for the demo.

| Time | Screen actions | Spoken narration |
|---|---|---|
| **0:00–0:15** | Start on the incoming call screen beside the authenticated `/dashboard/` open to the intended date. Answer immediately. Keep the live schedule visible in a split screen. | “This is ClinicLoop: a patient calls, and the clinic schedule is already live beside us. I’ll make one routine change and show exactly what the system commits.” |
| **0:15–1:15** | **0:15–0:30:** Ask to book a general consultation. Let the assistant begin the read-back, then interrupt: “Sorry—make that next week.” Show the old response stop and the new turn begin. **0:30–0:45:** Ask for the next available slot. Let it read the exact day, local time, and type. Say “yes” only after the read-back; show the appointment appear in the watcher. **0:45–1:15:** Ask to cancel that appointment. Let the assistant read it back, then explicitly confirm. Show the slot change to held, an active waitlist offer appear, and the offer text arrive on the consenting test phone. | “I can interrupt naturally; the stale answer is discarded. Before a write, ClinicLoop reads back the exact slot and waits for a separate yes. Now I’m cancelling—and confirming that exact cancellation. The appointment is cancelled, the released time is held for one eligible waitlisted caller, and the offer is sent by SMS.” |
| **1:15–2:00** | **1:15–1:35:** On the waitlisted test phone, show the received `YES <code>` prompt and reply with the one-time code. **1:35–1:48:** Keep the schedule viewer in frame as it refreshes: held becomes booked; waitlist entry becomes booked; confirmation text appears. **1:48–2:00:** Call back from the receiving phone. Ask “Did my booking go through?” Show the same appointment time. | “The code is tied to this sender and expires. One transaction claims the slot and updates the waitlist; a second simultaneous reply cannot book it again. Here is the confirmation. A caller can check the schedule again without reading a confirmation text.” |
| **2:00–2:45** | **2:00–2:15:** Show the architecture diagram briefly, then point to signed webhooks, strict tool/domain boundary, SQLite transaction, and outbox. **2:15–2:28:** Run `npm run verify:twilio` on screen — the signed-webhook checks pass live — without showing the environment file. **2:28–2:38:** Show the public product site and the “For judges” page. **2:38–2:45:** Return to the schedule and end on the completed booking. | “Underneath, signed Twilio webhooks feed a constrained voice workflow; deterministic TypeScript and SQLite own every write. SMS is outbox-backed, retries are visible, and delivery failure never rolls back an appointment. The whole integration verifies offline with one command. Everything is open source, and the judge guide on the site has the full test script. We built this for small clinics: less manual scheduling churn, with human care decisions always left to people.” |

## Pre-roll checklist (not part of the 2:45 runtime)

- [ ] Verify the live Twilio number is active, funded, voice/SMS capable, and routed to the current public URL.
- [ ] Use only demo/test numbers with documented SMS consent; never use actual patient data.
- [ ] Use a dedicated database and `npm run seed:demo` (slots only). Enroll a different consenting caller for the matching type and full window. Never switch a mock database to live sending.
- [ ] Open the schedule viewer against the exact same database as the server.
- [ ] Confirm `SMS_MODE=twilio` only if explicitly recording the real SMS path; otherwise record with mocks and describe them as simulated.
- [ ] Make one rehearsal call, verify audio/Relay and inbound SMS, then restart/reset into the desired opening state.
- [ ] Keep Relay language English and `ENABLE_BILINGUAL_TAMIL=false` unless both locale STT/TTS paths have been verified on this account.
- [ ] Start recording with the caller already on-screen; close secret-bearing terminals and notifications.

## Editing notes

Keep the full video below 3:00. If a provider delay occurs, cut the dead air—do not skip the confirmation gate, consent, or the actual outcome. The schedule viewer refreshes at its configured interval (2 seconds by default); narrate the database transaction as atomic and show the next refresh rather than implying a browser push event.

## Stronger alternative: three consenting phones, same 2:45 limit

Use only after a successful [live acceptance run](launch.md#3-record-evidence-before-releasing). For practice, `npm run judge` then `http://localhost:3200/?chain=1` uses simulated phones, not a submission endpoint. For the real video, stage A tomorrow, B one day later and both B and C opted in, in that order, for the same service and both complete times. Protect identities and blur claim codes.

| Time | Show and say |
|---|---|
| 0:00–0:35 | Start on a live Twilio call: “I need to cancel tomorrow’s appointment.” Interrupt the read-back, show the unchanged schedule, request cancellation again and confirm. |
| 0:35–1:10 | Show B’s actual offer displaying both times. Call back as B: “Am I still booked?” Let the assistant distinguish the booked time from the hold. “B has an appointment, but would like to come sooner. Their original booking stays safe until they explicitly agree.” Reply `MOVE` with B’s code. |
| 1:10–1:45 | Show B booked earlier and the old time held for C. C replies `YES` with C’s code. Show both bookings. If B passes instead, show only the actual outcome. |
| 1:45–2:20 | “One visit moved earlier. One new booking. We count these separately.” Show the actual timestamps and metrics. Explain how ConversationRelay, the AI read tools, confirmation and a SQLite transaction connect to Twilio Messaging. |
| 2:20–2:45 | Show the public repository, explain the fictional-data limitation and end on the schedule. Put judge access details in the submission, never provider credentials. |
