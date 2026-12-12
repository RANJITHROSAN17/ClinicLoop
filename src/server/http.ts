import { validateRuntime } from './runtime.js';
import { demoLimits } from './limits.js';
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import type { Express } from 'express';
import { WebSocketServer } from 'ws';
import { startMaintenance } from '../services/maintenance.js';
import { createApp, type ClinicLoopAppContext } from './app.js';
import { handleConversationRelayConnection } from './conversation-relay.js';
import {
  publicWebSocketRequestUrl,
  signatureBypassEnabled,
  validateTwilioSignature,
} from './twilio-signature.js';

export interface ClinicLoopHttpServer {
  server: Server;
  websocketServer: WebSocketServer;
}

function rejectUpgrade(socket: import('node:stream').Duplex, status: number, phrase: string): void {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${phrase}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function publicBaseUrl(): string {
  return process.env.TWILIO_PUBLIC_BASE_URL?.trim() || 'https://example.invalid';
}

function relayPath(requestUrl: string | undefined): string | null {
  try {
    return new URL(requestUrl ?? '/', 'http://local.invalid').pathname;
  } catch {
    return null;
  }
}

function getSignatureHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Interval between WebSocket keepalive pings; a connection that misses two pings is dropped. */
const WS_PING_INTERVAL_MS = 30_000;

export function createHttpServer(app: Express): ClinicLoopHttpServer {
  // Reject the production bypass as soon as a server is assembled, not only on a request.
  signatureBypassEnabled();
  const limits = demoLimits();
  const server = createServer(app);
  const websocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
  });
  const context = app.locals.clinicLoop as ClinicLoopAppContext | undefined;
  if (!context) throw new Error('ClinicLoop application context is missing.');
  const keepAliveIntervals = new Set<NodeJS.Timeout>();

  websocketServer.on('connection', (socket, request) => {
    handleConversationRelayConnection(socket, request, context);
    // Half-open Relay connections (idle caller, dropped network) would otherwise
    // linger forever; ping/pong reaps them and keeps the session registry honest.
    let alive = true;
    socket.on('pong', () => {
      alive = true;
    });
    const interval = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, WS_PING_INTERVAL_MS);
    keepAliveIntervals.add(interval);
    socket.on('close', () => {
      clearInterval(interval);
      keepAliveIntervals.delete(interval);
    });
  });

  server.on('upgrade', (request, socket, head) => {
    if (relayPath(request.url) !== '/relay') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    let signatureUrl: string;
    try {
      signatureUrl = publicWebSocketRequestUrl(publicBaseUrl(), request.url ?? '/relay');
    } catch {
      rejectUpgrade(socket, 500, 'Server Error');
      return;
    }
    // TLS terminators expose the upgrade as an HTTPS GET. Only use the configured
    // public host and exact request target, never the client's Host header.
    const signature = getSignatureHeader(request.headers['x-twilio-signature']);
    const valid = [signatureUrl, signatureUrl.replace(/^wss:/, 'https:')].some((publicUrl) =>
      validateTwilioSignature({ signature, publicUrl, params: {} }),
    );
    if (!valid) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    if (websocketServer.clients.size >= limits.concurrent) {
      rejectUpgrade(socket, 503, 'Busy');
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocketServer.emit('connection', websocket, request);
    });
  });

  server.on('clientError', (_error, socket) => {
    rejectUpgrade(socket, 400, 'Bad Request');
  });
  server.on('close', () => {
    for (const interval of keepAliveIntervals) clearInterval(interval);
    keepAliveIntervals.clear();
    websocketServer.close();
  });
  return { server, websocketServer };
}

export function startServer(): ClinicLoopHttpServer {
  const { port: parsedPort } = validateRuntime();
  const app = createApp();
  const instance = createHttpServer(app);
  instance.server.listen(parsedPort, '0.0.0.0', () => {
    const stop = startMaintenance(app.locals.clinicLoop, process.env.ROLLING_DEMO_SLOTS === 'true');
    instance.server.once('close', stop);
    console.log(
      `ClinicLoop listening on 0.0.0.0:${parsedPort} (agent mode: ${app.locals.clinicLoop?.orchestrator ? 'ready' : 'unavailable'}).`,
    );
    console.log(`Webhook base URL: ${publicBaseUrl()}`);
    console.log(
      `Twilio signature bypass: ${signatureBypassEnabled() ? 'enabled for development' : 'disabled'}`,
    );
  });
  return instance;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  try {
    const { server, websocketServer } = startServer();
    const shutdown = () => {
      for (const client of websocketServer.clients) client.close(1001, 'Server restarting');
      server.close();
      setTimeout(() => process.exit(0), 25_000).unref();
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'ClinicLoop server failed to start.');
    process.exitCode = 1;
  }
}
