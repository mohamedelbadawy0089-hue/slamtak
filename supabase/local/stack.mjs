// ============================================================
// مكدّس محلي لتشغيل شاشتي المشتريات فعليًا في متصفح:
//   PostgreSQL (المخطط الجديد 0001–0007) + بذور محلية + PostgREST + خادم static.
//
// لا يمسّ أي شيء خارج /tmp. PostgREST هو نفسه المستخدم في الإنتاج، ومعه
// db-pre-request = app.set_request_context، فسياق الحساب يأتي من الـJWT كما
// هو مقرر في ADR-028.
//
// التشغيل:
//   PG_BIN=node_modules/@embedded-postgres/linux-x64/native/bin \
//   POSTGREST_BIN=/path/to/postgrest \
//   node supabase/local/stack.mjs
// ============================================================

import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import pg from 'pg';

const ROOT = process.cwd();
const PG_BIN = process.env.PG_BIN || path.join(ROOT, 'node_modules/@embedded-postgres/linux-x64/native/bin');
const POSTGREST_BIN = process.env.POSTGREST_BIN || '/tmp/pgr/postgrest';
const PG_PORT = Number(process.env.LOCAL_PG_PORT || 5491);
const API_PORT = Number(process.env.LOCAL_API_PORT || 3100);
const WEB_PORT = Number(process.env.LOCAL_WEB_PORT || 8090);
const DATA = '/tmp/slamtak-local-pg';
const DB = 'slamtak_local';
const TENANT = '11111111-1111-1111-1111-111111111111';
const USER = '66666666-6666-6666-6666-666666666666';
const WAREHOUSE = '22222222-2222-2222-2222-222222222222';
const JWT_SECRET = process.env.LOCAL_JWT_SECRET || crypto.randomBytes(32).toString('hex');

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: 'pipe', ...opts });
}

function pgRunning() {
  try {
    sh(path.join(PG_BIN, 'pg_ctl'), ['-D', DATA, 'status']);
    return true;
  } catch {
    return false;
  }
}

