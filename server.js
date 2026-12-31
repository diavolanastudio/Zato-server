// Serveur ZATO METATRA : salles publiques/privées, 5 coureurs, spectateurs, prêt, exclusion.
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const MAX_PLAYERS = 5;
const MIN_BUILD = Number(process.env.MIN_BUILD || 8); // versions plus anciennes refusées
const rooms = new Map();
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, service: "zato-metatra-server", version: 4, min_build: MIN_BUILD, database: !!process.env.UPSTASH_REDIS_REST_URL, rooms: rooms.size }));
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
// Fin commune : tous arrivés, ou 10 s après le premier.
function endRace(r) {
  if (!r.racing) return;
  clearTimeout(r.timer);
  clearTimeout(r.limit);
  r.timer = null;
  r.racing = false;
  const rank = (c) => (c.progress >= 1 ? c.time : 1e6 - c.progress);
  toRoom(r, { type: "race_over", results: [...r.players].sort((a, b) => rank(a) - rank(b))
    .map((c) => ({ id: c.id, name: c.name, color: c.color, progress: c.progress, time: c.time })) });
  pushState(r);
  pushList();
}
function checkEnd(r) {
  if (r.racing && [...r.players].every((c) => c.done)) endRace(r);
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

// Classement : conservé dans Upstash Redis si configuré, sinon en mémoire.
const DB = process.env.UPSTASH_REDIS_REST_URL;
const board = new Map();
const redis = (command) => fetch(DB, {
  method: "POST",
  headers: { Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}` },
  body: JSON.stringify(command),
}).then((r) => r.json()).catch((e) => (console.error("base:", e.message), {}));
if (DB) redis(["HGETALL", "zato:board"]).then(({ result = [] }) => {
  for (let i = 0; i < result.length; i += 2) board.set(result[i], JSON.parse(result[i + 1]));
});
const num = (v, max) => Math.min(Math.max(Number(v) || 0, 0), max);
const sendBoard = (ws) => send(ws, { type: "board", rows: [...board.values()].sort((a, b) => b.best_wpm - a.best_wpm).slice(0, 200) });

const actions = {
  score(ws, m) {
    const e = m.row || {};
    const wpm = num(e.best_wpm, 250);
    if (!m.uid || !wpm) return;
    const track = String(e.track_id || "piste_1").slice(0, 16);
    const name = String(e.username || "JOUEUR").slice(0, 16);
    const key = `${String(m.uid).slice(0, 24)}|${name}|${track}`;
    const old = board.get(key);
    const row = old && old.best_wpm >= wpm ? old : {
      username: name, color: String(e.color || "22c8ff").slice(0, 6), best_wpm: wpm,
      best_accuracy: num(e.best_accuracy, 100), track_id: track, lang: String(e.lang || "fr").slice(0, 4),
      time: num(e.time, 3600), motto: String(e.motto || "").slice(0, 60),
    };
    row.wins = num(e.wins, 1e6);
    row.races = num(e.races, 1e6);
    board.set(key, row);
    if (DB) redis(["HSET", "zato:board", key, JSON.stringify(row)]);
    sendBoard(ws);
  },
  board: sendBoard,
  hello(ws, m) {
    ws.build = Number(m.build) || 0;
    if (ws.build < MIN_BUILD) {
      send(ws, { type: "error", message: "Nouvelle version disponible : mettez à jour le jeu." });
      return send(ws, { type: "update", min: MIN_BUILD, url: process.env.UPDATE_URL || "" });
    }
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
    r.limit = setTimeout(() => endRace(r), 600000);
    r.players.forEach((c) => { c.ready = false; c.done = false; c.progress = 0; c.time = 0; });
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
    if (m.done && r.racing) {
      ws.done = true;
      ws.time = Number(m.time) || 0;
      if (!r.timer) {
        r.timer = setTimeout(() => endRace(r), 10000);
        toRoom(r, { type: "race_ending", seconds: 10 });
      }
      checkEnd(r);
    }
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
    if (m && Object.hasOwn(actions, m.type) && (m.type === "hello" || ws.build >= MIN_BUILD)) actions[m.type](ws, m);
  });
  send(ws, { type: "welcome", id: ws.id });
});

setInterval(() => wss.clients.forEach((ws) => {
  if (!ws.alive) return ws.terminate();
  ws.alive = false;
  ws.ping();
}), 25000);

server.listen(Number(process.env.PORT || 8080), "0.0.0.0", () => console.log("ZATO METATRA server v2"));
