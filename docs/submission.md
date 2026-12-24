# ClinicLoop · Track 1 submission kit

**Positioning:** When a shift changes, a caller can cancel by voice. Someone waiting can move earlier without losing their existing appointment, and the clinic can offer that freed time to a third person. No patient app or extra account is needed.

**Current boundary:** The repository includes a ConversationRelay implementation, local tests, and a fictional rehearsal. This is not a deployed clinical service. No real call, carrier delivery, live phone number, public YouTube upload or outcome study is represented by these files.

## Deliverables

| Devpost item | Material | Release condition |
|---|---|---|
| Working voice agent | [Run locally](../README.md#windows-quick-start) · [Deploy and test](launch.md) | Verify external dialing, WSS, model, speech, interruption and the resulting write on the deployed revision. |
| Written description | [Paste-ready copy](devpost.md) | Edit for the exact provider and features demonstrated. Do not paste the owner checklist. |
| Public source and license | [GitHub](https://github.com/RANJITHROSAN17/ClinicLoop) · [MIT](../LICENSE) | Confirm the submitted revision is public and the license badge is visible while signed out. |
| Public video, strictly under 3:00 | [Shot list](demo-script.md) · [50-second silent rehearsal](assets/rehearsal.mp4) | Record a real call in the first 10–15 seconds. Rehearsal uses fictional UI frames, not phone audio. Do not submit it as live evidence. Upload the live edit to public YouTube and check playback signed out. |
| Testing access | Copy the instructions below **after** supplying the tested number | Dial from an unrelated phone. Confirm funding and availability throughout judging. Pages, localhost and the private dashboard are not judge access. |
| Optional architecture | [Voice, model, storage and SMS diagram](architecture.md) · [Printable guide](assets/field-guide.pdf) | Match the diagram to the deployed path. |

## Judge testing access — fill in privately in Devpost

Generate the exact private-field text with `npm run judge-access` on the deployed environment (see [launch.md](launch.md#judge-access-for-the-devpost-field-dial-in-number-andor-browser-call)); hand-fill the placeholders below only if you are not using it.

> Call **[tested international number]** from a phone with caller ID enabled. English; clinic times are in India time. No login for the phone route. This is a fictional scheduling demo. Use no patient or medical information. Normal call and text charges may apply. **[State supported dialing and messaging regions and whether SMS is live.]**
>
> 1. Ask “What general consultations are open tomorrow morning?” Choose an offered time. Interrupt the read-back with “Actually, can we do the following morning?” Confirm only after hearing the corrected time.
> 2. Say “Check my schedule.” Verify the booked time. Hang up and call back from the same number if you want to test persistence.
> 3. Say “Cancel my appointment.” First say “No.” Check your schedule. Ask again, then say “Yes” after the full read-back to clean up. The booking should now be gone.
> 4. Optional with a second consenting phone: **before step 3**, call from B and ask to join the SMS waitlist for a general consultation covering the booked time. Give explicit SMS consent and confirm the exact window. When A cancels, if B is next eligible, reply from B using the exact code in the offer. A new booking uses YES. MOVE changes a later visit. PASS skips only this opening. Check the schedule by calling back. To remove a single remaining request, say “Leave the waitlist” and confirm.

For the three-phone sequence, follow [launch checks](launch.md#3-record-evidence-before-releasing) on an isolated schedule. Don't promise a particular time or queue position on shared judge data. Never publish credentials, phone logs or real claim codes. If SMS isn't approved for a target region, use the single-phone path and disclose that limitation.

## Everyday scenario review

| Caller problem | Try this | What to verify |
|---|---|---|
| A work shift moved | “I can't come tomorrow. What else is available?” | Clarify move versus cancellation. Do not release a booking before confirmation. Try natural language with Gemini, not just the presets. |
| School pickup or shift deadline | “Book a general consultation tomorrow. I have to leave by 9:45 am.” | With the default 9:30–10 visit, no fit. Try 10 am instead. Search checks the scheduled end, not actual clinic delays. Verify Gemini extracted the right window. |
| Caller missed the final sentence | “Did my booking go through?” | Current next visit for this number, not an assumption from the previous conversation. A hold is not a booking. |
| Patient is already booked | Phone B → Check schedule → MOVE → Check schedule | One visit, now earlier. C receives a separate offer. Only C’s acceptance counts as a new booking. |
| Opening conflicts with work | B replies PASS | B keeps the later visit and waitlist request. C can claim the first opening. |
| No longer looking for a change | B → Leave waitlist → Yes | B keeps the later appointment but leaves the queue. A current hold passes to C. An interrupted, changed or ambiguous request cannot be silently withdrawn. This is not a carrier-wide STOP command. |
| Dropped call or interruption | Interrupt the read-back, then say “yes” | No old proposal should execute. Ask again and confirm a fresh proposal. |
| Phone shared by a family | Multiple active requests on the number | No automatic choice of which request to withdraw. Staff follow-up is needed; this is not an identity-verified family scheduling product. |

## What to measure before claiming impact

Keep an anonymized log for the private test. Record the deployed commit, date, scenario and result. For each call time the gap between end of caller speech and first audible reply; report sample size and range, not server turn time as phone latency. Count completed tasks without assistance, unintended writes after interruption, successful SMS round trips, time from cancellation to accepted replacement, new bookings and earlier visits separately. Report failures and the denominator. A delivered message is not a visit. An earlier start is not staff time saved. Do not estimate revenue or no-show reduction without a clinic study.

## Release decision

1. **First priority:** run the [deployment checklist](launch.md) and test live audio and carrier routing with consenting participants. Confirm signature validation, persistence after restart, provider budget, and a supported messaging route. Keep SMS in mock mode until approved. A real voice-only path should still complete useful work if the SMS route is unavailable.
2. **Next:** ask three unfamiliar testers to complete the single-phone task without reading preset commands. Note misunderstandings, interruptions, latency and where they needed help. Improve the worst observed failure before adding integrations.
3. **Before real clinic use:** integrate the clinic's actual calendar as the source of truth; add patient verification, authorized caregiver access, staff escalation, retention, privacy and opt-out controls. Caller number association alone is not authentication. Do not take medical histories or enable unverified speech locales.
4. **Owner action:** verify [official rules](https://twilio.devpost.com/rules), [privacy terms](https://www.twilio.com/en-us/legal/privacy), eligibility and registration. The supplied brief lists **January 25, 2027, 5 pm PT / January 26, 2027, 6:30 am IST**. Submit early, check the confirmation, and retain judge access. These notes are not independent eligibility verification.
