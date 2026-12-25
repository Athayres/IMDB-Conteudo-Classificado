'use strict';
/**
 * Addon Stremio – Classificador de IMPROPRIO (IMDb) em PT-BR
 * Versão: 2.3.0 (título/capa/fundo/gêneros/episódios em PT-BR direto do TMDB; resto igual à 2.2.9)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 7000;
const TMDB_KEY = process.env.TMDB_KEY || '';
const MDBLIST_KEY = process.env.MDBLIST_KEY || '';
const META_URL = (process.env.META_URL || '').replace(/\/+$/, '');
const DATA_DIR = process.env.DATA_DIR || __dirname;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch { /* ignora */ }
const CACHE_FILE = path.join(DATA_DIR, 'cache.json');
const GUIA_TTL = 30 * 24 * 3600 * 1000;
const LOGO = 'https://raw.githubusercontent.com/Athayres/IMDB-Conteudo-Classificado/refs/heads/main/logo_family.jpg';

const NIVEIS = ['Nenhum', 'Leve', 'Moderado', 'Grave'];
const COR = ['⬜', '🟩', '🟨', '🟥'];
const CATEGORIAS = [
  { key: 'sexo', rotulo: 'Sexo e nudez', icone: '🔞', ids: ['NUDITY'], texto: /nudity|sex/i },
  { key: 'violencia', rotulo: 'Violência e sangue', icone: '🩸', ids: ['VIOLENCE'], texto: /violence|gore/i },
  { key: 'palavroes', rotulo: 'Palavrões', icone: '🤬', ids: ['PROFANITY'], texto: /profanity/i },
  { key: 'drogas', rotulo: 'Álcool, drogas e fumo', icone: '🍺', ids: ['ALCOHOL'], texto: /alcohol|drugs|smoking/i },
  { key: 'susto', rotulo: 'Cenas intensas e assustadoras', icone: '😱', ids: ['FRIGHTENING'], texto: /frightening|intense/i },
];

const BLOQUEAR_SEM_INFO = process.env.BLOQUEAR_SEM_CLASSIFICACAO === '1';
const CFG_PADRAO = { max: { sexo: 0, violencia: 1, palavroes: 0, drogas: 1, susto: 1 }, idade: 18 };

