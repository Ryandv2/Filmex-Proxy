# Filmex Proxy

App web estilo Netflix (React + Vite + Tailwind) con un backend Flask + Playwright que extrae el video de un reproductor embebido.
Todo se despliega en Render con un único Dockerfile multi-stage.

## Estructura

```
filmex-proxy/
├── backend/        app.py, requirements.txt
├── frontend/       src/, index.html, package.json, vite/tailwind/postcss/tsconfig
├── Dockerfile      Etapa 1: Node compila el frontend → Etapa 2: Python sirve todo
├── .dockerignore
├── .gitignore
└── README.md
```

## Desarrollo local (opcional)

```bash
# Terminal 1 – backend
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
playwright install chromium
TMDB_API_KEY=tu_clave python app.py        # http://localhost:5000

# Terminal 2 – frontend
cd frontend
npm install
npm run dev                                 # http://localhost:5173
```

## Despliegue en Render

1. Sube el repo a GitHub (el `Dockerfile` debe quedar en la RAÍZ del repo).
2. Render → **New +** → **Web Service** → conecta el repo.
3. **Runtime / Language: Docker** (Render detecta el Dockerfile solo).
4. **Environment Variables**: `TMDB_API_KEY` = tu clave (API key v3 o token v4 de TMDB).
5. **Health Check Path**: `/api/health`
6. Deploy.

> Chromium necesita memoria: si ves errores `Target closed` o el servicio se reinicia, sube de instancia (se recomiendan 2 GB de RAM).

## Variables de entorno

| Variable | Uso |
|---|---|
| `TMDB_API_KEY` | Clave de TMDB. El frontend la pide a `/api/config` en runtime (no hace falta recompilar). |
| `ALLOWED_HOSTS` | Opcional. Dominios permitidos separados por coma (ej. `streamwish.to,playnixes.com`). |

## Seguridad

- `/api/proxy` y `/api/extract` bloquean IPs privadas (anti-SSRF), pero son públicos: si vas a compartir la URL, define `ALLOWED_HOSTS` para que no se use como proxy abierto.
- Usa la app solo con contenido que tengas derecho a reproducir.
