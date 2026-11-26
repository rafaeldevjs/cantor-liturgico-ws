// Cantor Litúrgico - servidor HTTP + WebSocket para Homedroid
// Requer Node.js 18+. PDFs e estado são gravados em DATA_DIR.
'use strict';

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, path: '/ws', maxPayload: 1024 * 1024 });

const PORT = Number(process.env.PORT || 8081);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data', 'rooms'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PDF_MB = Math.max(1, Number(process.env.MAX_PDF_MB || 50));
const MAX_PDF_BYTES = MAX_PDF_MB * 1024 * 1024;

fs.mkdirSync(DATA_DIR, { recursive: true });
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use(express.static(PUBLIC_DIR, { etag: true, maxAge: '1h' }));

const clients = new Map(); // WebSocket -> { roomId, clientId, name }
const roomState = new Map();

function cleanRoom(value) {
  return String(value || 'missa-principal')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 64) || 'missa-principal';
}

function roomDir(room) { return path.join(DATA_DIR, cleanRoom(room)); }
function stateFile(room) { return path.join(roomDir(room), 'state.json'); }

function readState(room) {
  room = cleanRoom(room);
  if (roomState.has(room)) return roomState.get(room);
  let state;
  try {
    state = JSON.parse(fs.readFileSync(stateFile(room), 'utf8'));
    if (!state || typeof state !== 'object' || Array.isArray(state)) throw new Error('Estado inválido');
  } catch {
    state = { currentPage: 1, moments: [], pdf: null };
  }
  if (!Number.isInteger(state.currentPage) || state.currentPage < 1) state.currentPage = 1;
  if (!Array.isArray(state.moments)) state.moments = [];
  if (!Object.prototype.hasOwnProperty.call(state, 'pdf')) state.pdf = null;
  roomState.set(room, state);
  return state;
}