let cache = { guias: {}, br: {}, mdb: {} };
try { cache = Object.assign(cache, JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'))); } catch { /* primeiro uso */ }
if (cache.v !== 2) { cache.guias = {}; cache.v = 2; }
delete cache.ids;
let salvarTimer = null;
function salvar() {
  clearTimeout(salvarTimer);
  salvarTimer = setTimeout(() => fs.writeFile(CACHE_FILE, JSON.stringify(cache), () => {}), 2000);
}

function limitar(n, maxFila = Infinity) {
  let ativos = 0;
  const fila = [];
  const prox = () => {
    if (ativos >= n || !fila.length) return;
    ativos++;
    const { fn, res, rej } = fila.shift();
    fn().then(res, rej).finally(() => { ativos--; prox(); });
  };
  return (fn) => new Promise((res, rej) => {
    if (fila.length >= maxFila) return rej(new Error('fila cheia'));
    fila.push({ fn, res, rej }); prox();
  });
}
const naFilaIMDb = limitar(3, 30);

function nivelDe(v) {
  switch (String(v || '').toUpperCase().replace(/VOTES$/, '')) {
    case 'NONE': return 0;
    case 'MILD': return 1;
    case 'MODERATE': return 2;
    case 'SEVERE': return 3;
    default: return null;
  }
}

function lerConfig(b64) {
  const cfg = JSON.parse(JSON.stringify(CFG_PADRAO));
  if (!b64) return cfg;
  try {
    const j = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    for (const c of CATEGORIAS) {
      const v = Number(j.max && j.max[c.key]);
      if (Number.isInteger(v) && v >= 0 && v <= 3) cfg.max[c.key] = v;
    }
    const idade = Number(j.idade);
    if ([0, 10, 12, 14, 16, 18, 99].includes(idade)) cfg.idade = idade;
  } catch { /* usa padrão */ }
  return cfg;
}

// ---- Config por aparelho (registrada pelo botão da /configure, guardada no cache.json) ----
function ipDe(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || (req.socket && req.socket.remoteAddress) || '';
}

const pendentes = new Map(); // ip -> { config, t } (pareamento aguardando o aparelho abrir um título)
const PAREAR_TTL = 10 * 60 * 1000;
const famUA = (ua) => String(ua || '').replace(/[\d._]+/g, '#').slice(0, 200); // ignora números de versão

function pareamentoAtivo(ip) {
  const p = pendentes.get(ip);
  if (p && Date.now() - p.t >= PAREAR_TTL) pendentes.delete(ip);
  return pendentes.has(ip);
}

function aplicarPerfil(cfg, req, capturar) {
  const ip = ipDe(req);
  const chave = ip + '|' + famUA(req.headers['user-agent']);
  if (capturar && pareamentoAtivo(ip)) {
    registrarAparelho(chave, pendentes.get(ip).config);
    pendentes.delete(ip);
    console.log('Aparelho registrado:', chave);
  }
  const reg = cache.perfis && (cache.perfis[chave] || cache.perfis[ip]);
  return reg ? lerConfig(Buffer.from(JSON.stringify(reg)).toString('base64url')) : cfg;
}

function registrarAparelho(chave, config) {
  if (!cache.perfis) cache.perfis = {};
  cache.perfis[chave] = config;
  salvar();
}

function limpaDescricao(desc) {
  if (!desc) return '';
  return desc.split(/(?:CONTEÚDO BLOQUEADO|LIBERADO|GUIA DOS PAIS|• Classificação|• 👨‍👩‍👧👦|• 🔞|• 🩸|• 🤬|• 🍺|• 😱)/)[0].trim();
}

async function tmdb(caminho, params = {}) {
  const u = new URL('https://api.themoviedb.org/3' + caminho);
  u.searchParams.set('api_key', TMDB_KEY);
  u.searchParams.set('language', 'pt-BR');
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  const r = await fetch(u, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('TMDB ' + r.status);
  return r.json();
}

async function resolverImdbId(id, tipo) {
  const raw = id.replace(/^gpbloq:/, '');
  const cleanId = raw.split(':')[0];
  if (/^tt\d+$/.test(cleanId)) return cleanId;
  if (raw.startsWith('aiom.collection:') || raw.startsWith('tvdbc:')) return null;

  if (!TMDB_KEY) return null;

  // IDs do TMDB de filme e série são independentes: usa só o endpoint do tipo certo
  const tv = tipo === 'series' || tipo === 'tv';
  const ext = async (kind, n) => {
    try { return (await tmdb(`/${kind}/${n}/external_ids`)).imdb_id || null; } catch { return null; }
  };

  const num = raw.split(':')[1] || '';
  if ((raw.startsWith('tmdb:') || raw.startsWith('tvdb:')) && !/^\d+$/.test(num)) return null;

  try {
    if (raw.startsWith('tmdb:')) {
      return await ext(tv ? 'tv' : 'movie', num);
    }

    if (raw.startsWith('tvdb:')) {
      const f = await tmdb(`/find/${num}`, { external_source: 'tvdb_id' });
      const r = ((tv ? f.tv_results : f.movie_results) || [])[0];
      return r && r.id ? await ext(tv ? 'tv' : 'movie', r.id) : null;
    }
  } catch (e) {
    console.error('Erro ao resolver ID externo:', e.message);
  }
  return null;
}

const findCache = new Map();
async function acharTMDB(imdbId) {
  if (findCache.has(imdbId)) return findCache.get(imdbId);
  const f = await tmdb(`/find/${imdbId}`, { external_source: 'imdb_id' });
  if (findCache.size >= 2000) findCache.clear();
  findCache.set(imdbId, f);
  return f;
}

async function resumoPtBR(imdbId) {
  if (!TMDB_KEY) return null;
  try {
    const f = await acharTMDB(imdbId);
    const movie = (f.movie_results || [])[0];
    const tv = (f.tv_results || [])[0];

    if (movie) {
      const detalhe = await tmdb(`/movie/${movie.id}`);
      if (detalhe && detalhe.overview) return detalhe.overview;
    }
    if (tv) {
      const detalhe = await tmdb(`/tv/${tv.id}`);
      if (detalhe && detalhe.overview) return detalhe.overview;
    }
    return (movie && movie.overview) || (tv && tv.overview) || null;
  } catch { return null; }
}

async function classificacaoTMDB(imdbId) {
  if (!TMDB_KEY) return null;
  const c = cache.br[imdbId];
  if (typeof c === 'string') return c; // formato antigo (valor direto)
  if (c && typeof c === 'object' && Date.now() - c.t < (c.v ? GUIA_TTL : NULO_TTL)) return c.v;
  try {
    const f = await acharTMDB(imdbId);
    let br = null;
    if (f.movie_results && f.movie_results[0]) {
      const d = await tmdb(`/movie/${f.movie_results[0].id}/release_dates`);
      const p = d.results.find((x) => x.iso_3166_1 === 'BR');
      const rel = p && p.release_dates.find((x) => x.certification);
      br = rel ? rel.certification : null;
    } else if (f.tv_results && f.tv_results[0]) {
      const d = await tmdb(`/tv/${f.tv_results[0].id}/content_ratings`);
      const p = d.results.find((x) => x.iso_3166_1 === 'BR');
      br = p ? p.rating || null : null;
    }
    cache.br[imdbId] = { t: Date.now(), v: br };
    salvar();
    return br;
  } catch { return null; }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const NULO_TTL = 12 * 3600 * 1000;

async function baixarPaginaIMDb(imdbId) {
  try {
    const r = await fetch(`https://www.imdb.com/title/${imdbId}/parentalguide/`, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(6000),
    });
    return { status: r.status, html: await r.text() };
  } catch (e) { return { status: 0, html: '', erro: String((e && e.message) || e) }; }
}

const GQL_QUERY = 'query($id: ID!){ title(id:$id){ parentsGuide{ categories{ category{ id text } severity{ id text votedFor } totalSeverityVotes } } } }';
// IMDB_GQL_URL (opcional): endereço de um proxy/repassador seu, tentado antes dos oficiais
const GQL_URLS = [process.env.IMDB_GQL_URL, 'https://api.graphql.imdb.com/', 'https://caching.graphql.imdb.com/'].filter(Boolean);

async function baixarGraphQL(imdbId) {
  let ultimo = { status: 0, json: null };
  for (const url of GQL_URLS) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': UA, Origin: 'https://www.imdb.com', Referer: 'https://www.imdb.com/', 'x-imdb-client-name': 'imdb-web-next-localized' },
        body: JSON.stringify({ query: GQL_QUERY, variables: { id: imdbId } }),
        signal: AbortSignal.timeout(6000),
      });
      let json = null;
      try { json = await r.json(); } catch {}
      ultimo = { status: r.status, json };
      if (r.ok && json && json.data && json.data.title) return ultimo;
      console.log('IMDb GraphQL', imdbId, new URL(url).host, 'status', r.status, json && json.errors ? JSON.stringify(json.errors).slice(0, 200) : '');
    } catch (e) {
      console.log('IMDb GraphQL', imdbId, url, 'erro', e.message);
    }
  }
  return ultimo;
}

