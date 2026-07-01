'use strict';

const express = require('express');

const NODE_ID = process.env.NODE_ID || 'node1';
const PORT = process.env.PORT || 3000;
let MODE = (process.env.MODE || 'CP').toUpperCase(); // 'CP' atau 'AP'
const REPLICATE_TIMEOUT_MS = 1500;
const GOSSIP_INTERVAL_MS = 4000;

// Format PEERS: "node2=http://node2:3000,node3=http://node3:3000"
const peers = {};
(process.env.PEERS || '')
  .split(',')
  .filter(Boolean)
  .forEach((entry) => {
    const [id, url] = entry.split('=');
    if (id && url) peers[id] = url;
  });

const totalNodes = Object.keys(peers).length + 1; // termasuk diri sendiri
const quorumSize = Math.floor(totalNodes / 2) + 1;

// store: { key: { value, ts } }
const store = {};

// blockedPeers: peer yang dianggap "terputus" dari node ini (simulasi partisi)
const blockedPeers = new Set();

const app = express();
app.use(express.json());

// Izinkan dashboard (origin berbeda) melakukan fetch ke node ini
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Log singkat tiap request agar mudah diamati di docker logs
app.use((req, res, next) => {
  console.log(`[${NODE_ID}] ${req.method} ${req.path}`);
  next();
});

function fetchWithTimeout(url, options = {}, timeout = REPLICATE_TIMEOUT_MS) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeout);
  return fetch(url, { ...options, signal: controller.signal }).finally(() => clearTimeout(id));
}

function reachablePeerEntries() {
  return Object.entries(peers).filter(([id]) => !blockedPeers.has(id));
}

