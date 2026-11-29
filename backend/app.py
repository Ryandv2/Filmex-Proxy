"""Filmex Proxy - Backend (Flask + Playwright).

Endpoints:
  GET  /api/health   -> estado
  GET  /api/config   -> clave de TMDB (variable TMDB_API_KEY, leída en runtime)
  POST /api/extract  -> {"url": "<embed>"} devuelve el video (Playwright + respaldo HTTP)
  GET  /api/proxy    -> reenvía playlists/segmentos con el Referer correcto
  GET  /api/watch    -> página mínima con reproductor (para "abrir en otra pestaña")
  /*                 -> frontend compilado (React) desde STATIC_DIR
"""
import ipaddress
import json
import os
import re
import socket
import threading
import time
from urllib.parse import quote, urljoin, urlparse

import requests
from flask import Flask, Response, jsonify, request, send_from_directory, stream_with_context
from playwright.sync_api import TimeoutError as PWTimeout
from playwright.sync_api import sync_playwright
from playwright_stealth import stealth_sync

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.environ.get("STATIC_DIR") or os.path.join(BASE_DIR, "..", "frontend", "dist")

app = Flask(__name__, static_folder=None)

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
SEC_CH_UA = '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"'

CF_WAIT_MS = 15000          # espera fija para que Cloudflare valide el navegador
CACHE_TTL = 600
CACHE: dict = {}
EXTRACT_LOCK = threading.Semaphore(1)
ALLOWED_HOSTS = [h.strip().lower() for h in os.environ.get("ALLOWED_HOSTS", "").split(",") if h.strip()]

# --------------------------------------------------------------------------
# Script anti-detección. Cada bloque va en try/catch: si uno falla (por ejemplo
# porque playwright-stealth ya redefinió esa propiedad) NO se aborta el resto.
# --------------------------------------------------------------------------
STEALTH_JS = r"""
(() => {
  const safe = (fn) => { try { fn(); } catch (e) {} };
  const def = (obj, prop, getter) =>
    safe(() => Object.defineProperty(obj, prop, { get: getter, configurable: true }));

  safe(() => { delete Object.getPrototypeOf(navigator).webdriver; });
  def(navigator, 'webdriver', () => undefined);
  def(navigator, 'languages', () => ['es-ES', 'es', 'en-US', 'en']);
  def(navigator, 'hardwareConcurrency', () => 8);
  def(navigator, 'deviceMemory', () => 8);
  def(navigator, 'plugins', () => [
    { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    { name: 'Chromium PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    { name: 'Microsoft Edge PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
    { name: 'WebKit built-in PDF', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
  ]);

  safe(() => { window.chrome = window.chrome || { runtime: {}, app: {}, csi: () => {}, loadTimes: () => {} }; });
  def(window, 'outerWidth', () => window.innerWidth);
  def(window, 'outerHeight', () => window.innerHeight + 85);

  safe(() => {
    const q = window.navigator.permissions.query.bind(window.navigator.permissions);
    window.navigator.permissions.query = (p) =>
      p && p.name === 'notifications' ? Promise.resolve({ state: Notification.permission }) : q(p);
  });

  // WebGL falso: GPU "real" en lugar de SwiftShader/llvmpipe
  const spoofWebGL = (proto) => safe(() => {
    const orig = proto.getParameter;
    proto.getParameter = function (param) {
      if (param === 37445) return 'Google Inc. (Intel)';
      if (param === 37446) return 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)';
      return orig.call(this, param);
    };
  });
  spoofWebGL(window.WebGLRenderingContext && WebGLRenderingContext.prototype);
  spoofWebGL(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype);
})();
"""