function base64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function mintToken() {
  const header = base64url({ alg: 'HS256', typ: 'JWT' });
  const payload = base64url({
    sub: USER,
    role: 'slamtak_app',
    tenant_id: TENANT,
    iss: 'slamtak-local',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 365,
  });
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

async function startPostgres() {
  if (!fs.existsSync(DATA)) {
    fs.mkdirSync(DATA, { recursive: true });
    sh(path.join(PG_BIN, 'initdb'), ['-D', DATA, '-U', 'postgres', '-A', 'trust']);
  }
  if (!pgRunning()) {
    sh(path.join(PG_BIN, 'pg_ctl'), ['-D', DATA, '-o', `-p ${PG_PORT} -c listen_addresses=127.0.0.1`, '-l', '/tmp/slamtak-local-pg.log', 'start'], { stdio: 'ignore' });
  }
  const admin = new pg.Client({ host: '127.0.0.1', port: PG_PORT, user: 'postgres', database: 'postgres' });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();

  const db = new pg.Client({ host: '127.0.0.1', port: PG_PORT, user: 'postgres', database: DB });
  await db.connect();
  // حزمة المخطط الجديد وحدها (20261108…)؛ هجرات النظام القديم تحتاج مخطط auth
  const migrations = fs.readdirSync(path.join(ROOT, 'supabase/migrations'))
    // البادئة تشمل 00001–00009 وما بعدها (00010…): عدّ الأصفار ليس ثابتًا
    .filter((f) => f.startsWith('202611080000') && f.endsWith('.sql')).sort();
  for (const f of migrations) {
    await db.query(fs.readFileSync(path.join(ROOT, 'supabase/migrations', f), 'utf8'));
  }
  await db.query(fs.readFileSync(path.join(ROOT, 'supabase/local/compat-legacy-purchasing.sql'), 'utf8')); // بذور محلية فقط: user_warehouses وبيانات الشاشتين
  await db.end();
  return migrations;
}

function startPostgrest() {
  const conf = `/tmp/slamtak-postgrest.conf`;
  fs.writeFileSync(conf, [
    `db-uri = "postgres://postgres@127.0.0.1:${PG_PORT}/${DB}"`,
    `db-schemas = "public, app"`,
    `db-extra-search-path = "public, app"`,
    `db-anon-role = "slamtak_app"`,
    `db-pre-request = "app.set_request_context"`,
    `jwt-secret = "${JWT_SECRET}"`,
    `server-host = "127.0.0.1"`,
    `server-port = ${API_PORT}`,
    `server-cors-allowed-origins = "http://127.0.0.1:${WEB_PORT}"`,
    `openapi-mode = "disabled"`,
    `db-pool = 10`,
    '',
  ].join('\n'));
  const log = fs.openSync('/tmp/slamtak-postgrest.log', 'w');
  const child = spawn(POSTGREST_BIN, [conf], { stdio: ['ignore', log, log], detached: true });
  child.unref();
  return child.pid;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2',
};

function startWeb(token) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${WEB_PORT}`);
    if (url.pathname === '/dev-login') {
      const session = {
        access_token: token,
        token_type: 'bearer',
        expires_in: 31536000,
        expires_at: Math.floor(Date.now() / 1000) + 31536000,
        refresh_token: 'local-dev',
        user: {
          id: USER,
          aud: 'authenticated',
          role: 'authenticated',
          email: 'owner@local.test',
          app_metadata: { provider: 'email', tenant_id: TENANT },
          user_metadata: { role: 'owner', full_name: 'مدير الاختبار', warehouse_id: WAREHOUSE },
        },
      };
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><script>
localStorage.setItem('step2_ok', JSON.stringify({ uid: ${JSON.stringify(USER)}, at: Date.now(), v: 2 }));
localStorage.setItem('sb-' + location.hostname.split('.')[0] + '-auth-token', ${JSON.stringify(JSON.stringify(session))});
location.replace('/purchases/invoices');
</script>يجهّز الجلسة…`);
      return;
    }
    // GoTrue غير مشغّل محليًا: نرد على مسارات المصادقة التي يستدعيها supabase-js
    if (url.pathname.startsWith('/api/auth/v1/')) {
      const body = {
        access_token: token, token_type: 'bearer', expires_in: 31536000,
        expires_at: Math.floor(Date.now() / 1000) + 31536000, refresh_token: 'local-dev',
        user: {
          id: USER, aud: 'authenticated', role: 'authenticated', email: 'owner@local.test',
          app_metadata: { provider: 'email', tenant_id: TENANT },
          user_metadata: { role: 'owner', full_name: 'مدير الاختبار', warehouse_id: WAREHOUSE },
        },
      };
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(url.pathname.endsWith('/user') ? body.user : body));
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      // وكيل شفاف إلى PostgREST: المتصفح يرى أصلًا واحدًا، فتعمل المعاينة من أي مضيف
      const target = http.request({
        host: '127.0.0.1', port: API_PORT, method: req.method,
        // عميل Supabase يسبق المسار بـ/rest/v1، وبوابة Supabase هي التي تزيلها
        path: req.url.replace(/^\/api/, '').replace(/^\/rest\/v1/, ''),
        headers: { ...req.headers, host: `127.0.0.1:${API_PORT}` },
      }, (upstream) => {
        res.writeHead(upstream.statusCode || 502, upstream.headers);
        upstream.pipe(res);
      });
      target.on('error', (e) => {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'proxy failed: ' + e.message }));
      });
      req.pipe(target);
      return;
    }
    if (url.pathname === '/supabase-config.js') {
      // نفس الملف لكن بعنوان محلي وعلم rpc — بلا تعديل ملفات المستودع.
      res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
      res.end(`window.SUPABASE_CONFIG = {
  url: location.origin + "/api",
  anonKey: ${JSON.stringify(token)},
  stockWritePath: "rpc"
};`);
      return;
    }
    let file = path.join(ROOT, 'public', decodeURIComponent(url.pathname));
    if (!file.startsWith(path.join(ROOT, 'public'))) {
      res.writeHead(403).end('forbidden');
      return;
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      file = path.join(ROOT, 'public/index.html'); // SPA fallback
    }
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  server.listen(WEB_PORT, '0.0.0.0');
  return server;
}

async function waitFor(url, tries = 40) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch { /* لم يستيقظ بعد */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

const migrations = await startPostgres();
const token = mintToken();
startPostgrest();
const apiOk = await waitFor(`http://127.0.0.1:${API_PORT}/`);
startWeb(token);
const crash = pgRunning() ? '' : '\n⚠️ PostgreSQL توقف — راجع /tmp/slamtak-local-pg.log';

console.log(JSON.stringify({
  migrations: migrations.length,
  postgres: `127.0.0.1:${PG_PORT}/${DB}`,
  postgrest: apiOk ? `http://127.0.0.1:${API_PORT}` : 'DOWN',
  web: `http://127.0.0.1:${WEB_PORT}/dev-login`,
  tenant: TENANT,
  user: USER,
  message: 'افتح /dev-login ثم الشاشتين من الواجهة' + crash,
}, null, 2));

if (!apiOk) {
  console.error('PostgREST لم يستجب — /tmp/slamtak-postgrest.log');
  process.exit(1);
}
// أبقِ الخادم الأمامي حيًّا
setInterval(() => {}, 1 << 30);
