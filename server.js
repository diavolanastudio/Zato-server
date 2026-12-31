// Serveur ZATO METATRA : salles publiques/privées, 5 coureurs, spectateurs, prêt, exclusion.
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const MAX_PLAYERS = 5;
const rooms = new Map();
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, service: "zato-metatra-server", version: 2, rooms: rooms.size }));
});
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

const send = (ws, data) => ws.readyState === 1 && ws.send(JSON.stringify(data));
const everyone = (r) => [...r.players, ...r.specs];
const toRoom = (r, data, except) => everyone(r).forEach((c) => c !== except && send(c, data));
const code = () => crypto.randomBytes(3).toString("hex").slice(0, 4).toUpperCase();

const roomList = () => [...rooms.values()].map((r) => ({
  id: r.id, host: r.host.name, public: r.public, racing: r.racing, track_id: r.track_id,
  text_lang: r.text_lang, players: r.players.size, specs: r.specs.size,
}));
function pushList() {
  const data = { type: "rooms", rooms: roomList() };
  wss.clients.forEach((c) => !c.room && send(c, data));
}
function pushState(r) {
  const state = {
    type: "room_state", code: r.code, host_id: r.host.id, public: r.public, racing: r.racing,
    track_id: r.track_id, text_lang: r.text_lang, specs: r.specs.size,
    players: [...r.players].map((c) => ({ id: c.id, name: c.name, color: c.color, ready: c.ready, progress: c.progress })),
  };
  everyone(r).forEach((c) => send(c, { ...state, role: r.players.has(c) ? "player" : "spectator" }));
}
function checkEnd(r) {
  if (r.racing && [...r.players].every((c) => c.done)) {
    r.racing = false;
    pushState(r);
    pushList();
  }
}
function leave(ws) {
  const r = ws.room;
  if (!r) return;
  ws.room = null;
  r.players.delete(ws);
  r.specs.delete(ws);
  if (r.host === ws) {
    r.host = everyone(r)[0];
    // Le nouvel hôte doit être un coureur.
    if (r.host && !r.players.has(r.host)) { r.specs.delete(r.host); r.players.add(r.host); }
  }
  if (!r.host) rooms.delete(r.id);
  else { checkEnd(r); pushState(r); }
  pushList();
}
function enter(ws, r) {
  leave(ws);
  ws.room = r;
  ws.ready = false;
  ws.progress = 0;
  ws.done = true;
  (!r.racing && r.players.size < MAX_PLAYERS ? r.players : r.specs).add(ws);
  pushState(r);
  pushList();
}

const actions = {
  hello(ws, m) {
    ws.name = String(m.name || "JOUEUR").trim().slice(0, 16) || "JOUEUR";
    ws.color = String(m.color || "22c8ff").replace("#", "").slice(0, 6);
    if (ws.room) pushState(ws.room); else send(ws, { type: "rooms", rooms: roomList() });
  },
  create_room(ws, m) {
    leave(ws);
    let c = code();
    while ([...rooms.values()].some((r) => r.code === c)) c = code();
    const r = {
      id: crypto.randomBytes(4).toString("hex"), code: c, host: ws, public: m.public !== false,
      track_id: String(m.track_id || "piste_1").slice(0, 32), text_lang: String(m.text_lang || "fr").slice(0, 4),
      racing: false, players: new Set(), specs: new Set(),
    };
    rooms.set(r.id, r);
    enter(ws, r);
  },
  join_room(ws, m) {
    const wanted = String(m.code || "").trim().toUpperCase();
    const r = wanted ? [...rooms.values()].find((x) => x.code === wanted) : rooms.get(m.id);
    if (!r || (!wanted && !r.public)) return send(ws, { type: "error", message: "Salle introuvable ou privée (code requis)." });
    if (r !== ws.room) enter(ws, r);
  },
  leave_room(ws) {
    leave(ws);
    send(ws, { type: "rooms", rooms: roomList() });
  },
  back(ws) {
    if (!ws.room) return send(ws, { type: "rooms", rooms: roomList() });
    ws.done = true;
    checkEnd(ws.room);
    pushState(ws.room);
  },
  ready(ws, m) {
    if (!ws.room || !ws.room.players.has(ws) || ws.room.racing) return;
    ws.ready = m.ready === true;
    pushState(ws.room);
  },
  play(ws) {
    const r = ws.room;
    if (!r || r.racing || !r.specs.has(ws) || r.players.size >= MAX_PLAYERS) return;
    r.specs.delete(ws);
    r.players.add(ws);
    pushState(r);
    pushList();
  },
  kick(ws, m) {
    const r = ws.room;
    if (!r || r.host !== ws) return;
    const target = everyone(r).find((c) => c.id === m.id && c !== ws);
    if (!target) return;
    leave(target);
    send(target, { type: "kicked" });
    send(target, { type: "rooms", rooms: roomList() });
  },
  start_race(ws, m) {
    const r = ws.room;
    if (!r || r.host !== ws || r.racing) return;
    if ([...r.players].some((c) => c !== ws && !c.ready))
      return send(ws, { type: "error", message: "Tout le monde n'est pas prêt." });
    r.racing = true;
    r.players.forEach((c) => { c.ready = false; c.done = false; c.progress = 0; });
    pushState(r);
    toRoom(r, {
      type: "race_start", track_id: r.track_id, text_lang: r.text_lang,
      text: String(m.text || "La course commence.").slice(0, 3000), sentence_count: Number(m.sentence_count || 2),
      players: [...r.players].map((c) => ({ id: c.id, name: c.name, color: c.color })),
    });
    pushList();
  },
  progress(ws, m) {
    const r = ws.room;
    if (!r || !r.players.has(ws)) return;
    ws.progress = Math.min(Math.max(Number(m.progress) || 0, 0), 1);
    toRoom(r, { type: "progress", id: ws.id, progress: ws.progress, wpm: Number(m.wpm) || 0, done: !!m.done, time: Number(m.time) || 0 }, ws);
    if (m.done) { ws.done = true; checkEnd(r); }
  },
  emoji(ws, m) {
    if (ws.room) toRoom(ws.room, { type: "emoji", id: ws.id, name: ws.name, emoji: String(m.emoji || "").slice(0, 8) }, ws);
  },
};

wss.on("connection", (ws) => {
  Object.assign(ws, { id: crypto.randomBytes(4).toString("hex"), name: "JOUEUR", color: "22c8ff", room: null, alive: true });
  ws.on("pong", () => (ws.alive = true));
  ws.on("error", () => ws.terminate());
  ws.on("close", () => leave(ws));
  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m && Object.hasOwn(actions, m.type)) actions[m.type](ws, m);
  });
  send(ws, { type: "welcome", id: ws.id });
});

setInterval(() => wss.clients.forEach((ws) => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false;
  ws.ping();
}), 25000);

server.listen(Number(process.env.PORT || 8080), "0.0.0.0", () => console.log("ZATO METATRA server v2"));
