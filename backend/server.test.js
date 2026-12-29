// Precisa de um Postgres de teste VAZIO: TEST_DATABASE_URL=postgres://... npm test
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');

const DB = process.env.TEST_DATABASE_URL;
const PORT = 3917;
const URL_BASE = `http://127.0.0.1:${PORT}/api`;

async function call(method, path, { token, body, raw } = {}) {
  const r = await fetch(URL_BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { 'x-auth-token': token }) },
    body: raw ?? (body && JSON.stringify(body)),
  });
  return { status: r.status, data: await r.json() };
}

function start(extra) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], {
      cwd: __dirname,
      env: { ...process.env, DATABASE_URL: DB, PORT, TMDB_API_KEY: '', ALLOW_SIGNUP: '', ...extra },
    });
    child.stdout.on('data', d => String(d).includes('rodando') && resolve(child));
    child.on('exit', code => reject(new Error(`servidor saiu com código ${code}`)));
  });
}
const stop = child => new Promise(done => { child.removeAllListeners('exit'); child.on('exit', done); child.kill(); });

test('servidor', { skip: !DB && 'defina TEST_DATABASE_URL' }, async t => {
  const pool = new Pool({ connectionString: DB });
  // Banco no formato antigo: um plugin sem dono e uma única conta.
  await pool.query(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, password_hash TEXT, google_sub TEXT UNIQUE, token TEXT UNIQUE NOT NULL, created_at TIMESTAMPTZ DEFAULT now());
    CREATE TABLE plugins (id TEXT PRIMARY KEY, name TEXT NOT NULL, endpoint TEXT NOT NULL, api_key TEXT, catalog_id TEXT);
    CREATE UNIQUE INDEX idx_plugins_catalog_unique ON plugins (catalog_id) WHERE catalog_id IS NOT NULL;
    CREATE UNIQUE INDEX idx_plugins_name_endpoint_unique ON plugins (name, endpoint);
    INSERT INTO users (id, email, token) VALUES ('1', 'antiga@x.test', 'token-antigo');
    INSERT INTO plugins VALUES ('10', 'GitHub', 'https://api.github.com', 'SEGREDO', 'github');
  `);
  let server = await start();
  t.after(async () => { await stop(server); await pool.end(); });

  await t.test('cadastro fica fechado depois da primeira conta; ALLOW_SIGNUP=1 reabre', async () => {
    assert.equal((await call('POST', '/auth/signup', { body: { email: 'b@x.test', password: 'teste123' } })).status, 403);
    await stop(server);
    server = await start({ ALLOW_SIGNUP: '1' });
  });

  await t.test('plugin antigo fica com a única conta, sem expor a chave', async () => {
    const { data } = await call('GET', '/plugins', { token: 'token-antigo' });
    assert.deepEqual(data, [{ id: '10', name: 'GitHub', endpoint: 'https://api.github.com', catalog_id: 'github' }]);
  });

  await t.test('uma conta não vê nem apaga os plugins de outra', async () => {
    const token = (await call('POST', '/auth/signup', { body: { email: 'b@x.test', password: 'teste123' } })).data.token;
    assert.deepEqual((await call('GET', '/plugins', { token })).data, []);
    const mine = await call('POST', '/plugins', { token, body: { name: 'GitHub', endpoint: 'https://api.github.com', apiKey: 'OUTRO', catalogId: 'github' } });
    assert.notEqual(mine.data.id, '10');
    assert.ok(!('api_key' in mine.data));
    await call('DELETE', '/plugins/10', { token });
    await call('DELETE', '/plugins', { token });
    assert.equal((await call('GET', '/plugins', { token: 'token-antigo' })).data.length, 1);
  });

  await t.test('plugins iguais de contas diferentes sobrevivem a um reinício', async () => {
    const { token } = (await call('POST', '/auth/login', { body: { email: 'b@x.test', password: 'teste123' } })).data;
    const body = { name: 'GitHub', endpoint: 'https://api.github.com', apiKey: 'OUTRO', catalogId: 'github' };
    await call('POST', '/plugins', { token, body });
    await call('POST', '/plugins', { token, body });
    await stop(server);
    server = await start();
    assert.equal((await call('GET', '/plugins', { token })).data.length, 1);
    assert.equal((await call('GET', '/plugins', { token: 'token-antigo' })).data.length, 1);
  });

  await t.test('agentes e temas do Cérebro são de cada conta', async () => {
    const { token } = (await call('POST', '/auth/login', { body: { email: 'b@x.test', password: 'teste123' } })).data;
    const agent = (await call('POST', '/agents', { token, body: { name: 'A', prompt: 'P' } })).data;
    await call('POST', '/brain/topics', { token, body: { topic: 'Filtros' } });
    assert.deepEqual((await call('GET', '/agents', { token: 'token-antigo' })).data, []);
    assert.deepEqual((await call('GET', '/brain/topics', { token: 'token-antigo' })).data, []);
    await call('DELETE', '/agents/' + agent.id, { token: 'token-antigo' });
    assert.equal((await call('GET', '/agents', { token })).data.length, 1);
    assert.equal((await call('GET', '/brain/topics', { token })).data.length, 1);
  });

  await t.test('pedido malformado recebe erro e o servidor continua de pé', async () => {
    assert.equal((await call('POST', '/auth/login', { body: { email: {} } })).status, 400);
    assert.equal((await call('POST', '/auth/login')).status, 400);
    assert.equal((await call('POST', '/auth/login', { raw: '{quebrado' })).status, 400);
    assert.equal((await call('POST', '/auth/signup', { body: { email: {}, password: 'teste123' } })).status, 400);
    assert.equal((await call('POST', '/agents', { token: 'token-antigo', body: {} })).status, 500);
    assert.equal((await call('POST', '/auth/login', { body: { email: 'b@x.test', password: 'teste123' } })).status, 200);
  });

  await t.test('filmes: valida o pedido e avisa quando falta a chave', async () => {
    assert.equal((await call('POST', '/movies', { token: 'token-antigo', body: {} })).status, 400);
    assert.equal((await call('POST', '/movies', { token: 'token-antigo', body: { titles: ['Matrix'] } })).status, 503);
  });
});
