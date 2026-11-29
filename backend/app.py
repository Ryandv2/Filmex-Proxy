"""Filmex Proxy - Backend (Flask + Playwright).

Endpoints:
  GET  /api/health   -> estado
  GET  /api/config   -> clave de TMDB (leída en runtime desde la variable TMDB_API_KEY)
  POST /api/extract  -> {"url": "<embed de Streamwish/Playnixes>"} devuelve el video
  GET  /api/proxy    -> reenvía playlists/segmentos con el Referer correcto
  /*                 -> sirve el frontend compilado (React) desde STATIC_DIR
"""
import ipaddress
import os
import re
import socket
import threading
import time
from urllib.parse import quote, urljoin, urlparse

import requests
from flask import Flask, Response, jsonify, request, send_from_directory, stream_with_context
from playwright.sync_api import sync_playwright
from playwright_stealth import stealth_sync

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.environ.get("STATIC_DIR") or os.path.join(BASE_DIR, "..", "frontend", "dist")

app = Flask(__name__, static_folder=None)

# Chromium 131 es el que trae Playwright 1.49 -> el User-Agent debe coincidir.
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
CF_WAIT_MS = 15000          # espera fija para que Cloudflare valide el navegador
CACHE_TTL = 600             # segundos
CACHE: dict = {}
EXTRACT_LOCK = threading.Semaphore(1)  # un Chromium a la vez (ahorra RAM)
ALLOWED_HOSTS = [h.strip().lower() for h in os.environ.get("ALLOWED_HOSTS", "").split(",") if h.strip()]

# --------------------------------------------------------------------------
# Scripts anti-detección (se inyectan antes de cualquier script de la página)
# --------------------------------------------------------------------------
STEALTH_JS = r"""
Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
Object.defineProperty(navigator, 'languages', { get: () => ['es-ES', 'es', 'en-US', 'en'] });
Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
window.chrome = window.chrome || { runtime: {}, app: {}, csi: () => {}, loadTimes: () => {} };

const _query = window.navigator.permissions && window.navigator.permissions.query;
if (_query) {
  window.navigator.permissions.query = (p) =>
    p && p.name === 'notifications'
      ? Promise.resolve({ state: Notification.permission })
      : _query.call(window.navigator.permissions, p);
}

// WebGL falso: GPU "real" en lugar de SwiftShader/llvmpipe
const spoofWebGL = (proto) => {
  if (!proto) return;
  const orig = proto.getParameter;
  proto.getParameter = function (param) {
    if (param === 37445) return 'Google Inc. (Intel)';
    if (param === 37446) return 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)';
    return orig.call(this, param);
  };
};
spoofWebGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
spoofWebGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
"""

LAUNCH_ARGS = [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-blink-features=AutomationControlled",
    "--disable-features=IsolateOrigins,site-per-process",
    "--disable-gpu",
    "--window-size=1366,768",
]

MEDIA_URL_RE = re.compile(r"\.(m3u8|mp4)(?:[?#]|$)", re.I)
TEXT_URL_RE = re.compile(r"https?://[^\"'\s<>\\]+?\.(?:m3u8|mp4)[^\"'\s<>\\]*", re.I)
JUNK_HINTS = ("thumb", "sprite", "preview", "poster", "/ads/", "doubleclick")
PLAY_SELECTORS = [".jw-icon-display", ".vjs-big-play-button", "button[aria-label='Play']",
                  ".play-button", "#player", "video", "body"]


class ExtractError(Exception):
    pass


# --------------------------------------------------------------------------
# Utilidades de seguridad (evitar SSRF: no se permite acceder a redes privadas)
# --------------------------------------------------------------------------
def is_public_url(url: str) -> bool:
    try:
        parts = urlparse(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return False
        host = parts.hostname.lower()
        if ALLOWED_HOSTS and not any(host == h or host.endswith("." + h) for h in ALLOWED_HOSTS):
            return False
        for info in socket.getaddrinfo(host, None):
            if not ipaddress.ip_address(info[4][0]).is_global:
                return False
        return True
    except Exception:
        return False


def origin_of(url: str) -> str:
    p = urlparse(url)
    return f"{p.scheme}://{p.netloc}" if p.scheme and p.netloc else ""


def proxy_url(target: str, referer: str) -> str:
    return "/api/proxy?u=%s&r=%s" % (quote(target, safe=""), quote(referer, safe=""))


# --------------------------------------------------------------------------
# Extracción con Playwright
# --------------------------------------------------------------------------
def pick_best(candidates):
    clean = [c for c in candidates if not any(j in c.lower() for j in JUNK_HINTS)]
    pool = clean or candidates
    for c in pool:
        if ".m3u8" in c.lower():
            return c
    return pool[0] if pool else None


def extract_video(embed_url: str) -> dict:
    found: list = []

    def remember(u: str):
        if u and u not in found and MEDIA_URL_RE.search(u):
            found.append(u)

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True, args=LAUNCH_ARGS)
        try:
            context = browser.new_context(
                user_agent=USER_AGENT,
                viewport={"width": 1366, "height": 768},
                locale="es-ES",
                timezone_id="America/Lima",
                extra_http_headers={"Accept-Language": "es-ES,es;q=0.9,en;q=0.8"},
            )
            context.add_init_script(STEALTH_JS)
            context.on("request", lambda r: remember(r.url))
            context.on("response", lambda r: remember(r.url))

            page = context.new_page()
            stealth_sync(page)  # parches de playwright-stealth sobre la página

            page.goto(embed_url, wait_until="domcontentloaded", timeout=45000)

            # Espera fija: tiempo para que Cloudflare valide el navegador.
            page.wait_for_timeout(CF_WAIT_MS)

            if not found:
                for frame in page.frames:
                    for sel in PLAY_SELECTORS:
                        try:
                            frame.locator(sel).first.click(timeout=1500, force=True)
                            break
                        except Exception:
                            continue
                page.wait_for_timeout(5000)

            if not found:  # último recurso: buscar la URL en el HTML/JS de cada frame
                for frame in page.frames:
                    try:
                        html = frame.content().replace("\\/", "/")
                    except Exception:
                        continue
                    for m in TEXT_URL_RE.findall(html):
                        remember(m)
        finally:
            browser.close()

    best = pick_best(found)
    if not best:
        raise ExtractError("No se encontró ningún video. Cloudflare pudo bloquear la sesión o el embed no es válido.")
    return {
        "url": best,
        "kind": "hls" if ".m3u8" in best.lower() else "mp4",
        "referer": embed_url,
        "proxy_url": proxy_url(best, embed_url),
        "candidates": found[:10],
    }


