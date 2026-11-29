import { FormEvent, RefObject, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';

const IMG = 'https://image.tmdb.org/t/p';
const EXTRACT_SECONDS = 30;

type Movie = {
  id: number;
  title: string;
  year: string;
  rating: number;
  overview: string;
  poster: string | null;
  backdrop: string | null;
  logo: string | null;
};

type Video = {
  url: string;
  kind: 'hls' | 'mp4';
  proxy_url: string;
  watch_url: string;
  referer: string;
  method?: string;
};

// ------------------------------------------------------------------ TMDB
async function tmdb(path: string, key: string, params: Record<string, string> = {}) {
  const isToken = key.length > 40; // token v4 (Bearer) o API key v3
  const qs = new URLSearchParams({ language: 'es-ES', ...params });
  if (!isToken) qs.set('api_key', key);
  const res = await fetch(`https://api.themoviedb.org/3${path}?${qs}`, {
    headers: isToken ? { Authorization: `Bearer ${key}` } : undefined,
  });
  if (!res.ok) throw new Error('TMDB respondió con un error. Revisa la clave TMDB_API_KEY.');
  return res.json();
}

async function findMovie(query: string, key: string): Promise<Movie | null> {
  const search = await tmdb('/search/movie', key, { query });
  const m = search.results?.[0];
  if (!m) return null;

  const images = await tmdb(`/movie/${m.id}/images`, key, { include_image_language: 'es,en,null' });
  const logos: any[] = images.logos ?? [];
  const logo = logos.find((l) => l.iso_639_1 === 'es') ?? logos.find((l) => l.iso_639_1 === 'en') ?? logos[0];

  return {
    id: m.id,
    title: m.title,
    year: (m.release_date ?? '').slice(0, 4),
    rating: Math.round((m.vote_average ?? 0) * 10) / 10,
    overview: m.overview ?? '',
    poster: m.poster_path ?? null,
    backdrop: m.backdrop_path ?? images.backdrops?.[0]?.file_path ?? null,
    logo: logo?.file_path ?? null,
  };
}

// ------------------------------------------------------------------ Escenario (reproductor)
type StageProps = {
  movie: Movie | null;
  video: Video | null;
  extracting: boolean;
  elapsed: number;
  videoRef: RefObject<HTMLVideoElement>;
};

function Stage({ movie, video, extracting, elapsed, videoRef }: StageProps) {
  const [paused, setPaused] = useState(true);
  const [playerError, setPlayerError] = useState('');
  const progress = Math.min(95, Math.round((elapsed / EXTRACT_SECONDS) * 100));

  useEffect(() => {
    const el = videoRef.current;
    setPaused(true);
    setPlayerError('');
    if (!el || !video) return;

    let hls: Hls | undefined;
    let retries = 0;
    if (video.kind === 'hls' && Hls.isSupported()) {
      hls = new Hls({ enableWorker: true });
      hls.loadSource(video.proxy_url);
      hls.attachMedia(el);
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && retries++ < 3) hls?.startLoad();
        else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && retries++ < 3) hls?.recoverMediaError();
        else {
          setPlayerError('No se pudo reproducir este video. Prueba con "Abrir en otra pestaña".');
          hls?.destroy();
        }
      });
    } else {
      el.src = video.proxy_url; // mp4, o HLS nativo (Safari)
    }
    return () => hls?.destroy();
  }, [video, videoRef]);

  const showLogo = !video || paused;

  return (
    <div className="relative aspect-video w-full overflow-hidden rounded-2xl bg-black ring-1 ring-white/10">
      {/* Fondo: backdrop de TMDB hasta que haya video */}
      {movie?.backdrop && !video && (
        <img src={`${IMG}/w1280${movie.backdrop}`} alt="" className="absolute inset-0 h-full w-full object-cover" />
      )}

      <video
        ref={videoRef}
        controls
        playsInline
        poster={movie?.backdrop ? `${IMG}/w1280${movie.backdrop}` : undefined}
        onPlay={() => setPaused(false)}
        onPause={() => setPaused(true)}
        onEnded={() => setPaused(true)}
        className={`absolute inset-0 h-full w-full bg-black object-contain ${video ? '' : 'hidden'}`}
      />

      {/* Logo centrado mientras está en pausa */}
      {showLogo && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-gradient-to-t from-black/70 via-black/25 to-black/40 px-8 pb-10">
          {movie?.logo ? (
            <img
              src={`${IMG}/w500${movie.logo}`}
              alt={movie.title}
              className="max-h-[45%] w-auto max-w-[60%] object-contain drop-shadow-[0_6px_18px_rgba(0,0,0,0.7)]"
            />
          ) : (
            movie && <h2 className="text-center font-display text-5xl leading-none sm:text-6xl">{movie.title}</h2>
          )}
        </div>
      )}

      {/* Estado */}
      {extracting && (
        <div className="absolute inset-x-0 bottom-0 bg-black/70 px-5 py-4" role="status">
          <div className="h-1.5 overflow-hidden rounded bg-white/15">
            <div
              className="h-full bg-[#00e599] transition-[width] duration-1000 ease-linear"
              style={{ width: `${progress}%` }}
            />
          </div>
          <p className="mt-2 text-xs text-zinc-300 sm:text-sm">
            Validando el navegador con Cloudflare… unos {EXTRACT_SECONDS} segundos ({elapsed}s)
          </p>
        </div>
      )}
      {!extracting && !video && (
        <p className="absolute inset-x-0 bottom-4 text-center text-xs text-zinc-300 sm:text-sm">
          Pega la URL del proveedor y pulsa LIMPIAR URL para cargar el video.
        </p>
      )}
      {playerError && (
        <p role="alert" className="absolute inset-x-0 bottom-0 bg-red-950/80 px-4 py-3 text-center text-sm text-red-200">
          {playerError}
        </p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ App
export default function App() {
  const [tmdbKey, setTmdbKey] = useState<string>(import.meta.env.VITE_TMDB_API_KEY ?? '');
  const [movieName, setMovieName] = useState('');
  const [providerUrl, setProviderUrl] = useState('');

  const [movie, setMovie] = useState<Movie | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');

  const [extracting, setExtracting] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [video, setVideo] = useState<Video | null>(null);
  const [extractError, setExtractError] = useState('');
  const [diagnostics, setDiagnostics] = useState('');
  const [copied, setCopied] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const searchId = useRef(0);

  // La clave de TMDB se lee en runtime desde el backend (variable TMDB_API_KEY en Render)
  useEffect(() => {
    fetch('/api/config')
      .then((r) => r.json())
      .then((c) => c.tmdbKey && setTmdbKey(c.tmdbKey))
      .catch(() => {});
  }, []);

  // Búsqueda en TMDB mientras se escribe (con retardo de 600 ms)
  useEffect(() => {
    const q = movieName.trim();
    const id = ++searchId.current;
    setSearchError('');
    if (q.length < 2) {
      setSearching(false);
      if (!q) setMovie(null);
      return;
    }
    if (!tmdbKey) {
      setSearchError('Falta la clave de TMDB (variable TMDB_API_KEY).');
      return;
    }
    const timer = setTimeout(async () => {
      setSearching(true);
      try {
        const found = await findMovie(q, tmdbKey);
        if (id !== searchId.current) return;
        if (found) setMovie(found);
        else setSearchError('No encontramos esa película en TMDB.');
      } catch (err) {
        if (id === searchId.current) setSearchError((err as Error).message);
      } finally {
        if (id === searchId.current) setSearching(false);
      }
    }, 600);
    return () => clearTimeout(timer);
  }, [movieName, tmdbKey]);

  // Contador mientras se extrae
  useEffect(() => {
    if (!extracting) return;
    setElapsed(0);
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [extracting]);

  async function onExtract(e: FormEvent) {
    e.preventDefault();
    let url = providerUrl.trim();
    if (!url) return setExtractError('Pega la URL del proveedor.');
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;

    setExtracting(true);
    setExtractError('');
    setDiagnostics('');
    setVideo(null);
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 170000);
    try {
      const res = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
        signal: ctrl.signal,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        if (data.diagnostics) setDiagnostics(JSON.stringify(data.diagnostics, null, 2));
        throw new Error(data.error ?? 'No se pudo extraer el video.');
      }
      setVideo(data.video);
    } catch (err) {
      setExtractError(
        (err as Error).name === 'AbortError' ? 'La extracción tardó demasiado. Inténtalo de nuevo.' : (err as Error).message,
      );
    } finally {
      clearTimeout(timeout);
      setExtracting(false);
    }
  }

  function play() {
    videoRef.current?.play().catch(() => {});
  }

  async function copyLink() {
    if (!video) return;
    const link = new URL(video.proxy_url, window.location.origin).toString();
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      window.prompt('Copia el enlace:', link);
    }
  }

  function openInTab() {
    if (video) window.open(video.watch_url, '_blank', 'noopener');
  }

  const showResults = Boolean(movie || video || extracting);
  const ghost =
    'rounded-xl border border-white/10 bg-white/10 px-5 py-3 text-sm font-bold tracking-wide transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40';

  return (
    <div className="relative min-h-screen overflow-x-hidden bg-[#0f111a] px-4 py-10 sm:py-16">
      {/* Fondo ambiental con el backdrop de la película */}
      <div aria-hidden className="pointer-events-none fixed inset-0">
        {movie?.backdrop && (
          <img
            key={movie.id}
            src={`${IMG}/w1280${movie.backdrop}`}
            alt=""
            className="h-full w-full scale-110 object-cover opacity-30 blur-2xl"
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-b from-[#0f111a]/50 via-[#0f111a]/80 to-[#0f111a]" />
      </div>

      <main className="relative mx-auto w-full max-w-5xl rounded-3xl border border-white/10 bg-white/[0.04] p-6 shadow-[0_20px_80px_rgba(0,0,0,0.55)] backdrop-blur-xl sm:p-10">
        <header className="text-center">
          <h1 className="font-display text-6xl leading-none tracking-wide sm:text-7xl">
            <span className="text-white">Filmex</span>
            <span className="text-[#00e599]">Proxy</span>
          </h1>
          <p className="mt-3 text-sm text-zinc-400">Extrae el enlace directo del video y reprodúcelo aquí mismo.</p>
        </header>

        <form onSubmit={onExtract} className="mt-9 space-y-5">
          <div>
            <label htmlFor="movie" className="mb-2 block text-xs font-bold tracking-widest text-zinc-400">
              NOMBRE DE LA PELÍCULA
            </label>
            <div className="relative">
              <input
                id="movie"
                type="text"
                value={movieName}
                onChange={(e) => setMovieName(e.target.value)}
                placeholder="Ej. Interstellar"
                autoComplete="off"
                className="w-full rounded-xl border border-white/10 bg-black/40 px-4 py-3.5 text-base placeholder:text-zinc-500 focus:border-[#00e599]/60 focus:outline-none focus:ring-2 focus:ring-[#00e599]/30"
              />
              {searching && (
                <span className="absolute right-4 top-1/2 -translate-y-1/2 text-xs text-zinc-500">Buscando…</span>
              )}
            </div>
            {searchError && (
              <p role="alert" className="mt-2 text-sm text-amber-400">
                {searchError}
              </p>
            )}
          </div>

          <div>
            <label htmlFor="provider" className="mb-2 block text-xs font-bold tracking-widest text-zinc-400">
              URL DEL PROVEEDOR
            </label>
            <input
              id="provider"
              type="text"
              value={providerUrl}
              onChange={(e) => setProviderUrl(e.target.value)}
              placeholder="https://streamwish.to/e/…"
              autoComplete="off"
              spellCheck={false}
              className="w-full rounded-xl border border-white/10 bg-black/40 px-4 py-3.5 text-base placeholder:text-zinc-500 focus:border-[#00e599]/60 focus:outline-none focus:ring-2 focus:ring-[#00e599]/30"
            />
          </div>

          <button
            type="submit"
            disabled={extracting}
            className="w-full rounded-xl bg-[#00e599] px-6 py-4 text-sm font-bold tracking-widest text-black shadow-[0_0_30px_rgba(0,229,153,0.25)] transition hover:brightness-110 disabled:opacity-60"
          >
            {extracting ? 'PROCESANDO…' : 'LIMPIAR URL'}
          </button>
        </form>

        {extractError && (
          <div role="alert" className="mt-5 rounded-xl border border-red-500/30 bg-red-950/40 p-4 text-sm text-red-200">
            <p>{extractError}</p>
            {diagnostics && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-red-300/80">Ver diagnóstico</summary>
                <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap text-xs text-red-200/80">{diagnostics}</pre>
              </details>
            )}
          </div>
        )}

        {showResults && (
          <section className="mt-9" aria-label="Resultados">
            <Stage movie={movie} video={video} extracting={extracting} elapsed={elapsed} videoRef={videoRef} />

            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <button type="button" onClick={play} disabled={!video} className="rounded-xl bg-white px-5 py-3 text-sm font-bold tracking-wide text-black transition hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40">
                REPRODUCIR
              </button>
              <button type="button" onClick={copyLink} disabled={!video} className={ghost}>
                {copied ? 'ENLACE COPIADO' : 'COPIAR ENLACE'}
              </button>
              <button type="button" onClick={openInTab} disabled={!video} className={ghost}>
                ABRIR EN OTRA PESTAÑA
              </button>
            </div>

            {movie && (
              <article className="mt-8 flex gap-5">
                {movie.poster && (
                  <img
                    src={`${IMG}/w342${movie.poster}`}
                    alt={`Portada de ${movie.title}`}
                    className="hidden w-36 flex-none self-start rounded-xl shadow-xl ring-1 ring-white/10 sm:block"
                  />
                )}
                <div className="min-w-0">
                  <h2 className="text-2xl font-bold">{movie.title}</h2>
                  <p className="mt-1 flex items-center gap-3 text-sm text-zinc-400">
                    {movie.year && <span>{movie.year}</span>}
                    {movie.rating > 0 && <span className="font-bold text-[#00e599]">{movie.rating} / 10</span>}
                  </p>
                  <p className="mt-3 max-w-2xl text-sm leading-relaxed text-zinc-300">
                    {movie.overview || 'Sin sinopsis disponible.'}
                  </p>
                </div>
              </article>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
