'use strict';
/* =====================================================================
   Dominó Clássico — servidor online COMPARTILHADO
   Um servidor só para todo mundo: quem joga pelo aplicativo no
   celular entra na mesma sala, com o mesmo cadastro, foto, perfil e
   ranking, de quem joga pelo PC (navegador), iPhone ou PWA.

   - API REST de contas/perfil/ranking/foto (token Bearer).
   - WebSocket de salas/partidas 2x2, com o servidor como autoridade
     de TODAS as regras (o motor é o mesmo do jogo, lido de
     ../web/index.html — regra mudou lá, muda aqui junto).
   - Banco SQLite (node:sqlite, sem serviço externo) + fotos em
     arquivos, tudo dentro de DATA_DIR (aponte para um volume/disco
     persistente na hospedagem).
   - Senhas só com hash scrypt; sessões guardadas como hash do token.
   - Serve também a pasta web/ em "/": abrir o endereço do servidor
     no navegador do PC já abre o jogo conectado neste servidor.

   Variáveis de ambiente: ver servidor/README.md.
   ===================================================================== */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { WebSocketServer } = require('ws');
const { DatabaseSync } = require('node:sqlite');

/* ---------- Configuração ---------- */
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'dados'));
const WEB_DIR = path.resolve(process.env.WEB_DIR || path.join(__dirname, '..', 'web'));
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
const ESCOLHA_PRAZO = Number(process.env.ESCOLHA_PRAZO_SEGUNDOS || 20);
const PAUSA_RODADA_MS = Number(process.env.PAUSA_RODADA_MS || 6000);
const PAUSA_PARTIDA_MS = Number(process.env.PAUSA_PARTIDA_MS || 9000);
const PAUSA_CINCO_BUCHAS_MS = Number(process.env.PAUSA_CINCO_BUCHAS_MS || 5000);
const SESSAO_DIAS = Number(process.env.SESSAO_DIAS || 90);
const FOTO_MAX_BYTES = 2 * 1024 * 1024;