# --------------------------------------------------------------------------
# API
# --------------------------------------------------------------------------
@app.get("/api/health")
def health():
    return jsonify(status="ok")


@app.get("/api/config")
def config():
    return jsonify(tmdbKey=os.environ.get("TMDB_API_KEY", ""))


@app.post("/api/extract")
def extract():
    body = request.get_json(silent=True) or {}
    url = (body.get("url") or "").strip()
    if not is_public_url(url):
        return jsonify(ok=False, error="URL inválida o no permitida."), 400

    cached = CACHE.get(url)
    if cached and time.time() - cached[0] < CACHE_TTL:
        return jsonify(ok=True, cached=True, video=cached[1])

    if not EXTRACT_LOCK.acquire(timeout=5):
        return jsonify(ok=False, error="Hay otra extracción en curso. Inténtalo en unos segundos."), 429
    try:
        video = extract_video(url)
        CACHE[url] = (time.time(), video)
        return jsonify(ok=True, cached=False, video=video)
    except ExtractError as e:
        return jsonify(ok=False, error=str(e)), 404
    except Exception as e:  # noqa: BLE001
        app.logger.exception("Fallo en la extracción")
        return jsonify(ok=False, error=f"Error del navegador: {type(e).__name__}"), 502
    finally:
        EXTRACT_LOCK.release()


def safe_get(url: str, headers: dict, max_redirects: int = 3):
    for _ in range(max_redirects + 1):
        if not is_public_url(url):
            raise ValueError("Destino no permitido")
        r = requests.get(url, headers=headers, stream=True, timeout=(8, 30), allow_redirects=False)
        if r.is_redirect and r.headers.get("Location"):
            url = urljoin(url, r.headers["Location"])
            r.close()
            continue
        return r
    raise ValueError("Demasiadas redirecciones")


def rewrite_m3u8(text: str, base: str, referer: str) -> str:
    out = []
    for line in text.splitlines():
        s = line.strip()
        if not s:
            out.append(line)
        elif s.startswith("#"):
            out.append(re.sub(r'URI="([^"]+)"',
                              lambda m: 'URI="%s"' % proxy_url(urljoin(base, m.group(1)), referer), line))
        else:
            out.append(proxy_url(urljoin(base, s), referer))
    return "\n".join(out)


@app.get("/api/proxy")
def proxy():
    target = request.args.get("u", "")
    referer = request.args.get("r", "")
    headers = {"User-Agent": USER_AGENT, "Accept": "*/*"}
    if referer:
        headers["Referer"] = referer
        headers["Origin"] = origin_of(referer)
    if request.headers.get("Range"):
        headers["Range"] = request.headers["Range"]

    try:
        up = safe_get(target, headers)
    except Exception as e:  # noqa: BLE001
        return jsonify(error=str(e)), 400

    ctype = up.headers.get("Content-Type", "")
    if ".m3u8" in urlparse(up.url).path.lower() or "mpegurl" in ctype.lower():
        body = rewrite_m3u8(up.text, up.url, referer)
        up.close()
        return Response(body, content_type="application/vnd.apple.mpegurl",
                        headers={"Cache-Control": "no-store"})

    passthrough = {k: v for k, v in up.headers.items()
                   if k.lower() in ("content-type", "content-length", "content-range", "accept-ranges")}

    def stream():
        try:
            for chunk in up.iter_content(64 * 1024):
                yield chunk
        finally:
            up.close()

    return Response(stream_with_context(stream()), status=up.status_code, headers=passthrough)


# --------------------------------------------------------------------------
# Frontend compilado (SPA)
# --------------------------------------------------------------------------
@app.get("/", defaults={"path": ""})
@app.get("/<path:path>")
def spa(path):
    if path.startswith("api/"):
        return jsonify(error="No encontrado"), 404
    if path and os.path.isfile(os.path.join(STATIC_DIR, path)):
        return send_from_directory(STATIC_DIR, path)
    if not os.path.isfile(os.path.join(STATIC_DIR, "index.html")):
        return "Frontend no compilado. Ejecuta `npm run build` en /frontend.", 503
    return send_from_directory(STATIC_DIR, "index.html")


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)), debug=False)
