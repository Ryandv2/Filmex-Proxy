import { FormEvent, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';

const IMG = 'https://image.tmdb.org/t/p';
const EXTRACT_SECONDS = 22; // 15 s de espera fija + navegación

type Movie = {
  id: number;
  title: string;
  year: string;
  rating: number;
  overview: string;
  backdrop: string | null;
  logo: string | null;
};

type Video = { url: string; kind: 'hls' | 'mp4'; proxy_url: string; referer: string };

// ---------------------------------------------------------------- TMDB
async function tmdb(path: string, key: string, params: Record<string, string> = {}) {
  const isToken = key.length > 40; // token v4 (Bearer) o API key v3
  const qs = new URLSearchParams({ language: 'es-ES', ...params });
  if (!isToken) qs.set('api_key', key);
  const res = await fetch(`https://api.themoviedb.org/3${path}?${qs}`, {
    headers: isToken ? { Authorization: `Bearer ${key}` } : undefined,
  });
  if (!res.ok) throw new Error('TMDB respondió con un error. Revisa tu clave.');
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
    overview: m.overview,
    backdrop: m.backdrop_path ?? images.backdrops?.[0]?.file_path ?? null,
    logo: logo?.file_path ?? null,
  };
}

// ---------------------------------------------------------------- Player
function Player({ video }: { video: Video }) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let hls: Hls | undefined;
    if (video.kind === 'hls' && Hls.isSupported()) {
      hls = new Hls();
      hls.loadSource(video.proxy_url);
      hls.attachMedia(el);
    } else {
      el.src = video.proxy_url;
    }
    return () => hls?.destroy();
  }, [video]);

  return <video ref={ref} controls playsInline className="aspect-video w-full rounded-md bg-black" />;
}