/* RNG opcional com semente (só para testes automatizados). */
let rng = Math.random;
if (process.env.DOMINO_SEED) {
  let s = Number(process.env.DOMINO_SEED) >>> 0;
  rng = function () {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------- Motor do jogo (o mesmo do cliente) ---------- */
function carregarMotor() {
  const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const motor = scripts.find((s) => s.includes('function criarPedras') &&
                                    s.includes('module.exports'));
  if (!motor) throw new Error('Motor do jogo não encontrado em web/index.html');
  const modulo = { exports: {} };
  vm.runInNewContext(motor, { module: modulo, exports: modulo.exports, console },
                     { filename: 'motor-domino.js' });
  return modulo.exports;
}
const M = carregarMotor();

/* ---------- Banco de dados (SQLite) ---------- */
fs.mkdirSync(path.join(DATA_DIR, 'fotos'), { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'domino.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS meta (chave TEXT PRIMARY KEY, valor TEXT);
  CREATE TABLE IF NOT EXISTS usuarios (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    senha_hash TEXT NOT NULL,
    foto_arquivo TEXT,
    pontos INTEGER NOT NULL DEFAULT 0,
    jogadas INTEGER NOT NULL DEFAULT 0,
    ganhas INTEGER NOT NULL DEFAULT 0,
    derrotas INTEGER NOT NULL DEFAULT 0,
    lambretas INTEGER NOT NULL DEFAULT 0,
    jogadas_temporada INTEGER NOT NULL DEFAULT 0,
    ganhas_temporada INTEGER NOT NULL DEFAULT 0,
    lambretas_temporada INTEGER NOT NULL DEFAULT 0,
    borda_equipada TEXT,
    colocacao_json TEXT,
    elo_colocacao TEXT,
    temporada_atual INTEGER NOT NULL DEFAULT 1,
    criado_em INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessoes (
    token_hash TEXT PRIMARY KEY,
    usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    expira_em INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bordas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    temporada INTEGER NOT NULL, nivel TEXT, slug TEXT, divisao INTEGER,
    nivel_divisao TEXT, pontos_finais INTEGER, conquistada_em INTEGER,
    UNIQUE(usuario_id, temporada)
  );
  CREATE TABLE IF NOT EXISTS historico (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    usuario_id INTEGER NOT NULL REFERENCES usuarios(id) ON DELETE CASCADE,
    temporada INTEGER NOT NULL, nivel TEXT, divisao INTEGER,
    nivel_divisao TEXT, pontos_finais INTEGER, ganhas INTEGER,
    lambretas INTEGER, elo_colocacao TEXT, divisao_colocacao INTEGER,
    UNIQUE(usuario_id, temporada)
  );
`);
const q = {
  metaGet: db.prepare('SELECT valor FROM meta WHERE chave = ?'),
  metaSet: db.prepare('INSERT INTO meta(chave, valor) VALUES(?, ?) ' +
                      'ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor'),
  usuarioPorEmail: db.prepare('SELECT * FROM usuarios WHERE email = ?'),
  usuarioPorId: db.prepare('SELECT * FROM usuarios WHERE id = ?'),
  todosUsuarios: db.prepare('SELECT * FROM usuarios'),
  inserirUsuario: db.prepare(`INSERT INTO usuarios
    (nome, email, senha_hash, colocacao_json, temporada_atual, criado_em)
    VALUES (?, ?, ?, ?, ?, ?)`),
  atualizarUsuario: db.prepare(`UPDATE usuarios SET pontos=?, jogadas=?, ganhas=?,
    derrotas=?, lambretas=?, jogadas_temporada=?, ganhas_temporada=?,
    lambretas_temporada=?, borda_equipada=?, colocacao_json=?,
    elo_colocacao=?, temporada_atual=? WHERE id=?`),
  apagarUsuario: db.prepare('DELETE FROM usuarios WHERE id = ?'),
  inserirSessao: db.prepare('INSERT INTO sessoes(token_hash, usuario_id, expira_em) VALUES (?, ?, ?)'),
  sessao: db.prepare('SELECT * FROM sessoes WHERE token_hash = ?'),
  apagarSessao: db.prepare('DELETE FROM sessoes WHERE token_hash = ?'),
  apagarSessoesUsuario: db.prepare('DELETE FROM sessoes WHERE usuario_id = ?'),
  bordasDoUsuario: db.prepare('SELECT * FROM bordas WHERE usuario_id = ? ORDER BY temporada'),
  historicoDoUsuario: db.prepare('SELECT * FROM historico WHERE usuario_id = ? ORDER BY temporada'),
  inserirBorda: db.prepare(`INSERT OR IGNORE INTO bordas
    (usuario_id, temporada, nivel, slug, divisao, nivel_divisao, pontos_finais, conquistada_em)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  inserirHistorico: db.prepare(`INSERT OR IGNORE INTO historico
    (usuario_id, temporada, nivel, divisao, nivel_divisao, pontos_finais, ganhas, lambretas)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  atualizarHistoricoColocacao: db.prepare(`UPDATE historico
    SET elo_colocacao = ?, divisao_colocacao = ?
    WHERE usuario_id = ? AND temporada = ?`),
};

/* ---------- Temporadas ---------- */
function inicioPrimeiraTemporada() {
  if (process.env.TEMPORADA_INICIO) {
    const t = Date.parse(process.env.TEMPORADA_INICIO);
    if (!Number.isNaN(t)) return t;
  }
  const salvo = q.metaGet.get('temporada_inicio');
  if (salvo) return Number(salvo.valor);
  const agora = Date.now();
  q.metaSet.run('temporada_inicio', String(agora));
  return agora;
}
const TEMPORADA_INICIO = inicioPrimeiraTemporada();
function temporadaAgora() {
  const t = M.temporadaAtual(TEMPORADA_INICIO, Date.now(), M.TEMPORADA.duracaoMeses);
  return { numero: t.numero, inicio: new Date(t.inicio).toISOString(),
           fim: new Date(t.fim).toISOString() };
}

/* Converte a linha do banco no perfil que o cliente espera. */
function perfilDoBanco(u, req) {
  const colocacao = u.colocacao_json ? JSON.parse(u.colocacao_json) : null;
  const bordas = q.bordasDoUsuario.all(u.id).map((b) => ({
    temporada: b.temporada, nivel: b.nivel, slug: b.slug,
    divisao: b.divisao, nivelDivisao: b.nivel_divisao,
    pontosFinais: b.pontos_finais,
    conquistadaEm: b.conquistada_em ? new Date(b.conquistada_em).toISOString() : null,
  }));
  const historico = q.historicoDoUsuario.all(u.id).map((h) => ({
    temporada: h.temporada, nivel: h.nivel, divisao: h.divisao,
    nivelDivisao: h.nivel_divisao, pontosFinais: h.pontos_finais,
    ganhas: h.ganhas, lambretas: h.lambretas,
    eloColocacao: h.elo_colocacao, divisaoColocacao: h.divisao_colocacao,
  }));
  return {
    id: u.id, nome: u.nome, email: u.email,
    fotoUrl: u.foto_arquivo ? urlFoto(u.foto_arquivo, req) : null,
    pontos: u.pontos, jogadas: u.jogadas, ganhas: u.ganhas,
    derrotas: u.derrotas, lambretas: u.lambretas,
    ganhasTemporada: u.ganhas_temporada, lambretasTemporada: u.lambretas_temporada,
    bordaEquipada: u.borda_equipada, colocacao, eloColocacao: u.elo_colocacao,
    bordas, historicoTemporadas: historico, temporada: temporadaAgora(),
  };
}
function urlFoto(arquivo, req) {
  if (PUBLIC_URL) return PUBLIC_URL + '/fotos/' + arquivo;
  if (req && req.headers && req.headers.host) {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    return proto + '://' + req.headers.host + '/fotos/' + arquivo;
  }
  return '/fotos/' + arquivo;
}
/* Grava de volta um perfil alterado pelo motor (temporada/partida). */
function gravarPerfil(u, perfil, temporadaAtual) {
  q.atualizarUsuario.run(
    perfil.pontos || 0, perfil.jogadas || 0, perfil.ganhas || 0,
    perfil.derrotas || 0, perfil.lambretas || 0,
    perfil.jogadasTemporada != null ? perfil.jogadasTemporada : (u.jogadas_temporada || 0),
    perfil.ganhasTemporada || 0, perfil.lambretasTemporada || 0,
    perfil.bordaEquipada || null,
    perfil.colocacao ? JSON.stringify(perfil.colocacao) : null,
    perfil.eloColocacao || null,
    temporadaAtual != null ? temporadaAtual : u.temporada_atual,
    u.id);
  (perfil.bordas || []).forEach((b) => {
    q.inserirBorda.run(u.id, b.temporada, b.nivel, b.slug, b.divisao,
                       b.nivelDivisao, b.pontosFinais, Date.now());
  });
  (perfil.historicoTemporadas || []).forEach((h) => {
    q.inserirHistorico.run(u.id, h.temporada, h.nivel, h.divisao,
                           h.nivelDivisao, h.pontosFinais, h.ganhas || 0,
                           h.lambretas || 0);
    if (h.eloColocacao) {
      q.atualizarHistoricoColocacao.run(h.eloColocacao, h.divisaoColocacao || null,
                                        u.id, h.temporada);
    }
  });
  return q.usuarioPorId.get(u.id);
}
/* Virada de temporada (preguiçosa e idempotente): se a temporada
   virou desde a última vez que o jogador apareceu, entrega a borda
   do elo final, grava o histórico, reseta o elo e põe em colocação
   com base de 30% dos pontos finais. Estatísticas gerais e bordas
   nunca resetam. */
function garantirTemporada(u) {
  const atual = temporadaAgora().numero;
  if (!u || u.temporada_atual >= atual) return u;
  let perfil = perfilDoBanco(u);
  perfil.jogadasTemporada = u.jogadas_temporada;
  const jogouNaTemporada = (u.jogadas_temporada || 0) > 0 || (u.pontos || 0) > 0;
  if (jogouNaTemporada) {
    perfil = M.virarTemporada(perfil, u.temporada_atual);
  } else {
    /* Não jogou na temporada que acabou: sem borda nova, só entra em
       colocação com a base de 30% do que tinha. */
    perfil.colocacao = M.novaColocacao(u.pontos || 0, u.temporada_atual);
    perfil.pontos = perfil.colocacao.pontos;
    perfil.ganhasTemporada = 0;
    perfil.lambretasTemporada = 0;
  }
  perfil.jogadasTemporada = 0;
  return gravarPerfil(u, perfil, atual);
}
function garantirTemporadaTodos() {
  q.todosUsuarios.all().forEach((u) => garantirTemporada(u));
}

/* ---------- Senhas e sessões ---------- */
function hashSenha(senha) {
  const sal = crypto.randomBytes(16);
  const hash = crypto.scryptSync(senha, sal, 64, { N: 16384, r: 8, p: 1 });
  return 'scrypt$16384$8$1$' + sal.toString('base64') + '$' + hash.toString('base64');
}
function conferirSenha(senha, guardado) {
  try {
    const partes = String(guardado).split('$');
    if (partes[0] !== 'scrypt') return false;
    const sal = Buffer.from(partes[4], 'base64');
    const esperado = Buffer.from(partes[5], 'base64');
    const calculado = crypto.scryptSync(senha, sal, esperado.length,
      { N: Number(partes[1]), r: Number(partes[2]), p: Number(partes[3]) });
    return crypto.timingSafeEqual(calculado, esperado);
  } catch (e) { return false; }
}
function criarSessao(usuarioId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  q.inserirSessao.run(hash, usuarioId, Date.now() + SESSAO_DIAS * 86400000);
  return token;
}
function usuarioDoToken(token) {
  if (!token || typeof token !== 'string') return null;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const sessao = q.sessao.get(hash);
  if (!sessao) return null;
  if (sessao.expira_em < Date.now()) { q.apagarSessao.run(hash); return null; }
  const u = q.usuarioPorId.get(sessao.usuario_id);
  return u ? garantirTemporada(u) : null;
}

/* ---------- HTTP: API REST + arquivos do jogo ---------- */
const tentativas = new Map(); /* limite simples de login/cadastro por IP */
function limiteExcedido(req, chave) {
  const agora = Date.now();
  const id = (req.socket.remoteAddress || '?') + ':' + chave;
  const lista = (tentativas.get(id) || []).filter((t) => agora - t < 10 * 60 * 1000);
  lista.push(agora);
  tentativas.set(id, lista);
  return lista.length > 30;
}
function responderJson(res, status, dados) {
  const corpo = JSON.stringify(dados);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(corpo);
}
function erroJson(res, status, mensagem) {
  responderJson(res, status, { mensagem });
}
function lerCorpo(req, limite) {
  return new Promise((resolve, reject) => {
    const partes = [];
    let total = 0;
    req.on('data', (p) => {
      total += p.length;
      if (total > limite) { reject(new Error('corpo-grande')); req.destroy(); return; }
      partes.push(p);
    });
    req.on('end', () => resolve(Buffer.concat(partes)));
    req.on('error', reject);
  });
}
async function lerJson(req) {
  const corpo = await lerCorpo(req, 64 * 1024);
  if (!corpo.length) return {};
  return JSON.parse(corpo.toString('utf8'));
}
function tokenDaRequisicao(req) {
  const cab = req.headers.authorization || '';
  return cab.startsWith('Bearer ') ? cab.slice(7) : null;
}
function exigirUsuario(req, res) {
  const u = usuarioDoToken(tokenDaRequisicao(req));
  if (!u) erroJson(res, 401, 'Faça login para continuar.');
  return u;
}
function nomeValido(nome) {
  return typeof nome === 'string' && nome.trim().length >= 2 && nome.trim().length <= 20;
}
function emailValido(email) {
  return typeof email === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) &&
         email.length <= 120;
}

/* Foto: confere o conteúdo de verdade (magic bytes), limita o
   tamanho e remove metadados (EXIF/localização) dos formatos. */
function tipoDaFoto(buf) {
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF)
    return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E &&
      buf[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP')
    return { ext: 'webp', mime: 'image/webp' };
  return null;
}
function removerMetadados(buf, ext) {
  try {
    if (ext === 'jpg') {
      /* Remove segmentos APP1 (EXIF/XMP) do JPEG. */
      const partes = [buf.subarray(0, 2)];
      let i = 2;
      while (i + 4 <= buf.length && buf[i] === 0xFF) {
        const marcador = buf[i + 1];
        if (marcador === 0xDA) { partes.push(buf.subarray(i)); i = buf.length; break; }
        const tamanho = buf.readUInt16BE(i + 2) + 2;
        if (marcador !== 0xE1) partes.push(buf.subarray(i, i + tamanho));
        i += tamanho;
      }
      if (i < buf.length) partes.push(buf.subarray(i));
      return Buffer.concat(partes);
    }
    if (ext === 'png') {
      /* Remove chunks de texto/EXIF (tEXt, iTXt, zTXt, eXIf). */
      const partes = [buf.subarray(0, 8)];
      let i = 8;
      while (i + 12 <= buf.length) {
        const tamanho = buf.readUInt32BE(i);
        const tipo = buf.toString('ascii', i + 4, i + 8);
        if (!['tEXt', 'iTXt', 'zTXt', 'eXIf'].includes(tipo))
          partes.push(buf.subarray(i, i + 12 + tamanho));
        i += 12 + tamanho;
      }
      return Buffer.concat(partes);
    }
    if (ext === 'webp') {
      /* Remove o chunk EXIF do WebP e corrige o tamanho do RIFF. */
      const partes = [];
      let i = 12;
      while (i + 8 <= buf.length) {
        const tipo = buf.toString('ascii', i, i + 4);
        const tamanho = buf.readUInt32LE(i + 4);
        const total = 8 + tamanho + (tamanho % 2);
        if (tipo !== 'EXIF') partes.push(buf.subarray(i, i + total));
        i += total;
      }
      const corpo = Buffer.concat(partes);
      const cab = Buffer.alloc(12);
      cab.write('RIFF', 0, 'ascii');
      cab.writeUInt32LE(4 + corpo.length, 4);
      cab.write('WEBP', 8, 'ascii');
      return Buffer.concat([cab, corpo]);
    }
  } catch (e) { /* se algo estranho, guarda o original validado */ }
  return buf;
}
/* Extrai o campo "foto" de um multipart/form-data simples. */
function extrairFotoMultipart(req, corpo) {
  const tipo = req.headers['content-type'] || '';
  const m = /boundary=(.+)$/.exec(tipo);
  if (!m) return null;
  const fronteira = Buffer.from('--' + m[1].trim().replace(/^"|"$/g, ''));
  let inicio = corpo.indexOf(fronteira);
  while (inicio >= 0) {
    const cabFim = corpo.indexOf('\r\n\r\n', inicio);
    if (cabFim < 0) return null;
    const cabecalho = corpo.toString('utf8', inicio, cabFim);
    const dadosInicio = cabFim + 4;
    const proxima = corpo.indexOf(fronteira, dadosInicio);
    if (proxima < 0) return null;
    if (/name="foto"/.test(cabecalho)) {
      /* Tira o CRLF que antecede a fronteira. */
      return corpo.subarray(dadosInicio, Math.max(dadosInicio, proxima - 2));
    }
    inicio = proxima;
  }
  return null;
}

function jogadorPublico(u, req, euId) {
  const perfil = perfilDoBanco(u, req);
  return {
    id: perfil.id, nome: perfil.nome, fotoUrl: perfil.fotoUrl,
    pontos: perfil.pontos, jogadas: perfil.jogadas, ganhas: perfil.ganhas,
    derrotas: perfil.derrotas, lambretas: perfil.lambretas,
    colocacao: perfil.colocacao, bordaEquipada: perfil.bordaEquipada,
    bordas: perfil.bordas, eu: euId != null && u.id === euId,
  };
}

async function tratarApi(req, res, url) {
  const caminho = url.pathname;
  if (caminho === '/saude') {
    return responderJson(res, 200, { ok: true, jogo: 'Dominó Clássico',
                                     temporada: temporadaAgora() });
  }
  if (caminho === '/auth/cadastro' && req.method === 'POST') {
    if (limiteExcedido(req, 'cadastro'))
      return erroJson(res, 429, 'Muitas tentativas. Espere um pouco e tente de novo.');
    const dados = await lerJson(req).catch(() => null);
    if (!dados) return erroJson(res, 400, 'Dados inválidos.');
    const nome = String(dados.nome || '').trim();
    const email = String(dados.email || '').trim().toLowerCase();
    const senha = String(dados.senha || '');
    if (!nomeValido(nome)) return erroJson(res, 400, 'Escolha um nome de jogador (2 a 20 letras).');
    if (!emailValido(email)) return erroJson(res, 400, 'Digite um e-mail válido.');
    if (senha.length < 8) return erroJson(res, 400, 'A senha precisa de pelo menos 8 caracteres.');
    if (q.usuarioPorEmail.get(email))
      return erroJson(res, 409, 'Já existe uma conta com esse e-mail. Faça login.');
    const temporada = temporadaAgora().numero;
    const colocacao = M.novaColocacao(0, null);
    const info = q.inserirUsuario.run(nome, email, hashSenha(senha),
      JSON.stringify(colocacao), temporada, Date.now());
    const u = q.usuarioPorId.get(Number(info.lastInsertRowid));
    return responderJson(res, 201, { token: criarSessao(u.id),
                                     perfil: perfilDoBanco(u, req) });
  }
  if (caminho === '/auth/login' && req.method === 'POST') {
    if (limiteExcedido(req, 'login'))
      return erroJson(res, 429, 'Muitas tentativas. Espere um pouco e tente de novo.');
    const dados = await lerJson(req).catch(() => null);
    if (!dados) return erroJson(res, 400, 'Dados inválidos.');
    const email = String(dados.email || '').trim().toLowerCase();
    const u = q.usuarioPorEmail.get(email);
    if (!u || !conferirSenha(String(dados.senha || ''), u.senha_hash))
      return erroJson(res, 401, 'E-mail ou senha não conferem.');
    const atualizado = garantirTemporada(u);
    return responderJson(res, 200, { token: criarSessao(u.id),
                                     perfil: perfilDoBanco(atualizado, req) });
  }
  if (caminho === '/perfil' && req.method === 'GET') {
    const u = exigirUsuario(req, res);
    if (u) return responderJson(res, 200, perfilDoBanco(u, req));
    return;
  }
  if (caminho === '/ranking' && req.method === 'GET') {
    garantirTemporadaTodos();
    const eu = usuarioDoToken(tokenDaRequisicao(req));
    const limite = Math.min(500, Math.max(1, Number(url.searchParams.get('limite') || 100)));
    const nivel = url.searchParams.get('nivel');
    const todos = q.todosUsuarios.all().map((u) => jogadorPublico(u, req, eu && eu.id));
    const ordenados = M.ordenarRanking(todos);
    const minha = eu ? M.posicaoDoJogador(todos, { id: eu.id }) : null;
    const lista = nivel ? M.filtrarRanking(todos, nivel).slice(0, limite)
                        : ordenados.slice(0, limite);
    return responderJson(res, 200, {
      temporada: temporadaAgora(),
      totalJogadores: todos.length,
      jogadores: lista,
      melhoresMestre: M.melhoresDoMestre(todos, limite),
      minhaPosicao: minha ? { posicao: minha.posicao, total: minha.total,
                              jogador: minha.jogador } : null,
    });
  }
  if (caminho === '/perfil/borda' && req.method === 'POST') {
    const u = exigirUsuario(req, res);
    if (!u) return;
    const dados = await lerJson(req).catch(() => ({}));
    const perfil = perfilDoBanco(u, req);
    if (!M.podeEquiparBorda(perfil, dados.borda))
      return erroJson(res, 400, 'Você ainda não conquistou essa borda.');
    const info = M.nivelInfoPorNomeOuSlug(dados.borda);
    perfil.bordaEquipada = info.slug;
    const atualizado = gravarPerfil(u, perfil);
    return responderJson(res, 200, perfilDoBanco(atualizado, req));
  }
  if (caminho === '/perfil/foto' && req.method === 'POST') {
    const u = exigirUsuario(req, res);
    if (!u) return;
    const corpo = await lerCorpo(req, FOTO_MAX_BYTES + 64 * 1024)
      .catch(() => null);
    if (!corpo) return erroJson(res, 413, 'A foto é grande demais (máximo 2 MB).');
    let foto = extrairFotoMultipart(req, corpo);
    if (!foto && (req.headers['content-type'] || '').includes('application/json')) {
      try {
        const dados = JSON.parse(corpo.toString('utf8'));
        const m = /^data:image\/(?:jpeg|png|webp);base64,(.+)$/.exec(dados.foto || '');
        if (m) foto = Buffer.from(m[1], 'base64');
      } catch (e) {}
    }
    if (!foto || !foto.length) return erroJson(res, 400, 'Nenhuma foto foi enviada.');
    if (foto.length > FOTO_MAX_BYTES)
      return erroJson(res, 413, 'A foto é grande demais (máximo 2 MB).');
    const tipo = tipoDaFoto(foto);
    if (!tipo) return erroJson(res, 400, 'Envie uma foto JPEG, PNG ou WebP.');
    const limpa = removerMetadados(Buffer.from(foto), tipo.ext);
    const arquivo = u.id + '-' + crypto.randomBytes(8).toString('hex') + '.' + tipo.ext;
    fs.writeFileSync(path.join(DATA_DIR, 'fotos', arquivo), limpa);
    if (u.foto_arquivo) {
      try { fs.unlinkSync(path.join(DATA_DIR, 'fotos', path.basename(u.foto_arquivo))); }
      catch (e) {}
    }
    db.prepare('UPDATE usuarios SET foto_arquivo = ? WHERE id = ?').run(arquivo, u.id);
    const atualizado = q.usuarioPorId.get(u.id);
    return responderJson(res, 200, perfilDoBanco(atualizado, req));
  }
  if (caminho === '/perfil/foto' && req.method === 'DELETE') {
    const u = exigirUsuario(req, res);
    if (!u) return;
    if (u.foto_arquivo) {
      try { fs.unlinkSync(path.join(DATA_DIR, 'fotos', path.basename(u.foto_arquivo))); }
      catch (e) {}
    }
    db.prepare('UPDATE usuarios SET foto_arquivo = NULL WHERE id = ?').run(u.id);
    return responderJson(res, 200, perfilDoBanco(q.usuarioPorId.get(u.id), req));
  }
  if (caminho === '/conta' && req.method === 'DELETE') {
    const u = exigirUsuario(req, res);
    if (!u) return;
    if (u.foto_arquivo) {
      try { fs.unlinkSync(path.join(DATA_DIR, 'fotos', path.basename(u.foto_arquivo))); }
      catch (e) {}
    }
    q.apagarSessoesUsuario.run(u.id);
    q.apagarUsuario.run(u.id); /* bordas/histórico somem por CASCADE */
    return responderJson(res, 200, { ok: true });
  }
  return erroJson(res, 404, 'Não encontrado.');
}

const TIPOS_ESTATICOS = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.css': 'text/css',
};
/* SEO do lançamento público: buscadores podem indexar o jogo. */
const URL_OFICIAL = 'https://domino-classico-production.up.railway.app';
function servirSeo(req, res, url) {
  if (url.pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=86400' });
    return res.end('User-agent: *\nAllow: /\n\nSitemap: ' + URL_OFICIAL + '/sitemap.xml\n');
  }
  if (url.pathname === '/sitemap.xml') {
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8',
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=86400' });
    return res.end('<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      '  <url>\n    <loc>' + URL_OFICIAL + '/</loc>\n' +
      '    <changefreq>weekly</changefreq>\n    <priority>1.0</priority>\n  </url>\n</urlset>\n');
  }
  return false;
}
function servirEstatico(req, res, url) {
  let caminho = decodeURIComponent(url.pathname);
  if (caminho === '/') caminho = '/index.html';
  const base = caminho.startsWith('/fotos/') ? path.join(DATA_DIR, 'fotos') : WEB_DIR;
  const relativo = caminho.startsWith('/fotos/')
    ? path.basename(caminho) : caminho.replace(/^\//, '');
  const arquivo = path.resolve(base, relativo);
  if (!arquivo.startsWith(path.resolve(base) + path.sep) &&
      arquivo !== path.resolve(base, 'index.html')) {
    res.writeHead(403); return res.end('Proibido');
  }
  fs.readFile(arquivo, (e, conteudo) => {
    if (e) { res.writeHead(404); return res.end('Não encontrado'); }
    res.writeHead(200, {
      'Content-Type': TIPOS_ESTATICOS[path.extname(arquivo).toLowerCase()] ||
                      'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': caminho.startsWith('/fotos/')
        ? 'public, max-age=86400' : 'no-cache',
    });
    res.end(conteudo);
  });
}

const servidorHttp = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    });
    return res.end();
  }
  const ehApi = ['/saude', '/auth/', '/perfil', '/ranking', '/conta']
    .some((p) => url.pathname === p || url.pathname.startsWith(p));
  if (ehApi) {
    tratarApi(req, res, url).catch((e) => {
      console.error('Erro na API:', e);
      if (!res.headersSent) erroJson(res, 500, 'Erro no servidor. Tente de novo.');
    });
  } else if (servirSeo(req, res, url) === false) {
    servirEstatico(req, res, url);
  }
});

/* ---------- Salas e partida (WebSocket) ----------
   Assentos 0 e 2 = uma dupla; 1 e 3 = a outra. Para cada jogador o
   estado é "girado": ele sempre se vê no assento 0 (embaixo), o
   parceiro no 2 (em cima) e os adversários em 1 e 3 — assim celular
   e PC enxergam a mesa do próprio lado, como numa mesa de verdade.
   As mãos dos outros vão só com a quantidade de pedras (array de
   nulls do tamanho certo); a exceção é a prova das 5 buchas. */
const salas = new Map(); /* codigo -> sala */
const LETRAS_CODIGO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function novoCodigo() {
  let codigo;
  do {
    codigo = Array.from({ length: 6 },
      () => LETRAS_CODIGO[crypto.randomInt(LETRAS_CODIGO.length)]).join('');
  } while (salas.has(codigo));
  return codigo;
}
function girar(indiceAbsoluto, meuAssento) {
  return (indiceAbsoluto - meuAssento + 4) % 4;
}
function equipeRelativa(equipeAbsoluta, meuAssento) {
  if (!equipeAbsoluta) return null;
  const minha = M.equipeDe(meuAssento);
  return equipeAbsoluta === minha ? 'nos' : 'eles';
}
function jogadorDaSala(assento, req) {
  if (!assento) return null;
  const u = garantirTemporada(q.usuarioPorId.get(assento.usuarioId));
  if (!u) return null;
  const p = jogadorPublico(u, req, null);
  p.conectado = !!assento.conectado;
  return p;
}
function enviar(ws, dados) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(dados));
}
function enviarSala(sala) {
  sala.assentos.forEach((assento, i) => {
    if (!assento || !assento.ws) return;
    const vagas = [0, 1, 2, 3].map((desloc) => {
      const a = sala.assentos[(i + desloc) % 4];
      const j = jogadorDaSala(a, assento.req);
      if (j) j.equipe = desloc % 2 === 0 ? 'nos' : 'eles';
      return j;
    });
    enviar(assento.ws, { tipo: 'sala', codigo: sala.codigo, vagas,
                         voce: 0, dono: sala.dono === assento.usuarioId,
                         procurada: !!sala.procurada,
                         valeRanking: sala.valeRanking !== false,
                         emPartida: sala.fase !== 'espera' });
  });
}
function estadoPara(sala, meuAssento) {
  const e = sala.estado;
  const maos = [0, 1, 2, 3].map((desloc) => {
    const mao = e.maos[(meuAssento + desloc) % 4];
    return desloc === 0 ? mao.map((p) => ({ a: p.a, b: p.b }))
                        : mao.map(() => null);
  });
  const abertura = e.abertura ? {
    quem: girar(e.abertura.quem, meuAssento),
    pedra: e.abertura.pedra ? { a: e.abertura.pedra.a, b: e.abertura.pedra.b } : null,
  } : null;
  /* A pedra maior da abertura só é revelada para quem vai sair. */
  if (abertura && abertura.quem !== 0) abertura.pedra = null;
  return {
    maos, mesa: e.mesa.map((p) => ({ a: p.a, b: p.b })),
    vez: girar(e.vez, meuAssento), abertura,
    passesSeguidos: e.passesSeguidos, encerrada: !!e.encerrada,
    aguardandoEscolha: sala.fase === 'escolha',
    ultima: e.ultima ? { a: e.ultima.a, b: e.ultima.b } : null,
    ultimoJogador: e.ultimoJogador == null ? null : girar(e.ultimoJogador, meuAssento),
    ultimaJogada: e.ultimaJogada ? {
      quem: girar(e.ultimaJogada.quem, meuAssento),
      pedra: e.ultimaJogada.pedra, lado: e.ultimaJogada.lado,
    } : null,
  };
}
function resultadoPara(resultado, meuAssento) {
  if (!resultado) return null;
  const minhaEquipe = M.equipeDe(meuAssento);
  return {
    equipe: equipeRelativa(resultado.equipe, meuAssento),
    jogadorQueSai: resultado.jogadorQueSai == null
      ? null : girar(resultado.jogadorQueSai, meuAssento),
    motivo: resultado.motivo, pontos: resultado.pontos,
    tipoBatida: resultado.tipoBatida, anuncio: resultado.anuncio,
    somaNos: minhaEquipe === 'nos' ? resultado.somaNos : resultado.somaEles,
    somaEles: minhaEquipe === 'nos' ? resultado.somaEles : resultado.somaNos,
  };
}
function enviarEstado(sala, extras) {
  sala.assentos.forEach((assento, i) => {
    if (!assento || !assento.ws) return;
    const minhaEquipe = M.equipeDe(i);
    const jogadores = [0, 1, 2, 3].map((desloc) =>
      jogadorDaSala(sala.assentos[(i + desloc) % 4], assento.req));
    const msg = {
      tipo: 'estado',
      estado: estadoPara(sala, i),
      placar: minhaEquipe === 'nos'
        ? { nos: sala.placar.nos, eles: sala.placar.eles }
        : { nos: sala.placar.eles, eles: sala.placar.nos },
      rodada: sala.rodada,
      nomes: jogadores.map((j) => (j ? j.nome : 'Jogador')),
      jogadores,
      resultado: resultadoPara(sala.resultadoRodada, i),
      procurada: !!sala.procurada,
      valeRanking: sala.valeRanking !== false,
      partida: sala.partida ? {
        acabou: sala.partida.acabou,
        vencedor: equipeRelativa(sala.partida.vencedor, i),
        lambreta: sala.partida.lambreta,
        ranking: (sala.rankingPorUsuario || {})[assento.usuarioId] || null,
      } : null,
      perfil: sala.partida && sala.partida.acabou
        ? perfilDoBanco(q.usuarioPorId.get(assento.usuarioId), assento.req)
        : null,
      escolhaQuemSai: sala.fase === 'escolha' && sala.escolha ? {
        equipe: equipeRelativa(sala.escolha.equipe, i),
        jogadores: sala.escolha.jogadores.map((j) => girar(j, i)),
        padrao: girar(sala.escolha.padrao, i),
        prazoSegundos: Math.max(0, Math.ceil((sala.escolha.prazoEm - Date.now()) / 1000)),
      } : null,
      quemSai: sala.quemSai == null ? null : girar(sala.quemSai, i),
      ultimoPasse: sala.ultimoPasse == null ? null : girar(sala.ultimoPasse, i),
    };
    if (extras) Object.assign(msg, extras);
    enviar(assento.ws, msg);
  });
}
function enviarRetornosCincoBuchas(sala, retornos) {
  if (!retornos.length) return;
  sala.assentos.forEach((assento, i) => {
    if (!assento || !assento.ws) return;
    const nomes = [0, 1, 2, 3].map((desloc) => {
      const a = sala.assentos[(i + desloc) % 4];
      const u = a && q.usuarioPorId.get(a.usuarioId);
      return u ? u.nome : 'Jogador';
    });
    enviar(assento.ws, {
      tipo: 'retorno_cinco_buchas', nomes,
      jogador: girar(retornos[0].jogador, i),
      quantidade: retornos[0].quantidade,
      mao: retornos[0].mao,
      retornos: retornos.map((r) => ({
        jogador: girar(r.jogador, i), quantidade: r.quantidade, mao: r.mao,
      })),
    });
  });
}
function limparTimers(sala) {
  ['timerEscolha', 'timerRodada', 'timerPartida'].forEach((nome) => {
    if (sala[nome]) { clearTimeout(sala[nome]); sala[nome] = null; }
  });
}
/* Distribui uma rodada (com a prova das 5 buchas, se houver) e põe a
   sala na fase certa: jogando, ou escolha de quem sai. */
function distribuirRodada(sala, quemSai, escolha) {
  sala.estado = M.novaRodada(rng, quemSai);
  sala.resultadoRodada = null;
  sala.ultimoPasse = null;
  sala.quemSai = escolha ? null : sala.estado.abertura.quem;
  const retornos = sala.estado.retornosCincoBuchas || [];
  if (escolha) {
    sala.fase = 'escolha';
    sala.escolha = {
      equipe: escolha.equipe,
      jogadores: M.jogadoresDaEquipe(escolha.equipe),
      padrao: escolha.padrao,
      prazoEm: Date.now() + ESCOLHA_PRAZO * 1000,
    };
    sala.estado.vez = escolha.padrao;
    sala.estado.abertura = { quem: escolha.padrao, pedra: null };
  } else {
    sala.fase = 'jogando';
    sala.escolha = null;
  }
  enviarRetornosCincoBuchas(sala, retornos);
  const espera = retornos.length ? PAUSA_CINCO_BUCHAS_MS * retornos.length : 0;
  if (espera) {
    sala.faseAntesDaProva = sala.fase;
    sala.fase = 'prova-cinco-buchas';
    sala.timerRodada = setTimeout(() => {
      sala.fase = sala.faseAntesDaProva;
      enviarEstado(sala);
      if (sala.fase === 'escolha') agendarPrazoEscolha(sala);
    }, espera);
  } else {
    enviarEstado(sala);
    if (sala.fase === 'escolha') agendarPrazoEscolha(sala);
  }
}
function agendarPrazoEscolha(sala) {
  if (sala.timerEscolha) clearTimeout(sala.timerEscolha);
  const restante = Math.max(0, sala.escolha.prazoEm - Date.now());
  sala.timerEscolha = setTimeout(() => {
    if (sala.fase === 'escolha') decidirQuemSai(sala, sala.escolha.padrao);
  }, restante);
}
function decidirQuemSai(sala, jogador) {
  if (sala.timerEscolha) { clearTimeout(sala.timerEscolha); sala.timerEscolha = null; }
  sala.escolha = null;
  sala.fase = 'jogando';
  sala.quemSai = jogador;
  sala.estado.vez = jogador;
  sala.estado.abertura = { quem: jogador, pedra: null };
  enviarEstado(sala);
}
function comecarPartida(sala) {
  limparTimers(sala);
  sala.placar = { nos: 0, eles: 0 };
  sala.rodada = 1;
  sala.partida = null;
  sala.rankingPorUsuario = null;
  sala.ultimaAtividade = Date.now();
  distribuirRodada(sala, null, null); /* 1ª rodada: pedra maior sai */
}
/* Fim de rodada: soma o placar, anuncia e agenda a próxima rodada
   (conversa de quem sai) ou o fim da partida (ranking). */
function encerrarRodada(sala, resultado) {
  sala.resultadoRodada = resultado;
  sala.estado.encerrada = true;
  const novo = M.atualizarPlacar(sala.placar, resultado);
  sala.placar = { nos: novo.nos, eles: novo.eles };
  sala.partida = { acabou: novo.acabou, vencedor: novo.vencedor,
                   lambreta: novo.lambreta };
  if (novo.acabou) {
    sala.fase = 'fim';
    aplicarRankingDaPartida(sala, novo);
    enviarEstado(sala);
    sala.timerPartida = setTimeout(() => {
      sala.fase = 'espera';
      sala.estado = null;
      sala.resultadoRodada = null;
      sala.partida = null;
      enviarSala(sala); /* sala de espera de novo: revanche pelo dono */
    }, PAUSA_PARTIDA_MS);
    return;
  }
  sala.fase = 'fim-rodada';
  enviarEstado(sala);
  sala.timerRodada = setTimeout(() => {
    sala.rodada++;
    if (resultado.equipe) {
      distribuirRodada(sala, resultado.jogadorQueSai, {
        equipe: resultado.equipe, padrao: resultado.jogadorQueSai,
      });
    } else {
      distribuirRodada(sala, null, null); /* empate: pedra maior sai */
    }
  }, PAUSA_RODADA_MS);
}
function aplicarRankingDaPartida(sala, fim) {
  sala.rankingPorUsuario = {};
  sala.assentos.forEach((assento, i) => {
    if (!assento) return;
    let u = garantirTemporada(q.usuarioPorId.get(assento.usuarioId));
    if (!u) return;
    const venceu = M.equipeDe(i) === fim.vencedor;
    const perfilAntes = perfilDoBanco(u, assento.req);
    perfilAntes.jogadasTemporada = u.jogadas_temporada;
    const pontosAntes = perfilAntes.pontos || 0;
    const estavaEmColocacao = M.emColocacao(perfilAntes);
    const perfilDepois = M.aplicarPartidaOnline(perfilAntes, venceu, fim.lambreta);
    perfilDepois.jogadasTemporada = (u.jogadas_temporada || 0) + 1;
    u = gravarPerfil(u, perfilDepois);
    const mudanca = M.mudancaDivisao(pontosAntes, perfilDepois.pontos || 0);
    sala.rankingPorUsuario[assento.usuarioId] = {
      contou: true,
      pontosAntes, pontosDepois: perfilDepois.pontos || 0,
      divisaoAntes: M.divisaoInfoPorPontos(pontosAntes).rotulo,
      divisaoDepois: M.divisaoInfoPorPontos(perfilDepois.pontos || 0).rotulo,
      mudanca: estavaEmColocacao ? null : mudanca.tipo,
      colocacaoConcluida: estavaEmColocacao && !M.emColocacao(perfilDepois),
      eloColocacao: perfilDepois.eloColocacao || null,
      venceu, lambreta: !!(venceu && fim.lambreta),
    };
  });
}
function depoisDaJogada(sala) {
  sala.ultimaAtividade = Date.now();
  const resultado = M.resultadoRodada(sala.estado);
  if (resultado) encerrarRodada(sala, resultado);
  else enviarEstado(sala);
}

/* ---------- Fila de procura de partida (matchmaking) ----------
   "Quando ninguém tem com quem jogar, ele vai lá e procura uma
   partida" (Rafael). O servidor junta 4 jogadores da fila e a
   partida começa sozinha, sem código. As duplas são equilibradas
   pelos pontos: ordenando os 4 do mais forte ao mais fraco, as
   duplas são (1º + 4º) contra (2º + 3º) — somas parecidas.
   REGRA DE ELO (Rafael): na procura só cai junto quem está no
   mesmo elo ou no elo vizinho — Bronze com Bronze/Prata, Prata
   com Bronze/Prata/Ouro, Ouro com Prata/Ouro/Platina, Platina
   com Ouro/Platina/Diamante, Diamante com Platina/Diamante/
   Mestre, Mestre com Diamante/Mestre. Nunca Bronze contra Ouro
   ou acima, nunca Mestre contra Platina ou abaixo: os 4 da
   partida ficam sempre dentro de dois elos vizinhos. Sem gente
   compatível, continua esperando. Sala por código com amigos
   NÃO tem restrição de elo. A partida SÓ forma com 4 humanos: se
   demorar, o jogador continua esperando (correção do Rafael —
   nada de computador completando partida online procurada). */
const filaProcura = []; /* {usuarioId, ws, req, conexao, entrouEm} */
function pontosDoUsuario(usuarioId) {
  const u = garantirTemporada(q.usuarioPorId.get(usuarioId));
  return u ? (u.pontos || 0) : 0;
}
/* Índice do elo (0=Bronze … 5=Mestre) pelos pontos. Quem está em
   colocação usa os pontos provisórios da colocação como referência. */
function eloDoUsuario(usuarioId) {
  const info = M.divisaoInfoPorPontos(pontosDoUsuario(usuarioId));
  return { indice: Math.floor(info.indice / 3), nome: info.nome };
}
function elosCompativeis(indice) {
  return M.NIVEIS
    .filter((n, i) => Math.abs(i - indice) <= 1)
    .map((n) => n.nome);
}
/* Quem já está na fila, para a tela de espera caprichada mostrar os
   lugares da mesa se preenchendo (foto/inicial na borda do elo +
   divisão). Só entram na lista os compatíveis com o elo de quem
   recebe (mesmo elo ou vizinho) — mostrar um Bronze para um Mestre
   faria parecer que vão jogar juntos, e não vão. Sem e-mail nem
   dado sensível: nome, foto, pontos e borda, como na sala. */
function jogadoresDaFilaPara(entrada) {
  const meuElo = eloDoUsuario(entrada.usuarioId).indice;
  return filaProcura
    .filter((e) => Math.abs(eloDoUsuario(e.usuarioId).indice - meuElo) <= 1)
    .slice(0, 4)
    .map((e) => {
      const u = garantirTemporada(q.usuarioPorId.get(e.usuarioId));
      if (!u) return null;
      const perfil = perfilDoBanco(u, entrada.req);
      return {
        nome: perfil.nome, fotoUrl: perfil.fotoUrl, pontos: perfil.pontos,
        bordaEquipada: perfil.bordaEquipada, colocacao: perfil.colocacao,
        elo: eloDoUsuario(e.usuarioId).nome,
        eu: e.usuarioId === entrada.usuarioId,
      };
    })
    .filter(Boolean);
}
function enviarFila() {
  const agora = Date.now();
  filaProcura.forEach((entrada, indice) => {
    enviar(entrada.ws, {
      tipo: 'fila', quantidade: filaProcura.length, posicao: indice + 1,
      esperaSegundos: Math.floor((agora - entrada.entrouEm) / 1000),
      elo: eloDoUsuario(entrada.usuarioId).nome,
      elosCompativeis: elosCompativeis(eloDoUsuario(entrada.usuarioId).indice),
      jogadores: jogadoresDaFilaPara(entrada),
      valeRanking: true,
    });
  });
}
function tirarDaFila(entrada) {
  const i = filaProcura.indexOf(entrada);
  if (i >= 0) filaProcura.splice(i, 1);
  if (entrada.conexao && entrada.conexao.fila === entrada) entrada.conexao.fila = null;
}
function montarSalaProcurada(entradas) {
  /* Equilíbrio: mais forte com mais fraco contra os dois do meio. */
  const ordenadas = entradas.slice().sort((a, b) =>
    pontosDoUsuario(b.usuarioId) - pontosDoUsuario(a.usuarioId));
  const assentos = [null, null, null, null];
  const posicoesHumanos = [0, 1, 3, 2]; /* (1º+4º) x (2º+3º) */
  ordenadas.forEach((entrada, i) => {
    assentos[posicoesHumanos[i]] = {
      usuarioId: entrada.usuarioId, ws: entrada.ws, req: entrada.req,
      conectado: true,
    };
    entrada.conexao.sala = null; /* preenchido abaixo */
    entrada.conexao.assento = posicoesHumanos[i];
  });
  const sala = {
    codigo: novoCodigo(), dono: null, assentos, fase: 'espera',
    estado: null, placar: { nos: 0, eles: 0 }, rodada: 1,
    resultadoRodada: null, partida: null, escolha: null,
    quemSai: null, ultimoPasse: null, rankingPorUsuario: null,
    procurada: true, valeRanking: true,
    ultimaAtividade: Date.now(),
  };
  salas.set(sala.codigo, sala);
  ordenadas.forEach((entrada) => { entrada.conexao.sala = sala; });
  enviarSala(sala);
  ordenadas.forEach((entrada) => {
    enviar(entrada.ws, { tipo: 'partida_encontrada', codigo: sala.codigo,
                         valeRanking: true });
  });
  comecarPartida(sala); /* começa sozinha, sem código nem botão */
  return sala;
}
function tentarFormarPartida() {
  /* Procura um grupo de 4 dentro de dois elos vizinhos, priorizando
     quem espera há mais tempo e, dentro do grupo, pontos próximos. */
  let formou = true;
  while (formou && filaProcura.length >= 4) {
    formou = false;
    for (let a = 0; a < filaProcura.length && !formou; a++) {
      const ancora = filaProcura[a];
      const eloAncora = eloDoUsuario(ancora.usuarioId).indice;
      /* Janelas de dois elos vizinhos que contêm o elo da âncora:
         [elo-1, elo] e [elo, elo+1]. Bronze+Prata+Ouro juntos NÃO
         vale (Bronze contra Ouro), por isso a janela é de 2 elos. */
      const janelas = [[eloAncora - 1, eloAncora], [eloAncora, eloAncora + 1]]
        .filter(([min, max]) => min >= 0 && max <= 5);
      let melhor = null;
      janelas.forEach(([min, max]) => {
        const candidatos = filaProcura.filter((e) => {
          const elo = eloDoUsuario(e.usuarioId).indice;
          return elo >= min && elo <= max;
        });
        if (candidatos.length < 4 || !candidatos.includes(ancora)) return;
        const pontosAncora = pontosDoUsuario(ancora.usuarioId);
        const outros = candidatos.filter((e) => e !== ancora).sort((x, y) =>
          Math.abs(pontosDoUsuario(x.usuarioId) - pontosAncora) -
          Math.abs(pontosDoUsuario(y.usuarioId) - pontosAncora) ||
          filaProcura.indexOf(x) - filaProcura.indexOf(y));
        const grupo = [ancora].concat(outros.slice(0, 3));
        /* Prefere o grupo que inclui quem espera há mais tempo. */
        const esperaMaisAntiga = Math.min(...grupo.map((e) => e.entrouEm));
        if (!melhor || esperaMaisAntiga < melhor.esperaMaisAntiga)
          melhor = { grupo, esperaMaisAntiga };
      });
      if (melhor) {
        melhor.grupo.forEach(tirarDaFila);
        montarSalaProcurada(melhor.grupo);
        formou = true;
      }
    }
  }
  enviarFila();
}

const wss = new WebSocketServer({ server: servidorHttp, path: '/ws' });
wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const conexao = { usuario: null, sala: null, assento: null, fila: null, req };
  const falhar = (mensagem) => enviar(ws, { tipo: 'erro', mensagem });

  function entrarNaSala(sala, usuario) {
    if (conexao.fila) { tirarDaFila(conexao.fila); enviarFila(); }
    let indice = sala.assentos.findIndex((a) => a && a.usuarioId === usuario.id);
    if (indice < 0) {
      if (sala.fase !== 'espera') return falhar('Essa partida já começou.');
      indice = sala.assentos.findIndex((a) => !a);
      if (indice < 0) return falhar('Essa sala já está cheia.');
      sala.assentos[indice] = { usuarioId: usuario.id, ws: null, req, conectado: false };
    }
    const assento = sala.assentos[indice];
    if (assento.ws && assento.ws !== ws) {
      try { assento.ws.close(4000, 'entrou em outro aparelho'); } catch (e) {}
    }
    assento.ws = ws;
    assento.req = req;
    assento.conectado = true;
    conexao.sala = sala;
    conexao.assento = indice;
    sala.ultimaAtividade = Date.now();
    if (sala.fase === 'espera' || !sala.estado) enviarSala(sala);
    else enviarEstado(sala); /* reconexão: volta para a partida */
    if (sala.fase === 'espera') enviarSala(sala);
  }

  ws.on('message', (bruto) => {
    let msg;
    try { msg = JSON.parse(String(bruto)); } catch (e) { return; }
    if (!msg || typeof msg.tipo !== 'string') return;
    if (msg.tipo === 'autenticar') {
      conexao.usuario = usuarioDoToken(msg.token);
      if (!conexao.usuario) return falhar('Faça login para jogar online.');
      return enviar(ws, { tipo: 'autenticado',
                          perfil: perfilDoBanco(conexao.usuario, req) });
    }
    if (!conexao.usuario) return falhar('Faça login para jogar online.');
    const usuario = conexao.usuario;

    if (msg.tipo === 'criar_sala') {
      const sala = {
        codigo: novoCodigo(), dono: usuario.id,
        assentos: [null, null, null, null], fase: 'espera',
        estado: null, placar: { nos: 0, eles: 0 }, rodada: 1,
        resultadoRodada: null, partida: null, escolha: null,
        quemSai: null, ultimoPasse: null, rankingPorUsuario: null,
        ultimaAtividade: Date.now(),
      };
      salas.set(sala.codigo, sala);
      return entrarNaSala(sala, usuario);
    }
    if (msg.tipo === 'entrar_sala' || msg.tipo === 'reconectar') {
      const codigo = String(msg.codigo || '').trim().toUpperCase();
      const sala = salas.get(codigo);
      if (!sala) return falhar('Sala não encontrada. Confira o código.');
      return entrarNaSala(sala, usuario);
    }
    if (msg.tipo === 'procurar_partida') {
      if (conexao.sala) return falhar('Você já está numa sala ou partida.');
      if (conexao.fila) { enviarFila(); return; }
      /* Um jogador, um lugar na fila (mesma conta em outro aparelho
         substitui a entrada antiga). */
      filaProcura.filter((e) => e.usuarioId === usuario.id).forEach(tirarDaFila);
      const entrada = { usuarioId: usuario.id, ws, req, conexao,
                        entrouEm: Date.now() };
      conexao.fila = entrada;
      filaProcura.push(entrada);
      tentarFormarPartida();
      return;
    }
    if (msg.tipo === 'cancelar_procura') {
      if (conexao.fila) {
        tirarDaFila(conexao.fila);
        enviar(ws, { tipo: 'fila_cancelada' });
        enviarFila();
      }
      return;
    }
    const sala = conexao.sala;
    if (!sala || conexao.assento == null) return falhar('Você não está numa sala.');
    const eu = conexao.assento;
    sala.ultimaAtividade = Date.now();

    if (msg.tipo === 'sair_sala') {
      if (sala.fase === 'espera') {
        sala.assentos[eu] = null;
        if (sala.dono === usuario.id) {
          const proximo = sala.assentos.find((a) => a);
          sala.dono = proximo ? proximo.usuarioId : null;
        }
        conexao.sala = null; conexao.assento = null;
        enviarSala(sala);
        if (!sala.assentos.some((a) => a)) {
          limparTimers(sala);
          salas.delete(sala.codigo);
        }
      } else {
        /* No meio da partida, sair é só desconectar: o lugar fica
           guardado para reconectar com o mesmo código. */
        sala.assentos[eu].conectado = false;
        sala.assentos[eu].ws = null;
        conexao.sala = null; conexao.assento = null;
        enviarEstado(sala);
      }
      return;
    }
    if (msg.tipo === 'comecar') {
      if (sala.dono !== usuario.id)
        return falhar('Só quem criou a sala pode começar a partida.');
      if (sala.fase !== 'espera') return falhar('A partida já começou.');
      if (!sala.assentos.every((a) => a))
        return falhar('A sala precisa dos 4 jogadores para começar.');
      return comecarPartida(sala);
    }
    if (msg.tipo === 'sinalizar_jogo') {
      if (sala.fase !== 'escolha' || !sala.escolha) return;
      if (M.equipeDe(eu) !== sala.escolha.equipe) return;
      if (!['bom', 'ruim', 'pergunta'].includes(msg.qualidade)) return;
      sala.assentos.forEach((assento, i) => {
        if (assento && assento.ws) {
          enviar(assento.ws, { tipo: 'sinalizacao_jogo',
                               jogador: girar(eu, i), qualidade: msg.qualidade });
        }
      });
      return;
    }
    if (msg.tipo === 'escolher_quem_sai') {
      if (sala.fase !== 'escolha' || !sala.escolha) return;
      if (M.equipeDe(eu) !== sala.escolha.equipe)
        return falhar('Só a dupla vencedora escolhe quem sai.');
      /* O cliente manda o índice do ponto de vista dele (0 = ele,
         2 = parceiro); converte para o assento absoluto. */
      const escolhido = (eu + Number(msg.jogador)) % 4;
      if (!sala.escolha.jogadores.includes(escolhido))
        return falhar('Quem sai tem que ser um dos dois da dupla vencedora.');
      return decidirQuemSai(sala, escolhido);
    }
    if (msg.tipo === 'jogada' || msg.tipo === 'passar') {
      if (sala.fase !== 'jogando' || !sala.estado)
        return falhar('A rodada ainda não começou.');
      if (sala.estado.vez !== eu) return falhar('Não é a sua vez.');
      if (msg.tipo === 'passar') {
        if (M.jogadasLegais(sala.estado, eu).length)
          return falhar('Você tem pedra que encaixa — não pode passar.');
        sala.estado.passesSeguidos++;
        sala.ultimoPasse = eu;
        sala.estado.vez = (eu + 1) % 4;
        return depoisDaJogada(sala);
      }
      const pedra = msg.pedra || {};
      const a = Number(pedra.a), b = Number(pedra.b);
      if (![a, b].every((n) => Number.isInteger(n) && n >= 0 && n <= 6))
        return falhar('Pedra inválida.');
      const lado = String(msg.lado || '');
      const legal = M.jogadasLegais(sala.estado, eu).some((o) =>
        ((o.pedra.a === a && o.pedra.b === b) ||
         (o.pedra.a === b && o.pedra.b === a)) && o.lado === lado);
      if (!legal) {
        const encaixa = M.encaixes({ a, b }, sala.estado.mesa).includes(lado);
        return falhar(encaixa
          ? 'Não pode fechar o jogo de propósito.'
          : 'Essa pedra não encaixa nessa ponta.');
      }
      try {
        M.aplicarJogada(sala.estado, eu, { a, b }, lado);
      } catch (e) {
        return falhar(e.message);
      }
      sala.ultimoPasse = null;
      sala.estado.vez = (eu + 1) % 4;
      return depoisDaJogada(sala);
    }
  });

  ws.on('close', () => {
    if (conexao.fila) { tirarDaFila(conexao.fila); enviarFila(); }
    const sala = conexao.sala;
    if (sala && conexao.assento != null) {
      const assento = sala.assentos[conexao.assento];
      if (assento && assento.ws === ws) {
        assento.ws = null;
        assento.conectado = false;
        sala.ultimaAtividade = Date.now();
        if (sala.fase === 'espera') enviarSala(sala);
        else if (sala.estado) enviarEstado(sala);
      }
    }
  });
});
/* Mantém as conexões vivas e limpa salas abandonadas. */
const intervaloLimpeza = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
  const agora = Date.now();
  for (let i = filaProcura.length - 1; i >= 0; i--) {
    if (!filaProcura[i].ws || filaProcura[i].ws.readyState !== 1)
      tirarDaFila(filaProcura[i]);
  }
  salas.forEach((sala, codigo) => {
    const alguemConectado = sala.assentos.some((a) => a && a.conectado);
    if (!alguemConectado && agora - sala.ultimaAtividade > 2 * 60 * 60 * 1000) {
      limparTimers(sala);
      salas.delete(codigo);
    }
  });
}, 30000);
intervaloLimpeza.unref();

if (require.main === module) {
  servidorHttp.listen(PORT, HOST, () => {
    console.log('Dominó Clássico — servidor online compartilhado');
    console.log('Ouvindo em http://' + HOST + ':' + PORT +
                '  (jogo em /, API REST, WebSocket em /ws)');
    console.log('Dados em ' + DATA_DIR);
    console.log('Temporada atual: ' + temporadaAgora().numero +
                ' (começou em ' + temporadaAgora().inicio + ')');
  });
}
module.exports = { servidorHttp, salas, db, filaProcura };
