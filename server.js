// Cantor Litúrgico - servidor HTTP + WebSocket para Homedroid
// Node.js 18+ | dados persistidos em ./data/rooms
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws' });
const PORT = Number(process.env.PORT || 8081);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data', 'rooms');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PDF_MB = Number(process.env.MAX_PDF_MB || 50);
fs.mkdirSync(DATA_DIR, { recursive: true });
app.use(express.json({ limit: '1mb' }));
app.use(express.static(PUBLIC_DIR));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PDF_MB * 1024 * 1024 }, fileFilter: (req, file, cb) => {
  const valid = file.mimetype === 'application/pdf' || file.originalname.toLowerCase().endsWith('.pdf');
  cb(valid ? null : new Error('Envie somente arquivos PDF.'), valid);
}});
const clients = new Map(); // ws -> { roomId, clientId, name }
const roomState = new Map();
const cleanRoom = value => String(value || 'missa-principal').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 64) || 'missa-principal';
const roomDir = room => path.join(DATA_DIR, cleanRoom(room));
const stateFile = room => path.join(roomDir(room), 'state.json');
function readState(room) {
  if (roomState.has(room)) return roomState.get(room);
  try { const state = JSON.parse(fs.readFileSync(stateFile(room), 'utf8')); roomState.set(room, state); return state; }
  catch { const state = { currentPage: 1, moments: [], pdf: null }; roomState.set(room, state); return state; }
}
function saveState(room) { fs.mkdirSync(roomDir(room), { recursive: true }); fs.writeFileSync(stateFile(room), JSON.stringify(readState(room), null, 2)); }
function roomClients(room) { return [...clients.entries()].filter(([ws, c]) => ws.readyState === WebSocket.OPEN && c.roomId === room); }
function broadcast(room, message) { const data = JSON.stringify(message); for (const [ws] of roomClients(room)) ws.send(data); }
function send(ws, obj) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); }

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'cantor-liturgico-ws', version: 1 }));
app.get('/api/rooms/:room', (req, res) => res.json(readState(cleanRoom(req.params.room))));
app.get('/api/rooms/:room/pdf', (req, res) => {
  const room = cleanRoom(req.params.room), state = readState(room), file = path.join(roomDir(room), 'repertorio.pdf');
  if (!state.pdf || !fs.existsSync(file)) return res.status(404).send('Nenhum PDF publicado nesta sala.');
  res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(state.pdf.fileName)}"`);
  res.setHeader('Cache-Control', 'no-store'); fs.createReadStream(file).pipe(res);
});
app.post('/api/rooms/:room/pdf', upload.single('pdf'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Arquivo PDF não recebido.' });
  const room = cleanRoom(req.params.room); fs.mkdirSync(roomDir(room), { recursive: true });
  const revisionId = `${Date.now()}_${crypto.randomBytes(5).toString('hex')}`;
  fs.writeFileSync(path.join(roomDir(room), 'repertorio.pdf'), req.file.buffer);
  const state = readState(room);
  state.pdf = { revisionId, fileName: path.basename(req.file.originalname).slice(0, 180), uploadedBy: String(req.body.uploadedBy || 'Músico').slice(0, 80), updatedAt: Date.now() };
  state.currentPage = 1; saveState(room);
  res.json({ ok: true, revisionId, fileName: state.pdf.fileName });
});

wss.on('connection', ws => {
  ws.isAlive = true; ws.on('pong', () => ws.isAlive = true);
  ws.on('message', raw => {
    let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
    const room = cleanRoom(msg.roomId);
    if (msg.type === 'join') {
      const client = { roomId: room, clientId: String(msg.clientId || crypto.randomUUID()).slice(0, 80), name: String(msg.name || 'Músico').slice(0, 80) };
      clients.set(ws, client);
      send(ws, { type: 'joined', roomId: room, online: roomClients(room).length, room: readState(room) });
      broadcast(room, { type: 'presence', online: roomClients(room).length });
      return;
    }
    const client = clients.get(ws); if (!client || client.roomId !== room) return;
    if (msg.type === 'page_changed') {
      const page = Math.max(1, Math.min(10000, Number.parseInt(msg.page, 10) || 1));
      const state = readState(room); state.currentPage = page; saveState(room);
      broadcast(room, { type: 'page_changed', roomId: room, clientId: client.clientId, name: client.name, page, at: Number(msg.at) || Date.now() });
    } else if (msg.type === 'moments_updated' && Array.isArray(msg.moments)) {
      const moments = msg.moments.slice(0, 30).map(m => ({ id: String(m.id || '').slice(0, 50), page: m.page == null ? null : Math.max(1, Math.min(10000, Number(m.page) || 1)) }));
      const state = readState(room); state.moments = moments; saveState(room);
      broadcast(room, { type: 'moments_updated', roomId: room, clientId: client.clientId, moments });
    }
  });
  ws.on('close', () => { const c = clients.get(ws); clients.delete(ws); if (c) broadcast(c.roomId, { type: 'presence', online: roomClients(c.roomId).length }); });
  ws.on('error', () => clients.delete(ws));
});
const heartbeat = setInterval(() => { for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); } }, 30000);
wss.on('close', () => clearInterval(heartbeat));
app.use((err, req, res, next) => { console.error(err); res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.message || 'Erro na requisição.' }); });
server.listen(PORT, '0.0.0.0', () => console.log(`Cantor Litúrgico WebSocket ativo na porta ${PORT}; dados em ${DATA_DIR}`));
