/**
 * VTK Demo 1 Server (Render 배포용) — 사양서 v2: 등록 기기 인증(2요소) 적용
 *
 * 구성:
 *  - PC      : VNK (0~9 숫자표시) + QR + 관리(모드/잠금) 패널. 계정을 지정해 세션 시작.
 *  - 휴대폰  : VIK (무표시 좌표입력) + 기기 등록(WebAuthn 패스키) + 스캔 후 기기 서명.
 *  - 서버    : ① 기기 확인(등록 공개키로 서명 검증) + ② 비밀번호 확인(좌표→숫자→해시 비교).
 *              두 관문을 독립 검증 — 둘 다 통과해야 승인.
 *
 * 2요소 인증:
 *  - 지식(비밀번호) + 소유(등록 기기). 보안 모드에서는 PC가 로그인한 계정에
 *    등록된 패스키로 서명을 통과한 휴대폰만 VIK가 열림.
 *  - 체험 모드: 기기 확인 없이 누구나 체험(기존 데모 1 동작). 비밀번호 관문은 유지.
 */

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse
} = require('@simplewebauthn/server');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*", methods: ["GET", "POST"] } });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());
app.set('trust proxy', true);   // Render 프록시 뒤에서 실제 클라이언트 IP·프로토콜 획득
require('./study')(app, io);   // 사용성 시험 모드(/study, /study/m) — 입력 시간 자동 기록

const QR_TTL_MS = 1 * 60 * 1000;   // QR 1회용 유효시간(1분)
const DEMO_PASSWORD = '2468';      // 데모 기본 비밀번호(화면엔 **** 마스킹)
const MAX_FAILS = 3;               // 연속 실패 잠금 임계값

// ===== 영속 저장 (간단한 JSON 파일) =====
// 모드·계정(비밀번호 커밋먼트·등록 공개키·실패횟수·잠금)을 저장.
// ※ Render 재배포 시 파일이 초기화될 수 있음 — 영구 보존이 필요하면 외부 DB로 교체.
const DATA_FILE = path.join(__dirname, 'data.json');
let store = { mode: 'demo', accounts: {} };   // mode: 'demo' | 'security'
// 시드 계정: 각 계정의 비밀번호를 고정 등록(화면엔 **** 마스킹).
//  - demo-user : 1357   - admin : 2468
const SEED_ACCOUNTS = { 'demo-user': '1357', 'admin': '2468' };
function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const j = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (j && typeof j === 'object') { store.mode = j.mode || 'demo'; store.accounts = j.accounts || {}; }
      if (!['demo', 'security'].includes(store.mode)) store.mode = 'demo';   // 과거 register-demo 등 무효값 보정
    }
  } catch (e) { console.error('[Store] load 실패', e.message); }
}
// 시드 계정 비밀번호를 항상 보장(등록 기기·잠금 상태는 보존). 재배포로 저장소가 비어도 복원됨.
function seedAccounts() {
  for (const [id, pw] of Object.entries(SEED_ACCOUNTS)) {
    const ex = store.accounts[id];
    const salt = (ex && ex.salt) || generateSalt();
    store.accounts[id] = {
      salt, commitment: sha256(pw + salt),
      creds: (ex && ex.creds) || [], failCount: (ex && ex.failCount) || 0, locked: (ex && ex.locked) || false
    };
  }
  saveStore();
}
let saveTimer = null;
function saveStore() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2)); }
    catch (e) { console.error('[Store] save 실패', e.message); }
  }, 150);
}
loadStore();
seedAccounts();   // demo-user=1357, admin=2468 비밀번호 고정 보장

// 계정 조회/생성 — 새 계정은 기본 비밀번호(2468)로 자동 생성
function getAccount(id, createIfMissing) {
  if (!id) return null;
  let a = store.accounts[id];
  if (!a && createIfMissing) {
    const salt = generateSalt();
    a = store.accounts[id] = { salt, commitment: sha256(DEMO_PASSWORD + salt), creds: [], failCount: 0, locked: false };
    saveStore();
    console.log(`[Account] 생성: ${id} (기본 비밀번호 설정)`);
  }
  return a || null;
}
const b64 = (u) => Buffer.from(u).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));
function rpInfo(req) { return { rpID: req.hostname, origin: `${req.protocol}://${req.get('host')}` }; }

