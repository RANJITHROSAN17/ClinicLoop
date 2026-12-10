import express, { type Express, type Request, type Response } from 'express';
import type Database from 'better-sqlite3';
import { openDatabase } from '../db/connection.js';
import { cachedStatement } from '../db/statements.js';
import { SchedulingService } from '../domain/scheduling.js';
import { ToolRegistry } from '../tools/registry.js';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import { createAgentProvider, type AgentProvider } from '../agent/llm.js';
import { publicHttpUrl, publicWebSocketUrl, signatureBypassEnabled, validateTwilioSignature } from './twilio-signature.js';
import { buildConversationRelayTwiml } from './twiml.js';
import { createSmsTransport, type SmsTransport } from '../services/twilio-sms.js';
import { OutboxDispatcher } from '../services/outbox.js';
import { registerSmsWebhooks } from './sms-webhooks.js';

export interface ClinicLoopAppContext {
  database: Database.Database;
  scheduling: SchedulingService;
  registry: ToolRegistry;
  orchestrator: AgentOrchestrator;
  smsTransport: SmsTransport;
  outboxDispatcher: OutboxDispatcher;
}

export type AdditionalRouteRegistrar = (app: Express, context: ClinicLoopAppContext) => void;

export interface CreateAppOptions {
  database?: Database.Database;
  scheduling?: SchedulingService;
  registry?: ToolRegistry;
  orchestrator?: AgentOrchestrator;
  provider?: AgentProvider;
  smsTransport?: SmsTransport;
  outboxDispatcher?: OutboxDispatcher;
  /** Additional extension routes; M4 SMS routes are always mounted through this same registration hook. */
  registerAdditionalRoutes?: AdditionalRouteRegistrar;
}

function publicBaseUrl(): string {
  return process.env.TWILIO_PUBLIC_BASE_URL?.trim() || 'https://example.invalid';
}

function signatureHeader(request: Request): string | undefined {
  const value = request.header('x-twilio-signature');
  return typeof value === 'string' ? value : undefined;
}

export function createApp(options: CreateAppOptions = {}): Express {
  // Fail immediately if a dangerous production bypass was configured.
  signatureBypassEnabled();
  const database = options.database ?? openDatabase();
  const scheduling = options.scheduling ?? new SchedulingService(database);
  const registry = options.registry ?? new ToolRegistry(scheduling);
  const provider = options.provider ?? createAgentProvider();
  const smsTransport = options.smsTransport ?? createSmsTransport();
  const outboxDispatcher = options.outboxDispatcher ?? new OutboxDispatcher(database, smsTransport);
  const orchestrator = options.orchestrator ?? new AgentOrchestrator(scheduling, registry, provider, { outboxDispatcher });
  const context: ClinicLoopAppContext = { database, scheduling, registry, orchestrator, smsTransport, outboxDispatcher };

  const app = express();
  app.disable('x-powered-by');
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  app.get('/healthz', (_request: Request, response: Response) => {
    const queued = cachedStatement(database, "SELECT COUNT(*) AS count FROM sms_outbox WHERE status = 'queued'").get() as { count: number };
    const failed = cachedStatement(database, "SELECT COUNT(*) AS count FROM sms_outbox WHERE status = 'failed'").get() as { count: number };
    response.status(200).json({
      ok: true, service: 'clinicloop', agentMode: provider.mode,
      smsMode: smsTransport.mode, smsOutbox: { queued: queued.count, failed: failed.count },
    });
  });

  app.post('/voice', (request: Request, response: Response) => {
    let requestUrl: string;
    let relayUrl: string;
    try {
      requestUrl = publicHttpUrl(publicBaseUrl(), request.originalUrl);
      relayUrl = publicWebSocketUrl(publicBaseUrl(), '/relay');
    } catch {
      response.status(500).type('text/plain').send('Voice configuration error.');
      return;
    }
    const params = typeof request.body === 'object' && request.body !== null
      ? request.body as Record<string, unknown>
      : {};
    const valid = validateTwilioSignature({
      signature: signatureHeader(request),
      publicUrl: requestUrl,
      params,
    });
    if (!valid) {
      response.status(403).type('text/plain').send('Forbidden');
      return;
    }

    try {
      const xml = buildConversationRelayTwiml(relayUrl);
      response.status(200).type('text/xml').send(xml);
    } catch {
      response.status(500).type('text/plain').send('Voice configuration error.');
    }
  });

  app.locals.clinicLoop = context;
  // M4 SMS routes and later extension routes share M3's route-registration hook.
  const routeRegistrars = [registerSmsWebhooks, options.registerAdditionalRoutes].filter(
    (registrar): registrar is AdditionalRouteRegistrar => registrar !== undefined,
  );
  for (const registerRoutes of routeRegistrars) registerRoutes(app, context);
  return app;
}