function nivelDoItem(el) {
  const s = el.severity ?? el.severitySummary;
  if (s != null) {
    const candidatos = typeof s === 'object' ? [s.text, s.id, s.value, s.label] : [s];
    for (const c of candidatos) {
      const n = nivelDe(c);
      if (n !== null) return n;
    }
  }
  const votos = [0, 0, 0, 0];
  let tem = false;
  if (el.votes && typeof el.votes === 'object') {
    [['noneVotes', 0], ['mildVotes', 1], ['moderateVotes', 2], ['severeVotes', 3]].forEach(([k, i]) => {
      const n = Number(el.votes[k]);
      if (n > 0) { votos[i] += n; tem = true; }
    });
  }
  const lista = el.severityBreakdown || el.severityVotes;
  if (Array.isArray(lista)) {
    for (const v of lista) {
      const i = [v.voteType, v.id, v.text].map(nivelDe).find((x) => x !== null) ?? null;
      const n = Number(v.votedFor ?? v.votes ?? v.count);
      if (i !== null && n > 0) { votos[i] += n; tem = true; }
    }
  }
  if (!tem) return null;
  const total = votos.reduce((a, b) => a + b, 0);
  let acum = 0;
  for (let i = 0; i < 4; i++) { acum += votos[i]; if (acum >= total / 2) return i; }
  return null;
}

function coletarCategorias(no, saida = [], prof = 0) {
  if (!no || typeof no !== 'object' || prof > 16) return saida;
  if (Array.isArray(no) && no.some((e) => e && typeof e === 'object' && e.category && (typeof e.category === 'string' || e.category.id || e.category.text))) saida.push(no);
  for (const v of Object.values(no)) coletarCategorias(v, saida, prof + 1);
  return saida;
}

function guiaDeJson(dados) {
  const guia = {};
  let achou = false;
  for (const arr of coletarCategorias(dados)) {
    for (const el of arr) {
      if (!el || !el.category) continue;
      const cat = el.category;
      const id = String(typeof cat === 'string' ? cat : cat.id || '').toUpperCase();
      const txt = typeof cat === 'string' ? cat : String(cat.text || '');
      const alvo = CATEGORIAS.find((x) => x.ids.includes(id) || x.texto.test(txt) || x.texto.test(id));
      if (!alvo) continue;
      const nivel = nivelDoItem(el);
      if (guia[alvo.key] == null) guia[alvo.key] = nivel;
      if (nivel !== null) achou = true;
    }
  }
  return achou ? guia : null;
}

function guiaDeHtml(html) {
  const slugs = { sexo: 'nudity', violencia: 'violence', palavroes: 'profanity', drogas: 'alcohol', susto: 'frightening' };
  const guia = {};
  let achou = false;
  for (const [key, slug] of Object.entries(slugs)) {
    const i = html.search(new RegExp(`advisory-${slug}`, 'i'));
    if (i < 0) continue;
    const trecho = html.slice(i, i + 1500).replace(/<[^>]+>/g, ' ');
    const m = trecho.match(/\b(None|Mild|Moderate|Severe)\b/);
    if (m) { guia[key] = nivelDe(m[1]); achou = true; }
  }
  return achou ? guia : null;
}

function extrairGuia(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (m) {
    try { const g = guiaDeJson(JSON.parse(m[1])); if (g) return g; } catch {}
  }
  return guiaDeHtml(html);
}

async function consultarIMDb(imdbId) {
  const gq = await baixarGraphQL(imdbId);
  if (gq.json) {
    const g = guiaDeJson(gq.json);
    if (g) return { guia: g };
    if (gq.json.data && gq.json.data.title && !gq.json.errors) return { guia: null };
  }
  const p = await baixarPaginaIMDb(imdbId);
  const g = p.html ? extrairGuia(p.html) : null;
  // página 200 sem __NEXT_DATA__ nem seções advisory (captcha/bloqueio) = falha, não "sem guia"
  const paginaValida = p.status === 200 && (p.html.includes('__NEXT_DATA__') || /advisory-/i.test(p.html));
  if (!g && !paginaValida) console.log('IMDb página', imdbId, 'status', p.status, p.erro || '(bloqueio ou captcha)');
  return { guia: g, falhou: !g && !paginaValida };
}

const guiasEmVoo = new Map();
const guiasFalhas = new Map();
const FALHA_TTL = 2 * 60 * 1000;

async function buscarGuiaIMDb(imdbId) {
  const c = cache.guias[imdbId];
  if (c && Date.now() - c.t < (c.g ? GUIA_TTL : NULO_TTL)) return c.g;
  if ((guiasFalhas.get(imdbId) || 0) > Date.now()) return undefined;
  if (guiasEmVoo.has(imdbId)) return guiasEmVoo.get(imdbId);
  const p = (async () => {
    const r = await naFilaIMDb(() => consultarIMDb(imdbId));
    if (r.falhou) {
      if (guiasFalhas.size >= 2000) guiasFalhas.clear();
      guiasFalhas.set(imdbId, Date.now() + FALHA_TTL);
      return undefined;
    }
    cache.guias[imdbId] = { t: Date.now(), g: r.guia };
    salvar();
    return r.guia;
  })().finally(() => guiasEmVoo.delete(imdbId));
  guiasEmVoo.set(imdbId, p);
  return p;
}

// ---------- DoesTheDogDie ----------
const DTDD_KEY = process.env.DTDD_KEY || '';
const DTDD_CREDITO = 'Powered by DoesTheDogDie.com';
const DTDD_URL = 'https://www.doesthedogdie.com';
const DTDD_TTL = 7 * 24 * 3600 * 1000; // plano grátis: 10 req/min e 1000/mês
const DTDD_TEMAS = {
  sexo: /nudity|nude|sex scene|sexual content/i,
  violencia: /blood|gore|tortur|decapitat|dismember|mutilat|stabb/i,
  palavroes: /profanity|swearing|obscene/i,
  drogas: /drug|alcohol|smok|addict/i,
  susto: /jump ?scare|demon|possess|ghost/i,
};
let dtddPausaAte = 0;
let imdbFalhasSeguidas = 0;
let imdbPausaAte = 0;

async function dtdd(caminho) {
  if (Date.now() < dtddPausaAte) throw new Error('em pausa por limite de requisições');
  const r = await fetch(`${DTDD_URL}/api/v3/${caminho}`, { headers: { 'X-API-KEY': DTDD_KEY }, signal: AbortSignal.timeout(6000) });
  if (r.status === 429) dtddPausaAte = Date.now() + (Number(r.headers.get('retry-after')) || 60) * 1000;
  if (!r.ok) throw new Error('status ' + r.status);
  return r.json();
}

