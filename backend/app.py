"""Filmex Proxy - Backend (Flask + Playwright).

Endpoints:
  GET  /api/health   -> estado
  GET  /api/config   -> clave de TMDB (variable TMDB_API_KEY, leída en runtime)
  POST /api/extract  -> {"url": "<embed>"} devuelve el video
  GET  /api/proxy    -> reenvía playlists/segmentos con el Referer correcto
  GET  /api/watch    -> página mínima con reproductor (para "abrir en otra pestaña")
  /*                 -> frontend compilado (React) desde STATIC_DIR

Extractores:
  voe.sx            -> HTTP + decodificación del blob ofuscado (sin navegador) -> Playwright -> HTTP genérico
  streamwish.to /
  playnixes.com     -> Playwright (sigilo + clics + quitar overlay AdBlock) -> HTTP + Packer -> Playwright genérico
  cualquier otro    -> Playwright genérico -> HTTP genérico
"""
import base64
import codecs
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

# ALLOWED_HOSTS limita SOLO las URLs de embed que se piden a /api/extract.
# (Los CDN de video y los espejos a los que redirigen VOE/Streamwish cambian
#  constantemente, por eso el proxy y los redirects no usan esta lista.)
ALLOWED_HOSTS = [h.strip().lower() for h in os.environ.get("ALLOWED_HOSTS", "").split(",") if h.strip()]


def _env_hosts(name: str):
    return [h.strip().lower() for h in os.environ.get(name, "").split(",") if h.strip()]


VOE_HOSTS = ["voe.sx"] + _env_hosts("EXTRA_VOE_HOSTS")
STREAMWISH_HOSTS = [
    "streamwish.to", "streamwish.com", "playnixes.com",
    "awish.pro", "hlswish.com", "embedwish.com", "wishembed.pro", "playerwish.com",
] + _env_hosts("EXTRA_STREAMWISH_HOSTS")

# --------------------------------------------------------------------------
# Script anti-detección (cada bloque en try/catch para que uno no aborte al resto)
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

