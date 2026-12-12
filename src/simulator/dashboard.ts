import express from 'express';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { dashboardRoutes } from '../server/dashboard.js';
import { createRehearsal } from './rehearsal.js';

// This executable never mounts production routes or opens a file database.
const app = express();
const router = dashboardRoutes();
const initial = await createRehearsal();
let data = initial.view();
initial.close();
router.get('/data', async (_req, res) => {
  if (Date.now() - Date.parse(data.now) > 60_000) {
    const fresh = await createRehearsal();
    data = fresh.view();
    fresh.close();
  }
  res.json(data);
});
app.use(router);
const server = createServer(app);
const sockets = new WebSocketServer({
  server,
  path: '/practice',
  maxPayload: 4096,
  perMessageDeflate: false,
});
sockets.on('connection', async (socket) => {
  if (sockets.clients.size > 24) {
    socket.close(1013);
    return;
  }
  socket.on('error', () => socket.terminate());
  const room = await createRehearsal();
  if (socket.readyState !== socket.OPEN) {
    room.close();
    return;
  }
  const timer = setTimeout(() => socket.close(1000, 'Time limit'), 20 * 60_000);
  let turns = 0,
    busy = false;
  socket.once('close', () => {
    clearTimeout(timer);
    room.close();
  });
  socket.on('message', async (raw) => {
    if (busy || ++turns > 80) {
      socket.close(1008);
      return;
    }
    busy = true;
    try {
      const input = JSON.parse(raw.toString());
      if (input?.action === 'claim') await room.claim();
      else if (input?.action === 'interrupt') room.interrupt();
      else if (typeof input?.text === 'string' && input.text.trim() && input.text.length <= 500)
        await room.ask(input.text);
      else throw new Error('Invalid practice turn');
      socket.send(JSON.stringify(room.view()));
    } catch {
      socket.close(1008, 'Restart the simulation');
    } finally {
      busy = false;
    }
  });
  socket.send(JSON.stringify(room.view()));
});
server.listen(Number(process.env.PORT || 3100), '0.0.0.0', () =>
  console.log('ClinicLoop fictional dashboard preview ready.'),
);
