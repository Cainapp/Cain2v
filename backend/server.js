// server.js — backend proxy da sua IA (com banco de dados e login por usuário)
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { waitUntil } = require('@vercel/functions');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '20mb' }));

const PORT = process.env.PORT || 3001;
const OPENROUTER_KEY = process.env.OPENROUTER_API_KEY;

const MODEL_FALLBACK = [
  'openrouter/free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
];

// ---------- Banco de dados ----------
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
// Sem isto, uma queda de conexão ociosa com o banco derruba o servidor inteiro.
pool.on('error', err => console.error('Conexão com o banco caiu:', err.message));

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS brain_topics (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      last_studied TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS brain_knowledge (
      id SERIAL PRIMARY KEY,
      topic TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      endpoint TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      title TEXT NOT NULL DEFAULT 'Nova conversa',
      pinned BOOLEAN NOT NULL DEFAULT false,
      messages JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT,
      google_sub TEXT UNIQUE,
      token TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ DEFAULT now()
    );
  `);
  // Migração: a tabela conversations pode já existir de uma versão anterior
  // (sem user_id), e CREATE TABLE IF NOT EXISTS não adiciona colunas novas.
  await pool.query(`ALTER TABLE conversations ADD COLUMN IF NOT EXISTS user_id TEXT;`);
  await pool.query(`ALTER TABLE plugins ADD COLUMN IF NOT EXISTS api_key TEXT;`);
  await pool.query(`ALTER TABLE plugins ADD COLUMN IF NOT EXISTS catalog_id TEXT;`);
  // Registros antigos não tinham dono. Só dá para saber de quem são se existir uma única conta;
  // com mais de uma, ficam sem dono e ninguém os vê (podem ser de outra pessoa).
  for (const table of ['plugins', 'agents', 'brain_topics', 'brain_knowledge']) {
    await pool.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS user_id TEXT;`);
    await pool.query(`
      UPDATE ${table} SET user_id = (SELECT id FROM users)
      WHERE user_id IS NULL AND (SELECT count(*) FROM users) = 1;
    `);
  }
  // Remove duplicatas que já existem (mantém a mais antiga), por catalog_id OU por nome+endereço
  // (cobre tanto o catálogo quanto o formulário manual de adicionar integração).
  await pool.query(`
    DELETE FROM plugins a USING plugins b
    WHERE a.catalog_id IS NOT NULL
      AND a.catalog_id = b.catalog_id
      AND a.user_id IS NOT DISTINCT FROM b.user_id
      AND a.id::bigint > b.id::bigint;
  `);
  await pool.query(`
    DELETE FROM plugins a USING plugins b
    WHERE a.name = b.name
      AND a.endpoint = b.endpoint
      AND a.user_id IS NOT DISTINCT FROM b.user_id
      AND a.id::bigint > b.id::bigint;
  `);
  // Trava em nível de banco: a mesma conta nunca duplica, nem por catálogo nem por nome+endereço.
  // Os índices antigos valiam para todas as contas juntas e saem.
  await pool.query('DROP INDEX IF EXISTS idx_plugins_catalog_unique, idx_plugins_name_endpoint_unique;');
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_plugins_user_catalog_unique
    ON plugins (user_id, catalog_id) WHERE catalog_id IS NOT NULL;
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_plugins_user_name_endpoint_unique
    ON plugins (user_id, name, endpoint);
  `);
  console.log('Banco de dados pronto.');
}

// ---------- Login por usuário ----------
// Na Vercel o servidor não "liga": o banco é preparado no primeiro pedido, uma vez por instância.
// Se falhar, o próximo pedido tenta de novo.
let dbReady;
const ensureDB = () => (dbReady ||= initDB().catch(err => { dbReady = null; throw err; }));
app.use('/api', async (req, res, next) => { await ensureDB(); next(); });

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

app.post('/api/auth/signup', async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || !email.trim() || typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ error: 'E-mail e senha (mín. 6 caracteres) são obrigatórios.' });
  }
  // O Cain é de uso pessoal: depois da primeira conta, o cadastro fecha. ALLOW_SIGNUP=1 reabre.
  if (process.env.ALLOW_SIGNUP !== '1' && (await pool.query('SELECT 1 FROM users LIMIT 1')).rows.length) {
    return res.status(403).json({ error: 'O cadastro está fechado.' });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    const id = Date.now().toString();
    const token = newToken();
    await pool.query(
      'INSERT INTO users (id, email, password_hash, token) VALUES ($1, $2, $3, $4)',
      [id, email.toLowerCase().trim(), hash, token]
    );
    res.json({ token, email });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Esse e-mail já tem uma conta.' });
    res.status(500).json({ error: 'Erro ao criar conta.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'Informe e-mail e senha.' });
  }
  const { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase().trim()]);
  const user = rows[0];
  if (!user || !user.password_hash) return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
  res.json({ token: user.token, email: user.email });
});

// Protege todas as rotas /api, exceto o cadastro/login.
app.use('/api', async (req, res, next) => {
  if (req.path === '/auth/signup' || req.path === '/auth/login' || req.path === '/study') return next();
  const token = req.header('x-auth-token');
  if (!token) return res.status(401).json({ error: 'Não autenticado.' });
  const { rows } = await pool.query('SELECT id, email FROM users WHERE token = $1', [token]);
  if (!rows.length) return res.status(401).json({ error: 'Sessão inválida.' });
  req.userId = rows[0].id;
  next();
});

// ---------- Chat com fallback automático ----------
async function callModel(model, messages) {
  const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENROUTER_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model, messages }),
  });
  if (!res.ok) throw new Error(`Modelo ${model} falhou: ${res.status}`);
  const data = await res.json();
  return data.choices[0].message.content;
}

app.post('/api/chat', async (req, res) => {
  const { messages, agentSystemPrompt } = req.body;
  const finalMessages = agentSystemPrompt
    ? [{ role: 'system', content: agentSystemPrompt }, ...messages]
    : messages;

  for (const model of MODEL_FALLBACK) {
    try {
      const reply = await callModel(model, finalMessages);
      return res.json({ reply, modelUsed: model });
    } catch (err) {
      console.warn(err.message);
      continue;
    }
  }
  res.status(500).json({ error: 'Todos os modelos falharam. Tente de novo em instantes.' });
});

// ---------- Geração de imagem (Gemini "Nano Banana", grátis via OpenRouter) ----------
const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN;

function pollinationsUrl(prompt) {
  const seed = Math.floor(Math.random() * 1e9);
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=1024&height=1024&model=flux&nologo=true&seed=${seed}`;
}

