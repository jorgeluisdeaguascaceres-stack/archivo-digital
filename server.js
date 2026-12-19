/*
 * ARCHIVO DIGITAL - SERVIDOR TODO-EN-UNO
 * -----------------------------------------------------------------------------
 * Un solo servicio que hace DOS cosas:
 *
 *   1) ENTREGA LA APP  ->  al abrir el link se ve la pantalla de ingreso de
 *      ARCHIVO DIGITAL (index.html). Sirve para cualquier navegador y equipo.
 *
 *   2) TRABAJA CON GOOGLE DRIVE POR TODOS  ->  con UNA sola llave (refresh
 *      token) guardada aqui, ningun usuario tiene que iniciar sesion con Gmail
 *      en su PC. Todos ven los mismos soportes y la misma base.
 *
 * Como la app y el robot viven en la MISMA direccion, la app detecta sola el
 * modo servidor y manda las operaciones de Drive por /gapi. Si el robot no
 * tiene credenciales, la app sigue funcionando como antes (cada PC conecta su
 * Gmail) y no se rompe nada.
 *
 * NINGUNA clave se escribe aqui: todo se lee de variables de entorno.
 */
'use strict';

const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const {
  subirArchivoADrive, leerJsonDeDrive, guardarJsonEnDrive,
  renombrarArchivoEnDrive, eliminarArchivoDeDrive, descargarArchivoDeDrive,
  listarArchivosDeDrive, asegurarCarpeta,
  obtenerTokenDeAcceso, buscarArchivoGlobal,
} = require('./drive_upload');

const app = express();
app.disable('x-powered-by');
app.use(cors());

const PORT = process.env.PORT || 10000;
const DRIVE_UPLOAD_TOKEN = process.env.DRIVE_UPLOAD_TOKEN || '';
const APP_SECRET = process.env.APP_SECRET || crypto.randomBytes(32).toString('hex');
const MASTER_USER = (process.env.APP_MASTER_USER || 'JDEAGUAS').toUpperCase();
const MASTER_PASS = process.env.APP_MASTER_PASS || '';
/* Una clave maestra debil en un link publico es una puerta abierta:
   si no esta definida (o sigue siendo 123) el maestro NO puede entrar. */
const MASTER_DEBIL = (!MASTER_PASS || MASTER_PASS === '123');
const GOOGLE_API_BASE = process.env.GOOGLE_API_BASE || 'https://www.googleapis.com';
const SESSION_DIAS = 30;

/* ==========================================================================
 * SESION (cookie firmada)  ->  sin esto, el link publico dejaria el Drive
 * abierto a cualquiera que lo encontrara.
 * ========================================================================== */