# Quita capas a pantalla completa (aviso "desactiva AdBlock", anuncios) que no contienen el reproductor.
REMOVE_OVERLAYS_JS = """
() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  let removed = 0;
  document.querySelectorAll('body *').forEach((el) => {
    try {
      const cs = getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'absolute') return;
      const r = el.getBoundingClientRect();
      const z = parseInt(cs.zIndex, 10) || 0;
      if (r.width >= vw * 0.85 && r.height >= vh * 0.85 && z >= 100 &&
          !el.querySelector('video, iframe, .jwplayer, .video-js, #vplayer')) {
        el.remove();
        removed++;
      }
    } catch (e) {}
  });
  try { document.documentElement.style.overflow = 'auto'; document.body.style.overflow = 'auto'; } catch (e) {}
  return removed;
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
JS_REDIRECT_RE = re.compile(
    r"(?:window\.|document\.|top\.)?location(?:\.href)?\s*=\s*['\"]([^'\"]+)['\"]"
    r"|location\.replace\(\s*['\"]([^'\"]+)['\"]", re.I)
TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.I | re.S)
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
def host_matches(host: str, domains) -> bool:
    return any(host == d or host.endswith("." + d) for d in domains)


def is_public_url(url: str, allowlist: bool = False) -> bool:
    try:
        parts = urlparse(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return False
        host = parts.hostname.lower()
        if allowlist and ALLOWED_HOSTS and not host_matches(host, ALLOWED_HOSTS):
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


def detect_provider(url: str) -> str:
    host = (urlparse(url).hostname or "").lower()
    if host_matches(host, VOE_HOSTS):
        return "voe"
    if host_matches(host, STREAMWISH_HOSTS):
        return "streamwish"
    return "generic"


# --------------------------------------------------------------------------
# Streamwish / Playnixes: Packer de Dean Edwards  eval(function(p,a,c,k,e,d){...})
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


def unpack_dean_edwards(text: str):
    """Desofusca todos los bloques 'packed' de un texto y devuelve la lista de scripts resultantes."""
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


unpack_packed = unpack_dean_edwards  # alias (nombre usado antes)


def scan_text(text: str, base: str):
    """Busca URLs .m3u8/.mp4 en texto plano y dentro de scripts 'packed'."""
    text = text.replace("\\/", "/").replace("\\u0026", "&").replace("&amp;", "&")
    chunks = [text] + [u.replace("\\/", "/") for u in unpack_dean_edwards(text)]
    urls = []
    for chunk in chunks:
        urls += TEXT_URL_RE.findall(chunk)
        urls += [urljoin(base, rel) for rel in REL_URL_RE.findall(chunk)]
    return uniq(urls)


# --------------------------------------------------------------------------
# VOE: blob ofuscado en el HTML -> JSON con la URL del m3u8
#   Variante clásica : Base64 -> invertir -> JSON  (clave "file")
#   Variante nueva   : ROT13 -> quitar basura -> Base64 -> desplazar -N -> invertir -> Base64 -> JSON
#                      (claves "source" / "direct_access_url")
# VOE cambia esto con frecuencia: se prueban varias combinaciones y se valida el resultado.
# --------------------------------------------------------------------------
VOE_KEYS = ("source", "file", "direct_access_url", "hls", "mp4", "url")
VOE_JUNK = ("@$", "^^", "~@", "%?", "*~", "!!", "#&")
JSON_SCRIPT_RE = re.compile(r"<script[^>]+type=[\"']application/json[\"'][^>]*>(.*?)</script>", re.I | re.S)
LET_BLOB_RE = re.compile(r"(?:let|var|const)\s+\w+\s*=\s*['\"]([^'\"\s]{40,})['\"]")
LONG_STR_RE = re.compile(r"['\"]([A-Za-z0-9+/=_\-~@$^%*!#&?]{120,})['\"]")


def _b64d(s: str) -> str:
    s = re.sub(r"[^A-Za-z0-9+/=_-]", "", s).replace("-", "+").replace("_", "/").rstrip("=")
    s += "=" * (-len(s) % 4)
    return base64.b64decode(s).decode("utf-8", "ignore")


def _remove_junk(s: str) -> str:
    for j in VOE_JUNK:
        s = s.replace(j, "")
    return s


def _voe_variants(raw: str):
    yield "b64>rev", lambda: _b64d(raw)[::-1]
    for use_rot13 in (True, False):
        for shift in range(1, 8):
            def variant(use_rot13=use_rot13, shift=shift):
                s = codecs.decode(raw, "rot_13") if use_rot13 else raw
                s = _b64d(_remove_junk(s))
                s = "".join(chr(ord(c) - shift) for c in s)
                return _b64d(s[::-1])
            yield f"{'rot13>' if use_rot13 else ''}junk>b64>shift{shift}>rev>b64", variant


def _loads_loose(s: str):
    try:
        return json.loads(s)
    except Exception:
        m = re.search(r"\{.*\}", s, re.S)
        if not m:
            raise
        return json.loads(m.group(0).replace("\\", ""))


def media_from_json(obj):
    out = []

    def walk(o, key=""):
        if isinstance(o, dict):
            for k, v in o.items():
                walk(v, k)
        elif isinstance(o, list):
            for v in o:
                walk(v, key)
        elif isinstance(o, str) and o.startswith(("http://", "https://", "//")):
            if key in VOE_KEYS or MEDIA_URL_RE.search(o):
                out.append("https:" + o if o.startswith("//") else o)

    walk(obj)
    return uniq(out)


def voe_decode_html(html: str, diag: dict):
    blobs, urls = [], []
    for m in JSON_SCRIPT_RE.finditer(html):
        txt = m.group(1).strip()
        try:
            data = json.loads(txt)
        except Exception:
            data = txt
        if isinstance(data, list):
            blobs += [x for x in data if isinstance(x, str)]
        elif isinstance(data, str):
            blobs.append(data)
        elif isinstance(data, dict):
            urls += media_from_json(data)
    blobs += LET_BLOB_RE.findall(html)
    blobs += sorted(LONG_STR_RE.findall(html), key=len, reverse=True)[:8]
    blobs = uniq(blobs)[:20]
    diag["blobs"] = len(blobs)

    for raw in blobs:
        for name, fn in _voe_variants(raw):
            try:
                found = media_from_json(_loads_loose(fn()))
            except Exception:
                continue
            if found:
                diag["decoder"] = name
                return uniq(urls + found)
    return urls


def find_media(html: str, base: str, diag: dict = None, voe_first: bool = False):
    """URLs de video dentro de un HTML: texto plano, JS 'packed' y blobs de VOE."""
    diag = diag if diag is not None else {}
    if voe_first:
        voe = voe_decode_html(html, diag)
        return uniq(voe + scan_text(html, base))
    plain = scan_text(html, base)
    return plain or voe_decode_html(html, diag)


def pick_best(candidates):
    clean = [c for c in candidates if not any(j in c.lower() for j in JUNK_HINTS)]
    pool = clean or candidates
    for c in pool:
        if ".m3u8" in c.lower():
            return c
    return pool[0] if pool else None


# --------------------------------------------------------------------------
# HTTP con headers de navegador (usado por VOE y por el respaldo)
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


def fetch_html(url: str, referer=None, hops: int = 3):
    """GET que además sigue redirecciones JavaScript simples (window.location = '...')."""
    cur, ref = url, referer
    body, status, final = "", 0, url
    for _ in range(hops + 1):
        r = safe_get(cur, browser_headers(ref))
        body, status, final = r.text, r.status_code, r.url
        r.close()
        if status < 400 and len(body) < 3000:
            m = JS_REDIRECT_RE.search(body)
            if m:
                nxt = urljoin(final, m.group(1) or m.group(2))
                if nxt != final:
                    cur, ref = nxt, final
                    continue
        break
    return body, final, status


def describe_page(html: str, status: int, final: str, diag: dict):
    diag.update(status=status, final_url=final)
    t = TITLE_RE.search(html)
    if t:
        diag["title"] = re.sub(r"\s+", " ", t.group(1)).strip()[:120]
    low = html.lower()
    if status in (403, 429, 503) and ("cloudflare" in low or "just a moment" in low):
        diag["cloudflare_blocked"] = True


# --------------------------------------------------------------------------
# Extractor VOE (HTTP + decodificación, sin navegador)
# --------------------------------------------------------------------------
def extract_voe(embed_url: str):
    diag: dict = {"engine": "http"}
    html, final, status = fetch_html(embed_url)
    describe_page(html, status, final, diag)
    diag["referer"] = final
    found = find_media(html, final, diag, voe_first=True)

    if not found and not diag.get("cloudflare_blocked"):  # a veces el reproductor real está en un iframe
        for src in re.findall(r"<iframe[^>]+src=[\"']([^\"']+)[\"']", html, re.I)[:3]:
            try:
                sub, sub_final, sub_status = fetch_html(urljoin(final, src), referer=final)
            except Exception:
                continue
            found = find_media(sub, sub_final, diag, voe_first=True)
            if found:
                diag["referer"] = sub_final
                break
    return found, diag


# --------------------------------------------------------------------------
# Playwright (genérico y perfil Streamwish/Playnixes)
# --------------------------------------------------------------------------
def launch_browser(p):
    try:  # "new headless" (Chromium completo): más difícil de detectar
        return p.chromium.launch(headless=True, channel="chromium", args=LAUNCH_ARGS)
    except Exception as e:  # noqa: BLE001
        app.logger.warning("channel=chromium no disponible (%s); usando headless shell", type(e).__name__)
        return p.chromium.launch(headless=True, args=LAUNCH_ARGS)


def is_cf_blocked(page) -> bool:
    try:
        return any(t in (page.title() or "").lower() for t in CF_TITLES)
    except Exception:
        return False


def click_center(page):
    vp = page.viewport_size or {"width": 1366, "height": 768}
    try:
        page.mouse.move(vp["width"] / 2 - 20, vp["height"] / 2 - 10, steps=8)
        page.mouse.click(vp["width"] / 2, vp["height"] / 2)
    except Exception:
        pass


def remove_overlays(page) -> int:
    total = 0
    for frame in page.frames:
        try:
            total += int(frame.evaluate(REMOVE_OVERLAYS_JS) or 0)
        except Exception:
            continue
    return total


def extract_with_playwright(embed_url: str, profile: str = "generic"):
    streamwish = profile == "streamwish"
    found: list = []
    diag: dict = {"engine": "playwright", "profile": profile}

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

            try:  # streamwish.to redirige a playnixes.com: goto sigue la redirección
                page.goto(embed_url, wait_until="domcontentloaded", timeout=45000)
            except PWTimeout:
                diag["goto"] = "timeout (se continúa con lo cargado)"

            # 1) Espera fija para que Cloudflare valide el navegador
            page.wait_for_timeout(CF_WAIT_MS)

            # 2) Verificar y registrar que el sigilo funciona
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
                if page.url.startswith("http"):
                    diag["referer"] = page.url  # URL final tras las redirecciones
            except Exception:
                pass

            # 3) Clics en el centro. En Streamwish/Playnixes primero se elimina la capa del aviso de AdBlock
            #    para que el clic llegue al reproductor; el primer clic suele abrir un pop-up (se cierra solo)
            #    y el siguiente inicia la reproducción.
            clicks = 5 if streamwish else 3
            removed = 0
            for _ in range(clicks):
                if found:
                    break
                if streamwish:
                    removed += remove_overlays(page)
                click_center(page)
                page.wait_for_timeout(2500)
            if streamwish:
                diag["overlays_removed"] = removed

            # 4) Botones de play conocidos dentro de cada frame
            if not found:
                for frame in page.frames:
                    for sel in PLAY_SELECTORS:
                        try:
                            frame.locator(sel).first.click(timeout=1500, force=True)
                            break
                        except Exception:
                            continue
                page.wait_for_timeout(5000)

            # 5) Último recurso: HTML/JS de cada frame (incluye Packer de Dean Edwards y blobs de VOE)
            if not found:
                for frame in page.frames:
                    try:
                        for u in find_media(frame.content(), frame.url or embed_url, diag):
                            remember(u, force=True)
                    except Exception:
                        continue
        finally:
            browser.close()

    return uniq(found), diag


def extract_streamwish(embed_url: str):
    return extract_with_playwright(embed_url, profile="streamwish")


def extract_generic_playwright(embed_url: str):
    return extract_with_playwright(embed_url, profile="generic")


# --------------------------------------------------------------------------
# Respaldo genérico: petición HTTP simple + Packer / VOE
# --------------------------------------------------------------------------
def extract_with_http(embed_url: str):
    found: list = []
    diag: dict = {"engine": "http"}
    queue = [(embed_url, None)]
    seen = set()

    while queue and len(seen) < 4:
        url, ref = queue.pop(0)
        if url in seen:
            continue
        seen.add(url)
        try:
            body, final, status = fetch_html(url, referer=ref)
        except Exception as e:  # noqa: BLE001
            diag.setdefault("errors", []).append(type(e).__name__)
            continue
        if url == embed_url:
            describe_page(body, status, final, diag)
            diag["referer"] = final
        elif status in (403, 429, 503):
            continue

        found += find_media(body, final, diag)
        if found:
            if url != embed_url:
                diag["referer"] = final
            break
        for src in re.findall(r"<iframe[^>]+src=[\"']([^\"']+)[\"']", body, re.I):
            queue.append((urljoin(final, src), final))

    return uniq(found), diag


# --------------------------------------------------------------------------
# Orquestador: elige extractores según el dominio y cae al método genérico
# --------------------------------------------------------------------------
def extractors_for(provider: str):
    # (nombre, función, usa_navegador)
    if provider == "voe":
        return [("voe", extract_voe, False),
                ("playwright", extract_generic_playwright, True),
                ("http", extract_with_http, False)]
    if provider == "streamwish":
        return [("streamwish", extract_streamwish, True),
                ("http", extract_with_http, False),
                ("playwright", extract_generic_playwright, True)]
    return [("playwright", extract_generic_playwright, True),
            ("http", extract_with_http, False)]


def extract_video(embed_url: str) -> dict:
    provider = detect_provider(embed_url)
    attempts: list = []
    candidates, best, method, referer = [], None, None, embed_url
    browser_blocked = False

    for name, fn, uses_browser in extractors_for(provider):
        if uses_browser and browser_blocked:
            attempts.append({"method": name, "skipped": "Cloudflare ya bloqueó al navegador en este intento"})
            continue
        try:
            urls, d = fn(embed_url)
        except Exception as e:  # noqa: BLE001
            app.logger.warning("%s falló: %s: %s", name, type(e).__name__, e)
            attempts.append({"method": name, "error": type(e).__name__})
            continue
        d["method"] = name
        d["found"] = len(urls)
        attempts.append(d)
        if uses_browser and d.get("cloudflare_blocked"):
            browser_blocked = True
        best = pick_best(urls)
        if best:
            candidates, method = urls, name
            referer = d.get("referer") or embed_url
            break

    diag = {"provider": provider, "attempts": attempts}
    if not best:
        blocked = any(a.get("cloudflare_blocked") for a in attempts)
        voe_blobs = next((a.get("blobs", 0) for a in attempts if a.get("method") == "voe"), None)
        if blocked:
            msg = "Cloudflare bloqueó la sesión (la IP del servidor puede estar marcada)."
        elif provider == "voe" and voe_blobs is not None:
            msg = ("No se pudo decodificar el video de VOE: la página no devolvió datos o VOE cambió su ofuscación. "
                   "Revisa el diagnóstico (título de la página y blobs encontrados).")
        else:
            msg = "El reproductor no cargó el video: comprueba que el enlace abra en tu navegador."
        raise ExtractError("No se encontró ningún video. " + msg, diag)

    kind = "hls" if ".m3u8" in best.lower() else "mp4"
    return {
        "url": best,
        "kind": kind,
        "method": method,
        "provider": provider,
        "referer": referer,
        "proxy_url": proxy_url(best, referer),
        "watch_url": "/api/watch?u=%s&r=%s&k=%s" % (quote(best, safe=""), quote(referer, safe=""), kind),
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
    if not is_public_url(url, allowlist=True):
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