// Cadeia de provedores de imagem, em ordem de qualidade. "key" precisa bater
// com o que o frontend manda em providerOverride; "label" é o nome amigável
// mostrado na pergunta "deseja prosseguir?".
const IMAGE_PROVIDERS = [
  { key: 'cloudflare', label: 'Cloudflare FLUX (grátis, com limite diário)' },
  { key: 'pollinations', label: 'Pollinations (sempre disponível, qualidade mais simples)' },
];

async function tryCloudflare(prompt) {
  if (!CF_ACCOUNT_ID || !CF_API_TOKEN) return { skip: true };
  const r = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/@cf/black-forest-labs/flux-1-schnell`,
    {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${CF_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt }),
    }
  );
  const data = await r.json().catch(() => ({}));
  const limiteAtingido =
    r.status === 429 ||
    (Array.isArray(data.errors) && data.errors.some(e => /limit|quota|neuron/i.test(e.message || '')));
  if (limiteAtingido) return { limitReached: true };
  if (data.success && data.result && data.result.image) {
    return { imageUrl: `data:image/jpeg;base64,${data.result.image}` };
  }
  console.warn('cloudflare image: resposta inesperada', JSON.stringify(data).slice(0, 300));
  return { skip: true };
}

async function tryPollinations(prompt) {
  return { imageUrl: pollinationsUrl(prompt) };
}

const PROVIDER_FN = { cloudflare: tryCloudflare, pollinations: tryPollinations };

app.post('/api/generate-image', async (req, res) => {
  const { prompt, providerOverride } = req.body;
  if (!prompt) return res.status(400).json({ error: 'Faltou a descrição da imagem.' });

  // Se o usuário já confirmou "sim, use o próximo", pula direto pra ele.
  if (providerOverride) {
    try {
      const result = await PROVIDER_FN[providerOverride](prompt);
      if (result.imageUrl) return res.json({ imageUrl: result.imageUrl, provider: providerOverride });
      return res.status(502).json({ error: 'Não consegui gerar a imagem com essa opção agora.' });
    } catch (err) {
      return res.status(502).json({ error: 'Não consegui gerar a imagem com essa opção agora.' });
    }
  }

  // Fluxo normal: tenta o melhor provedor; se bater no limite diário dele,
  // PERGUNTA antes de usar o próximo, em vez de trocar sem avisar.
  for (let i = 0; i < IMAGE_PROVIDERS.length; i++) {
    const { key } = IMAGE_PROVIDERS[i];
    try {
      const result = await PROVIDER_FN[key](prompt);
      if (result.imageUrl) return res.json({ imageUrl: result.imageUrl, provider: key });
      if (result.limitReached) {
        const next = IMAGE_PROVIDERS[i + 1];
        if (!next) return res.status(429).json({ error: 'SEM_PROVEDOR', message: 'Nenhuma opção de imagem disponível no momento.' });
        return res.status(429).json({
          error: 'LIMITE_DIARIO',
          message: `Usamos todas as gerações grátis de hoje no ${IMAGE_PROVIDERS[i].label}. Ainda temos o ${next.label} disponível. Deseja prosseguir com ele?`,
          nextProvider: next.key,
          nextLabel: next.label,
        });
      }
      // result.skip: provedor não configurado ou falhou de forma inesperada — tenta o próximo em silêncio.
    } catch (err) {
      console.warn(`${key} falhou:`, err.message);
    }
  }
  res.status(502).json({ error: 'Não consegui gerar a imagem agora. Tente de novo em instantes.' });
});

// ---------- Pôsteres de filmes e séries (TMDB) ----------
async function findMovie(title) {
  const key = process.env.TMDB_API_KEY;
  const url = new URL('https://api.themoviedb.org/3/search/multi');
  // O modelo costuma escrever "Título (2010)"; o TMDB só encontra o título sem o ano.
  const [, name, year] = title.match(/^(.*?)\s*(?:\((\d{4})\))?$/);
  url.search = new URLSearchParams({ query: name || title, language: 'pt-BR' });
  // O TMDB tem dois tipos de chave: o token longo (eyJ...) vai no cabeçalho, a curta vai no endereço.
  const headers = {};
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;
  else url.searchParams.set('api_key', key);
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`TMDB respondeu ${r.status}`);
  const found = (await r.json()).results.filter(m => m.media_type === 'movie' || m.media_type === 'tv');
  const yearOf = m => (m.release_date || m.first_air_date || '').slice(0, 4);
  const movie = found.find(m => yearOf(m) === year) || found[0];
  if (!movie) return { title, found: false };
  return {
    title: movie.title || movie.name,
    found: true,
    posterUrl: movie.poster_path ? `https://image.tmdb.org/t/p/w342${movie.poster_path}` : null,
    year: yearOf(movie),
    rating: movie.vote_average ? movie.vote_average.toFixed(1) : null,
  };
}

