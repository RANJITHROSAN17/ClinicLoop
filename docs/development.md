# ClinicLoop · Local development

Use Node.js 22 and npm. For a browser walkthrough without a configuration file, see [Try the demo](../README.md#try-the-demo). For signed traffic and deployment, use the [launch guide](launch.md).

## Run the local WebSocket simulator

From the repository root, install dependencies and create `.env` **only if it does not already exist**:

```bash
npm ci
cp -n .env.example .env
```

Use a dedicated test database. Keep these local-demo values in `.env` only on a trusted, isolated development network. Never expose a server with signature checks disabled:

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

The simulator performs a booking and cancellation flow over a local WebSocket. It does not place a phone call. With mock SMS enabled, the local outbox records simulated messages without sending them to Twilio. Use `Ctrl+C` to stop the server and viewer. To change the database, set `DATABASE_PATH` in `.env` before seeding and starting all terminals.

Run checks:

```bash
npm test
npx tsc --noEmit
```

Continuous integration (`.github/workflows/ci.yml`) runs the production build and these checks after `npm ci` on every push and pull request, using the mock defaults — no secrets required.

## Read-only operations dashboard

On the normal application server, set `DASHBOARD_PASSWORD` to a strong random secret (16+ characters) and open `/dashboard/` over HTTPS with Basic username `clinic`. The route is disabled without the secret. This is **not** the preview server: it polls the app database every two seconds and has no simulator buttons. Keep it private. It shows up to 300 upcoming slots and 300 active waitlist entries, the all-time count of accepted offers, the last 40 operational events and the last observed server turn time (not handset latency). No SMS bodies, claim codes or full numbers are exposed. Use the dashboard or the CLI to watch changes.

## Optional: test Gemini without a phone number

Run `npm ci` with Node 22. If you have no `.env`, copy `.env.example` to `.env` once. Edit it privately: set `AGENT_MODE=gemini`, `GEMINI_API_KEY` and `GEMINI_MODEL` (the exact ID of a streaming model supporting function calls from your Google AI Studio project). Keep `SMS_MODE=mock`. Do not paste your key into chat, source files, logs or screenshots. No OpenAI key is needed.

Run `npm run check:model` to send one synthetic availability query to the configured AI. This uses model quota but does not start Twilio, access the schedule, or send SMS. Expect `gemini returned check_slots` and a timing. An error may indicate a model/permission issue, quota limit or unsupported tool request. The server does not switch to a different provider on errors. For the interactive mock preview use `npm run preview`; the preview never sends prompts to Gemini. Use only fictional details for API testing.

## Two-phone judge rehearsal

Run `npm run judge` from the project root and open port 3200. Phone A books tomorrow and confirms. Phone B joins the waitlist and confirms SMS consent. A cancels and confirms. Enter the exact `YES <code>` shown on B, first on A to check rejection and then on B to recover the opening. Repeat it to check replay rejection. Each browser connection has a fresh in-memory schedule for up to 20 minutes or 80 actions. Refresh to start over.

This exercises the orchestration, SQLite scheduling, outbox and sender-bound claim logic. It uses a rule-based agent and in-memory SMS, not the public webhook, Gemini, carrier delivery or telephone audio. Optional browser speech may be processed online. Use fictional details only. For the actual two-phone test see [live verification](launch.md#3-record-evidence-before-releasing).

### Optional: use Gemini from your laptop, without Twilio

1. Open the extracted project folder containing `package.json` in VS Code. In **Terminal → New Terminal**, run `node -v` (use Node 22) and `npm ci`.
2. Run `npm run judge` first. Open `http://localhost:3200` on that laptop. This defaults to mock AI even with API keys configured. Stop with Ctrl+C.
3. Create a private `.env` beside `package.json` (not `.env.txt`). Set `AGENT_MODE=gemini`, `GEMINI_API_KEY` and `GEMINI_MODEL` to the exact model ID from your project. Choose a streaming model with function calling. Keep `SMS_MODE=mock`. Never commit or share `.env`.
4. Check your quota and billing settings. `npm run check:model` makes one model request. `npm run judge:gemini` starts the optional Gemini rehearsal. Reopen `http://localhost:3200` and verify **Gemini enabled**. Model requests send text to Google and may incur charges. There are at most 30 requests per server process across all tabs; a single turn can make multiple requests. This is not a billing cap. No fallback model is used.
5. Follow the two-phone steps above. Gemini may ask follow-up questions. Phones, SMS and browser voice are still simulations; this does not test Twilio. Do not tunnel, proxy or publicly host this laptop-only command. Stop with Ctrl+C.

### Publishing browser changes

After editing Pages CSS, JavaScript or the staff dashboard template, run `npm run pages:version` from the repository root and commit the updated references. This changes the asset URL when its contents change, so returning browsers do not reuse an older layout with new markup. `npm test` checks the references. The published site still needs no build step.