// O site informa presença de cenas, não intensidade: confirmado = Moderado,
// ajustado para Leve/Grave quando há votos de intensidade.
function nivelDTDD(t) {
  const sv = t.severity;
  if (sv && Array.isArray(sv.levels) && sv.levels.length > 1) {
    const votos = sv.counts || [];
    const i = sv.verified ? sv.verified - 1 : votos.indexOf(Math.max(...votos));
    if (i >= 0 && (sv.verified || sv.total > 0)) return i === 0 ? 1 : i === sv.levels.length - 1 ? 3 : 2;
  }
  return 2;
}

async function buscarGuiaDTDD(imdbId) {
  if (!DTDD_KEY) return null;
  cache.dtdd = cache.dtdd || {};
  const c = cache.dtdd[imdbId];
  if (c && Date.now() - c.t < DTDD_TTL) return c.g;
  try {
    const lista = await dtdd(`items?imdb=${encodeURIComponent(imdbId)}`);
    const item = (Array.isArray(lista) ? lista : []).find((i) => i.imdbId === imdbId);
    const guia = {};
    if (item) {
      cache.dtddId = cache.dtddId || {};
      cache.dtddId[imdbId] = item.id; // guardado para o link de votação
      const det = await dtdd(`items/${item.id}`);
      for (const t of det.topicItemStats || []) {
        if (!(t.yesSum >= 2 && t.yesSum > t.noSum)) continue;
        for (const [key, re] of Object.entries(DTDD_TEMAS)) {
          if (re.test(t.topicName || '')) guia[key] = Math.max(guia[key] || 0, nivelDTDD(t));
        }
      }
    }
    // categoria sem confirmação fica de fora: falta de voto não significa "Nenhum"
    const g = Object.keys(guia).length ? { ...guia, fonte: 'dtdd' } : null;
    cache.dtdd[imdbId] = { t: Date.now(), g };
    salvar();
    return g;
  } catch (e) {
    console.log('DTDD', imdbId, e.message);
    return null;
  }
}

// DoesTheDogDie é a fonte principal; o IMDb completa as categorias que faltarem
async function buscarGuia(imdbId) {
  const dog = await buscarGuiaDTDD(imdbId);
  if (dog && CATEGORIAS.every((c) => dog[c.key] != null)) return dog;
  let imdb;
  // com o IMDb bloqueado, evita esperar os tempos-limite a cada título
  if (!DTDD_KEY || Date.now() >= imdbPausaAte) {
    imdb = await buscarGuiaIMDb(imdbId).catch(() => undefined);
    if (imdb !== undefined) imdbFalhasSeguidas = 0;
    else if (++imdbFalhasSeguidas >= 3) imdbPausaAte = Date.now() + 30 * 60 * 1000;
  }
  if (!dog) return imdb;
  const comImdb = !!imdb && CATEGORIAS.some((c) => imdb[c.key] != null && dog[c.key] == null);
  return { ...(imdb || {}), ...dog, comImdb };
}

function rotuloClassificacao(br) {
  const t = String(br).trim();
  if (/^(l|livre)$/i.test(t)) return 'Livre';
  if (/^\d+$/.test(t)) return `${t} anos`;
  return t;
}

function textoGuia(guia, br) {
  const linhas = [];
  if (br) linhas.push(`Classificação indicativa: ${rotuloClassificacao(br)}`);

  if (guia === undefined) {
    linhas.push('Guia dos Pais do IMDb indisponível no momento');
  } else if (guia === null) {
    linhas.push('Este título não possui Guia dos Pais no IMDb');
  } else {
    for (const c of CATEGORIAS) {
      const n = guia[c.key];
      if (n != null) {
        linhas.push(`${c.icone} ${c.rotulo}: ${COR[n]} ${NIVEIS[n]}`);
      }
    }
    linhas.push(guia.fonte === 'dtdd' ? `Fonte: ${DTDD_CREDITO}${guia.comImdb ? ' + IMDb' : ''}` : 'Fonte: IMDb');
  }

  return linhas.map((l) => '• ' + l).join('\n');
}

const MDB_NULO_TTL = 3 * 24 * 3600 * 1000;
let mdbPausaAte = 0;

async function baixarMDBList(imdbId, tipo) {
  try {
    const t = tipo === 'series' ? 'show' : 'movie';
    const r = await fetch(`https://api.mdblist.com/imdb/${t}/${imdbId}/?apikey=${encodeURIComponent(MDBLIST_KEY)}`, { signal: AbortSignal.timeout(10000) });
    let json = null;
    try { json = await r.json(); } catch {}
    return { status: r.status, json };
  } catch (e) { return { status: 0, json: null, erro: String((e && e.message) || e) }; }
}

function faixaDeIdade(n) {
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n <= 7) return 'L';
  if (n <= 10) return '10';
  if (n <= 12) return '12';
  if (n <= 14) return '14';
  if (n <= 16) return '16';
  return '18';
}

const CERT_PARA_BR = {
  G: 'L', 'TV-G': 'L', 'TV-Y': 'L', 'TV-Y7': 'L', 'TV-Y7-FV': 'L',
  PG: '10', 'TV-PG': '10',
  'PG-13': '14', 'TV-14': '14',
  R: '16',
  'NC-17': '18', 'TV-MA': '18', X: '18',
};

function faixaDoMDBList(d) {
  if (!d || typeof d !== 'object') return null;
  const porIdade = faixaDeIdade(Number(d.age_rating));
  if (porIdade) return porIdade;
  return CERT_PARA_BR[String(d.certification || '').toUpperCase().trim()] || null;
}