app.post('/api/movies', async (req, res) => {
  const { titles } = req.body || {};
  if (!Array.isArray(titles)) return res.status(400).json({ error: 'Faltou a lista de títulos.' });
  if (!process.env.TMDB_API_KEY) return res.status(503).json({ error: 'TMDB_API_KEY não configurada no servidor.' });
  const clean = titles.filter(t => typeof t === 'string' && t.trim()).slice(0, 20).map(t => t.trim());
  const results = await Promise.all(clean.map(t => findMovie(t).catch(err => {
    console.warn('[filmes]', err.message);
    return { title: t, found: false };
  })));
  res.json({ results });
});

// ---------- Agentes ----------
app.get('/api/agents', async (req, res) => {
  const { rows } = await pool.query('SELECT id, name, prompt FROM agents WHERE user_id = $1 ORDER BY name', [req.userId]);
  res.json(rows);
});
app.post('/api/agents', async (req, res) => {
  const id = Date.now().toString();
  const { name, prompt } = req.body;
  await pool.query('INSERT INTO agents (id, name, prompt, user_id) VALUES ($1, $2, $3, $4)', [id, name, prompt, req.userId]);
  res.json({ id, name, prompt });
});
app.delete('/api/agents/:id', async (req, res) => {
  await pool.query('DELETE FROM agents WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
  res.json({ ok: true });
});

// ---------- Cérebro ----------
app.get('/api/brain/topics', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM brain_topics WHERE user_id = $1 ORDER BY topic', [req.userId]);
  res.json(rows.map(r => ({ id: r.id, topic: r.topic, lastStudied: r.last_studied })));
});
app.post('/api/brain/topics', async (req, res) => {
  const id = Date.now().toString();
  await pool.query('INSERT INTO brain_topics (id, topic, user_id) VALUES ($1, $2, $3)', [id, req.body.topic, req.userId]);
  res.json({ ok: true });
});
app.get('/api/brain/knowledge', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM brain_knowledge WHERE user_id = $1 ORDER BY created_at', [req.userId]);
  res.json(rows.map(r => ({ topic: r.topic, summary: r.summary, date: r.created_at })));
});