function firmar(txt) {
  return crypto.createHmac('sha256', APP_SECRET).update(txt).digest('base64url');
}
function crearSesion(usuario) {
  const payload = Buffer.from(JSON.stringify({
    u: usuario, exp: Date.now() + SESSION_DIAS * 86400000,
  }), 'utf8').toString('base64url');
  return payload + '.' + firmar(payload);
}
function leerSesion(req) {
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)ad_sess=([^;]+)/);
  if (!m) return null;
  const partes = decodeURIComponent(m[1]).split('.');
  if (partes.length !== 2) return null;
  if (firmar(partes[0]) !== partes[1]) return null;
  try {
    const j = JSON.parse(Buffer.from(partes[0], 'base64url').toString('utf8'));
    if (!j || !j.u || Number(j.exp) < Date.now()) return null;
    return j;
  } catch (e) { return null; }
}
function ponerCookie(req, res, valor) {
  const seguro = req.secure || String(req.headers['x-forwarded-proto'] || '').indexOf('https') === 0;
  const partes = [
    'ad_sess=' + encodeURIComponent(valor),
    'Path=/', 'HttpOnly', 'SameSite=Lax',
    'Max-Age=' + (SESSION_DIAS * 86400),
  ];
  if (seguro) partes.push('Secure');
  res.setHeader('Set-Cookie', partes.join('; '));
}
function borrarCookie(res) {
  res.setHeader('Set-Cookie', 'ad_sess=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}
function tokenDeUrl(req) {
  if (!DRIVE_UPLOAD_TOKEN) return false;
  return (req.query && req.query.token === DRIVE_UPLOAD_TOKEN) || (req.headers['authorization'] || '') === 'Bearer ' + DRIVE_UPLOAD_TOKEN;
}
function haySesion(req) {
  return !!leerSesion(req) || tokenDeUrl(req);
}

/* Usuarios creados en la app: se leen del archivo que la app sube a Drive
 * (USUARIOS_ARCHIVO_DIGITAL.json). Se cachea 45 s para no golpear a Google. */
let _usuCache = { at: 0, lista: [] };
async function usuariosDeLaNube() {
  if (Date.now() - _usuCache.at < 45000) return _usuCache.lista;
  try {
    const j = await leerJsonDeDrive('USUARIOS_ARCHIVO_DIGITAL.json', 'GLOBAL');
    const lista = (j && Array.isArray(j.usuarios)) ? j.usuarios.filter(u => u && u.user) : [];
    _usuCache = { at: Date.now(), lista };
    return lista;
  } catch (e) {
    return _usuCache.lista;
  }
}

/* Freno simple contra adivinanzas de clave: 12 intentos cada 10 minutos por IP */
const _intentos = new Map();
function bloqueado(ip) {
  const ahora = Date.now();
  const r = _intentos.get(ip);
  if (!r || ahora - r.desde > 600000) { _intentos.set(ip, { n: 1, desde: ahora }); return false; }
  r.n++;
  return r.n > 12;
}

app.post('/api/login', express.json({ limit: '2mb' }), async (req, res) => {
  const ip = String((req.headers['x-forwarded-for'] || req.socket.remoteAddress || '')).split(',')[0].trim();
  if (bloqueado(ip)) return res.status(429).json({ ok: false, error: 'Demasiados intentos. Espera 10 minutos y vuelve a intentar.' });
  const user = String((req.body && req.body.user) || '').trim();
  const pass = String((req.body && req.body.pass) || '');
  if (!user || !pass) return res.status(400).json({ ok: false, error: 'Escribe usuario y contrasena.' });
  const U = user.toUpperCase();
  const TODOS = ['documentos', 'busqueda', 'cuentas', 'configuraciones'];
  if (U === MASTER_USER && MASTER_DEBIL) {
    return res.status(503).json({ ok: false, error: 'Falta definir APP_MASTER_PASS en el servidor (y que no sea 123). Agregala en Render > Environment y vuelve a intentar.' });
  }
  let valido = (U === MASTER_USER && !MASTER_DEBIL && pass === MASTER_PASS);
  let rol = valido ? 'MAESTRO' : 'USUARIO';
  let permisos = valido ? TODOS.slice() : null;
  let busqCompleta = valido;
  let nombre = U;
  if (!valido) {
    const lista = await usuariosDeLaNube();
    const encontrado = lista.find(x => String(x.user || '').toUpperCase() === U && String(x.pass || '') === pass);
    if (encontrado) {
      valido = true; rol = 'USUARIO';
      nombre = String(encontrado.user || U);
      permisos = Array.isArray(encontrado.perms) && encontrado.perms.length ? encontrado.perms.slice() : ['documentos', 'busqueda', 'cuentas', 'configuraciones'];
      busqCompleta = !!encontrado.busqCompleta;
    }
  }
  if (!valido) return res.status(401).json({ ok: false, error: 'Usuario o contrasena incorrectos. Si te acaban de crear el usuario, pidele al administrador que sincronice los usuarios con la nube.' });
  ponerCookie(req, res, crearSesion(U));
  return res.json({ ok: true, usuario: nombre, rol, perms: permisos, busqCompleta });
});

app.post('/api/logout', (req, res) => { borrarCookie(res); res.json({ ok: true }); });

app.get('/api/config', (req, res) => {
  const driveConfigurado = !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET && process.env.GOOGLE_OAUTH_REFRESH_TOKEN)
    || !!(process.env.GOOGLE_CLIENT_EMAIL && process.env.GOOGLE_PRIVATE_KEY);
  res.setHeader('Cache-Control', 'no-store');
  return res.json({
    ok: true,
    robot: true,
    drive: driveConfigurado,
    login: true,
    version: process.env.APP_VERSION || '2026-12',
    tieneSesion: haySesion(req),
  });
});

/* ==========================================================================
 * /gapi  ->  pasa las llamadas de la app a Google Drive con la llave del robot
 * El navegador ya no necesita permiso de Google ni ventanitas de Gmail.
 * Solo se permiten rutas de Drive (nada mas de Google).
 * NOTA: se monta ANTES del lector de JSON para no tocar los PDF (stream).
 * ========================================================================== */
const RUTAS_PERMITIDAS = ['/drive/', '/upload/drive/', '/oauth2/'];
let _tokenCache = { tok: '', exp: 0 };
async function tokenGoogle() {
  if (_tokenCache.tok && Date.now() < _tokenCache.exp - 60000) return _tokenCache.tok;
  const t = await obtenerTokenDeAcceso();
  _tokenCache = { tok: t.token, exp: t.exp };
  return _tokenCache.tok;
}
app.use('/gapi', async (req, res) => {
  try {
    if (!haySesion(req)) return res.status(401).json({ ok: false, error: 'Sesion requerida. Vuelve a entrar.' });
    const destino = req.originalUrl.replace(/^\/gapi/, '');
    if (!RUTAS_PERMITIDAS.some(p => destino.indexOf(p) === 0)) {
      return res.status(403).json({ ok: false, error: 'Ruta no permitida.' });
    }
    if (/^\/oauth2\//.test(destino)) {
      /* userinfo: el robot responde con la cuenta duena del Drive */
      return res.json({ email: process.env.DRIVE_ACCOUNT_EMAIL || '', verified_email: true, robot: true });
    }
    const url = new URL(GOOGLE_API_BASE + destino);
    const token = await tokenGoogle();
    const cabeceras = Object.assign({}, req.headers);
    ['host', 'cookie', 'authorization', 'accept-encoding', 'connection', 'content-length'].forEach(h => delete cabeceras[h]);
    cabeceras.authorization = 'Bearer ' + token;
    if (req.headers['content-length']) cabeceras['content-length'] = req.headers['content-length'];
    const modulo = url.protocol === 'http:' ? http : https;
    const peticion = modulo.request({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || (url.protocol === 'http:' ? 80 : 443),
      method: req.method,
      path: url.pathname + url.search,
      headers: cabeceras,
    }, (respuesta) => {
      res.status(respuesta.statusCode || 502);
      ['content-type', 'content-length', 'content-range', 'content-disposition', 'etag', 'location', 'cache-control'].forEach(h => {
        if (respuesta.headers[h]) res.setHeader(h, respuesta.headers[h]);
      });
      respuesta.pipe(res);
    });
    peticion.setTimeout(180000, () => { try { peticion.destroy(new Error('timeout')); } catch (e) {} });
    peticion.on('error', (e) => {
      console.error('[gapi]', e.message);
      if (!res.headersSent) res.status(502).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
      else res.end();
    });
    req.pipe(peticion);
  } catch (e) {
    console.error('[gapi]', e);
    if (!res.headersSent) res.status(500).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
  }
});

app.use(express.json({ limit: '80mb' })); // PDFs grandes van en base64

// Traduce los errores crudos de Google a un mensaje claro en espanol.
function mensajeDriveError(e) {
  var raw = ((e && e.message) || '') + '';
  var reason = '';
  try { reason = (e && e.errors && e.errors[0] && e.errors[0].reason) || (e && e.code) || ''; } catch (_) {}
  var s = (raw + ' ' + reason).toLowerCase();
  if (s.indexOf('invalid_grant') >= 0)
    return 'El permiso de Google (refresh token) vencio o fue revocado. Pasa cada 7 dias cuando la app de Google esta en modo "Prueba/Testing". Solucion: en Google Cloud Console publica la pantalla de consentimiento ("En produccion") y genera un nuevo GOOGLE_OAUTH_REFRESH_TOKEN; luego actualizalo en Render.';
  if (s.indexOf('storagequota') >= 0 || s.indexOf('quota') >= 0)
    return 'Google rechazo la subida por cuota de almacenamiento. Usa OAuth2 de tu Gmail (15 GB), no una cuenta de servicio, o libera espacio en Drive.';
  if (s.indexOf('invalid_client') >= 0 || s.indexOf('unauthorized_client') >= 0)
    return 'Las credenciales de Google (Client ID / Client Secret) no son validas. Actualiza GOOGLE_OAUTH_CLIENT_ID y GOOGLE_OAUTH_CLIENT_SECRET y vuelve a generar el refresh token.';
  if (s.indexOf('insufficient') >= 0 || s.indexOf('permission') >= 0 || String(reason).indexOf('403') >= 0)
    return 'Permisos insuficientes sobre la carpeta de Drive. Verifica GOOGLE_DRIVE_FOLDER_ID y que la cuenta tenga acceso de edicion.';
  return raw || 'Error desconocido al guardar en Google Drive.';
}

function chkToken(req) {
  if (!DRIVE_UPLOAD_TOKEN) return true;
  return (req.headers['authorization'] || '') === 'Bearer ' + DRIVE_UPLOAD_TOKEN;
}

/* ==========================================================================
 * LA APP (link publico)
 * ========================================================================== */
const APP_HTML = path.join(__dirname, 'index.html');
app.get(['/', '/index.html', '/app'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(APP_HTML);
});
app.get('/health', (req, res) => res.json({ ok: true, vivo: true, hora: new Date().toISOString() }));

/* ===========================================================================
 * BASE COMPARTIDA · /datos/cargar y /datos/guardar
 * =========================================================================== */
const DB_NOMBRE = 'ARCHIVO_DIGITAL_BASE_COMPARTIDA.json';
let _dbCache = null;
let _dbCadena = Promise.resolve(); // serializa escrituras (evita pisarse)

function recKey(r) {
  if (!r || typeof r !== 'object') return null;
  if (r.id !== undefined && r.id !== null && r.id !== '') return 'id:' + r.id;
  if (r.lote) return 'lote:' + String(r.lote).trim();
  if (r.documento) return 'doc:' + String(r.documento).trim();
  if (r.codigo) return 'cod:' + String(r.codigo).trim();
  try { return 'js:' + JSON.stringify(r); } catch (e) { return null; }
}
function ts(r) { return (r && Number(r._sm)) || 0; }

function fusionar(master, entrada) {
  const out = { version: (master.version || 0) + 1, actualizado: new Date().toISOString(), stores: {}, tombstones: {} };
  const tomb = Object.assign({}, master.tombstones || {}, entrada.tombstones || {});
  out.tombstones = tomb;
  const keys = {};
  Object.keys(master.stores || {}).forEach(k => keys[k] = 1);
  Object.keys(entrada.stores || {}).forEach(k => keys[k] = 1);
  Object.keys(keys).forEach((store) => {
    const a = (master.stores && master.stores[store]) || [];
    const b = (entrada.stores && entrada.stores[store]) || [];
    const mapa = {};
    const orden = [];
    [a, b].forEach((arr) => {
      (Array.isArray(arr) ? arr : []).forEach((r) => {
        const k = recKey(r);
        if (!k) return;
        const tb = (tomb[store] && tomb[store][k]) || 0;
        if (tb && ts(r) <= tb) return;
        if (!(k in mapa)) { mapa[k] = r; orden.push(k); }
        else if (ts(r) >= ts(mapa[k])) { mapa[k] = r; }
      });
    });
    out.stores[store] = orden.map(k => mapa[k]);
  });
  return out;
}

async function cargarMaestro() {
  if (_dbCache) return _dbCache;
  try { _dbCache = await leerJsonDeDrive(DB_NOMBRE); } catch (e) { _dbCache = null; }
  if (!_dbCache || typeof _dbCache !== 'object') {
    _dbCache = { version: 0, actualizado: null, stores: {}, tombstones: {} };
  }
  return _dbCache;
}

app.get('/datos/cargar', async (req, res) => {
  if (!haySesion(req)) return res.status(401).json({ ok: false, error: 'No autorizado' });
  try {
    const m = await cargarMaestro();
    return res.json({ ok: true, version: m.version, actualizado: m.actualizado, stores: m.stores || {}, tombstones: m.tombstones || {} });
  } catch (e) {
    console.error('[datos/cargar]', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/datos/guardar', async (req, res) => {
  if (!haySesion(req)) return res.status(401).json({ ok: false, error: 'No autorizado' });
  const entrada = req.body || {};
  const op = _dbCadena.then(async () => {
    const master = await cargarMaestro();
    const fusionado = fusionar(master, entrada);
    await guardarJsonEnDrive(DB_NOMBRE, fusionado);
    _dbCache = fusionado;
    return fusionado;
  });
  _dbCadena = op.catch(() => {});
  try {
    const m = await op;
    return res.json({ ok: true, version: m.version, actualizado: m.actualizado, stores: m.stores || {}, tombstones: m.tombstones || {} });
  } catch (e) {
    console.error('[datos/guardar]', e);
    return res.status(500).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
  }
});

/* ===========================================================================
 * GOOGLE DRIVE · /drive/*
 * =========================================================================== */
app.post('/drive/upload', async (req, res) => {
  try {
    if (!chkToken(req)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    const { nombre, mimeType, contenidoBase64, carpetaId, reemplazar } = req.body || {};
    if (!nombre || !contenidoBase64) {
      return res.status(400).json({ ok: false, error: 'Faltan "nombre" o "contenidoBase64".' });
    }
    const buffer = Buffer.from(contenidoBase64, 'base64');
    const archivo = await subirArchivoADrive({ buffer, nombre, mimeType, carpetaId, reemplazar: !!reemplazar });
    return res.json({ ok: true, archivo });
  } catch (e) {
    console.error('[drive/upload]', e);
    return res.status(500).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
  }
});

app.post('/drive/carpeta', async (req, res) => {
  try {
    if (!chkToken(req)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    const { nombre, padreId } = req.body || {};
    if (!nombre) return res.status(400).json({ ok: false, error: 'Falta "nombre".' });
    const id = await asegurarCarpeta(nombre, padreId);
    return res.json({ ok: true, id });
  } catch (e) {
    console.error('[drive/carpeta]', e);
    return res.status(500).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
  }
});

app.post('/drive/renombrar', async (req, res) => {
  try {
    if (!chkToken(req)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    const { viejoNombre, nuevoNombre, carpetaId } = req.body || {};
    if (!viejoNombre || !nuevoNombre) return res.status(400).json({ ok: false, error: 'Faltan "viejoNombre" o "nuevoNombre".' });
    const n = await renombrarArchivoEnDrive(viejoNombre, nuevoNombre, carpetaId);
    return res.json({ ok: true, renombrados: n });
  } catch (e) {
    console.error('[drive/renombrar]', e);
    return res.status(500).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
  }
});

app.post('/drive/eliminar', async (req, res) => {
  try {
    if (!chkToken(req)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    const { nombre, carpetaId } = req.body || {};
    if (!nombre) return res.status(400).json({ ok: false, error: 'Falta "nombre".' });
    const n = await eliminarArchivoDeDrive(nombre, carpetaId);
    return res.json({ ok: true, eliminados: n });
  } catch (e) {
    console.error('[drive/eliminar]', e);
    return res.status(500).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
  }
});

async function manejarDescarga(req, res) {
  try {
    if (!haySesion(req)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    const nombre = (req.query && req.query.nombre) || (req.body && req.body.nombre);
    const carpetaId = (req.query && req.query.carpetaId) || (req.body && req.body.carpetaId);
    if (!nombre) return res.status(400).json({ ok: false, error: 'Falta "nombre".' });
    const archivo = await descargarArchivoDeDrive(nombre, carpetaId);
    if (!archivo) return res.status(404).json({ ok: false, error: 'No existe en Drive: ' + nombre });
    return res.json({ ok: true, archivo });
  } catch (e) {
    console.error('[drive/descargar]', e);
    return res.status(500).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
  }
}
app.get('/drive/descargar', manejarDescarga);
app.post('/drive/descargar', manejarDescarga);

async function manejarListar(req, res) {
  try {
    if (!haySesion(req)) return res.status(401).json({ ok: false, error: 'No autorizado' });
    const carpetaId = (req.query && req.query.carpetaId) || (req.body && req.body.carpetaId);
    const archivos = await listarArchivosDeDrive(carpetaId);
    return res.json({ ok: true, archivos });
  } catch (e) {
    console.error('[drive/listar]', e);
    return res.status(500).json({ ok: false, error: mensajeDriveError(e), detalle: e.message });
  }
}
app.get('/drive/listar', manejarListar);
app.post('/drive/listar', manejarListar);

/* Diagnostico: dice EXACTAMENTE por que no sube a Drive, sin revelar claves. */
app.get('/drive/diag', async (req, res) => {
  const cfg = {
    servicio: 'archivo-digital',
    tieneClientId: !!process.env.GOOGLE_OAUTH_CLIENT_ID,
    tieneClientSecret: !!process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    tieneRefreshToken: !!process.env.GOOGLE_OAUTH_REFRESH_TOKEN,
    tieneCarpetaRaiz: !!process.env.GOOGLE_DRIVE_FOLDER_ID,
    aNombreDe: process.env.DRIVE_ACCOUNT_EMAIL || '(no definido)',
    modo: (process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_REFRESH_TOKEN) ? 'oauth2_usuario (15 GB)' : 'sin credenciales',
    version: process.env.APP_VERSION || '2026-12',
    claveMaestraSegura: !MASTER_DEBIL,
  };
  try {
    if (!haySesion(req)) return res.status(401).json({ ok: false, configuracion: cfg, mensaje: 'Abre este diagnostico con ?token=TU_CLAVE o con la sesion de la app.' });
    const prueba = Buffer.from('prueba archivo digital ' + new Date().toISOString(), 'utf8');
    const sub = await subirArchivoADrive({ buffer: prueba, nombre: '_PRUEBA_ROBOT_ARCHIVO_DIGITAL.txt', mimeType: 'text/plain' });
    try { await eliminarArchivoDeDrive('_PRUEBA_ROBOT_ARCHIVO_DIGITAL.txt'); } catch (_) {}
    const lista = await listarArchivosDeDrive();
    return res.json({ ok: true, configuracion: cfg, subidaPrueba: { ok: true, id: sub && sub.id }, archivosEnCarpetaRaiz: lista.length, mensaje: 'Todo listo: el robot SI puede guardar en Drive.' });
  } catch (e) {
    return res.status(200).json({ ok: false, configuracion: cfg, mensaje: mensajeDriveError(e), detalle: e.message });
  }
});

app.listen(PORT, () => console.log('ARCHIVO DIGITAL escuchando en puerto ' + PORT));