async function classificacaoMDBList(imdbId, tipo) {
  if (!MDBLIST_KEY || Date.now() < mdbPausaAte) return null;
  cache.mdb = cache.mdb || {};
  const c = cache.mdb[imdbId];
  if (c && Date.now() - c.t < (c.v ? GUIA_TTL : MDB_NULO_TTL)) return c.v;
  const r = await baixarMDBList(imdbId, tipo);
  if (r.status === 429 || (r.json && r.json.response === false && /limit/i.test(String(r.json.error || '')))) {
    mdbPausaAte = Date.now() + 3600 * 1000;
    return null;
  }
  if (r.status !== 200 || !r.json) return null;
  const v = faixaDoMDBList(r.json);
  cache.mdb[imdbId] = { t: Date.now(), v };
  salvar();
  return v;
}

async function classificacaoBR(imdbId, tipo) {
  const tm = await classificacaoTMDB(imdbId);
  if (tm) return tm;
  return classificacaoMDBList(imdbId, tipo);
}

function idadeDeBR(br) {
  if (br == null) return null;
  const t = String(br).trim();
  if (/^(l|livre)$/i.test(t)) return 0;
  const n = parseInt(t.replace(/\D/g, ''), 10);
  return Number.isFinite(n) ? n : null;
}

function motivosBloqueio(cfg, br, guia) {
  const motivos = [];
  if (cfg.idade === 18) return motivos;

  let liberadoPorIdade = false;

  if (cfg.idade < 18) {
    const limite = cfg.idade === 0 ? 1 : cfg.idade;
    const idade = idadeDeBR(br);
    if (idade === null) {
      if (BLOQUEAR_SEM_INFO) motivos.push('Sem classificação indicativa conhecida');
    } else if (idade < limite) {
      liberadoPorIdade = true;
    } else {
      motivos.push(`Classificação ${idade === 0 ? 'Livre' : idade + ' anos'} (bloqueado a partir de ${cfg.idade === 0 ? 'qualquer faixa acima de Livre' : cfg.idade + ' anos'})`);
    }
  }

  const restrito = !liberadoPorIdade && CATEGORIAS.some((c) => cfg.max[c.key] < 3);
  if (restrito) {
    if (guia && typeof guia === 'object') {
      for (const c of CATEGORIAS) {
        const n = guia[c.key];
        if (n != null && n > cfg.max[c.key]) {
          motivos.push(`${c.rotulo}: ${NIVEIS[n]} (limite: ${NIVEIS[cfg.max[c.key]]})`);
        }
      }
      if (guia.fonte === 'dtdd' && motivos.length) motivos.push(DTDD_CREDITO);
    } else if (guia === null && BLOQUEAR_SEM_INFO) {
      motivos.push('Título sem Guia dos Pais no IMDb');
    }
  }
  return motivos;
}

// ---- Meta em PT-BR direto do TMDB (nome, capa, fundo, gêneros e episódios) ----
const TMDB_IMG = 'https://image.tmdb.org/t/p/';
async function tmdbOverlay(imdb, tipo) {
  if (!TMDB_KEY) return null;
  try {
    const tv = tipo === 'series';
    const f = await acharTMDB(imdb);
    const r = ((tv ? f.tv_results : f.movie_results) || [])[0];
    if (!r || !r.id) return null;
    const d = await tmdb(`/${tv ? 'tv' : 'movie'}/${r.id}`);
    const ov = {
      name: (tv ? d.name : d.title) || '',
      poster: d.poster_path ? TMDB_IMG + 'w500' + d.poster_path : '',
      background: d.backdrop_path ? TMDB_IMG + 'w1280' + d.backdrop_path : '',
      genres: Array.isArray(d.genres) ? d.genres.map((g) => g.name).filter(Boolean) : [],
      eps: null,
    };
    if (tv && Array.isArray(d.seasons)) {
      const temps = d.seasons.map((x) => x.season_number).filter((n) => n > 0);
      const lotes = [];
      for (let i = 0; i < temps.length; i += 20) lotes.push(temps.slice(i, i + 20));
      const rs = await Promise.all(lotes.map((l) =>
        tmdb(`/tv/${r.id}`, { append_to_response: l.map((n) => 'season/' + n).join(',') }).catch(() => null)));
      ov.eps = {};
      for (const resp of rs) {
        if (!resp) continue;
        for (const [k, v] of Object.entries(resp)) {
          if (!k.startsWith('season/') || !v || !Array.isArray(v.episodes)) continue;
          for (const e of v.episodes) {
            ov.eps[`${e.season_number}:${e.episode_number}`] = {
              name: e.name || '',
              overview: e.overview || '',
              still: e.still_path ? TMDB_IMG + 'w300' + e.still_path : '',
            };
          }
        }
      }
    }
    return ov;
  } catch { return null; }
}

function aplicarTmdb(m, ov) {
  if (ov.name) m.name = ov.name;
  if (ov.poster) m.poster = ov.poster;
  if (ov.background) m.background = ov.background;
  if (ov.genres.length) m.genres = ov.genres;
  if (ov.eps && Array.isArray(m.videos)) {
    for (const v of m.videos) {
      const e = v && ov.eps[`${v.season}:${v.episode != null ? v.episode : v.number}`];
      if (!e) continue;
      if (e.name && !(v.name && /^Epis[óo]dio\s*\d+$/i.test(e.name))) { v.name = e.name; if (v.title != null) v.title = e.name; }
      if (e.overview) { v.overview = e.overview; if (v.description != null) v.description = e.overview; }
      if (e.still && !v.thumbnail) v.thumbnail = e.still;
    }
  }
}

// Quando o meta tem "links", o Stremio ignora imdbRating, genres, cast etc.
// Por isso esses campos precisam virar links antes de incluir os do Guia dos Pais.
function preservarLinks(base, imdb) {
  const tem = (cat) => base.links.some((l) => l && String(l.category).toLowerCase() === cat.toLowerCase());
  if (base.imdbRating && !tem('imdb')) {
    base.links.push({ name: String(base.imdbRating), category: 'imdb', url: `https://imdb.com/title/${imdb}` });
  }
  const campos = [['Genres', base.genres], ['Cast', base.cast], ['Directors', base.director], ['Writers', base.writer]];
  for (const [categoria, valor] of campos) {
    if (tem(categoria)) continue;
    for (const nome of [].concat(valor || []).filter(Boolean)) {
      base.links.push({ name: nome, category: categoria, url: `stremio:///search?search=${encodeURIComponent(nome)}` });
    }
  }
}