// ===== 접속 정보(기존 데모 1과 동일) =====
function clientIpOf(req) {
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xf || (req.socket && req.socket.remoteAddress) || '';
}
// IP 일부 마스킹: IPv4는 뒤 두 옥텟, IPv6는 앞 두 그룹만 노출
function maskIp(ip) {
  if (!ip) return '';
  let s = ip.replace(/^::ffff:/, '');
  if (s.includes(':')) { const g = s.split(':').filter(Boolean); return (g.slice(0, 2).join(':') || s) + ':*:*'; }
  const p = s.split('.');
  if (p.length === 4) return p[0] + '.' + p[1] + '.*.*';
  return s;
}
function parseUA(ua) {
  ua = ua || '';
  let os = '알 수 없음';
  if (/Windows NT 10/.test(ua)) os = 'Windows 10/11';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/Linux/.test(ua)) os = 'Linux';
  let br = '알 수 없음';
  if (/Edg\//.test(ua)) br = 'Edge';
  else if (/SamsungBrowser/.test(ua)) br = 'Samsung Internet';
  else if (/OPR\/|Opera/.test(ua)) br = 'Opera';
  else if (/Chrome\//.test(ua)) br = 'Chrome';
  else if (/Firefox\//.test(ua)) br = 'Firefox';
  else if (/Safari\//.test(ua)) br = 'Safari';
  return os + ' · ' + br;
}
const KR_REGION = {
  '11': '서울특별시', '26': '부산광역시', '27': '대구광역시', '28': '인천광역시',
  '29': '광주광역시', '30': '대전광역시', '31': '울산광역시', '50': '세종특별자치시',
  '41': '경기도', '42': '강원특별자치도', '43': '충청북도', '44': '충청남도',
  '45': '전북특별자치도', '46': '전라남도', '47': '경상북도', '48': '경상남도', '49': '제주특별자치도'
};
function geoLookup(ip) {
  return new Promise((resolve) => {
    if (!ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd|fe80)/.test(ip)) {
      return resolve({ ko: '로컬/사설망', en: 'Local/Private' });
    }
    const unknown = { ko: '알 수 없음', en: 'Unknown' };
    try {
      const r = http.get('http://ip-api.com/json/' + encodeURIComponent(ip) + '?fields=status,country,countryCode,region,regionName,city,district,zip', { timeout: 2500 }, (resp) => {
        let data = '';
        resp.on('data', c => data += c);
        resp.on('end', () => {
          try {
            const j = JSON.parse(data);
            if (j.status !== 'success') return resolve(unknown);
            const dedupe = (arr) => arr.filter(Boolean).filter((v, i, a) => a.indexOf(v) === i);
            const enBase = dedupe([j.district, j.city, j.regionName, j.country]).join(', ') || 'Unknown';
            const en = enBase + (j.zip ? ' (' + j.zip + ')' : '');
            let ko;
            if (j.countryCode === 'KR') {
              const sido = KR_REGION[j.region] || j.regionName || '';
              const detail = dedupe([j.city, j.district]).filter(v => v !== j.regionName);
              ko = ('대한민국' + (sido ? ' ' + sido : '') + (detail.length ? ' ' + detail.join(' ') : '')).trim() + (j.zip ? ' (' + j.zip + ')' : '');
            } else { ko = en; }
            resolve({ ko: ko || '알 수 없음', en });
          } catch (_) { resolve(unknown); }
        });
      });
      r.on('error', () => resolve(unknown));
      r.on('timeout', () => { r.destroy(); resolve(unknown); });
    } catch (_) { resolve(unknown); }
  });
}

const sessions = new Map();
const adminSessions = new Map();         // asid → 관리자 인증 세션(등록/해제를 VTK 2기기로 승인)
const pendingReg = new Map();            // account → { challenge, at } : 기기 등록 챌린지 보관(미사용·호환용)
const hubReady = new Map();
const HUB_READY_TTL_MS = 2 * 60 * 1000;
setInterval(() => { const now = Date.now(); for (const [k, v] of hubReady) { if (now - v.at > HUB_READY_TTL_MS) hubReady.delete(k); } }, 60 * 1000);
setInterval(() => { const now = Date.now(); for (const [k, v] of pendingReg) { if (now - v.at > 5 * 60 * 1000) pendingReg.delete(k); } }, 60 * 1000);
setInterval(() => { const now = Date.now(); for (const [k, v] of adminSessions) { if (now - v.createdAt > 10 * 60 * 1000) adminSessions.delete(k); } }, 60 * 1000);

function generateSessionId() { return crypto.randomBytes(8).toString('hex'); }
function generatePi() {
  const arr = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  for (let i = arr.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1);[arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}
function generateSalt() { return crypto.randomBytes(16).toString('hex'); }
function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

// ===== 숫자 매칭(세션 확인) — PC에 표시된 2자리 번호를 휴대폰 후보 3개 중에서 선택 =====
function genMatchNum() { return 10 + crypto.randomInt(0, 90); }   // 10~99 (2자리)
function makeCandidates(correct) {
  const set = new Set([correct]);
  while (set.size < 3) set.add(genMatchNum());
  const arr = [...set];
  for (let i = arr.length - 1; i > 0; i--) { const j = crypto.randomInt(0, i + 1);[arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}

// PC 로그: 종류를 구분해 기록 (미등록 기기 거절 / 비밀번호 불일치 / 잠금 / 성공 등)
const PCLOG_TO_EVENT = { 'success': 'login-success', 'password-mismatch': 'login-fail', 'locked': 'locked', 'device-rejected': 'device-rejected' };
function pcLog(sid, kind, extra) {
  if (sid) io.to(`pc-${sid}`).emit('pc-log', { kind, extra: extra || null, at: Date.now() });
  if (PCLOG_TO_EVENT[kind]) logEvent(PCLOG_TO_EVENT[kind], extra && extra.account, extra);   // 활동 로그 기록
}

// 활동 로그(로그인 성공·실패·거절·잠금·기기 등록/해제) — 메모리 보관(최신순, 최대 200)
const authLog = [];
function logEvent(type, account, extra) {
  authLog.unshift({ at: Date.now(), type, account: account || null, extra: extra || null });
  if (authLog.length > 200) authLog.pop();
  io.emit('log-updated');
}
// 로그 조회/삭제는 관리자 인증(verified view-log asid) 필수
function adminLogOk(asid) { const s = adminSessions.get(asid); return s && s.verified && s.action === 'view-log'; }
app.get('/api/log', (req, res) => { if (!adminLogOk(req.query.asid)) return res.status(403).json({ error: '관리자 인증 필요' }); res.json(authLog); });
app.post('/admin/log/clear', (req, res) => { if (!adminLogOk(req.body.asid)) return res.status(403).json({ error: '관리자 인증 필요' }); authLog.length = 0; io.emit('log-updated'); res.json({ ok: true }); });

app.get('/health', (req, res) => res.json({ status: 'ok', timestamp: Date.now() }));
app.get('/hub', (req, res) => res.sendFile(path.join(__dirname, 'public', 'hub.html')));
app.get('/scan', (req, res) => res.sendFile(path.join(__dirname, 'public', 'scan.html')));
app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'public', 'm.html')));   // 기기 등록도 m.html에서 처리(?reg=1)

// ===== 모드 / 관리 =====
app.get('/api/mode', (req, res) => res.json({ mode: store.mode }));
app.post('/admin/mode', (req, res) => {
  const { mode } = req.body;
  if (!['demo', 'security'].includes(mode)) return res.status(400).json({ error: '잘못된 모드' });
  store.mode = mode; saveStore();
  io.emit('mode-changed', { mode });   // 모든 화면에 모드 변경 통지
  console.log(`[Mode] → ${mode}`);
  res.json({ ok: true, mode });
});
// 보안 모드 계정: 잠금 해제에 관리자 VTK 인증 필요(아래 직접 해제 불가). 체험 모드 계정은 직접 해제 허용.
const SECURITY_ACCOUNTS = new Set(['admin']);
// 잠금 해제 — 체험 모드 계정만 직접 해제. 보안 모드 계정은 /admin/auth(관리자 VTK 인증)로만 가능.
app.post('/admin/unlock', (req, res) => {
  const account = (req.body.account || '').trim();
  if (SECURITY_ACCOUNTS.has(account)) return res.status(403).json({ error: '관리자 인증 필요' });
  const a = getAccount(account, false);
  if (!a) return res.status(404).json({ error: '계정 없음' });
  a.failCount = 0; a.locked = false; saveStore();
  console.log(`[Unlock] ${account} (체험 모드 직접 해제)`);
  logEvent('unlocked', account);
  res.json({ ok: true });
});
// (기기 등록 해제는 /admin/auth (VTK 2기기 관리자 인증)로 처리)
// 계정 상태(등록 기기 수·잠금 등) 조회 — PC 관리 패널용
app.get('/api/account/:id', (req, res) => {
  const a = store.accounts[req.params.id];
  res.json(a ? { exists: true, deviceCount: a.creds.length, locked: a.locked, failCount: a.failCount } : { exists: false });
});

// ===== 관리자 인증 (VTK 2기기) — 기기 등록/해제 승인 =====
// PC가 VNK를 띄우고, 관리자 휴대폰(VIK)이 계정 비밀번호 위치를 입력해 승인.
app.post('/admin/auth/start', (req, res) => {
  const account = (req.body.account || '').trim();
  const action = req.body.action;
  if (!['clear-devices', 'register', 'view-log', 'unlock'].includes(action)) return res.status(400).json({ error: '잘못된 동작' });
  const a = getAccount(account, false);
  if (!a) return res.status(404).json({ error: '계정 없음' });
  const target = (req.body.target || account).trim();   // unlock: 인증은 account(관리자) 비밀번호, 해제 대상은 target 계정
  const asid = generateSessionId();
  const pi = generatePi();
  const nonce = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  adminSessions.set(asid, { asid, account, target, action, pi, nonce, verified: false, qrExpiresAt: now + QR_TTL_MS, createdAt: now });
  const base = `${req.protocol}://${req.get('host')}`;
  console.log(`[AdminAuth] start asid=${asid} account=${account} action=${action}`);
  res.json({ asid, pi, account, action, qrTtlMs: QR_TTL_MS, mobileUrl: `${base}/m.html?a=${asid}&n=${nonce}` });
});
app.get('/api/admin/pair/:asid', (req, res) => {
  const s = adminSessions.get(req.params.asid);
  if (!s) return res.status(404).json({ error: '세션 만료 또는 없음' });
  if (s.nonce && req.query.n !== s.nonce) return res.status(403).json({ error: 'QR이 유효하지 않습니다' });
  io.to(`admin-pc-${s.asid}`).emit('admin-paired', { pi: s.pi });   // 스캔됨 → PC에 VNK 표시 신호
  res.json({ asid: s.asid, account: s.account, action: s.action, qrTtlMs: QR_TTL_MS });
});
app.post('/admin/auth/submit', (req, res) => {
  const { asid, cSequence } = req.body;
  const s = adminSessions.get(asid);
  if (!s) return res.status(404).json({ error: '세션 만료 또는 없음' });
  const a = getAccount(s.account, false);
  if (!a) return res.status(404).json({ error: '계정 없음' });
  const numericIndices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10];
  const cellLayout = new Array(12).fill(null);
  for (let d = 0; d < 10; d++) cellLayout[numericIndices[s.pi[d]]] = d;
  const digits = (cSequence || []).map(c => cellLayout[c]);
  if (digits.includes(null) || digits.includes(undefined)) return res.json({ ok: false, reason: 'badCoord' });
  const ok = sha256(digits.join('') + a.salt) === a.commitment;
  if (!ok) {
    s.pi = generatePi();   // 시도마다 VNK 재배치
    io.to(`admin-pc-${asid}`).emit('admin-auth-result', { ok: false, pi: s.pi, action: s.action });
    return res.json({ ok: false, reason: 'mismatch' });
  }
  s.verified = true;
  if (s.action === 'clear-devices') {
    const n = a.creds.length; a.creds = []; saveStore();
    io.emit('device-registered', { account: s.account, deviceCount: 0 });
    adminSessions.delete(asid);
    logEvent('device-removed', s.account, { removed: n });
    console.log(`[AdminAuth] clear-devices 승인 — ${s.account} (${n}개 해제)`);
  } else if (s.action === 'register') {
    console.log(`[AdminAuth] register 승인 — ${s.account} (휴대폰 등록 진행)`);
  } else if (s.action === 'unlock') {
    const tgt = getAccount(s.target || s.account, false);
    if (tgt) { tgt.failCount = 0; tgt.locked = false; saveStore(); }
    adminSessions.delete(asid);
    logEvent('unlocked', s.target || s.account);
    console.log(`[AdminAuth] unlock 승인 — ${s.target || s.account}`);
  } else {   // view-log: 인증만, 세션 유지(로그 조회/삭제에 asid 사용)
    console.log(`[AdminAuth] view-log 승인 — ${s.account}`);
  }
  io.to(`admin-pc-${asid}`).emit('admin-auth-result', { ok: true, action: s.action, account: s.account, target: s.target });
  res.json({ ok: true, action: s.action, asid });
});

// ===== ① 기기 등록 (WebAuthn 패스키) — 관리자 인증(verified asid) 필수 =====
app.get('/webauthn/register/options', async (req, res) => {
  const s = adminSessions.get(req.query.asid);
  if (!s || !s.verified || s.action !== 'register') return res.status(403).json({ error: '관리자 인증 필요' });
  const a = getAccount(s.account, true);
  const { rpID } = rpInfo(req);
  const opts = await generateRegistrationOptions({
    rpName: 'VTK Demo 1', rpID,
    userName: s.account, userID: new TextEncoder().encode(s.account),
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
    excludeCredentials: a.creds.map(c => ({ id: c.id })),
  });
  s.regChallenge = opts.challenge;
  res.json(opts);
});
app.post('/webauthn/register/verify', async (req, res) => {
  const { asid, resp } = req.body;
  const s = adminSessions.get(asid);
  if (!s || !s.verified || s.action !== 'register' || !s.regChallenge) return res.status(403).json({ ok: false, error: '관리자 인증 필요' });
  const a = getAccount(s.account, true);
  const { rpID, origin } = rpInfo(req);
  try {
    const v = await verifyRegistrationResponse({
      response: resp, expectedChallenge: s.regChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: false
    });
    if (!v.verified || !v.registrationInfo) return res.json({ ok: false, error: '등록 검증 실패' });
    const c = v.registrationInfo.credential;
    if (!a.creds.find(x => x.id === c.id)) a.creds.push({ id: c.id, publicKey: b64(c.publicKey), counter: c.counter || 0 });
    adminSessions.delete(asid); saveStore();
    console.log(`[Register-Device] ${s.account} 등록 기기 수=${a.creds.length}`);
    logEvent('device-registered', s.account, { deviceCount: a.creds.length });
    io.emit('device-registered', { account: s.account, deviceCount: a.creds.length });   // PC 등록 기기 수 실시간 갱신
    res.json({ ok: true, deviceCount: a.creds.length });
  } catch (e) { console.error('[Register-Device] 오류', e.message); res.json({ ok: false, error: e.message }); }
});

// PC가 인증 세션 시작 — 계정(account) 지정. 현재 모드에 따라 기기 확인 필요 여부 결정.
app.post('/auth/start', (req, res) => {
  const account = (req.body.userId || req.body.account || '').trim();
  if (!account) return res.status(400).json({ error: '계정 필요' });
  getAccount(account, true);   // 없으면 기본 비밀번호로 생성
  const requireDevice = (store.mode === 'security');
  const sid = generateSessionId();
  const pi = generatePi();
  const matchNum = genMatchNum();   // 숫자 매칭(세션 확인)용 2자리 번호 — PC에 표시
  const nonce = crypto.randomBytes(8).toString('hex');
  const now = Date.now();
  const accessInfo = { location: { ko: '조회 중…', en: 'Checking…' }, device: parseUA(req.headers['user-agent']), requestTimeMs: now, ip: maskIp(clientIpOf(req)) };
  const geoPromise = geoLookup(clientIpOf(req)).then(loc => { accessInfo.location = loc; return loc; });
  sessions.set(sid, {
    sid, account, pi, requireDevice, deviceVerified: false, authChallenge: null,
    tempPin: account === 'admin' ? null : randomTempPin(),   // admin은 등록 번호(2468), 그 밖의 계정은 QR(세션)마다 새 임시번호
    matchNum, matchCandidates: null, matchOk: false,
    mobileConnected: false, status: 'waiting_for_mobile', createdAt: now,
    nonce, qrExpiresAt: now + QR_TTL_MS, qrUsed: false, accessInfo, geoPromise
  });
  console.log(`[AuthStart] session=${sid} account=${account} mode=${store.mode} requireDevice=${requireDevice} match=${matchNum}`);
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  res.json({
    sid, n: 4, pi, account, mode: store.mode, requireDevice,
    matchNum,
    qrTtlMs: QR_TTL_MS,
    mobileUrl: `${baseUrl}/m.html?s=${sid}&n=${nonce}`
  });
});

app.get('/api/session-exists/:sid', (req, res) => res.json({ exists: sessions.has(req.params.sid) }));

// 휴대폰 페어링 — 세션의 계정·모드·기기확인 필요 여부를 함께 전달
app.get('/api/pair/:sid', async (req, res) => {
  const { sid } = req.params;
  const session = sessions.get(sid);
  if (!session) return res.status(404).json({ error: '세션 만료 또는 없음' });
  if (session.nonce && req.query.n !== session.nonce) return res.status(403).json({ error: 'QR이 유효하지 않습니다' });
  if (session.qrUsed) return res.status(409).json({ error: '이미 사용된 QR입니다' });
  session.mobileConnected = true;
  session.status = 'waiting_for_mobile_input';

  if (!session.geoEmitBound) {
    session.geoEmitBound = true;
    session.geoPromise.then(loc => {
      io.to(`mobile-${sid}`).emit('location-update', { location: loc });
      io.to(`pc-${sid}`).emit('location-update', { location: loc });
    }).catch(() => {});
  }
  io.to(`pc-${sid}`).emit('mobile-info', { accessInfo: session.accessInfo });
  // 숫자 매칭 후보(정답+오답 2개) 생성 — 어느 것이 정답인지는 휴대폰에 알려주지 않음
  if (!session.matchCandidates) session.matchCandidates = makeCandidates(session.matchNum);
  console.log(`[Pair] session=${sid} account=${session.account} 스캔(기기확인 필요=${session.requireDevice}) 후보=${session.matchCandidates.join(',')}`);

  res.json({
    sid, n: 4,
    account: session.account, requireDevice: session.requireDevice,
    matchCandidates: session.matchCandidates,
    accessInfo: session.accessInfo, qrTtlMs: QR_TTL_MS,
    hint: session.tempPin || null   // 체험 계정: 이번 세션 임시번호를 휴대폰 VIK 위에 표시(admin은 표시 안 함)
  });
});
// 체험용 임시번호: 숫자가 겹치지 않는 4자리, 1234·9876 같은 연속 번호 제외(사용성 연구와 같은 규칙)
function randomTempPin() {
  const d = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  for (let i = 9; i > 0; i--) { const j = crypto.randomInt(i + 1); [d[i], d[j]] = [d[j], d[i]]; }
  const pin = d.slice(0, 4).join('');
  return ('0123456789'.includes(pin) || '9876543210'.includes(pin)) ? randomTempPin() : pin;
}

// 숫자 매칭 검증 — 휴대폰이 고른 번호가 세션의 정답(matchNum)과 일치하는지 서버가 판정
app.post('/api/match', (req, res) => {
  const { sid, pick } = req.body;
  const session = sessions.get(sid);
  if (!session) return res.status(404).json({ ok: false, error: '세션 만료 또는 없음' });
  const ok = Number(pick) === Number(session.matchNum);
  session.matchOk = !!ok;
  console.log(`[Match] session=${sid} pick=${pick} answer=${session.matchNum} → ${ok ? '일치' : '불일치'}`);
  res.json({ ok });
});

// ===== ① 기기 확인 (스캔 후 서명) — 보안 모드에서만 =====
app.get('/webauthn/auth/options', async (req, res) => {
  const session = sessions.get(req.query.sid);
  if (!session) return res.status(404).json({ error: '세션 없음' });
  const a = getAccount(session.account, false);
  const { rpID } = rpInfo(req);
  const opts = await generateAuthenticationOptions({
    rpID,
    allowCredentials: (a ? a.creds : []).map(c => ({ id: c.id })),
    userVerification: 'preferred'
  });
  session.authChallenge = opts.challenge;
  res.json(opts);
});
app.post('/webauthn/auth/verify', async (req, res) => {
  const { sid, resp } = req.body;
  const session = sessions.get(sid);
  if (!session) return res.status(404).json({ error: '세션 없음' });
  const a = getAccount(session.account, false);
  const cred = a && a.creds.find(c => c.id === resp.id);
  if (!cred) {
    // 이 계정에 등록되지 않은 기기 → 거절
    pcLog(sid, 'device-rejected', { account: session.account });
    console.log(`[DeviceCheck] session=${sid} account=${session.account} → 미등록 기기 거절`);
    return res.json({ ok: false, reason: 'unregistered' });
  }
  const { rpID, origin } = rpInfo(req);
  try {
    const v = await verifyAuthenticationResponse({
      response: resp, expectedChallenge: session.authChallenge, expectedOrigin: origin, expectedRPID: rpID,
      credential: { id: cred.id, publicKey: unb64(cred.publicKey), counter: cred.counter },
      requireUserVerification: false
    });
    if (!v.verified) { pcLog(sid, 'device-rejected', { account: session.account }); return res.json({ ok: false, reason: 'verify-failed' }); }
    cred.counter = v.authenticationInfo.newCounter; saveStore();
    session.deviceVerified = true;
    pcLog(sid, 'device-ok', { account: session.account });
    console.log(`[DeviceCheck] session=${sid} account=${session.account} → 기기 확인 통과`);
    res.json({ ok: true });
  } catch (e) {
    pcLog(sid, 'device-rejected', { account: session.account });
    console.error('[DeviceCheck] 오류', e.message);
    res.json({ ok: false, reason: 'error' });
  }
});

// 휴대폰(VIK)이 좌표 시퀀스 C 제출 — ② 비밀번호 관문(계정 커밋먼트 비교). 비밀번호 평문은 휴대폰이 모름.
app.post('/auth/submit', (req, res) => {
  const { sid, cSequence } = req.body;
  const session = sessions.get(sid);
  if (!session) return res.status(404).json({ error: '세션 만료 또는 없음' });
  const a = getAccount(session.account, true);

  // 세션 확인(숫자 매칭) 미통과 → 거절 (UI가 막지만 서버에서도 강제)
  if (session.matchNum != null && !session.matchOk) { pcLog(sid, 'match-required', { account: session.account }); return res.json({ ok: false, reasonCode: 'match-required', reason: '세션 확인(숫자 매칭) 필요' }); }
  // 잠금 상태
  if (a.locked) { io.to(`pc-${sid}`).emit('auth-result', { success: false, locked: true }); io.to(`mobile-${sid}`).emit('auth-result', { success: false, locked: true }); pcLog(sid, 'locked', { account: session.account }); return res.json({ ok: false, reasonCode: 'locked' }); }
  // 보안 모드인데 기기 확인 안 됨 → 거절(이론상 UI가 막지만 서버에서도 강제)
  if (session.requireDevice && !session.deviceVerified) { pcLog(sid, 'device-rejected', { account: session.account }); return res.json({ ok: false, reasonCode: 'device-unverified' }); }
  if (!session.pi) return res.json({ ok: false, reasonCode: 'stale', reason: '이전 인증이 끝난 VNK입니다' });

  const numericIndices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10];
  const cellLayout = new Array(12).fill(null);
  for (let digit = 0; digit < 10; digit++) cellLayout[numericIndices[session.pi[digit]]] = digit;
  const computedDigits = cSequence.map(cellIdx => cellLayout[cellIdx]);
  if (computedDigits.includes(null) || computedDigits.includes(undefined)) return res.json({ ok: false, reasonCode: 'badCoord', reason: '잘못된 좌표' });
  const enteredPassword = computedDigits.join('');
  const success = session.tempPin ? enteredPassword === session.tempPin : sha256(enteredPassword + a.salt) === a.commitment;
  console.log(`[Submit] session=${sid} account=${session.account} success=${success}`);

  if (success) {
    a.failCount = 0; saveStore();
    session.pi = generatePi();   // 성공 → 새 π
    io.to(`pc-${sid}`).emit('auth-result', { success: true });
    io.to(`mobile-${sid}`).emit('auth-result', { success: true });
    io.to(`pc-${sid}`).emit('pi-updated', { pi: session.pi, auto: true });
    
    pcLog(sid, 'success', { account: session.account });
    session.status = 'success';
    return res.json({ ok: true, message: '인증 성공' });
  }
  // 실패 → 실패횟수 +1, 시도마다 π 재생성(경우의 수 적은 PIN 보호), 5회 시 잠금
  a.failCount = (a.failCount || 0) + 1;
  const locked = a.failCount >= MAX_FAILS;
  if (locked) a.locked = true;
  saveStore();
  session.pi = generatePi();
  io.to(`pc-${sid}`).emit('auth-result', { success: false, locked, failCount: a.failCount });
  io.to(`mobile-${sid}`).emit('auth-result', { success: false, locked, failCount: a.failCount });
  io.to(`pc-${sid}`).emit('pi-updated', { pi: session.pi, auto: true });     // 재배치된 VNK로 갱신
  
  pcLog(sid, locked ? 'locked' : 'password-mismatch', { account: session.account, failCount: a.failCount });
  session.status = 'failure';
  res.json({ ok: false, reasonCode: locked ? 'locked' : 'mismatch', failCount: a.failCount, locked });
});