// ---------------------------------------------------------------- App
export default function App() {
  const [tmdbKey, setTmdbKey] = useState<string>(import.meta.env.VITE_TMDB_API_KEY ?? '');
  const [query, setQuery] = useState('');
  const [movie, setMovie] = useState<Movie | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');

  const [embedUrl, setEmbedUrl] = useState('');
  const [extracting, setExtracting] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [video, setVideo] = useState<Video | null>(null);
  const [extractError, setExtractError] = useState('');
  const [copied, setCopied] = useState(false);

  // La clave de TMDB se lee en runtime desde el backend (variable TMDB_API_KEY de Render)
  useEffect(() => {
    fetch('/api/config')
      .then((r) => r.json())
      .then((c) => c.tmdbKey && setTmdbKey(c.tmdbKey))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!extracting) return;
    setElapsed(0);
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [extracting]);

  async function onSearch(e: FormEvent) {
    e.preventDefault();
    if (!query.trim()) return;
    if (!tmdbKey) return setSearchError('Falta la clave de TMDB (variable TMDB_API_KEY).');
    setSearching(true);
    setSearchError('');
    try {
      const found = await findMovie(query.trim(), tmdbKey);
      if (!found) setSearchError('No encontramos esa película. Prueba con otro título.');
      setMovie(found ?? movie);
    } catch (err) {
      setSearchError((err as Error).message);
    } finally {
      setSearching(false);
    }
  }

  async function onExtract(e: FormEvent) {
    e.preventDefault();
    if (!embedUrl.trim()) return;
    setExtracting(true);
    setExtractError('');
    setVideo(null);
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 150000);
    try {
      const res = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: embedUrl.trim() }),
        signal: ctrl.signal,
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error ?? 'No se pudo extraer el video.');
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

  async function copyLink() {
    if (!video) return;
    await navigator.clipboard.writeText(video.url);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  const progress = Math.min(95, Math.round((elapsed / EXTRACT_SECONDS) * 100));

  return (
    <div className="min-h-screen">
      {/* Hero */}
      <section className="relative min-h-[560px] h-[84vh] overflow-hidden">
        {movie?.backdrop ? (
          <img
            key={movie.id}
            src={`${IMG}/original${movie.backdrop}`}
            alt=""
            className="absolute inset-0 h-full w-full object-cover"
          />
        ) : (
          <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_70%_20%,#3a0d10_0%,#121212_60%)]" />
        )}
        <div className="absolute inset-0 bg-gradient-to-r from-ink via-ink/60 to-transparent" />
        <div className="absolute inset-x-0 bottom-0 h-2/5 bg-gradient-to-t from-ink to-transparent" />

        <header className="relative z-10 flex flex-wrap items-center justify-between gap-4 px-6 py-5 md:px-14">
          <span className="font-display text-4xl tracking-wide text-filmex">FILMEX</span>
          <form onSubmit={onSearch} className="flex w-full max-w-md gap-2 sm:w-auto">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar película"
              aria-label="Buscar película"
              className="w-full rounded bg-black/60 px-4 py-2.5 text-sm ring-1 ring-white/20 placeholder:text-zinc-400 focus:ring-white/60 sm:w-72"
            />
            <button
              disabled={searching}
              className="rounded bg-white px-4 py-2.5 text-sm font-bold text-black transition hover:bg-zinc-200 disabled:opacity-60"
            >
              {searching ? 'Buscando…' : 'Buscar'}
            </button>
          </form>
        </header>

        <div className="absolute inset-x-0 bottom-20 z-10 px-6 md:px-14">
          <div className="max-w-2xl">
            {movie ? (
              <>
                {movie.logo ? (
                  <img
                    src={`${IMG}/w500${movie.logo}`}
                    alt={movie.title}
                    className="max-h-32 w-auto max-w-[80%] object-contain object-left drop-shadow-[0_4px_12px_rgba(0,0,0,.6)]"
                  />
                ) : (
                  <h1 className="font-display text-6xl leading-none md:text-7xl">{movie.title}</h1>
                )}
                <p className="mt-4 flex items-center gap-3 text-sm text-zinc-300">
                  {movie.year && <span>{movie.year}</span>}
                  {movie.rating > 0 && <span className="font-bold text-green-400">{movie.rating} / 10</span>}
                </p>
                <p className="mt-3 line-clamp-3 max-w-xl text-base leading-relaxed text-zinc-200">{movie.overview}</p>
              </>
            ) : (
              <>
                <h1 className="font-display text-6xl leading-none md:text-8xl">Tu película, sin esperas</h1>
                <p className="mt-4 max-w-md text-lg text-zinc-300">
                  Busca un título para ver su portada y pega el enlace del reproductor para extraer el video.
                </p>
              </>
            )}
            {searchError && <p role="alert" className="mt-4 text-sm text-red-400">{searchError}</p>}
          </div>
        </div>
      </section>

      {/* Fuente de video */}
      <main className="relative z-10 -mt-6 px-6 pb-20 md:px-14">
        <div className="mx-auto max-w-4xl rounded-lg border border-line bg-panel p-6 md:p-8">
          <h2 className="text-xl font-bold">Extraer video</h2>
          <p className="mt-1 text-sm text-zinc-400">Pega el enlace del reproductor de Streamwish o Playnixes.</p>

          <form onSubmit={onExtract} className="mt-5 flex flex-col gap-3 sm:flex-row">
            <input
              type="url"
              required
              value={embedUrl}
              onChange={(e) => setEmbedUrl(e.target.value)}
              placeholder="https://…"
              aria-label="Enlace del reproductor"
              className="flex-1 rounded bg-black/50 px-4 py-3 text-sm ring-1 ring-line placeholder:text-zinc-500 focus:ring-white/60"
            />
            <button
              disabled={extracting}
              className="rounded bg-filmex px-6 py-3 text-sm font-bold transition hover:bg-filmex-dark disabled:opacity-60"
            >
              {extracting ? 'Extrayendo…' : 'Extraer video'}
            </button>
          </form>

          {extracting && (
            <div className="mt-5" role="status">
              <div className="h-1.5 overflow-hidden rounded bg-line">
                <div className="h-full bg-filmex transition-[width] duration-1000 ease-linear" style={{ width: `${progress}%` }} />
              </div>
              <p className="mt-2 text-sm text-zinc-400">
                Validando el navegador con Cloudflare… esto tarda unos {EXTRACT_SECONDS} segundos ({elapsed}s).
              </p>
            </div>
          )}

          {extractError && <p role="alert" className="mt-5 text-sm text-red-400">{extractError}</p>}

          {video && (
            <div className="mt-6 space-y-3">
              <Player video={video} />
              <div className="flex items-center gap-3">
                <input readOnly value={video.url} aria-label="URL directa" className="flex-1 truncate rounded bg-black/50 px-3 py-2 text-xs text-zinc-400 ring-1 ring-line" />
                <button onClick={copyLink} className="rounded bg-white px-4 py-2 text-xs font-bold text-black hover:bg-zinc-200">
                  {copied ? 'Copiado' : 'Copiar enlace'}
                </button>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