async function avaliar(imdb, tipo, cfg) {
  const [guia, br] = await Promise.all([
    buscarGuia(imdb).catch(() => undefined),
    classificacaoBR(imdb, tipo).catch(() => null),
  ]);
  return { guia, br, motivos: motivosBloqueio(cfg, br, guia) };
}

const baseCache = new Map();
const BASE_TTL = 6 * 3600 * 1000;
const BASE_TIMEOUT = 5000;

async function meta(tipo, id, cfg, userAgent = '') {
  const imdb = await resolverImdbId(id, tipo);
  if (!imdb || !/^tt\d+$/.test(imdb)) return null;

  const buscarBase = async () => {
    const chave = `${tipo}|${id}|${imdb}`;
    const c = baseCache.get(chave);
    if (c && Date.now() - c.t < BASE_TTL) return structuredClone(c.m);

    const pegar = async (url) => {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(BASE_TIMEOUT) });
        if (r.ok) { const m = (await r.json()).meta; if (m) return m; }
      } catch {}
      return null;
    };
    // TMDB (PT-BR) e Cinemeta saem em paralelo; o AIOMetadata só entra se o TMDB não responder
    const usaTmdb = !!TMDB_KEY && id === imdb;
    const tm = usaTmdb ? tmdbOverlay(imdb, tipo) : Promise.resolve(null);
    const cinemeta = pegar(`https://v3-cinemeta.strem.io/meta/${tipo}/${imdb}.json`);
    let m = null;
    const ov = await tm;
    if (ov) m = await cinemeta;
    if (!m && META_URL) {
      const ids = [id, imdb].filter((v, i, a) => a.indexOf(v) === i);
      const rs = await Promise.all(ids.map((cid) => pegar(`${META_URL}/meta/${tipo}/${cid}.json`)));
      m = rs.find(Boolean) || null;
    }
    if (!m) m = await cinemeta;
    // a nota do IMDb vem do Cinemeta quando a fonte principal não traz
    if (m && !m.imdbRating) {
      const cm = await cinemeta;
      if (cm && cm.imdbRating) m.imdbRating = cm.imdbRating;
    }
    if (!m && ov) m = { id: imdb, type: tipo };
    if (m && ov) aplicarTmdb(m, ov);
    if (m && !(usaTmdb && !ov)) {
      if (baseCache.size >= 500) baseCache.clear();
      baseCache.set(chave, { t: Date.now(), m: structuredClone(m) });
    }
    return m;
  };

  const [baseMeta, { guia, br, motivos }, resumo] = await Promise.all([
    buscarBase(),
    avaliar(imdb, tipo, cfg),
    resumoPtBR(imdb).catch(() => null),
  ]);
  
  const base = baseMeta || { id: id, type: tipo, name: imdb, description: '', genres: [] };
  const bloqueado = motivos.length > 0;

  let classificacaoFinal = br;
  if (!classificacaoFinal && base.certification && /^(l|livre|\d{1,2})$/i.test(String(base.certification).trim())) {
    classificacaoFinal = String(base.certification).trim();
  }

  base.genres = Array.isArray(base.genres) ? base.genres : [];
  if (classificacaoFinal) {
    const rotuloBr = rotuloClassificacao(classificacaoFinal);

    base.genres = base.genres.filter(g => !/^(L|Livre|\d+\s*anos?)$/i.test(g));
    base.genres.unshift(rotuloBr);
  }

  const original = limpaDescricao(resumo || base.description || '');
  const textoGuiaPais = textoGuia(guia, classificacaoFinal);

  // No navegador a descrição não respeita as quebras de linha: lá fica só o resumo,
  // e a classificação aparece apenas nos botões. Nos apps continua como antes.
  const ua = String(userAgent || '');
  const web = /Mozilla/i.test(ua) && !/QtWebEngine|Stremio|Electron/i.test(ua);
  const temBotoes = !!classificacaoFinal || !!(guia && CATEGORIAS.some((c) => guia[c.key] != null));

  if (web && temBotoes) {
    base.description = original;
  } else if (original && textoGuiaPais) {
    base.description = `${original}\n\n${textoGuiaPais}`;
  } else {
    base.description = original || textoGuiaPais;
  }

  // Também adiciona os botões em base.links (sem os 70 espaços que quebravam/ocultavam os demais itens no v5)
  const novasTags = [];
  if (classificacaoFinal) novasTags.push(`👨‍👩‍👧‍👦 Idade: ${rotuloClassificacao(classificacaoFinal)}`);
  if (guia && typeof guia === 'object') {
    for (const c of CATEGORIAS) {
      const n = guia[c.key];
      if (n != null) novasTags.push(`${c.icone} ${c.key === 'violencia' ? 'Violência' : c.rotulo}: ${COR[n]} ${NIVEIS[n]}`);
    }
  }
  if (novasTags.length > 0) {
    const deDTDD = !!(guia && guia.fonte === 'dtdd');
    const idDog = cache.dtddId && cache.dtddId[imdb];
    const urlGuia = deDTDD ? (idDog ? `${DTDD_URL}/media/${idDog}` : DTDD_URL) : `https://www.imdb.com/title/${imdb}/parentalguide/`;
    base.links = Array.isArray(base.links) ? base.links : [];
    base.links = base.links.filter((l) => !(l && (l.category === 'Classificação' || l.url === urlGuia)));
    preservarLinks(base, imdb);
    novasTags.forEach((tag) => {
      base.links.push({ name: `•\u00A0${tag}`, category: 'Classificação', url: `stremio:///detail/${tipo}/${imdb}` });
    });
    // no navegador (Stremio Web) não há o ícone; nos apps ele é o último item
    if (!web) base.links.push({ name: '🔗', category: 'Classificação', url: urlGuia });
    if (guia && typeof guia === 'object') {
      const fonte = deDTDD ? `${DTDD_CREDITO}${guia.comImdb ? ' + IMDb' : ''}` : 'IMDb';
      base.links.push({ name: `ℹ️ Fonte: ${fonte}`, category: 'Classificação', url: deDTDD ? DTDD_URL : `stremio:///detail/${tipo}/${imdb}` });
    }
  }

  if (bloqueado) {
    if (Array.isArray(base.videos) && base.videos.length) {
      base.videos = base.videos.map((v) => (v && v.id && !String(v.id).startsWith('gpbloq:') ? { ...v, id: `gpbloq:${v.id}` } : v));
    } else if (tipo === 'movie') {
      base.id = id.startsWith('gpbloq:') ? id : `gpbloq:${id}`;
    }
  }

  return { meta: base, bloqueado, motivos, incompleto: guia === undefined };
}