function saveState(room) {
  room = cleanRoom(room);
  fs.mkdirSync(roomDir(room), { recursive: true });
  const tmp = `${stateFile(room)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(readState(room), null, 2), 'utf8');
  fs.renameSync(tmp, stateFile(room));
}

function roomClients(room) {
  return [...clients.entries()].filter(([ws, client]) =>
    ws.readyState === WebSocket.OPEN && client.roomId === room
  );
}

function broadcast(room, message) {
  const data = JSON.stringify(message);
  for (const [ws] of roomClients(room)) {
    try { ws.send(data); } catch (err) { console.error('Falha ao enviar WebSocket:', err.message); }
  }
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    const looksLikePdf = file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname || '');
    cb(looksLikePdf ? null : new Error('Envie somente arquivos PDF.'), looksLikePdf);
  }
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'cantor-liturgico-ws', version: 2 });
});

app.get('/api/rooms/:room', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(readState(cleanRoom(req.params.room)));
});

app.get('/api/rooms/:room/pdf', (req, res, next) => {
  const room = cleanRoom(req.params.room);
  const state = readState(room);
  const file = path.join(roomDir(room), 'repertorio.pdf');
  if (!state.pdf || !fs.existsSync(file)) {
    return res.status(404).send('Nenhum PDF publicado nesta sala.');
  }
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'inline; filename="repertorio.pdf"',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'Pragma': 'no-cache'
  });
  const stream = fs.createReadStream(file);
  stream.on('error', next);
  stream.pipe(res);
});

app.post('/api/rooms/:room/pdf', upload.single('pdf'), (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Arquivo PDF não recebido.' });

    // Confere a assinatura real do PDF; MIME e extensão sozinhos não são suficientes.
    if (req.file.buffer.length < 5 || req.file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return res.status(415).json({ error: 'O arquivo enviado não parece ser um PDF válido.' });
    }

    const room = cleanRoom(req.params.room);
    fs.mkdirSync(roomDir(room), { recursive: true });

    const revisionId = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const pdfPath = path.join(roomDir(room), 'repertorio.pdf');
    const tempPdfPath = `${pdfPath}.${revisionId}.tmp`;
    fs.writeFileSync(tempPdfPath, req.file.buffer);
    fs.renameSync(tempPdfPath, pdfPath);

    const state = readState(room);
    const originalName = path.basename(String(req.file.originalname || 'Repertorio.pdf'));
    const fileName = originalName.toLowerCase().endsWith('.pdf')
      ? originalName.slice(0, 180)
      : `${originalName.slice(0, 176)}.pdf`;
    const uploadedBy = String(req.body.uploadedBy || 'Músico').replace(/[<>\r\n]/g, '').slice(0, 80);
    const clientId = String(req.body.clientId || '').slice(0, 80);

    state.pdf = { revisionId, fileName, uploadedBy, updatedAt: Date.now() };
    state.currentPage = 1;
    saveState(room);

    // O próprio servidor notifica todos os clientes da sala após gravar o PDF.
    // Assim o envio não depende de uma segunda mensagem WebSocket do navegador.
    broadcast(room, {
      type: 'pdf_updated',
      roomId: room,
      clientId,
      revisionId,
      fileName,
      name: uploadedBy,
      at: Date.now()
    });

    res.json({ ok: true, revisionId, fileName });
  } catch (err) {
    next(err);
  }
});

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    const room = cleanRoom(msg.roomId);
    if (msg.type === 'join') {
      const client = {
        roomId: room,
        clientId: String(msg.clientId || crypto.randomUUID()).slice(0, 80),
        name: String(msg.name || 'Músico').replace(/[<>\r\n]/g, '').slice(0, 80)
      };
      clients.set(ws, client);
      send(ws, { type: 'joined', roomId: room, online: roomClients(room).length, room: readState(room) });
      broadcast(room, { type: 'presence', online: roomClients(room).length });
      return;
    }

    const client = clients.get(ws);
    if (!client || client.roomId !== room) return;

    if (msg.type === 'page_changed') {
      const page = Math.max(1, Math.min(10000, Number.parseInt(msg.page, 10) || 1));
      const state = readState(room);
      state.currentPage = page;
      saveState(room);
      broadcast(room, {
        type: 'page_changed', roomId: room, clientId: client.clientId,
        name: client.name, page, at: Number(msg.at) || Date.now()
      });
    } else if (msg.type === 'moments_updated' && Array.isArray(msg.moments)) {
      const moments = msg.moments.slice(0, 30).map(moment => ({
        id: String(moment.id || '').slice(0, 50),
        page: moment.page == null ? null : Math.max(1, Math.min(10000, Number(moment.page) || 1))
      }));
      const state = readState(room);
      state.moments = moments;
      saveState(room);
      broadcast(room, { type: 'moments_updated', roomId: room, clientId: client.clientId, moments });
    }
    // pdf_updated não é aceito de clientes: o evento confiável é emitido
    // pelo endpoint de upload, depois que o arquivo foi salvo com sucesso.
  });

  ws.on('close', () => {
    const client = clients.get(ws);
    clients.delete(ws);
    if (client) broadcast(client.roomId, { type: 'presence', online: roomClients(client.roomId).length });
  });

  ws.on('error', err => {
    console.error('WebSocket:', err.message);
    clients.delete(ws);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
wss.on('close', () => clearInterval(heartbeat));

app.use((err, req, res, next) => {
  console.error('Erro HTTP:', err);
  if (res.headersSent) return next(err);
  const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
  res.status(status).json({ error: err.code === 'LIMIT_FILE_SIZE'
    ? `PDF maior que o limite de ${MAX_PDF_MB} MB.`
    : (err.message || 'Erro na requisição.') });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Cantor Litúrgico WebSocket ativo na porta ${PORT}; dados em ${DATA_DIR}`);
});

function shutdown() {
  console.log('Encerrando servidor...');
  clearInterval(heartbeat);
  for (const ws of wss.clients) ws.close(1001, 'Servidor encerrando');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