async function tryReplicateWrite(url, key, value, ts) {
  try {
    const res = await fetchWithTimeout(`${url}/internal/write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Node-Id': NODE_ID },
      body: JSON.stringify({ key, value, ts }),
    });
    return res.ok;
  } catch (e) {
    return false;
  }
}

async function tryReadPeer(url, key) {
  try {
    const res = await fetchWithTimeout(`${url}/internal/read/${encodeURIComponent(key)}`, {
      headers: { 'X-Node-Id': NODE_ID },
    });
    if (!res.ok) return { reachable: false, data: null };
    const data = await res.json();
    return { reachable: true, data: data.found ? { value: data.value, ts: data.ts } : null };
  } catch (e) {
    return { reachable: false, data: null };
  }
}

async function tryFetchDump(url) {
  try {
    const res = await fetchWithTimeout(`${url}/internal/dump`, {
      headers: { 'X-Node-Id': NODE_ID },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

// ---------- Logika inti CP vs AP ----------

async function cpWrite(key, value) {
  const ts = Date.now();
  const candidates = reachablePeerEntries();
  const results = await Promise.all(
    candidates.map(([, url]) => tryReplicateWrite(url, key, value, ts))
  );
  const acks = 1 + results.filter(Boolean).length; // 1 = diri sendiri
  if (acks >= quorumSize) {
    store[key] = { value, ts };
    return { success: true, acks, quorum: quorumSize, totalNodes };
  }
  return { success: false, acks, quorum: quorumSize, totalNodes, reason: 'quorum tidak tercapai (partisi terdeteksi)' };
}

async function cpRead(key) {
  let reachable = 1; // diri sendiri
  const responses = [];
  if (store[key]) responses.push(store[key]);

  const candidates = reachablePeerEntries();
  const results = await Promise.all(candidates.map(([, url]) => tryReadPeer(url, key)));
  results.forEach((r) => {
    if (r.reachable) {
      reachable += 1;
      if (r.data) responses.push(r.data);
    }
  });

  if (reachable < quorumSize) {
    return { success: false, reachable, quorum: quorumSize, totalNodes, reason: 'quorum tidak tercapai (partisi terdeteksi)' };
  }
  if (responses.length === 0) {
    return { success: true, found: false, reachable, quorum: quorumSize, totalNodes };
  }
  const latest = responses.reduce((a, b) => (b.ts > a.ts ? b : a));
  return { success: true, found: true, value: latest.value, ts: latest.ts, reachable, quorum: quorumSize, totalNodes };
}

function apWrite(key, value) {
  const ts = Date.now();
  store[key] = { value, ts };
  // replikasi best-effort, tidak ditunggu (fire-and-forget) -> Availability diutamakan
  reachablePeerEntries().forEach(([, url]) => {
    tryReplicateWrite(url, key, value, ts);
  });
  return { success: true, ts, mode: 'AP', note: 'ditulis lokal segera, direplikasi secara asinkron' };
}

function apRead(key) {
  const entry = store[key];
  return {
    success: true,
    found: !!entry,
    value: entry ? entry.value : null,
    ts: entry ? entry.ts : null,
    mode: 'AP',
    note: 'dibaca dari salinan lokal, mungkin stale jika sedang partisi',
  };
}

// ---------- Anti-entropy / gossip (penting untuk AP agar eventually consistent) ----------

async function gossipOnce() {
  const candidates = reachablePeerEntries();
  for (const [, url] of candidates) {
    const remote = await tryFetchDump(url);
    if (!remote) continue;
    for (const [key, entry] of Object.entries(remote)) {
      if (!store[key] || entry.ts > store[key].ts) {
        store[key] = entry;
      }
    }
  }
}
setInterval(() => {
  gossipOnce().catch(() => {});
}, GOSSIP_INTERVAL_MS);

// ---------- Endpoint internal (komunikasi antar node) ----------

app.use('/internal', (req, res, next) => {
  const senderId = req.header('X-Node-Id');
  if (senderId && blockedPeers.has(senderId)) {
    return res.status(503).json({ error: `node ${NODE_ID} memblokir ${senderId} (simulasi partisi)` });
  }
  next();
});

app.post('/internal/write', (req, res) => {
  const { key, value, ts } = req.body;
  if (!store[key] || ts > store[key].ts) {
    store[key] = { value, ts };
  }
  res.json({ ok: true });
});

app.get('/internal/read/:key', (req, res) => {
  const entry = store[req.params.key];
  if (!entry) return res.json({ found: false });
  res.json({ found: true, value: entry.value, ts: entry.ts });
});

app.get('/internal/dump', (req, res) => {
  res.json(store);
});

// ---------- Endpoint publik / client-facing ----------

app.get('/status', (req, res) => {
  res.json({
    nodeId: NODE_ID,
    mode: MODE,
    totalNodes,
    quorumSize,
    peers: Object.keys(peers),
    blockedPeers: Array.from(blockedPeers),
    keysStored: Object.keys(store).length,
  });
});

app.post('/mode', (req, res) => {
  const { mode } = req.body;
  if (!['CP', 'AP'].includes((mode || '').toUpperCase())) {
    return res.status(400).json({ error: "mode harus 'CP' atau 'AP'" });
  }
  MODE = mode.toUpperCase();
  res.json({ ok: true, mode: MODE });
});

app.post('/partition', (req, res) => {
  const { block } = req.body; // array of node ids, e.g. ["node3"]
  if (!Array.isArray(block)) return res.status(400).json({ error: 'body harus { block: [nodeId, ...] }' });
  blockedPeers.clear();
  block.forEach((id) => blockedPeers.add(id));
  res.json({ ok: true, blockedPeers: Array.from(blockedPeers) });
});

app.post('/heal', (req, res) => {
  blockedPeers.clear();
  res.json({ ok: true, blockedPeers: [] });
});

app.get('/data', (req, res) => {
  res.json(store);
});

app.get('/data/:key', async (req, res) => {
  const key = req.params.key;
  const result = MODE === 'CP' ? await cpRead(key) : apRead(key);
  if (result.success === false) {
    return res.status(503).json(result);
  }
  res.json(result);
});

app.put('/data/:key', async (req, res) => {
  const key = req.params.key;
  const { value } = req.body;
  if (value === undefined) return res.status(400).json({ error: 'body harus { value: ... }' });

  const result = MODE === 'CP' ? await cpWrite(key, value) : apWrite(key, value);
  if (result.success === false) {
    return res.status(503).json(result);
  }
  res.json(result);
});

app.listen(PORT, () => {
  console.log(`[${NODE_ID}] berjalan di port ${PORT}, mode=${MODE}, peers=${Object.keys(peers).join(',')}, quorum=${quorumSize}/${totalNodes}`);
});
