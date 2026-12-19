# ARCHIVO DIGITAL · un solo link

App de gestión documental (facturación IPS NIT 819004318) + robot de Google Drive
en **un único servicio web**. Se abre desde cualquier navegador y cualquier equipo,
no pide Gmail en cada PC y todos ven las mismas carpetas y soportes.

## Qué cambió en esta versión

- **La app y el robot viven en la misma dirección.** Al abrir el link, `index.html`
  detecta el servidor (`/api/config`) y manda todas las operaciones de Drive por
  `/gapi`. Ya no se abre la ventanita de Google ni aparece "Reconectar" cada hora.
- **Entrada protegida.** El servidor valida usuario y contraseña (`/api/login`,
  cookie firmada 30 días) y entrega los permisos reales de cada usuario. Un equipo
  nuevo entra solo con usuario y clave, sin "traer usuarios" a mano.
- **Usuarios en la nube.** Si el usuario no existe en ese PC, se busca en
  `USUARIOS_ARCHIVO_DIGITAL.json` del Drive; si el administrador lo creó, entra.
- **Si el robot no tiene credenciales, no se rompe nada:** la app vuelve sola al
  modo anterior (cada PC conecta su Gmail).
- `/datos/*`, `/drive/*`, `/gapi/*` exigen sesión (o el token del robot).

## Regla de seguridad (lo que se corrigió)

- **No existe "modo local" en el link.** Si el servidor no responde, la app no
  deja entrar: muestra "Sin conexión con el servidor". Nunca aparece un
  "Crear usuario maestro".
- **La clave maestra ya no está en el HTML.** Vive en `APP_MASTER_PASS`; si no
  está definida (o sigue en `123`) el maestro no puede entrar y el servidor
  avisa qué falta.
- **Cada carga valida la cookie.** Sin cookie válida se vuelve al login, aunque
  el navegador tenga una sesión vieja guardada.
- El acceso local solo queda para abrir el archivo directamente (`file://`) en
  el PC del administrador.

## Probado antes de entregar

- Servidor arriba; `/health`, `/api/config`, `/api/login`, `/api/logout` OK.
- Login maestro, login de usuario que solo existe en la nube, clave mala rechazada.
- Lectura de carpetas de Drive y armado de lotes con conteo X/10.
- Subida de un PDF de 6,29 MB por `/gapi` sin pérdida de bytes.
- Descarga (`alt=media`), ruta no permitida bloqueada, `/datos` sin sesión 401.
- Con el servidor caído: la app queda bloqueada en el login (no hay modo local).
- `123` rechazada en el link; cookie borrada → vuelve al login; sin
  `APP_MASTER_PASS` el maestro recibe 503 y los usuarios de la nube siguen
  entrando.

## Archivos

| Archivo | Para qué |
|---|---|
| `server.js` | entrega la app + proxy de Drive + sesión |
| `drive_upload.js` | motor de Google Drive (OAuth2 de usuario) |
| `index.html` | la app (Documentos, Búsqueda, Cuentas, IPS, Configuraciones) |
| `get_refresh_token.js` | saca la llave de Google una sola vez |
| `package.json` / `render.yaml` | despliegue en Render |

## Publicar

Sigue **PASOS_RENDER.txt** (10–15 minutos, gratis). El link final queda como
`https://archivo-digital.onrender.com`.

## Correr en un PC (opcional, para probar)

```bash
npm install
# Windows PowerShell
$env:GOOGLE_OAUTH_CLIENT_ID="..."; $env:GOOGLE_OAUTH_CLIENT_SECRET="..."; $env:GOOGLE_OAUTH_REFRESH_TOKEN="..."
node server.js
# abrir http://localhost:10000
```
Sin variables de Google arranca igual, pero en modo "cada PC conecta su Gmail".
