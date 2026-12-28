const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });
const PORT = process.env.PORT || 3000;
app.use(express.static("public"));

const rooms = new Map();
const ROUND_SECONDS = 600;

function code() {
  return crypto.randomBytes(3).toString("hex").slice(0, 5).toUpperCase();
}
function cleanName(v, max = 24) {
  return String(v || "").trim().replace(/\s+/g, " ").slice(0, max);
}
function norm(v) {
  return String(v || "").trim().toLocaleLowerCase("ar").replace(/\s+/g, "");
}
function publicRoom(room) {
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    secondsLeft: room.secondsLeft,
    hostId: room.hostId,
    players: [...room.players.values()].map(p => ({
      id: p.id, alias: p.alias, connected: p.connected,
      revealed: p.revealed, isHost: p.id === room.hostId
    })),
    revealed: [...room.players.values()]
      .filter(p => p.revealed)
      .map(p => ({ id: p.id, alias: p.alias, realName: p.realName })),
    chat: room.chat.slice(-100),
    result: room.result,
    eligibleCount: [...room.players.values()].filter(p => !p.revealed).length
  };
}
function emitRoom(room) {
  io.to(room.code).emit("room:update", publicRoom(room));
}
function stopTimer(room) {
  if (room.timer) clearInterval(room.timer);
  room.timer = null;
}
function startDiscussion(room) {
  stopTimer(room);
  room.phase = "discussion";
  room.secondsLeft = ROUND_SECONDS;
  room.votes = new Map();
  room.timer = setInterval(() => {
    room.secondsLeft -= 1;
    if (room.secondsLeft <= 0) {
      room.secondsLeft = 0;
      stopTimer(room);
      room.phase = "voting";
      room.votes = new Map();
      io.to(room.code).emit("notice", "انتهى وقت النقاش. بدأ التصويت الآن.");
    }
    emitRoom(room);
  }, 1000);
  emitRoom(room);
}
function finishGame(room) {
  stopTimer(room);
  room.phase = "finished";
  room.result = { type: "finished", message: "انكشفت جميع الهويات! انتهت اللعبة." };
  emitRoom(room);
}
function handleVotes(room) {
  const active = [...room.players.values()].filter(p => !p.revealed);
  const submitted = [...room.votes.values()];
  if (submitted.length < active.filter(p => p.connected).length) return;

  const counts = new Map();
  for (const v of submitted) counts.set(v.targetId, (counts.get(v.targetId) || 0) + 1);
  const max = Math.max(...counts.values());
  const winners = [...counts.entries()].filter(([, n]) => n === max).map(([id]) => id);

  if (winners.length !== 1) {
    room.phase = "discussion";
    room.round += 1;
    room.result = { type: "tie", message: "تعادل التصويت. تبدأ جولة نقاش جديدة." };
    room.chat.push({ alias: "النظام", text: "تعادل التصويت؛ تبدأ جولة جديدة." });
    startDiscussion(room);
    return;
  }

  const targetId = winners[0];
  const target = room.players.get(targetId);
  const guesses = submitted.filter(v => v.targetId === targetId);
  const guessCounts = new Map();
  for (const v of guesses) {
    const g = norm(v.guess);
    if (g) guessCounts.set(g, (guessCounts.get(g) || 0) + 1);
  }
  let winningGuess = "";
  if (guessCounts.size) {
    const maxGuess = Math.max(...guessCounts.values());
    const guessWinners = [...guessCounts.entries()].filter(([, n]) => n === maxGuess);
    if (guessWinners.length === 1) winningGuess = guessWinners[0][0];
  }

  if (winningGuess && winningGuess === norm(target.realName)) {
    target.revealed = true;
    room.result = {
      type: "correct",
      alias: target.alias,
      realName: target.realName,
      message: "إجابة صحيحة! انكشفت الهوية."
    };
    room.chat.push({ alias: "النظام", text: `تم كشف هوية ${target.alias}.` });
    if ([...room.players.values()].every(p => p.revealed)) {
      finishGame(room);
      return;
    }
  } else {
    room.result = {
      type: "wrong",
      alias: target.alias,
      message: "التخمين غير صحيح. تستمر اللعبة."
    };
    room.chat.push({ alias: "النظام", text: "التخمين غير صحيح؛ تستمر اللعبة." });
  }
  room.round += 1;
  startDiscussion(room);
}