async function studyTopics() {
  const { rows: topics } = await pool.query('SELECT * FROM brain_topics');
  console.log(`[cérebro] Começando a estudar ${topics.length} tema(s)...`);
  for (const t of topics) {
    try {
      const summary = await callModel(MODEL_FALLBACK[0], [
        { role: 'user', content: `Me dê um resumo atualizado e didático sobre: ${t.topic}` },
      ]);
      await pool.query('INSERT INTO brain_knowledge (topic, summary, user_id) VALUES ($1, $2, $3)', [t.topic, summary, t.user_id]);
      await pool.query('UPDATE brain_topics SET last_studied = now() WHERE id = $1', [t.id]);
      console.log(`[cérebro] OK: ${t.topic}`);
    } catch (err) {
      console.warn(`[cérebro] Falha ao estudar ${t.topic}:`, err.message);
    }
  }
  console.log('[cérebro] Terminou.');
}
// const cron = require('node-cron');
// cron.schedule('0 */6 * * *', studyTopics);

// Endpoint para acionar o estudo de fora (ex: cron-job.org, grátis).
// Protegido por um token de um usuário válido, enviado como ?key=TOKEN
app.all('/api/study', (req, res) => {
  if (!process.env.STUDY_SECRET || req.query.key !== process.env.STUDY_SECRET) {
    return res.status(401).json({ error: 'Chave incorreta.' });
  }
  // Responde na hora pro cron não dar timeout; o estudo continua rodando depois, em segundo plano.
  res.json({ ok: true, message: 'Estudo iniciado em segundo plano.' });
  // waitUntil mantém a função da Vercel viva até o estudo acabar.
  waitUntil(studyTopics().catch(err => console.error('[cérebro] Erro geral:', err.message)));
});

