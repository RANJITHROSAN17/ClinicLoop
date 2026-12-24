import express from 'express';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocketServer } from 'ws';
import { createJudgeRoom } from './judge.js';

import { createAgentProvider } from '../agent/llm.js';
import { localJudgeAccess, localJudgeHost, limitJudgeRequests } from './judge-access.js';

const port = Number(process.env.JUDGE_PORT || 3200);
const live = process.argv.includes('--gemini');
if (live && process.env.AGENT_MODE !== 'gemini')
  throw new Error('Set AGENT_MODE=gemini in .env before running judge:gemini.');
const provider = live ? limitJudgeRequests(createAgentProvider()) : undefined;
const app = express();
app.use((_req, res, next) => {
  if (live && !localJudgeHost(port, _req.socket.remoteAddress, _req.headers.host)) {
    res.sendStatus(403);
    return;
  }
  if (live) res.set('X-Frame-Options', 'DENY');
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'" +
      (live ? "; frame-ancestors 'none'" : ''),
  );
  next();
});
app.get('/patient', (_req, res) => res.sendFile('index.html', { root: process.cwd() }));
app.get('/staff.html', (_req, res) => res.sendFile('staff.html', { root: process.cwd() }));
app.get('/pages/room.js', (_req, res) => res.type('js').send('window.nodeRoom = true;'));
app.use('/pages', express.static('pages'));
app.use('/assets', express.static('assets'));
app.use('/dashboard', express.static('dashboard'));
app.use(express.static('judge'));
app.get('/inter.woff2', (_req, res) => res.sendFile('dashboard/inter.woff2', { root: process.cwd() }));
const server = createServer(app);
const rooms = new WebSocketServer({
  server,
  path: '/session',
  maxPayload: 4096,
  perMessageDeflate: false,
  verifyClient: ({ req }: { req: IncomingMessage }) =>
    !live || localJudgeAccess(port, req.socket.remoteAddress, req.headers.host, req.headers.origin),
});
rooms.on('connection', (socket, request) => {
  socket.on('error', () => socket.terminate());
  if (rooms.clients.size > 16) return socket.close(1013);
  const chain = request.url === '/session?chain=1';
  const patient = request.url === '/session?patient=1';
  const room = createJudgeRoom(provider, chain, patient);
  let busy = false,
    turns = 0;
  const send = (data: unknown) => {
    if (socket.readyState === 1) socket.send(JSON.stringify(data));
  };
  const expiry = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const update = await room.tick();
      if (update) send(update);
    } catch {
      socket.close(1011);
    } finally {
      busy = false;
    }
  }, 2000);
  const timer = setTimeout(() => socket.close(1000), 20 * 60_000);
  socket.once('close', () => {
    clearTimeout(timer);
    clearInterval(expiry);
    room.close();
  });
  socket.on('message', async (raw) => {
    if (busy || ++turns > 80) return socket.close(1008);
    busy = true;
    try {
      const { phone, mode, text } = JSON.parse(raw.toString());
      if (
        !(patient ? ['A'] : chain ? ['A', 'B', 'C'] : ['A', 'B']).includes(phone) ||
        !['voice', 'sms', 'interrupt'].includes(mode) ||
        typeof text !== 'string' ||
        !text.trim() ||
        text.length > 500
      )
        return socket.close(1008);
      send(await room.turn(phone, mode, text.trim()));
    } catch {
      socket.close(1011);
    } finally {
      busy = false;
    }
  });
  send(room.view());
});
server.listen(port, '0.0.0.0', () =>
  console.log(
    `Judge rehearsal on port ${port}. ${live ? 'Gemini enabled: uses quota (30 model requests per process).' : 'Mock AI.'} Fictional calls and SMS only.`,
  ),
);
