/**
 * VTK 데모 1 — 사용성 시험 모드 (입력 시간 자동 기록)
 *
 * 일반 시연 화면(index.html / m.html)과 분리된 시험 전용 화면:
 *  - /study    : 아이패드(숫자판 VNK) + 진행자 패널   (public/study.html)
 *  - /study/m  : 휴대폰(입력판 VIK)                   (public/study-m.html)
 *
 * 기록 원칙(「연구 설계와 진행자 프로토콜」 부록 B)
 *  - 시도 1번마다 1행. 시각은 모두 서버 시계 기준(ms).
 *    두 기기는 접속 때와 30초마다 서버와 시계 차이를 재서(왕복 지연이 가장 짧은 표본 사용)
 *    기기에서 일어난 순간(숫자판이 화면에 그려진 순간, 터치 순간)을 서버 시각으로 바꿔 기록한다.
 *  - 입력 시간 = 아이패드에 숫자판이 그려진 순간 ~ 휴대폰에서 마지막 자리를 누른 순간
 *    (데모 1은 별도 [확인] 버튼 없이 마지막 자리를 누르면 바로 제출됨).
 *  - 시험용 번호와 입력한 숫자 원문은 로그에 남기지 않는다(누른 위치의 정오만 기록).
 *    시험용 번호는 해당 시험 세션의 메모리에만 있고, 세션 종료 시 지운다.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEMO_VERSION = 'demo1-study-20261211';
const MAX_ATTEMPTS = 3;                 // 한 회차 최대 시도 수(프로토콜)
const RETRY_DELAY_MS = 1500;            // 실패 후 새 숫자판을 띄우기까지(실패 안내 표시 시간)
const NUMERIC_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10];   // server.js와 같은 격자 규칙
const LOG_FILE = path.join(__dirname, 'study-log.jsonl');  // 서버 보조 보관(재배포·재시작 시 사라질 수 있음)
const ROOM_TTL_MS = 3 * 60 * 60 * 1000;
const TARGET_TRIALS = 5;                // 프로토콜 기본 회차 수(이보다 먼저 끝내면 조기 종료로 기록)

function generatePi() {
  const arr = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  for (let i = arr.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}
const cellOfDigit = (pi, d) => NUMERIC_INDICES[pi[d]];

function parseDevice(ua) {
  ua = ua || '';
  if (/iPad/.test(ua)) return 'iPad';
  const m = ua.match(/Android [\d.]+; ([^;)]+)/);
  if (m) return 'Android ' + m[1].trim();
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/Macintosh/.test(ua)) return 'Mac/iPadOS';
  if (/Windows/.test(ua)) return 'Windows';
  return ua.slice(0, 40);
}

const r2 = (ms) => (ms == null ? null : Math.round(ms / 10) / 100);   // ms → 초(소수 둘째 자리)

module.exports = function attachStudy(app, io) {
  const rooms = new Map();          // key → 시험 세션
  const allRows = [];               // 서버 메모리 보관(참고용)
  try {
    if (fs.existsSync(LOG_FILE)) fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).forEach(l => { try { allRows.push(JSON.parse(l)); } catch (_) {} });
  } catch (_) {}

  setInterval(() => { const now = Date.now(); for (const [k, r] of rooms) if (now - r.touchedAt > ROOM_TTL_MS) rooms.delete(k); }, 10 * 60 * 1000);

  app.get('/study', (req, res) => res.sendFile(path.join(__dirname, 'public', 'study.html')));
  app.get('/study/m', (req, res) => res.sendFile(path.join(__dirname, 'public', 'study-m.html')));

  // 진행자가 참여자 번호·시험용 번호를 넣고 시험 세션을 연다
  app.post('/api/study/start', (req, res) => {
    const participant = String(req.body.participant || '').trim().toUpperCase();
    const pin = String(req.body.pin || '').trim();
    const startTrial = Math.max(1, parseInt(req.body.startTrial, 10) || 1);
    if (!/^P\d{3}$/.test(participant)) return res.status(400).json({ error: '참여자 번호 형식: P101' });
    if (!/^\d{4}$|^\d{6}$/.test(pin)) return res.status(400).json({ error: '시험용 번호는 4자리 또는 6자리 숫자' });
    const key = crypto.randomBytes(9).toString('hex');
    const room = {
      key, participant, pin: pin.split('').map(Number), pinLen: pin.length,
      condition: 'VTK', trial: startTrial - 1, attempt: 0, run: 0,
      state: 'paired-wait',            // paired-wait → ready → showing → (success|retry|failed) → ready ...
      pi: null, cur: null,
      deviceDisplay: parseDevice(req.headers['user-agent']), devicePhone: null,
      phoneConnected: false, createdAt: Date.now(), touchedAt: Date.now()
    };
    rooms.set(key, room);
    const base = `${req.protocol}://${req.get('host')}`;
    console.log(`[Study] start ${participant} key=${key.slice(0, 6)}… startTrial=${startTrial}`);
    res.json({ key, participant, pinLen: room.pinLen, trial: room.trial, phoneUrl: `${base}/study/m?k=${key}`, demoVersion: DEMO_VERSION });
  });

  function snapshot(room) {
    return {
      participant: room.participant, condition: room.condition, trial: room.trial, attempt: room.attempt,
      state: room.state, pinLen: room.pinLen, phoneConnected: room.phoneConnected, target: TARGET_TRIALS,
      deviceDisplay: room.deviceDisplay, devicePhone: room.devicePhone
    };
  }
  function broadcast(room) {
    room.touchedAt = Date.now();
    io.to(`study-${room.key}`).emit('study-state', snapshot(room));
  }

  // 새 숫자판(시도) 시작
  function showArrangement(room) {
    room.pi = generatePi();
    room.attempt += 1;
    room.state = 'showing';
    room.cur = {
      t_emit: Date.now(), t_display: null, t_display_recv: null, display_offset_rtt: null,
      touches: [],            // { kind:'cell'|'back', cell, t, t_recv, pos, correct }
      input: [],              // 현재 입력된 칸(지움 반영)
      delete_count: 0, wrong_key_count: 0
    };
    io.to(`study-display-${room.key}`).emit('study-show', { pi: room.pi, trial: room.trial, attempt: room.attempt, pinLen: room.pinLen });
    io.to(`study-phone-${room.key}`).emit('study-input-open', { trial: room.trial, attempt: room.attempt, pinLen: room.pinLen });
    broadcast(room);
  }

  function finishAttempt(room) {
    const c = room.cur;
    const digits = c.input.map(cell => { for (let d = 0; d < 10; d++) if (cellOfDigit(room.pi, d) === cell) return d; return null; });
    const ok = digits.length === room.pinLen && digits.every((d, i) => d === room.pin[i]);
    const cellTouches = c.touches.filter(t => t.kind === 'cell');
    const first = c.touches[0];
    const last = c.touches[c.touches.length - 1];
    const tDisplay = c.t_display != null ? c.t_display : c.t_emit;   // 그림 완료 신호가 없으면 서버 송신 시각
    const row = {
      participant_id: room.participant,
      condition: room.condition,
      trial: room.trial,
      attempt: room.attempt,
      run: room.run,
      result: ok ? '성공' : '실패',
      duration_s: r2(last.t - tDisplay),                         // 입력 시간(초)
      first_touch_s: r2(first.t - tDisplay),                     // 첫 터치까지(반응 시간)
      input_span_s: r2(last.t_local - first.t_local),            // 휴대폰 안에서 첫 터치~마지막 터치(같은 시계)
      duration_server_s: r2(last.t_recv - c.t_emit),             // 참고: 서버 송신~서버 수신(통신 지연 포함)
      touch_count: c.touches.length,
      key_count: cellTouches.length,
      delete_count: c.delete_count,
      wrong_key_count: c.wrong_key_count,
      t_display: tDisplay, t_first_touch: first.t, t_confirm: last.t,
      t_display_source: c.t_display != null ? 'display-sync' : 'server-emit',
      clock_rtt_display_ms: room.rttDisplay != null ? Math.round(room.rttDisplay) : null,
      clock_rtt_phone_ms: room.rttPhone != null ? Math.round(room.rttPhone) : null,
      session_id: room.key.slice(0, 8),
      demo_version: DEMO_VERSION,
      device_display: room.deviceDisplay, device_phone: room.devicePhone,
      recorded_at: new Date().toISOString()
    };
    allRows.push(row);
    try { fs.appendFileSync(LOG_FILE, JSON.stringify(row) + '\n'); } catch (_) {}
    console.log(`[Study] ${row.participant_id} T${row.trial}-A${row.attempt} ${row.result} ${row.duration_s}s`);

    io.to(`study-display-${room.key}`).emit('study-row', row);
    io.to(`study-phone-${room.key}`).emit('study-result', { ok });
    room.pi = null; room.cur = null;
    if (ok) { room.state = 'success'; broadcast(room); return; }
    if (room.attempt >= MAX_ATTEMPTS) { room.state = 'failed'; broadcast(room); return; }
    room.state = 'retry'; broadcast(room);
    setTimeout(() => { if (rooms.get(room.key) === room && room.state === 'retry') showArrangement(room); }, RETRY_DELAY_MS);
  }

  io.on('connection', (socket) => {
    // 시계 맞춤: 클라이언트가 보낸 시각을 그대로 돌려주며 서버 시각을 덧붙임
    socket.on('study-tsync', (c0, ack) => { if (typeof ack === 'function') ack({ c0, s: Date.now() }); });

    socket.on('study-join', ({ key, role, rtt }, ack) => {
      const room = rooms.get(key);
      if (!room) { if (typeof ack === 'function') ack({ ok: false, error: '시험 세션이 없거나 끝났습니다' }); return; }
      socket.join(`study-${key}`);
      socket.join(role === 'display' ? `study-display-${key}` : `study-phone-${key}`);
      socket.data.studyKey = key; socket.data.studyRole = role;
      if (role === 'phone') {
        room.phoneConnected = true;
        room.devicePhone = parseDevice(socket.handshake.headers['user-agent']);
        if (room.state === 'paired-wait') room.state = 'ready';
      }
      // 휴대폰에만 시험용 번호를 보여 줌(실제 사용자가 자기 비밀번호를 기억하는 조건을 대신함). 로그·기록에는 남기지 않음.
      if (typeof ack === 'function') ack(role === 'phone' ? { ok: true, state: snapshot(room), hint: room.pin.join('') } : { ok: true, state: snapshot(room) });
      broadcast(room);
      // 다시 접속한 경우 진행 중인 숫자판 복구
      if (room.state === 'showing' && room.cur) {
        if (role === 'display') socket.emit('study-show', { pi: room.pi, trial: room.trial, attempt: room.attempt, pinLen: room.pinLen, resumed: true });
        else socket.emit('study-input-open', { trial: room.trial, attempt: room.attempt, pinLen: room.pinLen, resumed: true, entered: room.cur.input.length });
      }
    });

    socket.on('study-clock', ({ key, rtt }) => {
      const room = rooms.get(key); if (!room || rtt == null) return;
      if (socket.data.studyRole === 'display') room.rttDisplay = rtt; else room.rttPhone = rtt;
    });

    // 회차 시작: 참여자(휴대폰)는 다음 회차만, 진행자(아이패드 비상 버튼)는 같은 회차 다시 하기(redo)도 가능
    socket.on('study-begin', ({ key, redo, trial }) => {
      const room = rooms.get(key);
      if (!room) return;
      if (socket.data.studyRole === 'phone') { redo = false; trial = null; }
      else if (socket.data.studyRole !== 'display') return;
      if (room.state === 'showing' || room.state === 'retry') return;
      if (!room.phoneConnected) return;
      room.prevTrial = room.trial;
      if (trial && Number.isInteger(trial) && trial > 0) room.trial = trial;
      else if (!redo) room.trial += 1;
      room.attempt = 0; room.run += 1;
      showArrangement(room);
    });

    // 진행 중인 시도 취소(기록하지 않음)
    socket.on('study-abort', ({ key }) => {
      const room = rooms.get(key);
      if (!room || socket.data.studyRole !== 'display') return;
      if (room.state === 'showing' || room.state === 'retry') {
        room.pi = null; room.cur = null; room.attempt = 0; room.state = 'ready'; room.trial = room.prevTrial || 0;
        io.to(`study-phone-${key}`).emit('study-input-close');
        io.to(`study-display-${key}`).emit('study-hide');
        broadcast(room);
      }
    });

    // 아이패드: 숫자판을 실제로 그린 순간(서버 시각으로 환산한 값)
    socket.on('study-shown', ({ key, attempt, t }) => {
      const room = rooms.get(key);
      if (!room || !room.cur || attempt !== room.attempt || room.cur.t_display != null) return;
      const now = Date.now();
      room.cur.t_display_recv = now;
      // 환산 시각이 서버 송신 전이거나 수신 후면(시계 맞춤 오류) 수신 시각으로 대체
      room.cur.t_display = (typeof t === 'number' && t >= room.cur.t_emit - 50 && t <= now + 50) ? t : now;
    });

    // 휴대폰: 칸 터치 / 지움
    socket.on('study-touch', ({ key, attempt, kind, cell, t, tl }) => {
      const room = rooms.get(key);
      if (!room || !room.cur || room.state !== 'showing' || attempt !== room.attempt || socket.data.studyRole !== 'phone') return;
      const c = room.cur;
      const now = Date.now();
      const tt = (typeof t === 'number' && Math.abs(t - now) < 5000) ? t : now;
      if (kind === 'back') {
        if (c.input.length === 0) return;
        c.input.pop(); c.delete_count += 1;
        c.touches.push({ kind, t: tt, t_local: tl, t_recv: now });
        return;
      }
      if (!NUMERIC_INDICES.includes(cell) || c.input.length >= room.pinLen) return;
      const pos = c.input.length;
      const correct = cell === cellOfDigit(room.pi, room.pin[pos]);
      if (!correct) c.wrong_key_count += 1;
      c.input.push(cell);
      c.touches.push({ kind, cell, pos, correct, t: tt, t_local: tl, t_recv: now });
      if (c.input.length === room.pinLen) finishAttempt(room);
    });

    // 참여자 종료(휴대폰 [종료] 또는 진행자 비상 버튼). 시험용 번호를 메모리에서 지움
    socket.on('study-end', ({ key }) => {
      const room = rooms.get(key);
      if (!room || !['display', 'phone'].includes(socket.data.studyRole)) return;
      if (room.state === 'showing' || room.state === 'retry') return;   // 입력 중에는 끝내지 않음
      const completed = (room.state === 'success' || room.state === 'failed') ? room.trial : Math.max(0, room.trial);
      io.to(`study-display-${key}`).emit('study-finished', { participant: room.participant, completed, early: completed < TARGET_TRIALS, by: socket.data.studyRole });
      io.to(`study-phone-${key}`).emit('study-ended');
      rooms.delete(key);
      console.log(`[Study] end ${room.participant}`);
    });

    socket.on('disconnect', () => {
      const key = socket.data.studyKey; const room = key && rooms.get(key);
      if (!room) return;
      if (socket.data.studyRole === 'phone') {
        setTimeout(() => {
          const r = io.sockets.adapter.rooms.get(`study-phone-${key}`);
          if (!r || r.size === 0) { room.phoneConnected = false; broadcast(room); }
        }, 1500);
      }
    });
  });

  // 서버 보관 로그(보조). 아이패드 화면의 내려받기가 기본이며, 이것은 아이패드 기록이 사라졌을 때 대비용.
  // STUDY_TOKEN 환경 변수를 설정한 경우에만 열린다.
  app.get('/api/study/rows', (req, res) => {
    const token = process.env.STUDY_TOKEN;
    if (!token || req.query.token !== token) return res.status(403).json({ error: 'STUDY_TOKEN 필요' });
    const p = req.query.participant ? String(req.query.participant).toUpperCase() : null;
    res.json(p ? allRows.filter(r => r.participant_id === p) : allRows);
  });
};