// ---------- Plugins (cada usuário só vê os seus) ----------
// A chave (api_key) nunca volta para o navegador.
const PLUGIN_FIELDS = 'id, name, endpoint, catalog_id';
app.get('/api/plugins', async (req, res) => {
  const { rows } = await pool.query(`SELECT ${PLUGIN_FIELDS} FROM plugins WHERE user_id = $1 ORDER BY name`, [req.userId]);
  res.json(rows);
});
app.post('/api/plugins', async (req, res) => {
  const id = Date.now().toString();
  const { name, endpoint, apiKey, catalogId } = req.body || {};
  if (!name || !endpoint) return res.status(400).json({ error: 'Nome e endereço são obrigatórios.' });
  // Já existe (pelo catálogo ou por nome+endereço)? Devolve o que já tem, não duplica.
  const existing = await pool.query(
    `SELECT ${PLUGIN_FIELDS} FROM plugins
     WHERE user_id = $4 AND ((catalog_id IS NOT NULL AND catalog_id = $1) OR (name = $2 AND endpoint = $3))`,
    [catalogId || null, name, endpoint, req.userId]
  );
  if (existing.rows.length) return res.json(existing.rows[0]);
  const { rows } = await pool.query(
    `INSERT INTO plugins (id, name, endpoint, api_key, catalog_id, user_id) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING
     RETURNING ${PLUGIN_FIELDS}`,
    [id, name, endpoint, apiKey || null, catalogId || null, req.userId]
  );
  if (rows.length) return res.json(rows[0]);
  // Corrida rara: outra chamada venceu no mesmo instante.
  const fallback = await pool.query(
    `SELECT ${PLUGIN_FIELDS} FROM plugins WHERE user_id = $1 AND name = $2 AND endpoint = $3`,
    [req.userId, name, endpoint]
  );
  res.json(fallback.rows[0] || { id, ok: true });
});
app.delete('/api/plugins', async (req, res) => {
  await pool.query('DELETE FROM plugins WHERE user_id = $1', [req.userId]);
  res.json({ ok: true });
});
app.delete('/api/plugins/:id', async (req, res) => {
  await pool.query('DELETE FROM plugins WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
  res.json({ ok: true });
});

// ---------- Conversas (cada usuário só vê as suas) ----------
app.get('/api/conversations', async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, title, pinned, updated_at FROM conversations WHERE user_id = $1 ORDER BY pinned DESC, updated_at DESC',
    [req.userId]
  );
  res.json(rows);
});
app.get('/api/conversations/:id', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM conversations WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
  if (!rows.length) return res.status(404).json({ error: 'Não encontrada.' });
  res.json(rows[0]);
});
app.post('/api/conversations', async (req, res) => {
  const id = Date.now().toString();
  const title = (req.body.title || 'Nova conversa').slice(0, 60);
  await pool.query('INSERT INTO conversations (id, user_id, title, messages) VALUES ($1, $2, $3, $4)', [
    id, req.userId, title, JSON.stringify(req.body.messages || []),
  ]);
  res.json({ id, title, pinned: false, messages: req.body.messages || [] });
});
app.put('/api/conversations/:id', async (req, res) => {
  const { title, pinned, messages } = req.body;
  const fields = [];
  const values = [];
  let i = 1;
  if (title !== undefined) { fields.push(`title = $${i++}`); values.push(title.slice(0, 60)); }
  if (pinned !== undefined) { fields.push(`pinned = $${i++}`); values.push(pinned); }
  if (messages !== undefined) { fields.push(`messages = $${i++}`); values.push(JSON.stringify(messages)); }
  fields.push(`updated_at = now()`);
  values.push(req.params.id, req.userId);
  await pool.query(`UPDATE conversations SET ${fields.join(', ')} WHERE id = $${i} AND user_id = $${i + 1}`, values);
  res.json({ ok: true });
});
app.delete('/api/conversations/:id', async (req, res) => {
  await pool.query('DELETE FROM conversations WHERE id = $1 AND user_id = $2', [req.params.id, req.userId]);
  res.json({ ok: true });
});

// Qualquer erro numa rota vira uma resposta de erro, em vez de derrubar o servidor (o Express 5 traz os erros até aqui).
app.use((err, req, res, next) => {
  console.error(`${req.method} ${req.path}:`, err.message);
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  res.status(status).json({ error: status < 500 ? 'Pedido inválido.' : 'Erro no servidor. Tente de novo em instantes.' });
});

module.exports = app;

// Fora da Vercel (computador, Render, testes) o servidor abre a porta como antes.
if (require.main === module) {
  ensureDB()
    .then(() => app.listen(PORT, () => console.log(`Servidor rodando na porta ${PORT}`)))
    .catch(err => {
      console.error('Erro ao conectar no banco:', err.message);
      process.exit(1);
    });
}
