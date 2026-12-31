// Serveur WebSocket léger pour ZATO METATRA V4 (salons, courses temps réel, emojis)
const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = Number(process.env.PORT || 8080);

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, service: "zato-metatra-server", rooms: rooms.size }));
});

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

// Map<roomCode, { code, hostId, track_id, text_lang, clients: Set<ws> }>
const rooms = new Map();

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 4; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(out) ? makeCode() : out;
}

function send(ws, payload) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function roomPlayers(room) {
  return Array.from(room.clients).map((c) => ({
    id: c.playerId,
    name: c.playerName,
    color: c.playerColor
  }));
}

function broadcastRoom(room, payload, excludeWs = null) {
  for (const c of room.clients) {
    if (c !== excludeWs) send(c, payload);
  }
}

function pushRoomState(room) {
  broadcastRoom(room, {
    type: "room_state",
    code: room.code,
    host_id: room.hostId,
    track_id: room.track_id,
    text_lang: room.text_lang,
    players: roomPlayers(room)
  });
}

function leaveCurrentRoom(ws) {
  if (!ws.roomCode) return;
  const room = rooms.get(ws.roomCode);
  ws.roomCode = null;
  if (!room) return;
  room.clients.delete(ws);
  if ([...room.clients].every((c) => room.done.has(c.playerId))) room.racing = false;
  if (room.clients.size === 0) {
    rooms.delete(room.code);
    return;
  }
  if (room.hostId === ws.playerId) {
    const next = room.clients.values().next().value;
    room.hostId = next ? next.playerId : null;
  }
  pushRoomState(room);
}

wss.on("connection", (ws) => {
  ws.playerId = crypto.randomBytes(4).toString("hex");
  ws.playerName = "JOUEUR";
  ws.playerColor = "22c8ff";
  ws.roomCode = null;

  ws.alive = true;
  ws.on("pong", () => (ws.alive = true));
  ws.on("error", () => ws.terminate());
  send(ws, { type: "welcome", id: ws.playerId });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }

    if (!msg || typeof msg !== "object") return;
    if (msg.type === "quick_join") {
      const open = [...rooms.values()].find((r) => r.open && !r.racing && r.clients.size < 6 &&
        r.text_lang === msg.text_lang && !r.clients.has(ws));
      if (open) msg = { type: "join_room", code: open.code };
      else msg = { ...msg, type: "create_room", open: true };
    }

    switch (msg.type) {
      case "hello": {
        ws.playerName = String(msg.name || "JOUEUR").trim().slice(0, 16) || "JOUEUR";
        ws.playerColor = String(msg.color || "22c8ff").replace("#", "").slice(0, 6) || "22c8ff";
        if (ws.roomCode && rooms.has(ws.roomCode)) pushRoomState(rooms.get(ws.roomCode));
        break;
      }

      case "create_room": {
        leaveCurrentRoom(ws);
        const code = makeCode();
        const room = {
          code,
          hostId: ws.playerId,
          track_id: String(msg.track_id || "piste_1"),
          text_lang: String(msg.text_lang || "fr"),
          clients: new Set([ws]),
          open: msg.open === true,
          racing: false,
          done: new Set()
        };
        rooms.set(code, room);
        ws.roomCode = code;
        pushRoomState(room);
        break;
      }

      case "join_room": {
        const code = String(msg.code || "").trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) {
          send(ws, { type: "error", message: `Salon "${code}" introuvable.` });
          break;
        }
        if (room.racing) {
          send(ws, { type: "error", message: "Course en cours dans ce salon, réessaie bientôt." });
          break;
        }
        if (room.clients.size >= 6) {
          send(ws, { type: "error", message: "Ce salon est complet (6 joueurs max)." });
          break;
        }
        leaveCurrentRoom(ws);
        room.clients.add(ws);
        ws.roomCode = code;
        pushRoomState(room);
        break;
      }

      case "update_settings": {
        const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
        if (!room || room.hostId !== ws.playerId) break;
        room.track_id = String(msg.track_id || room.track_id);
        room.text_lang = String(msg.text_lang || room.text_lang);
        pushRoomState(room);
        break;
      }

      case "leave_room": {
        leaveCurrentRoom(ws);
        break;
      }

      case "start_race": {
        const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
        if (!room || room.hostId !== ws.playerId) break;
        room.racing = true;
        room.done.clear();
        broadcastRoom(room, {
          type: "race_start",
          track_id: String(msg.track_id || room.track_id),
          text_lang: String(msg.text_lang || room.text_lang),
          text: String(msg.text || "La course commence."),
          sentence_count: Number(msg.sentence_count || 2),
          players: roomPlayers(room)
        });
        break;
      }

      case "progress": {
        const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
        if (!room) break;
        broadcastRoom(room, {
          type: "progress",
          id: ws.playerId,
          progress: Number(msg.progress || 0),
          wpm: Number(msg.wpm || 0),
          done: Boolean(msg.done),
          time: Number(msg.time || 0)
        }, ws);
        if (msg.done) room.done.add(ws.playerId);
        if ([...room.clients].every((c) => room.done.has(c.playerId))) room.racing = false;
        break;
      }

      case "emoji": {
        const room = ws.roomCode ? rooms.get(ws.roomCode) : null;
        if (!room) break;
        broadcastRoom(room, {
          type: "emoji",
          id: ws.playerId,
          name: ws.playerName,
          emoji: String(msg.emoji || "")
        }, ws);
        break;
      }
    }
  });

  ws.on("close", () => leaveCurrentRoom(ws));
});

// Retire les joueurs dont la connexion a disparu sans prévenir.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) ws.terminate();
    else { ws.alive = false; ws.ping(); }
  }
}, 25000);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`ZATO METATRA V4 WebSocket server running on ws://0.0.0.0:${PORT}`);
});
