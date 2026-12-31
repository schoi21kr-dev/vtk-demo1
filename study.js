/**
 * VTK 데모 1 — 사용성 시험 모드 (입력 시간 자동 기록)
 *
 * 일반 시연 화면(index.html / m.html)과 분리된 시험 전용 화면:
 *  - /study    : 아이패드(숫자판 VNK) + 진행자 패널   (public/study.html)
 *  - /study/m  : 휴대폰(입력판 VIK)                   (public/study-m.html)
 *  - /study/r  : 원격 시험(진행자 없음). 같은 study.html을 원격 모드로 연다.
 *               참여자 번호(R1001~R5999)는 서버가 Google 시트 스크립트를 통해 겹치지 않게 배정하고,
 *               결과는 종료 때 Google 시트로 보낸다(환경 변수 STUDY_SHEET_URL, STUDY_SHEET_TOKEN).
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

// 결과 제출은 행이 많을 수 있어 이 경로만 본문 크기 한도를 넉넉히(기본 100kb → 1mb)
let express_json_big = (req, res, next) => next();
try { express_json_big = require('express').json({ limit: '1mb', type: () => true }); } catch (_) {}

module.exports = function attachStudy(app, io) {
  const rooms = new Map();          // key → 시험 세션
  const allRows = [];               // 서버 메모리 보관(참고용)
  try {
    if (fs.existsSync(LOG_FILE)) fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).forEach(l => { try { allRows.push(JSON.parse(l)); } catch (_) {} });
  } catch (_) {}

  setInterval(() => { const now = Date.now(); for (const [k, r] of rooms) if (now - r.touchedAt > ROOM_TTL_MS) rooms.delete(k); }, 10 * 60 * 1000);

  app.get('/study', (req, res) => res.sendFile(path.join(__dirname, 'public', 'study.html')));
  app.get('/study/m', (req, res) => res.sendFile(path.join(__dirname, 'public', 'study-m.html')));
  app.get(['/study/r', '/study/remote'], (req, res) => res.sendFile(path.join(__dirname, 'public', 'study.html')));

  // ── 원격 시험(진행자 없음): Google 시트(Apps Script 웹 앱)로 번호 배정·결과 수집 ──
  const SHEET_URL = process.env.STUDY_SHEET_URL || '';
  const SHEET_TOKEN = process.env.STUDY_SHEET_TOKEN || '';
  const remoteOn = () => !!(SHEET_URL && SHEET_TOKEN);
  const remoteKeys = new Map();     // key → { participant, at } (결과 제출 확인용, 24시간 보관)
  setInterval(() => { const now = Date.now(); for (const [k, v] of remoteKeys) if (now - v.at > 24 * 3600 * 1000) remoteKeys.delete(k); }, 30 * 60 * 1000);
  async function sheetCall(body) {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 45000);   // Apps Script는 오래 쉬다 처음 부를 때 느림
    try {
      const r = await fetch(SHEET_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, token: SHEET_TOKEN }), redirect: 'follow', signal: ctl.signal });
      const text = await r.text();
      let d; try { d = JSON.parse(text); } catch (_) { throw new Error('시트 응답 오류(' + r.status + ')'); }
      if (!d.ok) throw new Error(d.error || '시트 오류');
      return d;
    } finally { clearTimeout(tm); }
  }
  function serverPin() {   // 숫자가 겹치지 않는 4자리, 1234 같은 연속 번호 제외
    for (;;) { const d = generatePi().slice(0, 4).join(''); if (!'0123456789'.includes(d) && !'9876543210'.includes(d)) return d; }
  }
  const okText = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
  const okCell = (v) => v == null ? '' : typeof v === 'number' ? v : String(v).slice(0, 300);

  // 상태 확인. ?check=1 이면 Google 시트 연결까지 시험(설정 확인용)
  let lastWarm = 0;
  app.get('/api/study/remote/status', async (req, res) => {
    if (req.query.warm && remoteOn() && Date.now() - lastWarm > 5 * 60 * 1000) {   // 안내 화면을 열 때 시트 스크립트를 미리 깨움(5분에 한 번)
      lastWarm = Date.now(); sheetCall({ action: 'ping' }).catch(() => {});
    }
    if (!req.query.check) return res.json({ on: remoteOn() });
    if (!remoteOn()) return res.json({ on: false, sheet: '환경 변수 STUDY_SHEET_URL, STUDY_SHEET_TOKEN 이 없습니다' });
    try { await sheetCall({ action: 'ping' }); res.json({ on: true, sheet: 'ok' }); }
    catch (e) { res.json({ on: true, sheet: '연결 실패: ' + e.message }); }
  });

  // 사전 문항을 마치면: 연령대로 참여자 번호 배정 + 시험용 번호 생성 + 시험 세션 열기
  app.post('/api/study/remote/start', async (req, res) => {
    if (!remoteOn()) return res.status(503).json({ error: 'remote-off' });
    const group = parseInt(req.body.group, 10);
    if (!((group >= 1 && group <= 5) || group === 9)) return res.status(400).json({ error: 'group' });   // 9: 연령대 무응답
    let participant;
    const reqId = /^[0-9a-f]{16}$/.test(String(req.body.req || '')) ? String(req.body.req) : '';
    try { participant = (await sheetCall({ action: 'assign', group, req: reqId })).participant; }
    catch (e) { console.log('[Study] remote assign 실패:', e.message); return res.status(502).json({ error: 'sheet' }); }
    if (!/^R[1-59]\d{3,4}$/.test(participant || '')) return res.status(502).json({ error: 'sheet' });
    const pin = serverPin();
    const key = crypto.randomBytes(9).toString('hex');
    rooms.set(key, {
      key, participant, pin: pin.split('').map(Number), pinLen: 4, remote: true,
      condition: 'VTK', trial: 0, attempt: 0, run: 0, state: 'paired-wait', pi: null, cur: null,
      deviceDisplay: parseDevice(req.headers['user-agent']), devicePhone: null,
      phoneConnected: false, createdAt: Date.now(), touchedAt: Date.now()
    });
    remoteKeys.set(key, { participant, at: Date.now() });
    const base = `${req.headers['x-forwarded-proto'] || req.protocol}://${req.get('host')}`;
    console.log(`[Study] remote start ${participant} key=${key.slice(0, 6)}…`);
    // 시험용 번호는 참여자 화면에 한 번 보여 주기 위해서만 돌려줌(기록·시트에는 남기지 않음)
    res.json({ key, participant, pin, pinLen: 4, trial: 0, phoneUrl: `${base}/study/m?k=${key}`, demoVersion: DEMO_VERSION });
  });

  // 참여하지 않음: 시각·언어만
  app.post('/api/study/remote/decline', async (req, res) => {
    if (!remoteOn()) return res.status(503).json({ error: 'remote-off' });
    try { await sheetCall({ action: 'decline', at: okText(req.body.at, 30), lang: okText(req.body.lang, 5) }); res.json({ ok: true }); }
    catch (e) { res.status(502).json({ error: 'sheet' }); }
  });

  // 종료(또는 중단) 때 결과 제출: 시트별 행. 같은 참여자 번호로 다시 보내면 시트에서 덮어씀
  const SHEET_NAMES = ['참가자', '시행기록', '시도별'];
  app.post('/api/study/remote/submit', express_json_big, async (req, res) => {
    if (!remoteOn()) return res.status(503).json({ error: 'remote-off' });
    const { key, sheets } = req.body || {};
    const reg = remoteKeys.get(key);
    if (!reg) return res.status(403).json({ error: 'key' });
    if (!Array.isArray(sheets)) return res.status(400).json({ error: 'sheets' });
    const clean = [];
    for (const s of sheets) {
      if (!s || !SHEET_NAMES.includes(s.name) || !Array.isArray(s.header) || !Array.isArray(s.rows) || s.rows.length > 300 || s.header.length > 60) return res.status(400).json({ error: 'sheet-shape' });
      const rows = s.rows.filter(r => Array.isArray(r) && r[0] === reg.participant).map(r => r.slice(0, s.header.length).map(okCell));
      clean.push({ name: s.name, header: s.header.map(h => okText(String(h), 60)), rows });
    }
    try { await sheetCall({ action: 'submit', participant: reg.participant, sheets: clean }); reg.at = Date.now(); res.json({ ok: true, participant: reg.participant }); }
    catch (e) { console.log('[Study] remote submit 실패:', e.message); res.status(502).json({ error: 'sheet' }); }
  });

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
      deviceDisplay: room.deviceDisplay, devicePhone: room.devicePhone, phoneVia: room.phoneConnected ? room.phoneVia : null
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

    // ── 대기 연결(station): 휴대폰을 한 번 연결해 두면 다음 참여자부터 QR 없이 자동으로 이어짐 ──
    const SID_RE = /^[a-f0-9]{16,32}$/;
    const stationLast = module.exports.stationLast || (module.exports.stationLast = new Map());
    const stationPhones = (sid) => { const r = io.sockets.adapter.rooms.get(`station-${sid}`); return r ? r.size : 0; };
    const stationNotify = (sid) => io.to(`station-disp-${sid}`).emit('station-state', { phones: stationPhones(sid) });
    socket.on('station-join', ({ sid, role } = {}, ack) => {
      if (!SID_RE.test(String(sid || ''))) { if (typeof ack === 'function') ack({ ok: false }); return; }
      if (role === 'phone') {
        socket.join(`station-${sid}`); socket.data.station = sid;
        // 화면이 꺼져 있던 사이 PC가 시험을 열었으면 다시 알려 줌(2분 안, 아직 휴대폰이 안 붙은 시험만)
        const last = stationLast.get(sid), rm = last && rooms.get(last.key);
        if (rm && !rm.phoneConnected && Date.now() - last.at < 120000) socket.emit('station-go', last.msg);
      }
      else socket.join(`station-disp-${sid}`);
      if (typeof ack === 'function') ack({ ok: true, phones: stationPhones(sid) });
      stationNotify(sid);
    });
    // PC가 새 시험 세션을 열면 대기 중인 휴대폰에 그 세션으로 들어오라고 알림
    socket.on('station-go', ({ sid, key, lang, r } = {}, ack) => {
      if (!SID_RE.test(String(sid || '')) || !rooms.get(key)) { if (typeof ack === 'function') ack({ phones: 0 }); return; }
      const n = stationPhones(sid);
      const msg = { key, lang: /^[a-z]{2}$/.test(lang || '') ? lang : 'ko', r: !!r };
      stationLast.set(sid, { key, msg, at: Date.now() });
      if (n) io.to(`station-${sid}`).emit('station-go', msg);
      if (typeof ack === 'function') ack({ phones: n });
    });
    socket.on('station-leave', () => { const sid = socket.data.station; if (sid) { socket.leave(`station-${sid}`); socket.data.station = null; stationNotify(sid); } });

    socket.on('study-join', ({ key, role, rtt, dev, via, own } = {}, ack) => {
      const room = rooms.get(key);
      if (!room) { if (typeof ack === 'function') ack({ ok: false, error: '시험 세션이 없거나 끝났습니다' }); return; }
      if (role === 'phone') { dev = /^[a-f0-9]{16}$/.test(dev || '') ? dev : ''; via = via === 'auto' ? 'auto' : 'scan'; const old = room.phoneSock && room.phoneSock !== socket.id ? io.sockets.sockets.get(room.phoneSock) : null; if (old && old.connected && !(dev && dev === room.phoneDev)) { if (via === 'scan' && room.phoneVia === 'auto' && !room.run) { old.leave(`study-${key}`); old.leave(`study-phone-${key}`); old.data.studyKey = null; old.emit('study-kicked'); } else { if (typeof ack === 'function') ack({ ok: false, busy: true }); return; } } room.phoneSock = socket.id; room.phoneDev = dev; room.phoneVia = via; room.phoneOwn = own === 'staff' ? 'staff' : (own === 'other' ? 'other' : ''); } socket.join(`study-${key}`);
      socket.join(role === 'display' ? `study-display-${key}` : `study-phone-${key}`);
      socket.data.studyKey = key; socket.data.studyRole = role;
      if (role === 'phone') {
        room.phoneConnected = true;
        room.devicePhone = parseDevice(socket.handshake.headers['user-agent']) + (room.phoneOwn === 'staff' ? ' \u00b7 \uc870\uc0ac\uc6d0 \ud734\ub300\ud3f0' : (room.phoneOwn === 'other' ? ' \u00b7 \ucc38\uc5ec\uc790 \ud734\ub300\ud3f0' : ''));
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

    // 아이패드·PC 화면을 새로고침한 경우: 진행 중이던 시험을 끝내고 휴대폰 화면을 닫음(지금까지의 기록은 그대로 남음)
    socket.on('study-abandon', ({ key } = {}) => {
      const room = rooms.get(key);
      if (!room) return;
      io.to(`study-phone-${key}`).emit('study-ended');
      rooms.delete(key);
      console.log(`[Study] abandon ${room.participant} (새로고침)`);
    });

    socket.on('disconnect', () => {
      if (socket.data.station) stationNotify(socket.data.station);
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
