import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import type { Express } from 'express';
import { WebSocketServer } from 'ws';
import { createApp, type ClinicLoopAppContext } from './app.js';
import { handleConversationRelayConnection } from './conversation-relay.js';
import {
  assertTwilioSignatureConfiguration,
  publicWebSocketRequestUrl,
  publicWebSocketUrl,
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

export function createHttpServer(app: Express): ClinicLoopHttpServer {
  // Reject the production bypass as soon as a server is assembled, not only on a request.
  signatureBypassEnabled();
  const server = createServer(app);
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
  const context = app.locals.clinicLoop as ClinicLoopAppContext | undefined;
  if (!context) throw new Error('ClinicLoop application context is missing.');

  websocketServer.on('connection', (socket, request) => {
    handleConversationRelayConnection(socket, request, context);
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
    const valid = validateTwilioSignature({
      signature: getSignatureHeader(request.headers['x-twilio-signature']),
      publicUrl: signatureUrl,
      params: {},
    });
    if (!valid) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, (websocket) => {
      websocketServer.emit('connection', websocket, request);
    });
  });

  server.on('clientError', (_error, socket) => {
    rejectUpgrade(socket, 400, 'Bad Request');
  });
  server.on('close', () => websocketServer.close());
  return { server, websocketServer };
}

export function startServer(): ClinicLoopHttpServer {
  assertTwilioSignatureConfiguration();
  publicWebSocketUrl(publicBaseUrl(), '/relay');
  if (process.env.NODE_ENV?.toLowerCase() === 'production') {
    const base = new URL(publicBaseUrl());
    if (base.protocol !== 'https:' || base.hostname === 'example.invalid') {
      throw new Error('Production requires a real HTTPS TWILIO_PUBLIC_BASE_URL.');
    }
  }
  const app = createApp();
  const instance = createHttpServer(app);
  const parsedPort = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  instance.server.listen(parsedPort, '0.0.0.0', () => {
    console.log(`ClinicLoop listening on 0.0.0.0:${parsedPort} (agent mode: ${app.locals.clinicLoop?.orchestrator ? 'ready' : 'unavailable'}).`);
    console.log(`Webhook base URL: ${publicBaseUrl()}`);
    console.log(`Twilio signature bypass: ${signatureBypassEnabled() ? 'enabled for development' : 'disabled'}`);
  });
  return instance;
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  try {
    startServer();
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'ClinicLoop server failed to start.');
    process.exitCode = 1;
  }
}
