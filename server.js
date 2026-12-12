const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });
const PORT = process.env.PORT || 3000;
app.use(express.static('public'));
app.get('/health', (_, res) => res.json({ ok: true, app: 'MPU Quiz' }));

const rooms = new Map();
const COLORS = ['#ef476f', '#3478f6', '#16a085', '#f4a62a'];
const clean = (v, n=180) => String(v ?? '').trim().slice(0,n);
const makeCode = () => { let c; do { c = String(Math.floor(100000 + Math.random()*900000)); } while (rooms.has(c)); return c; };
function publicRoom(room) {
  return { code: room.code, title: room.title, status: room.status, players: [...room.players.values()].map(p=>({id:p.id,name:p.name,score:p.score,answered: room.answers.has(p.id)})), questionIndex: room.questionIndex, total: room.questions.length, question: room.status==='question' ? room.questions[room.questionIndex] : null, answerCount: room.answers.size, playerCount: room.players.size, timeLimit: room.timeLimit, deadline: room.deadline, reveal: room.reveal, correctIndex: room.reveal ? room.questions[room.questionIndex]?.correctIndex : null, answerStats: room.reveal ? room.stats : null };
}
function emitRoom(room) { io.to(room.code).emit('room:update', publicRoom(room)); }
function endQuestion(room) {
  if (room.status !== 'question' || room.reveal) return;
  room.reveal = true;
  room.stats = [0,0,0,0];
  for (const a of room.answers.values()) if (a.choice >= 0 && a.choice < 4) room.stats[a.choice]++;
  const q = room.questions[room.questionIndex];
  for (const [pid, a] of room.answers) {
    if (a.choice === q.correctIndex) {
      const remaining = Math.max(0, room.deadline - Date.now());
      const bonus = Math.round(500 * remaining / (room.timeLimit*1000));
      const p = room.players.get(pid); if (p) p.score += 500 + bonus;
    }
  }
  if (room.timer) clearTimeout(room.timer);
  emitRoom(room);
}
function startQuestion(room) {
  if (room.timer) clearTimeout(room.timer);
  room.status = 'question'; room.reveal = false; room.answers.clear(); room.stats = [0,0,0,0];
  room.deadline = Date.now() + room.timeLimit*1000;
  room.timer = setTimeout(()=>endQuestion(room), room.timeLimit*1000);
  emitRoom(room);
}
io.on('connection', socket => {
  socket.on('host:create', (data, cb=()=>{}) => {
    const questions = Array.isArray(data?.questions) ? data.questions.slice(0,80).map(q=>({ text:clean(q.text,300), options:(q.options||[]).slice(0,4).map(x=>clean(x,140)), correctIndex:Math.max(0,Math.min(3,Number(q.correctIndex)||0)) })).filter(q=>q.text && q.options.length===4) : [];
    if (!questions.length) return cb({ok:false,error:'Додайте хоча б одне питання з чотирма варіантами.'});
    const code = makeCode();
    const room = { code, hostId:socket.id, title:clean(data.title,90)||'МПУ Quiz', questions, timeLimit:Math.max(5,Math.min(90,Number(data.timeLimit)||20)), players:new Map(), answers:new Map(), status:'lobby', questionIndex:-1, reveal:false, stats:[0,0,0,0], deadline:null, timer:null };
    rooms.set(code,room); socket.join(code); socket.data.hostCode=code;
    cb({ok:true,code,room:publicRoom(room)});
  });
  socket.on('host:restore', ({code}, cb=()=>{}) => {
    const room=rooms.get(clean(code,6)); if (!room || room.hostId!==socket.id) return cb({ok:false});
    socket.join(room.code); cb({ok:true,room:publicRoom(room)});
  });
  socket.on('player:join', ({code,name}, cb=()=>{}) => {
    code=clean(code,6); name=clean(name,24);
    const room=rooms.get(code);
    if (!room) return cb({ok:false,error:'Гру з таким кодом не знайдено.'});
    if (!name) return cb({ok:false,error:'Введіть ім’я або нікнейм.'});
    if (room.status==='finished') return cb({ok:false,error:'Ця гра вже завершена.'});
    const existing=[...room.players.values()].find(p=>p.name.toLowerCase()===name.toLowerCase());
    if (existing && existing.socketId!==socket.id) return cb({ok:false,error:'Це ім’я вже зайняте. Спробуйте інше.'});
    const id=existing?.id || crypto.randomUUID();
    const player={id,name,score:existing?.score||0,socketId:socket.id}; room.players.set(id,player);
    socket.join(code); socket.data.player={code,id};
    cb({ok:true,player:{id,name,score:player.score},room:publicRoom(room)}); emitRoom(room);
  });
  socket.on('host:start', ({code}, cb=()=>{}) => {
    const r=rooms.get(clean(code,6)); if(!r||r.hostId!==socket.id) return cb({ok:false});
    if(r.status!=='lobby') return cb({ok:false}); r.questionIndex=0; startQuestion(r); cb({ok:true});
  });
  socket.on('host:next', ({code}, cb=()=>{}) => {
    const r=rooms.get(clean(code,6)); if(!r||r.hostId!==socket.id||!r.reveal) return cb({ok:false});
    if(r.questionIndex+1>=r.questions.length){r.status='finished'; if(r.timer)clearTimeout(r.timer); emitRoom(r); return cb({ok:true,finished:true});}
    r.questionIndex++; startQuestion(r); cb({ok:true});
  });
  socket.on('player:answer', ({choice}, cb=()=>{}) => {
    const pinfo=socket.data.player; if(!pinfo) return cb({ok:false,error:'Спочатку приєднайтеся до гри.'});
    const r=rooms.get(pinfo.code); if(!r||r.status!=='question'||r.reveal) return cb({ok:false,error:'Зараз не можна відповідати.'});
    if(r.answers.has(pinfo.id)) return cb({ok:false,error:'Відповідь уже зарахована.'});
    choice=Number(choice); if(!Number.isInteger(choice)||choice<0||choice>3) return cb({ok:false});
    r.answers.set(pinfo.id,{choice,at:Date.now()}); cb({ok:true}); emitRoom(r);
  });
  socket.on('host:end', ({code}, cb=()=>{}) => {const r=rooms.get(clean(code,6)); if(!r||r.hostId!==socket.id)return cb({ok:false}); endQuestion(r);cb({ok:true});});
  socket.on('disconnect',()=>{const p=socket.data.player;if(p){const r=rooms.get(p.code);if(r){const pl=r.players.get(p.id);if(pl)pl.connected=false;emitRoom(r);}}});
});
server.listen(PORT,()=>console.log(`МПУ Quiz running on ${PORT}`));