io.on("connection", socket => {
  socket.on("room:create", (data, cb = () => {}) => {
    const realName = cleanName(data?.realName);
    const alias = cleanName(data?.alias, 18);
    if (!realName || !alias) return cb({ ok: false, error: "اكتب الاسم والاسم المستعار." });
    let roomCode;
    do { roomCode = code(); } while (rooms.has(roomCode));
    const player = { id: socket.id, realName, alias, revealed: false, connected: true };
    const room = {
      code: roomCode, hostId: socket.id, players: new Map([[socket.id, player]]),
      phase: "lobby", round: 0, secondsLeft: ROUND_SECONDS,
      votes: new Map(), chat: [], timer: null, result: null
    };
    rooms.set(roomCode, room);
    socket.join(roomCode);
    socket.data.roomCode = roomCode;
    cb({ ok: true, code: roomCode, playerId: socket.id });
    emitRoom(room);
  });

  socket.on("room:join", (data, cb = () => {}) => {
    const roomCode = cleanName(data?.code, 6).toUpperCase();
    const realName = cleanName(data?.realName);
    const alias = cleanName(data?.alias, 18);
    const room = rooms.get(roomCode);
    if (!room) return cb({ ok: false, error: "الغرفة غير موجودة. تأكد من الرمز." });
    if (!realName || !alias) return cb({ ok: false, error: "اكتب الاسم والاسم المستعار." });
    if (room.phase !== "lobby") return cb({ ok: false, error: "بدأت اللعبة ولا يمكن دخول لاعبين جدد." });
    if ([...room.players.values()].some(p => norm(p.alias) === norm(alias))) return cb({ ok: false, error: "الاسم المستعار مستخدم." });
    const player = { id: socket.id, realName, alias, revealed: false, connected: true };
    room.players.set(socket.id, player);
    socket.join(roomCode);
    socket.data.roomCode = roomCode;
    cb({ ok: true, code: roomCode, playerId: socket.id });
    emitRoom(room);
  });

  socket.on("game:start", cb => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return cb?.({ ok: false, error: "الغرفة غير موجودة." });
    if (socket.id !== room.hostId) return cb?.({ ok: false, error: "المضيف فقط يستطيع بدء اللعبة." });
    if (room.phase !== "lobby") return cb?.({ ok: false, error: "اللعبة بدأت بالفعل." });
    if (room.players.size < 3) return cb?.({ ok: false, error: "تحتاج الغرفة إلى 3 لاعبين على الأقل." });
    room.round = 1;
    startDiscussion(room);
    cb?.({ ok: true });
  });

  socket.on("chat:send", (data, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    const player = room?.players.get(socket.id);
    const message = cleanName(data?.message, 240);
    if (!room || !player || room.phase !== "discussion") return cb({ ok: false, error: "الشات متاح أثناء النقاش فقط." });
    if (!message) return cb({ ok: false, error: "اكتب رسالة أولًا." });
    room.chat.push({ alias: player.alias, text: message, at: Date.now() });
    if (room.chat.length > 200) room.chat.shift();
    emitRoom(room);
    cb({ ok: true });
  });

  socket.on("vote:submit", (data, cb = () => {}) => {
    const room = rooms.get(socket.data.roomCode);
    const player = room?.players.get(socket.id);
    const targetId = String(data?.targetId || "");
    const guess = cleanName(data?.guess, 24);
    if (!room || !player) return cb({ ok: false, error: "الغرفة غير موجودة." });
    if (room.phase !== "voting") return cb({ ok: false, error: "التصويت غير مفتوح الآن." });
    if (player.revealed) return cb({ ok: false, error: "تم كشف هويتك بالفعل." });
    const target = room.players.get(targetId);
    if (!target || target.revealed) return cb({ ok: false, error: "اختر لاعبًا لم تُكشف هويته." });
    if (!guess) return cb({ ok: false, error: "اكتب الاسم الحقيقي الذي تتوقعه." });
    room.votes.set(socket.id, { targetId, guess });
    cb({ ok: true });
    const activeConnected = [...room.players.values()].filter(p => !p.revealed && p.connected).length;
    if (room.votes.size >= activeConnected) handleVotes(room);
    else io.to(room.code).emit("vote:progress", { count: room.votes.size, total: activeConnected });
  });

  socket.on("disconnect", () => {
    const roomCode = socket.data.roomCode;
    const room = rooms.get(roomCode);
    if (!room) return;
    const player = room.players.get(socket.id);
    if (player) player.connected = false;
    if (room.hostId === socket.id) {
      const next = [...room.players.values()].find(p => p.connected);
      if (next) room.hostId = next.id;
    }
    emitRoom(room);
    if ([...room.players.values()].every(p => !p.connected)) {
      stopTimer(room);
      setTimeout(() => {
        const r = rooms.get(roomCode);
        if (r && [...r.players.values()].every(p => !p.connected)) rooms.delete(roomCode);
      }, 60000);
    }
  });
});

app.get("/health", (_req, res) => res.json({ ok: true, service: "aldabish" }));
server.listen(PORT, () => console.log(`الدبيش يعمل على المنفذ ${PORT}`));