io.on('connection', (socket) => {
  socket.on('join-pc', ({ sid }) => { socket.join(`pc-${sid}`); if (sid) socket.data.pcSid = sid; if (sid && sessions.has(sid)) sessions.get(sid).createdAt = Date.now(); console.log(`[Socket] PC joined ${sid}`); });
  // PC가 홈으로 다시 불러와도 앞서 연결된 휴대폰의 홈 신호를 받도록 지난 세션 방에도 들어감(pcSid는 바꾸지 않음)
  socket.on('watch-pc', ({ sids } = {}) => { (Array.isArray(sids) ? sids : []).slice(0, 5).forEach(s => { if (typeof s === 'string' && /^[\w-]{4,64}$/.test(s)) socket.join(`pc-${s}`); }); });
  socket.on('join-mobile', ({ sid }) => { socket.join(`mobile-${sid}`); console.log(`[Socket] Mobile joined ${sid}`); });
  socket.on('join-admin-pc', ({ asid }) => { if (asid) socket.join(`admin-pc-${asid}`); });
  const sendPendingHubGo = (hubId) => {
    const p = hubReady.get(hubId);
    if (!p) return;
    if (Date.now() - p.at > HUB_READY_TTL_MS) { hubReady.delete(hubId); return; }
    socket.emit('hub-go', { mobileUrl: p.mobileUrl });
  };
  socket.on('join-hub', ({ hubId }) => { if (hubId) { socket.join(`hub-${hubId}`); sendPendingHubGo(hubId); } });
  socket.on('hub-scanned', ({ hubId }) => { if (hubId) { socket.join(`hub-${hubId}`); io.to(`hub-${hubId}`).emit('hub-paired'); sendPendingHubGo(hubId); console.log(`[Hub] 휴대폰 스캔 → 디스플레이(${hubId}) 데모 전환`); } });
  socket.on('hub-session-ready', ({ hubId, mobileUrl }) => { if (hubId && mobileUrl) { hubReady.set(hubId, { mobileUrl, at: Date.now() }); io.to(`hub-${hubId}`).emit('hub-go', { mobileUrl }); console.log(`[Hub] 디스플레이 세션 준비 → 휴대폰(${hubId}) 인증 화면 이동`); } });
  socket.on('home-hub', ({ sid }) => { if (sid) { io.to(`pc-${sid}`).emit('pc-to-hub'); io.to(`mobile-${sid}`).emit('mobile-to-scan'); console.log(`[Home] 홈 → PC(${sid}) 허브 첫화면 + 휴대폰 스캔 안내`); } });
  socket.on('confirm-login', ({ sid }) => { if (sid) { const s = sessions.get(sid); if (s) s.qrUsed = true; io.to(`pc-${sid}`).emit('mobile-paired'); } });
  socket.on('cancel-login', ({ sid }) => { if (sid) io.to(`pc-${sid}`).emit('renew-session'); });
  socket.on('request-new-session', ({ sid }) => { if (sid) { io.to(`pc-${sid}`).emit('renew-session'); } });
  // PC가 잠금 해제 → 이 세션의 휴대폰을 VIK 입력으로 자동 전환 + 새 π로 재배치
  socket.on('unlock-phone', ({ sid }) => {
    const s = sessions.get(sid);
    if (!s) return;
    s.pi = generatePi();
    io.to(`pc-${sid}`).emit('pi-updated', { pi: s.pi, auto: true });
    
    io.to(`mobile-${sid}`).emit('account-unlocked');
    console.log(`[Unlock] session=${sid} → 휴대폰 VIK 재개`);
  });
  socket.on('session-keepalive', ({ sid }) => { if (sid && sessions.has(sid)) sessions.get(sid).createdAt = Date.now(); });
  socket.on('mobile-input', ({ sid }) => { if (sid) io.to(`pc-${sid}`).emit('mobile-input'); });
  socket.on('session-expired', ({ sid }) => { if (sid) io.to(`mobile-${sid}`).emit('session-expired'); });
  socket.on('set-lang', ({ sid, lang }) => { if (sid && (lang === 'ko' || lang === 'en')) { io.to(`pc-${sid}`).emit('set-lang', { lang }); io.to(`mobile-${sid}`).emit('set-lang', { lang }); } });
  socket.on('disconnect', () => {
    const psid = socket.data && socket.data.pcSid;
    if (!psid) return;
    setTimeout(() => {
      const room = io.sockets.adapter.rooms.get(`pc-${psid}`);
      if (!room || room.size === 0) { io.to(`mobile-${psid}`).emit('session-expired'); console.log(`[Socket] PC 연결 종료 → 휴대폰(${psid}) 재스캔 전환`); }
    }, 2000);
  });
});

setInterval(() => {
  const now = Date.now();
  for (const [sid, session] of sessions.entries()) { if (now - session.createdAt > 12 * 60 * 60 * 1000) sessions.delete(sid); }
}, 5 * 60 * 1000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n╔═══════════════════════════════════════════╗`);
  console.log(`║  VTK Demo 1 Server — 등록 기기 인증(2요소)  ║`);
  console.log(`║  PC=VNK(숫자) / 휴대폰=VIK(무표시)+패스키   ║`);
  console.log(`╚═══════════════════════════════════════════╝`);
  console.log(`Mode: ${store.mode} · Port: ${PORT}`);
});
