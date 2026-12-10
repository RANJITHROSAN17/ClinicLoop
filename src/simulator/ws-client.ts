import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { normalizePhoneE164 } from '../domain/validation.js';

interface SimulatorOptions {
  url: string;
  fromPhone: string;
  timeoutMs: number;
}

function parseArgs(args: string[]): SimulatorOptions {
  let url = process.env.SIMULATOR_WS_URL?.trim() || 'ws://127.0.0.1:3000/relay';
  let fromPhone = process.env.SIMULATOR_FROM?.trim() || '+15005550009';
  let timeoutMs = 20_000;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--url') {
      url = args[index + 1] ?? '';
      index += 1;
    } else if (arg === '--from') {
      fromPhone = args[index + 1] ?? '';
      index += 1;
    } else if (arg === '--timeout-ms') {
      timeoutMs = Number(args[index + 1]);
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: npm run simulator -- [--url ws://127.0.0.1:3000/relay] [--from +15005550006] [--timeout-ms 20000]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  let parsedUrl: URL;
  try { parsedUrl = new URL(url); }
  catch { throw new Error('Simulator URL must be an absolute ws:// or wss:// URL.'); }
  if (!['ws:', 'wss:'].includes(parsedUrl.protocol) || !parsedUrl.hostname || parsedUrl.pathname !== '/relay') {
    throw new Error('Simulator URL must be a ws:// or wss:// URL ending in /relay.');
  }
  fromPhone = normalizePhoneE164(fromPhone);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
    throw new Error('--timeout-ms must be from 1000 to 120000.');
  }
  return { url: parsedUrl.toString(), fromPhone, timeoutMs };
}

function waitForOpen(socket: WebSocket, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out connecting to the ClinicLoop WebSocket server.')), timeoutMs);
    socket.once('open', () => { clearTimeout(timer); resolve(); });
    socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    socket.once('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      reject(new Error(`WebSocket handshake rejected with HTTP ${response.statusCode ?? 'unknown'}; for local testing set SKIP_TWILIO_SIGNATURE=true in development.`));
    });
  });
}

function nextAssistantText(socket: WebSocket, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
      socket.off('error', onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for an assistant response.'));
    }, timeoutMs);
    const onMessage = (raw: WebSocket.RawData): void => {
      try {
        const message = JSON.parse(raw.toString()) as { type?: unknown; token?: unknown; last?: unknown };
        if (message.type !== 'text' || typeof message.token !== 'string' || message.last !== true) return;
        cleanup();
        resolve(message.token);
      } catch {
        // Ignore non-JSON frames; the production relay handler validates input frames separately.
      }
    };
    const onClose = (): void => { cleanup(); reject(new Error('WebSocket closed before the assistant replied.')); };
    const onError = (error: Error): void => { cleanup(); reject(error); };
    socket.on('message', onMessage);
    socket.once('close', onClose);
    socket.once('error', onError);
  });
}

async function sendPrompt(socket: WebSocket, text: string, timeoutMs: number): Promise<string> {
  const response = nextAssistantText(socket, timeoutMs);
  socket.send(JSON.stringify({ type: 'prompt', voicePrompt: text, lang: 'en-US', last: true }));
  return response;
}

async function runScenario(options: SimulatorOptions): Promise<void> {
  const socket = new WebSocket(options.url, { perMessageDeflate: false, maxPayload: 64 * 1024 });
  try {
    await waitForOpen(socket, options.timeoutMs);
    const callSid = `SIM${randomUUID().replaceAll('-', '').toUpperCase()}`;
    socket.send(JSON.stringify({
      type: 'setup',
      callSid,
      from: options.fromPhone,
      customParameters: { source: 'local-simulator', clinicName: 'Tambaram Care Clinic' },
    }));
    console.log(`Connected to ${options.url}`);
    console.log(`Simulated caller: ${options.fromPhone} (local WebSocket; no Twilio call is placed)`);

    const turns = [
      { prompt: 'I want to book a general consultation.', label: 'Booking read-back' },
      { prompt: 'Yes, please.', label: 'Booking result' },
      { prompt: 'Cancel my appointment.', label: 'Cancellation read-back' },
      { prompt: 'Yes.', label: 'Cancellation result' },
    ];
    for (const turn of turns) {
      console.log(`\nCaller: ${turn.prompt}`);
      const response = await sendPrompt(socket, turn.prompt, options.timeoutMs);
      console.log(`${turn.label}: ${response}`);
    }
    console.log('\nScenario complete. Inspect the schedule with `npm run schedule -- --watch`.');
  } finally {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(1000, 'Local simulator complete');
    }
  }
}

try {
  const options = parseArgs(process.argv.slice(2));
  await runScenario(options);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Local simulator failed.');
  process.exitCode = 1;
}