function manifest() {
  return {
    id: 'community.guiadospais.ptbr',
    version: '2.3.0',
    name: 'Controle de Impróprios',
    logo: LOGO,
    description: 'Exibe a classificação indicativa brasileira e o guia do IMDb diretamente no Stremio.',
    resources: ['meta', 'stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'gpbloq:', 'tvdb:', 'tmdb:', 'tvdbc:', 'aiom.collection:'],
    catalogs: [],
    behaviorHints: { configurable: true },
  };
}

function paginaConfig(cfg) {
  const linhas = CATEGORIAS.map((c) => `
      <label>${c.icone} ${c.rotulo}
        <select data-cat="${c.key}">
          ${NIVEIS.map((n, i) => `<option value="${i}">${i === 3 ? 'Permitir até Grave' : 'Permitir até: ' + n}</option>`).join('')}
        </select>
      </label>`).join('');

  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Controle de Impróprios – Configurar</title>
<link rel="icon" href="${LOGO}">
<style>
  :root{color-scheme:light dark;--bg:#f6f5fb;--fg:#1b1b26;--card:#fff;--bd:#d9d7e6;--ac:#6b4cff;--sec:#8b5cf6}
  @media(prefers-color-scheme:dark){:root{--bg:#14141c;--fg:#ececf5;--card:#1e1e2a;--bd:#34344a}}
  body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}
  main{max-width:520px;margin:0 auto;padding:24px 16px}
  h1{font-size:1.4rem;margin:0 0 4px;display:flex;align-items:center;gap:10px} h1 img{width:44px;height:44px;border-radius:10px} p{opacity:.75;margin:0 0 20px}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:14px;padding:16px;display:grid;gap:14px}
  label{display:grid;gap:6px;font-weight:600}
  select,input{font:inherit;padding:10px;border-radius:10px;border:1px solid var(--bd);background:transparent;color:inherit}
  .btn-group{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  @media(max-width:480px){.btn-group{grid-template-columns:1fr}}
  a.btn{font:inherit;font-weight:700;border:0;border-radius:10px;padding:12px;background:var(--ac);color:#fff;text-align:center;text-decoration:none;cursor:pointer}
  a.btn-web{background:var(--sec)}
  button.sec{font:inherit;font-weight:600;background:transparent;color:var(--fg);border:1px solid var(--bd);border-radius:10px;padding:10px;cursor:pointer}
  button.reset{font:inherit;font-weight:600;background:#22c55e;color:#fff;border:0;border-radius:10px;padding:10px;cursor:pointer}
  small{opacity:.75;line-height:1.4}
</style></head><body><main>
  <h1><img src="${LOGO}" alt="">Controle de Impróprios</h1>
  <p>Informativo da classificação indicativa diretamente no Stremio.</p>
  <div class="card">
    <button class="reset" id="btnLiberarTudo" type="button">🔓 Liberar Tudo (Sem limites)</button>
    <label>🇧🇷 Modos de Bloqueio por Idade
      <select id="idade">
        <option value="18">Sem limite (Apenas aviso na descrição, não bloqueia nada)</option>
        <option value="99">Sem bloqueio por idade (vale só o limite por categoria)</option>
        <option value="16">Bloquear 16 anos ou mais (16 e 18 anos)</option>
        <option value="14">Bloquear 14 anos ou mais (14, 16 e 18 anos)</option>
        <option value="12">Bloquear 12 anos ou mais (12, 14, 16 e 18 anos)</option>
        <option value="10">Bloquear 10 anos ou mais (10, 12, 14, 16 e 18 anos)</option>
        <option value="0">Bloquear tudo exceto Livre</option>
      </select>
    </label>
    ${linhas}
    <div class="btn-group">
      <a class="btn" id="instalarApp" href="#">Instalar no App</a>
      <a class="btn btn-web" id="instalarWeb" target="_blank" href="#">Instalar no Web</a>
    </div>
    <input id="url" readonly>
    <button class="sec" id="copiar" type="button">Copiar link do addon</button>
    <button class="sec" id="registrar" type="button">Registrar um aparelho com esta configuração</button>
    <small id="regMsg"></small>
  </div>
</main>
<script>
  var CFG = ${JSON.stringify(cfg)};
  var sels = document.querySelectorAll('select[data-cat]');
  sels.forEach(function(s){ s.value = CFG.max[s.dataset.cat]; s.onchange = atualizar; });
  var id = document.getElementById('idade'); if (id) { id.value = CFG.idade; id.onchange = atualizar; }
  
  document.getElementById('btnLiberarTudo').onclick = function() {
    if (id) id.value = '18';
    sels.forEach(function(s){ s.value = '3'; });
    atualizar();
  };

  function atualizar(){
    var c = { max:{}, idade: id ? Number(id.value) : CFG.idade };
    sels.forEach(function(s){ c.max[s.dataset.cat] = Number(s.value); });
    var b64 = btoa(JSON.stringify(c)).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
    
    window._b64 = b64;
    var proto = location.protocol;
    var host = location.host;
    var manifestUrl = proto + '//' + host + '/' + b64 + '/manifest.json';
    var webUrl = 'https://web.stremio.com/#/addons?addon=' + encodeURIComponent(manifestUrl);
    var appUrl = 'stremio://' + host + '/' + b64 + '/manifest.json';
    
    document.getElementById('url').value = manifestUrl;
    document.getElementById('instalarApp').href = appUrl;
    document.getElementById('instalarWeb').href = webUrl;
  }
  
  document.getElementById('copiar').onclick = function(){
    var i = document.getElementById('url'); i.select();
    (navigator.clipboard ? navigator.clipboard.writeText(i.value) : Promise.resolve(document.execCommand('copy'))).then(function(){ document.getElementById('copiar').textContent = 'Copiado!'; });
  };
  var pollReg = null;
  document.getElementById('registrar').onclick = function(){
    var m = document.getElementById('regMsg');
    clearInterval(pollReg);
    fetch('/registrar/' + window._b64).then(function(r){ return r.json(); }).then(function(j){
      if (!j.ok) { m.textContent = 'Não foi possível iniciar.'; return; }
      m.textContent = 'Agora abra um título no Stremio, no aparelho que você quer registrar (em até 10 minutos). Use só esse aparelho até aparecer Registrado.';
      var t0 = Date.now();
      pollReg = setInterval(function(){
        fetch('/registrar-status').then(function(r){ return r.json(); }).then(function(st){
          if (!st.pendente) { clearInterval(pollReg); m.textContent = (Date.now() - t0 > 590000) ? 'Tempo esgotado. Clique de novo.' : 'Registrado! Esse aparelho agora usa esta configuração.'; }
        }).catch(function(){});
      }, 3000);
    }).catch(function(){ m.textContent = 'Não foi possível iniciar.'; });
  };
  atualizar();
</script></body></html>`;
}

function json(res, obj, maxAge = 0, status = 200) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Vary': 'X-Forwarded-For',
    'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-cache, no-store, must-revalidate',
  });
  res.end(JSON.stringify(obj));
}

const TIPOS_OK = new Set(['movie', 'series']);
function paramsOk(tipo, id) { return TIPOS_OK.has(tipo) && /^[A-Za-z0-9_.:-]{1,100}$/.test(id); }

const RESERVADOS = new Set(['configure', 'manifest.json', 'stream', 'meta', 'health', 'avaliar', 'registrar', 'registrar-status']);

http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') { 
      res.writeHead(204, { 
        'Access-Control-Allow-Origin': '*', 
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
      }); 
      return res.end(); 
    }
    const url = new URL(req.url, 'http://x');
    const pathname = url.pathname;
    const partes = pathname.split('/').filter(Boolean);
    if (!partes.length) { res.writeHead(302, { Location: '/configure' }); return res.end(); }
    if (partes[0] === 'health') return json(res, { ok: true });

    const cfgB64 = RESERVADOS.has(partes[0]) ? '' : partes.shift();
    const cfg = aplicarPerfil(lerConfig(cfgB64), req, partes[0] === 'meta' || partes[0] === 'stream');
    const dec = (s) => decodeURIComponent((s || '').replace(/\.json$/, ''));

    if (partes[0] === 'configure') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(paginaConfig(cfg));
    }
    if (partes[0] === 'registrar') {
      const ip = ipDe(req);
      const c = lerConfig(dec(partes[1]));
      pendentes.set(ip, { config: c, t: Date.now() });
      return json(res, { ok: true, ip, config: c }, 0);
    }
    if (partes[0] === 'registrar-status') return json(res, { pendente: pareamentoAtivo(ipDe(req)) }, 0);

    if (partes[0] === 'manifest.json') return json(res, manifest());

    if (partes[0] === 'meta') {
      const tipo = dec(partes[1]);
      const id = dec(partes[2]);
      if (!paramsOk(tipo, id)) return json(res, { meta: null }, 0);
      const userAgent = req.headers['user-agent'] || '';
      const r = await meta(tipo, id, cfg, userAgent);
      if (!r) return json(res, { meta: null }, 0);
      return json(res, { meta: r.meta }, r.incompleto ? 0 : 300);
    }

    if (partes[0] === 'avaliar') {
      const tipo = dec(partes[1]);
      const rawId = dec(partes[2]);
      if (!paramsOk(tipo, rawId)) return json(res, { erro: 'parâmetros inválidos' }, 0, 400);
      const imdb = await resolverImdbId(rawId, tipo);
      if (!imdb || !/^tt\d+$/.test(imdb)) return json(res, { erro: 'ID inválido ou não resolvido para IMDb' }, 0, 400);
      const r = await avaliar(imdb, tipo, cfg);
      return json(res, { imdb, ip: ipDe(req), config: cfg, classificacaoBR: r.br, guia: r.guia, bloqueado: r.motivos.length > 0, motivos: r.motivos }, 0);
    }

    if (partes[0] === 'stream') {
      const tipo = dec(partes[1]);
      const rawId = dec(partes[2]);
      if (!paramsOk(tipo, rawId)) return json(res, { streams: [] }, 0);
      const imdb = await resolverImdbId(rawId, tipo);
      if (!imdb || !/^tt\d+$/.test(imdb)) return json(res, { streams: [] }, 0);
      
      const { motivos } = await avaliar(imdb, tipo, cfg);
      console.log('stream', rawId, '| ip', ipDe(req), '| link', cfgB64.slice(0, 8) || '(sem config)', '| idade', cfg.idade, '| bloqueado', motivos.length > 0, '| UA', req.headers['user-agent'] || '');
      const streams = [];

      if (motivos.length > 0) {
        streams.push({
          name: '🔒 BLOQUEADO',
          description: motivos[0].replace(/\s*\(.*\)\s*$/, ''),
          externalUrl: `https://www.imdb.com/title/${imdb}/parentalguide/`,
        });
      }

      return json(res, { streams }, 0);
    }

    json(res, { erro: 'não encontrado' }, 0, 404);
  } catch (e) {
    console.error(e);
    json(res, { metas: [], streams: [] }, 0, 500);
  }
}).listen(PORT, () => {
  console.log(`Controle de Impróprios v2.3.0 a rodar em http://localhost:${PORT}/configure`);
});