STEALTH_REPORT_JS = """
() => {
  let gl = 'n/a';
  try {
    const g = document.createElement('canvas').getContext('webgl');
    const e = g.getExtension('WEBGL_debug_renderer_info');
    gl = g.getParameter(e.UNMASKED_RENDERER_WEBGL);
  } catch (err) {}
  return {
    webdriver: String(navigator.webdriver),
    plugins: navigator.plugins.length,
    languages: navigator.languages,
    webgl: gl,
    headless_ua: /Headless/i.test(navigator.userAgent),
  };
}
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
REL_URL_RE = re.compile(r"[\"'](/[^\"'\s<>\\]+?\.(?:m3u8|mp4)[^\"'\s<>\\]*)[\"']", re.I)
PACKED_RE = re.compile(r"\}\('(.*?)',\s*(\d+)\s*,\s*(\d+)\s*,\s*'(.*?)'\.split\('\|'\)", re.S)
JUNK_HINTS = ("thumb", "sprite", "preview", "poster", "/ads/", "doubleclick")
PLAY_SELECTORS = [".jw-icon-display", ".vjs-big-play-button", "button[aria-label='Play']",
                  ".play-button", "#player", "video"]
CF_TITLES = ("just a moment", "attention required", "un momento", "checking your browser")


class ExtractError(Exception):
    def __init__(self, message, diag=None):
        super().__init__(message)
        self.diag = diag or {}


# --------------------------------------------------------------------------
# Seguridad (anti-SSRF)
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


def uniq(items):
    seen, out = set(), []
    for i in items:
        if i not in seen:
            seen.add(i)
            out.append(i)
    return out


# --------------------------------------------------------------------------
# Búsqueda de URLs de video dentro de texto (incluye JS "packed" de Streamwish)
# --------------------------------------------------------------------------
_DIGITS = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"


def _to_base(n: int, base: int) -> str:
    if n == 0:
        return "0"
    s = ""
    while n:
        s = _DIGITS[n % base] + s
        n //= base
    return s


def unpack_packed(text: str):
    """Desempaqueta bloques eval(function(p,a,c,k,e,d){...}) (Dean Edwards)."""
    results = []
    for m in PACKED_RE.finditer(text):
        payload, radix, count, words = m.group(1), int(m.group(2)), int(m.group(3)), m.group(4).split("|")
        if radix < 2 or radix > 62:
            continue
        table = {}
        for i in range(count):
            key = _to_base(i, radix)
            table[key] = words[i] if i < len(words) and words[i] else key
        payload = payload.replace("\\'", "'").replace("\\\\", "\\")
        results.append(re.sub(r"\b\w+\b", lambda x: table.get(x.group(0), x.group(0)), payload))
    return results


def scan_text(text: str, base: str):
    text = text.replace("\\/", "/").replace("\\u0026", "&").replace("&amp;", "&")
    chunks = [text] + [u.replace("\\/", "/") for u in unpack_packed(text)]
    urls = []
    for chunk in chunks:
        urls += TEXT_URL_RE.findall(chunk)
        urls += [urljoin(base, rel) for rel in REL_URL_RE.findall(chunk)]
    return uniq(urls)


def pick_best(candidates):
    clean = [c for c in candidates if not any(j in c.lower() for j in JUNK_HINTS)]
    pool = clean or candidates
    for c in pool:
        if ".m3u8" in c.lower():
            return c
    return pool[0] if pool else None


# --------------------------------------------------------------------------
# Método 1: Playwright
# --------------------------------------------------------------------------
def launch_browser(p):
    try:  # modo "new headless" (Chromium completo): más difícil de detectar
        return p.chromium.launch(headless=True, channel="chromium", args=LAUNCH_ARGS)
    except Exception as e:  # noqa: BLE001
        app.logger.warning("channel=chromium no disponible (%s); usando headless shell", type(e).__name__)
        return p.chromium.launch(headless=True, args=LAUNCH_ARGS)


def is_cf_blocked(page) -> bool:
    try:
        title = (page.title() or "").lower()
        return any(t in title for t in CF_TITLES)
    except Exception:
        return False


def click_center(page):
    vp = page.viewport_size or {"width": 1366, "height": 768}
    try:
        page.mouse.move(vp["width"] / 2 - 20, vp["height"] / 2 - 10, steps=8)
        page.mouse.click(vp["width"] / 2, vp["height"] / 2)
    except Exception:
        pass


def extract_with_playwright(embed_url: str):
    found: list = []
    diag: dict = {}

    def remember(u: str, force: bool = False):
        if u and u not in found and (force or MEDIA_URL_RE.search(u)):
            found.append(u)

    def on_response(resp):
        remember(resp.url)
        try:
            ct = resp.headers.get("content-type", "").lower()
            if "mpegurl" in ct or ct.startswith("video/mp4"):
                remember(resp.url, force=True)
        except Exception:
            pass

    with sync_playwright() as p:
        browser = launch_browser(p)
        try:
            context = browser.new_context(
                user_agent=USER_AGENT,
                viewport={"width": 1366, "height": 768},
                locale="es-ES",
                timezone_id="America/Lima",
                extra_http_headers={
                    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
                    "sec-ch-ua": SEC_CH_UA,
                    "sec-ch-ua-mobile": "?0",
                    "sec-ch-ua-platform": '"Windows"',
                },
            )
            context.add_init_script(STEALTH_JS)
            context.on("request", lambda r: remember(r.url))
            context.on("response", on_response)

            page = context.new_page()
            stealth_sync(page)

            def close_popup(pg):  # los anuncios emergentes se cierran solos
                try:
                    if pg is not page:
                        pg.close()
                except Exception:
                    pass

            context.on("page", close_popup)

            try:
                page.goto(embed_url, wait_until="domcontentloaded", timeout=45000)
            except PWTimeout:
                diag["goto"] = "timeout (se continúa con lo cargado)"

            # 1) Espera fija para que Cloudflare valide el navegador
            page.wait_for_timeout(CF_WAIT_MS)

            # 2) Verificar que el sigilo funciona y registrarlo
            try:
                diag["stealth"] = page.evaluate(STEALTH_REPORT_JS)
            except Exception:
                diag["stealth"] = "no se pudo evaluar"
            app.logger.info("Stealth: %s", diag["stealth"])

            blocked = is_cf_blocked(page)
            if blocked:
                page.wait_for_timeout(10000)
                blocked = is_cf_blocked(page)
            diag["cloudflare_blocked"] = blocked
            try:
                diag["title"] = page.title()
            except Exception:
                pass

            # 3) Clics en el centro (el primero suele disparar un pop-up, el segundo el Play)
            for _ in range(3):
                if found:
                    break
                click_center(page)
                page.wait_for_timeout(2500)

            # 4) Clic en los botones de play conocidos dentro de cada frame
            if not found:
                for frame in page.frames:
                    for sel in PLAY_SELECTORS:
                        try:
                            frame.locator(sel).first.click(timeout=1500, force=True)
                            break
                        except Exception:
                            continue
                page.wait_for_timeout(5000)

            # 5) Último recurso: buscar la URL en el HTML/JS de cada frame
            if not found:
                for frame in page.frames:
                    try:
                        for u in scan_text(frame.content(), frame.url or embed_url):
                            remember(u, force=True)
                    except Exception:
                        continue
        finally:
            browser.close()

    return uniq(found), diag


# --------------------------------------------------------------------------
# Método 2 (respaldo): petición HTTP simple con headers de navegador
# --------------------------------------------------------------------------
def browser_headers(referer=None) -> dict:
    h = {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
        "Accept-Encoding": "gzip, deflate",
        "Upgrade-Insecure-Requests": "1",
        "Sec-Fetch-Dest": "iframe" if referer else "document",
        "Sec-Fetch-Mode": "navigate",
        "Sec-Fetch-Site": "cross-site" if referer else "none",
        "sec-ch-ua": SEC_CH_UA,
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
    }
    if referer:
        h["Referer"] = referer
    return h


def extract_with_http(embed_url: str):
    found: list = []
    diag: dict = {}
    queue = [(embed_url, None)]
    seen = set()

    while queue and len(seen) < 4:
        url, ref = queue.pop(0)
        if url in seen:
            continue
        seen.add(url)
        try:
            r = safe_get(url, browser_headers(ref))
            body, status, final = r.text, r.status_code, r.url
            r.close()
        except Exception as e:  # noqa: BLE001
            diag.setdefault("errors", []).append(type(e).__name__)
            continue

        if url == embed_url:
            diag["status"] = status
        low = body.lower()
        if status in (403, 429, 503) and ("cloudflare" in low or "just a moment" in low):
            diag["cloudflare_blocked"] = True
            continue

        found += scan_text(body, final)
        if found:
            break
        for src in re.findall(r"<iframe[^>]+src=[\"']([^\"']+)[\"']", body, re.I):
            queue.append((urljoin(final, src), final))

    return uniq(found), diag


# --------------------------------------------------------------------------
# Orquestador
# --------------------------------------------------------------------------
def extract_video(embed_url: str) -> dict:
    candidates, diag, method = [], {}, None

    try:
        candidates, diag = extract_with_playwright(embed_url)
        method = "playwright"
    except Exception as e:  # noqa: BLE001
        app.logger.warning("Playwright falló: %s: %s", type(e).__name__, e)
        diag["playwright_error"] = type(e).__name__

    if not pick_best(candidates):
        app.logger.info("Probando respaldo HTTP…")
        try:
            candidates, http_diag = extract_with_http(embed_url)
            diag["http"] = http_diag
            if candidates:
                method = "http"
        except Exception as e:  # noqa: BLE001
            diag["http"] = {"errors": [type(e).__name__]}

    best = pick_best(candidates)
    if not best:
        blocked = diag.get("cloudflare_blocked") or (diag.get("http") or {}).get("cloudflare_blocked")
        msg = "No se encontró ningún video. "
        msg += ("Cloudflare bloqueó la sesión (la IP del servidor puede estar marcada)."
                if blocked else "El reproductor no cargó el video: comprueba que el enlace abra en tu navegador.")
        raise ExtractError(msg, diag)

    kind = "hls" if ".m3u8" in best.lower() else "mp4"
    return {
        "url": best,
        "kind": kind,
        "method": method,
        "referer": embed_url,
        "proxy_url": proxy_url(best, embed_url),
        "watch_url": "/api/watch?u=%s&r=%s&k=%s" % (quote(best, safe=""), quote(embed_url, safe=""), kind),
        "candidates": candidates[:10],
        "diagnostics": diag,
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
        return jsonify(ok=False, error=str(e), diagnostics=e.diag), 404
    except Exception as e:  # noqa: BLE001
        app.logger.exception("Fallo en la extracción")
        return jsonify(ok=False, error=f"Error inesperado: {type(e).__name__}"), 502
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


WATCH_HTML = """<!doctype html><html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Filmex</title>
<style>html,body{margin:0;height:100%;background:#000}video{width:100%;height:100%;outline:0}</style></head>
<body><video id="v" controls autoplay playsinline></video>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js"></script>
<script>
var src=__SRC__,kind=__KIND__,v=document.getElementById('v');
if(kind==='hls'&&window.Hls&&Hls.isSupported()){var h=new Hls();h.loadSource(src);h.attachMedia(v);}
else{v.src=src;}
</script></body></html>"""


@app.get("/api/watch")
def watch():
    u = request.args.get("u", "")
    r = request.args.get("r", "")
    kind = "hls" if request.args.get("k") == "hls" else "mp4"
    if not is_public_url(u):
        return jsonify(error="URL no permitida"), 400
    js = lambda v: json.dumps(v).replace("<", "\\u003c")  # noqa: E731
    html = WATCH_HTML.replace("__SRC__", js(proxy_url(u, r))).replace("__KIND__", js(kind))
    return Response(html, mimetype="text/html")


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
