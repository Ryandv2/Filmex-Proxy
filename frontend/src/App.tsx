/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Code2,
  Copy,
  Cpu,
  ExternalLink,
  Film,
  Layers,
  Link2,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Search,
  Settings2,
  ShieldCheck,
  Terminal,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type AppView = 'landing' | 'app' | 'player';

interface TMDBMovie {
  id: number;
  title: string;
  original_title?: string;
  release_date?: string;
  overview?: string;
  backdrop_path: string | null;
  poster_path: string | null;
  vote_average?: number;
}

interface TMDBLogo {
  file_path: string;
  iso_639_1: string | null;
  vote_average: number;
  width: number;
  height: number;
}

interface TMDBImagesResponse {
  logos?: TMDBLogo[];
}

interface QualityLevel {
  index: number;
  height: number;
  bitrate: number;
  label: string;
}

interface DiagnosticInfo {
  message: string;
  statusCode?: number;
  details?: string;
  timestamp: string;
  targetUrl: string;
}

interface HlsLevel {
  height?: number;
  width?: number;
  bitrate?: number;
  name?: string;
}

interface HlsErrorData {
  type?: string;
  details?: string;
  fatal?: boolean;
}

interface HlsInstance {
  loadSource: (url: string) => void;
  attachMedia: (media: HTMLMediaElement) => void;
  on: (event: string, callback: (...args: unknown[]) => void) => void;
  destroy: () => void;
  startLoad: () => void;
  recoverMediaError: () => void;
  levels: HlsLevel[];
  currentLevel: number;
}

interface HlsConstructor {
  new (config?: Record<string, unknown>): HlsInstance;
  isSupported: () => boolean;
  Events: {
    MANIFEST_PARSED: string;
    LEVEL_SWITCHED: string;
    ERROR: string;
  };
  ErrorTypes: {
    NETWORK_ERROR: string;
    MEDIA_ERROR: string;
  };
}

declare global {
  interface Window {
    Hls?: HlsConstructor;
  }
}

// ---------------------------------------------------------------------------
// Constants & Helpers
// ---------------------------------------------------------------------------

const HLS_CDN_URL = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js';
const TMDB_IMG_ORIGINAL = 'https://image.tmdb.org/t/p/original';
const TMDB_IMG_LOGO = 'https://image.tmdb.org/t/p/w500';

let hlsScriptPromise: Promise<HlsConstructor | null> | null = null;

function loadHlsLibrary(): Promise<HlsConstructor | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (window.Hls) return Promise.resolve(window.Hls);
  if (hlsScriptPromise) return hlsScriptPromise;

  hlsScriptPromise = new Promise((resolve) => {
    const existing = document.querySelector(`script[src="${HLS_CDN_URL}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve(window.Hls ?? null));
      existing.addEventListener('error', () => resolve(null));
      return;
    }

    const script = document.createElement('script');
    script.src = HLS_CDN_URL;
    script.async = true;
    script.onload = () => resolve(window.Hls ?? null);
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
  });

  return hlsScriptPromise;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);
  const pad = (n: number) => n.toString().padStart(2, '0');
  if (hrs > 0) return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  return `${pad(mins)}:${pad(secs)}`;
}

function pickBestLogo(logos: TMDBLogo[] = []): TMDBLogo | null {
  if (!logos.length) return null;
  const pngLogos = logos.filter((l) => l.file_path.toLowerCase().endsWith('.png'));
  const pool = pngLogos.length > 0 ? pngLogos : logos;

  const langPriority = (lang: string | null) => {
    if (lang === 'es') return 3;
    if (lang === 'en') return 2;
    if (lang === null) return 1;
    return 0;
  };

  return [...pool].sort((a, b) => {
    const langDiff = langPriority(b.iso_639_1) - langPriority(a.iso_639_1);
    if (langDiff !== 0) return langDiff;
    return (b.vote_average ?? 0) - (a.vote_average ?? 0);
  })[0];
}

function extractStreamUrlFromPayload(payload: unknown): string | null {
  if (!payload) return null;
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    return trimmed.startsWith('http') || trimmed.startsWith('/') ? trimmed : null;
  }
  if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    const candidateKeys = [
      'url',
      'stream_url',
      'streamUrl',
      'm3u8',
      'm3u8_url',
      'mp4',
      'hls',
      'link',
      'clean_url',
      'cleanUrl',
      'source',
      'video_url',
      'result',
    ];
    for (const key of candidateKeys) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim();
      }
    }
    if (obj.data && typeof obj.data === 'object') {
      return extractStreamUrlFromPayload(obj.data);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main Application Component
// ---------------------------------------------------------------------------

export default function App() {
  // Navigation between the 3 required views
  const [activeView, setActiveView] = useState<AppView>('landing');
  const [licenseModalOpen, setLicenseModalOpen] = useState(false);

  // App view (Extractor) state
  const [movieQuery, setMovieQuery] = useState('');
  const [providerUrl, setProviderUrl] = useState('');

  // TMDB metadata state
  const [tmdbResults, setTmdbResults] = useState<TMDBMovie[]>([]);
  const [selectedMovie, setSelectedMovie] = useState<TMDBMovie | null>(null);
  const [movieLogoUrl, setMovieLogoUrl] = useState<string | null>(null);
  const [logoLoadError, setLogoLoadError] = useState(false);
  const [backdropLoadError, setBackdropLoadError] = useState(false);
  const [isSearchingTmdb, setIsSearchingTmdb] = useState(false);
  const [showSuggestions, setShowSuggestions] = useState(false);

  // Extraction state
  const [isExtracting, setIsExtracting] = useState(false);
  const [diagnostic, setDiagnostic] = useState<DiagnosticInfo | null>(null);
  const [extractedUrl, setExtractedUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Player state
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<HlsInstance | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [qualityLevels, setQualityLevels] = useState<QualityLevel[]>([]);
  const [selectedQuality, setSelectedQuality] = useState<number>(-1);
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);

  // Document title & typography injection
  useEffect(() => {
    document.title = 'FilmexProxy — Cleaner URL Streaming';
    if (!document.querySelector('link[data-filmex-fonts]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href =
        'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Outfit:wght@600;700;800&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap';
      link.setAttribute('data-filmex-fonts', 'true');
      document.head.appendChild(link);
    }
    void loadHlsLibrary();
  }, []);

  // -------------------------------------------------------------------------
  // TMDB Integration
  // -------------------------------------------------------------------------

  const getTmdbKey = useCallback(() => {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
    return (env.VITE_TMDB_API_KEY || env.VITE_TMDB_TOKEN || '').trim();
  }, []);

  const fetchMovieImages = useCallback(
    async (movieId: number, signal?: AbortSignal) => {
      const tmdbKey = getTmdbKey();
      setLogoLoadError(false);

      try {
        let data: TMDBImagesResponse | null = null;
        if (tmdbKey) {
          const isBearer = tmdbKey.startsWith('eyJ');
          const url = isBearer
            ? `https://api.themoviedb.org/3/movie/${movieId}/images?include_image_language=es,en,null`
            : `https://api.themoviedb.org/3/movie/${movieId}/images?api_key=${encodeURIComponent(
                tmdbKey
              )}&include_image_language=es,en,null`;

          const res = await fetch(url, {
            signal,
            headers: isBearer ? { Authorization: `Bearer ${tmdbKey}` } : undefined,
          });
          if (res.ok) {
            data = (await res.json()) as TMDBImagesResponse;
          }
        } else {
          const res = await fetch(`/api/tmdb/movie/${movieId}/images`, { signal });
          if (res.ok) {
            data = (await res.json()) as TMDBImagesResponse;
          }
        }

        if (data?.logos && data.logos.length > 0) {
          const best = pickBestLogo(data.logos);
          setMovieLogoUrl(best ? `${TMDB_IMG_LOGO}${best.file_path}` : null);
        } else {
          setMovieLogoUrl(null);
        }
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          setMovieLogoUrl(null);
        }
      }
    },
    [getTmdbKey]
  );

  const selectMovie = useCallback(
    (movie: TMDBMovie) => {
      setSelectedMovie(movie);
      setBackdropLoadError(false);
      setShowSuggestions(false);
      void fetchMovieImages(movie.id);
    },
    [fetchMovieImages]
  );

  useEffect(() => {
    const trimmed = movieQuery.trim();
    if (trimmed.length < 2) {
      setTmdbResults([]);
      if (trimmed.length === 0) {
        setSelectedMovie(null);
        setMovieLogoUrl(null);
      }
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setIsSearchingTmdb(true);
      const tmdbKey = getTmdbKey();

      try {
        let movies: TMDBMovie[] = [];

        if (tmdbKey) {
          const isBearer = tmdbKey.startsWith('eyJ');
          const url = isBearer
            ? `https://api.themoviedb.org/3/search/movie?query=${encodeURIComponent(
                trimmed
              )}&language=es-ES&include_adult=false`
            : `https://api.themoviedb.org/3/search/movie?api_key=${encodeURIComponent(
                tmdbKey
              )}&query=${encodeURIComponent(trimmed)}&language=es-ES&include_adult=false`;

          const res = await fetch(url, {
            signal: controller.signal,
            headers: isBearer ? { Authorization: `Bearer ${tmdbKey}` } : undefined,
          });
          if (res.ok) {
            const data = (await res.json()) as { results?: TMDBMovie[] };
            movies = data.results ?? [];
          }
        } else {
          const res = await fetch(`/api/tmdb/search?query=${encodeURIComponent(trimmed)}`, {
            signal: controller.signal,
          });
          if (res.ok) {
            const data = (await res.json()) as { results?: TMDBMovie[] };
            movies = data.results ?? [];
          }
        }

        const filtered = movies.slice(0, 6);
        setTmdbResults(filtered);

        if (filtered.length > 0) {
          const topMatch = filtered.find((m) => m.backdrop_path) ?? filtered[0];
          setSelectedMovie(topMatch);
          setBackdropLoadError(false);
          void fetchMovieImages(topMatch.id, controller.signal);
        }
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          setTmdbResults([]);
        }
      } finally {
        setIsSearchingTmdb(false);
      }
    }, 420);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [movieQuery, getTmdbKey, fetchMovieImages]);

  // -------------------------------------------------------------------------
  // Extraction Flow (/api/extract)
  // -------------------------------------------------------------------------

  const handleExtractSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = providerUrl.trim();

    if (!target) {
      setDiagnostic({
        message: 'Ingresa una URL de proveedor válida antes de continuar.',
        details: 'El campo "URL DEL PROVEEDOR" está vacío.',
        timestamp: new Date().toLocaleTimeString(),
        targetUrl: '(vacío)',
      });
      return;
    }

    setDiagnostic(null);
    setPlayerError(null);
    setExtractedUrl(null);
    setIsExtracting(true);

    try {
      const response = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: target,
          movie_name: movieQuery.trim() || selectedMovie?.title || undefined,
        }),
      });

      const contentType = response.headers.get('content-type') || '';
      let rawBody: unknown = null;
      let textBody = '';

      if (contentType.includes('application/json')) {
        rawBody = await response.json();
      } else {
        textBody = await response.text();
        try {
          rawBody = JSON.parse(textBody);
        } catch {
          rawBody = textBody;
        }
      }

      if (!response.ok) {
        const errObj = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<
          string,
          unknown
        >;
        const serverMessage =
          (typeof errObj.detail === 'string' && errObj.detail) ||
          (typeof errObj.error === 'string' && errObj.error) ||
          (typeof errObj.message === 'string' && errObj.message) ||
          textBody ||
          `El servidor respondió con código HTTP ${response.status}`;

        setDiagnostic({
          message: serverMessage,
          statusCode: response.status,
          details:
            typeof rawBody === 'object' && rawBody !== null
              ? JSON.stringify(rawBody, null, 2)
              : textBody || undefined,
          timestamp: new Date().toLocaleTimeString(),
          targetUrl: target,
        });
        return;
      }

      const resolvedUrl = extractStreamUrlFromPayload(rawBody);
      if (!resolvedUrl) {
        setDiagnostic({
          message: 'El backend no devolvió un enlace reproducible en la respuesta de /api/extract.',
          statusCode: response.status,
          details:
            typeof rawBody === 'object' && rawBody !== null
              ? JSON.stringify(rawBody, null, 2)
              : String(rawBody ?? ''),
          timestamp: new Date().toLocaleTimeString(),
          targetUrl: target,
        });
        return;
      }

      setExtractedUrl(resolvedUrl);
      setIsPlaying(false);
      setCurrentTime(0);
      setDuration(0);
    } catch (err) {
      setDiagnostic({
        message: 'Error de conexión con el endpoint /api/extract.',
        details: err instanceof Error ? err.message : 'Fallo de red desconocido',
        timestamp: new Date().toLocaleTimeString(),
        targetUrl: target,
      });
    } finally {
      setIsExtracting(false);
    }
  };

  // -------------------------------------------------------------------------
  // HLS Player Initialization (View 3)
  // -------------------------------------------------------------------------

  useEffect(() => {
    if (activeView !== 'player') {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      return;
    }

    const video = videoRef.current;
    if (!extractedUrl || !video) return;

    let cancelled = false;
    setPlayerError(null);
    setQualityLevels([]);
    setSelectedQuality(-1);
    setIsBuffering(true);
    setIsPlaying(false);

    const initHls = async () => {
      const Hls = await loadHlsLibrary();
      if (cancelled) return;

      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }

      const isHlsSource = extractedUrl.includes('.m3u8') || !extractedUrl.includes('.mp4');

      if (isHlsSource && Hls && Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          backBufferLength: 90,
        });
        hlsRef.current = hls;

        hls.loadSource(extractedUrl);
        hls.attachMedia(video);

        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (cancelled) return;
          const mappedLevels: QualityLevel[] = (hls.levels || []).map((lvl, idx) => ({
            index: idx,
            height: lvl.height || 0,
            bitrate: lvl.bitrate || 0,
            label: lvl.height ? `${lvl.height}p` : lvl.name || `Nivel ${idx + 1}`,
          }));
          setQualityLevels(mappedLevels);
          setSelectedQuality(-1);
          setIsBuffering(false);
          void video.play().catch(() => {
            setIsPlaying(false);
          });
        });

        hls.on(Hls.Events.ERROR, (_event: unknown, data: unknown) => {
          const errData = data as HlsErrorData;
          if (!errData?.fatal) return;

          if (errData.type === Hls.ErrorTypes.NETWORK_ERROR) {
            hls.startLoad();
          } else if (errData.type === Hls.ErrorTypes.MEDIA_ERROR) {
            hls.recoverMediaError();
          } else {
            setPlayerError(
              `No se pudo cargar el stream HLS (${errData.details || 'error fatal'}).`
            );
            setIsBuffering(false);
          }
        });
      } else {
        video.src = extractedUrl;
        video.load();
      }
    };

    void initHls();

    return () => {
      cancelled = true;
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [activeView, extractedUrl]);

  // -------------------------------------------------------------------------
  // Player Controls
  // -------------------------------------------------------------------------

  const resetControlsTimeout = useCallback(() => {
    setControlsVisible(true);
    if (hideControlsTimerRef.current) {
      window.clearTimeout(hideControlsTimerRef.current);
    }
    if (isPlaying) {
      hideControlsTimerRef.current = window.setTimeout(() => {
        setControlsVisible(false);
        setShowQualityMenu(false);
      }, 2800);
    }
  }, [isPlaying]);

  useEffect(() => {
    resetControlsTimeout();
    return () => {
      if (hideControlsTimerRef.current) {
        window.clearTimeout(hideControlsTimerRef.current);
      }
    };
  }, [isPlaying, resetControlsTimeout]);

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const togglePlay = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    resetControlsTimeout();

    if (video.paused || video.ended) {
      try {
        await video.play();
      } catch {
        setPlayerError('El navegador bloqueó el inicio automático. Pulsa Play nuevamente.');
      }
    } else {
      video.pause();
    }
  }, [resetControlsTimeout]);

  const seekBy = useCallback(
    (delta: number) => {
      const video = videoRef.current;
      if (!video) return;
      const next = Math.min(Math.max(0, video.currentTime + delta), duration || video.duration || 0);
      video.currentTime = next;
      setCurrentTime(next);
      resetControlsTimeout();
    },
    [duration, resetControlsTimeout]
  );

  const handleSeekBarChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    if (!video) return;
    const nextTime = Number(e.target.value);
    video.currentTime = nextTime;
    setCurrentTime(nextTime);
    resetControlsTimeout();
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    const val = Number(e.target.value);
    setVolume(val);
    setIsMuted(val === 0);
    if (video) {
      video.volume = val;
      video.muted = val === 0;
    }
    resetControlsTimeout();
  };

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    video.muted = nextMuted;
    if (!nextMuted && volume === 0) {
      setVolume(0.7);
      video.volume = 0.7;
    }
    resetControlsTimeout();
  }, [isMuted, volume, resetControlsTimeout]);

  const toggleFullscreen = useCallback(async () => {
    const container = playerContainerRef.current;
    if (!container) return;
    try {
      if (!document.fullscreenElement) {
        await container.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore fullscreen denial in restricted sandboxes
    }
    resetControlsTimeout();
  }, [resetControlsTimeout]);

  const handleQualitySelect = (levelIndex: number) => {
    setSelectedQuality(levelIndex);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelIndex;
    }
    setShowQualityMenu(false);
    resetControlsTimeout();
  };

  const handleCopyUrl = async () => {
    if (!extractedUrl) return;
    try {
      await navigator.clipboard.writeText(extractedUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    } catch {
      const input = document.createElement('input');
      input.value = extractedUrl;
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      document.body.removeChild(input);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    }
  };

  // Keyboard shortcuts inside View 3 (Player)
  useEffect(() => {
    if (activeView !== 'player') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if (e.code === 'Space' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        void togglePlay();
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        void toggleFullscreen();
      } else if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        toggleMute();
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        seekBy(10);
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        seekBy(-10);
      } else if (e.key === 'Escape' && !document.fullscreenElement) {
        setActiveView('app');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeView, togglePlay, toggleFullscreen, toggleMute, seekBy]);

  const scrollToSection = (sectionId: string) => {
    if (activeView !== 'landing') {
      setActiveView('landing');
      window.setTimeout(() => {
        document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth' });
      }, 60);
      return;
    }
    document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth' });
  };

  // Computed properties
  const backdropUrl = useMemo(() => {
    if (!selectedMovie?.backdrop_path || backdropLoadError) return null;
    return `${TMDB_IMG_ORIGINAL}${selectedMovie.backdrop_path}`;
  }, [selectedMovie, backdropLoadError]);

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPct = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;

  const activeQualityLabel = useMemo(() => {
    if (selectedQuality === -1) return 'Auto';
    return qualityLevels.find((q) => q.index === selectedQuality)?.label || 'Auto';
  }, [selectedQuality, qualityLevels]);

  const displayMovieTitle = selectedMovie?.title || movieQuery.trim() || 'Stream Extraído';

  // =========================================================================
  // VISTA 3: EL REPRODUCTOR
  // =========================================================================
  if (activeView === 'player' && extractedUrl) {
    return (
      <div
        ref={playerContainerRef}
        onMouseMove={resetControlsTimeout}
        onClick={() => resetControlsTimeout()}
        className="relative flex h-screen w-screen flex-col items-center justify-center overflow-hidden bg-black font-['Plus_Jakarta_Sans',system-ui,sans-serif] text-white select-none"
      >
        <video
          ref={videoRef}
          playsInline
          onClick={(e) => {
            e.stopPropagation();
            void togglePlay();
          }}
          onPlay={() => {
            setIsPlaying(true);
            setIsBuffering(false);
          }}
          onPause={() => setIsPlaying(false)}
          onWaiting={() => setIsBuffering(true)}
          onLoadStart={() => setIsBuffering(true)}
          onCanPlay={() => setIsBuffering(false)}
          onPlaying={() => setIsBuffering(false)}
          onTimeUpdate={(e) => {
            const v = e.currentTarget;
            setCurrentTime(v.currentTime);
            if (v.buffered.length > 0) {
              setBufferedEnd(v.buffered.end(v.buffered.length - 1));
            }
          }}
          onLoadedMetadata={(e) => {
            setDuration(e.currentTarget.duration || 0);
            setIsBuffering(false);
          }}
          onDurationChange={(e) => setDuration(e.currentTarget.duration || 0)}
          onEnded={() => {
            setIsPlaying(false);
            setControlsVisible(true);
          }}
          onError={() => {
            setIsBuffering(false);
            setPlayerError('No se pudo reproducir el archivo de video desde la fuente extraída.');
          }}
          className="h-full w-full cursor-pointer object-contain"
        />

        {/* Subtle Dark Scrim when paused or buffering */}
        <div
          className={`pointer-events-none absolute inset-0 bg-black/50 transition-opacity duration-500 ${
            !isPlaying || isBuffering ? 'opacity-100' : 'opacity-0'
          }`}
        />

        {/* Top Bar inside Player */}
        <div
          onClick={(e) => e.stopPropagation()}
          className={`absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-4 bg-gradient-to-b from-black/90 via-black/45 to-transparent px-6 pb-10 pt-5 transition-opacity duration-300 ${
            controlsVisible || !isPlaying ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          <button
            type="button"
            onClick={() => setActiveView('app')}
            className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-black/60 px-3.5 py-2 text-xs font-semibold text-slate-200 backdrop-blur-md transition-colors hover:border-[#00e599]/60 hover:text-[#00e599] whitespace-nowrap"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Volver al extractor</span>
          </button>

          <div className="min-w-0 text-right">
            <p className="truncate text-sm font-semibold text-white">{displayMovieTitle}</p>
            <p className="text-xs text-slate-400">Reproducción directa · {activeQualityLabel}</p>
          </div>
        </div>

        {/* Center Overlay: TMDB Transparent PNG Logo (on Pause) + Loading Spinner */}
        <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-6 px-8 pb-12">
          {/* Movie PNG Logo centered when paused */}
          <div
            className={`flex flex-col items-center justify-center transition-opacity duration-500 ease-out ${
              !isPlaying && !isBuffering ? 'opacity-100' : 'opacity-0'
            }`}
          >
            {movieLogoUrl && !logoLoadError ? (
              <img
                src={movieLogoUrl}
                alt={displayMovieTitle}
                referrerPolicy="no-referrer"
                onError={() => setLogoLoadError(true)}
                className="max-h-28 w-auto max-w-[75vw] object-contain drop-shadow-[0_14px_34px_rgba(0,0,0,0.95)] sm:max-h-40 sm:max-w-md"
              />
            ) : (
              <span className="text-center font-['Outfit',sans-serif] text-3xl font-extrabold tracking-tight text-white drop-shadow-[0_4px_24px_rgba(0,0,0,0.95)] sm:text-5xl">
                {displayMovieTitle}
              </span>
            )}
          </div>

          {/* Loading State: Circular Spinner + Exact Text */}
          {isBuffering && !playerError && (
            <div className="flex flex-col items-center gap-3">
              <div className="h-11 w-11 animate-spin rounded-full border-4 border-white/20 border-t-[#00e599]" />
              <p className="text-sm font-medium tracking-wide text-slate-200">
                Estamos cargando el contenido...
              </p>
            </div>
          )}

          {/* Center Play / Seek Controls (stacked cleanly below logo so zero overlap) */}
          {!isBuffering && !playerError && (
            <div
              className={`flex items-center justify-center gap-5 transition-opacity duration-300 ${
                controlsVisible || !isPlaying
                  ? 'pointer-events-auto opacity-100'
                  : 'pointer-events-none opacity-0'
              }`}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  seekBy(-10);
                }}
                aria-label="Retroceder 10 segundos"
                className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-white/20"
              >
                <RotateCcw className="h-5 w-5" />
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void togglePlay();
                }}
                aria-label={isPlaying ? 'Pausar' : 'Reproducir'}
                className="flex h-16 w-16 items-center justify-center rounded-full bg-[#00e599] text-[#0f111a] shadow-[0_0_32px_rgba(0,229,153,0.45)] transition-transform hover:scale-105 hover:bg-[#19f0a8]"
              >
                {isPlaying ? (
                  <Pause className="h-7 w-7 fill-current" />
                ) : (
                  <Play className="ml-0.5 h-7 w-7 fill-current" />
                )}
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  seekBy(10);
                }}
                aria-label="Adelantar 10 segundos"
                className="flex h-11 w-11 items-center justify-center rounded-full bg-white/10 text-white backdrop-blur-md transition-transform hover:scale-105 hover:bg-white/20"
              >
                <RotateCw className="h-5 w-5" />
              </button>
            </div>
          )}
        </div>

        {/* Player Error Overlay */}
        {playerError && (
          <div className="absolute inset-0 z-40 flex flex-col items-center justify-center bg-black/90 p-6 text-center">
            <AlertTriangle className="mb-3 h-10 w-10 text-rose-400" />
            <p className="mb-5 max-w-md text-sm text-rose-100">{playerError}</p>
            <button
              type="button"
              onClick={() => setActiveView('app')}
              className="rounded-xl bg-[#00e599] px-5 py-2.5 text-xs font-bold text-[#0f111a] transition-colors hover:bg-[#19f0a8]"
            >
              Volver al extractor
            </button>
          </div>
        )}

        {/* Bottom Custom Controls */}
        <div
          onClick={(e) => e.stopPropagation()}
          className={`absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-5 pb-5 pt-12 transition-opacity duration-300 sm:px-7 ${
            controlsVisible || !isPlaying ? 'opacity-100' : 'pointer-events-none opacity-0'
          }`}
        >
          {/* Progress Bar */}
          <div className="group/seek relative mb-3.5 flex h-4 cursor-pointer items-center">
            <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-white/20 transition-all group-hover/seek:h-2">
              <div
                className="absolute inset-0 origin-left bg-white/30"
                style={{ transform: `scaleX(${bufferedPct / 100})` }}
              />
              <div
                className="absolute inset-0 origin-left bg-[#00e599]"
                style={{ transform: `scaleX(${progressPct / 100})` }}
              />
            </div>
            <input
              type="range"
              min={0}
              max={duration || 0}
              step={0.1}
              value={currentTime}
              onChange={handleSeekBarChange}
              aria-label="Barra de progreso"
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 sm:gap-4">
              <button
                type="button"
                onClick={() => void togglePlay()}
                aria-label={isPlaying ? 'Pausar' : 'Reproducir'}
                className="rounded-lg p-1.5 text-white transition-colors hover:bg-white/10 hover:text-[#00e599]"
              >
                {isPlaying ? <Pause className="h-5 w-5" /> : <Play className="h-5 w-5" />}
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={isMuted ? 'Activar volumen' : 'Silenciar'}
                  className="rounded-lg p-1.5 text-white transition-colors hover:bg-white/10 hover:text-[#00e599]"
                >
                  {isMuted || volume === 0 ? (
                    <VolumeX className="h-5 w-5" />
                  ) : (
                    <Volume2 className="h-5 w-5" />
                  )}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  aria-label="Control de volumen"
                  className="hidden h-1.5 w-24 cursor-pointer accent-[#00e599] sm:block"
                />
              </div>

              <div className="font-mono text-xs tabular-nums text-slate-300">
                <span className="text-white">{formatTime(currentTime)}</span>
                <span className="mx-1.5 text-slate-500">/</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            <div className="flex items-center gap-2.5">
              {qualityLevels.length > 0 && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setShowQualityMenu((prev) => !prev)}
                    className="flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-2.5 py-1.5 text-xs font-semibold text-white transition-colors hover:border-[#00e599]/60 hover:text-[#00e599] whitespace-nowrap"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                    <span>{activeQualityLabel}</span>
                  </button>

                  {showQualityMenu && (
                    <div className="absolute bottom-full right-0 mb-2 min-w-[130px] overflow-hidden rounded-xl border border-white/15 bg-[#121521]/95 py-1 shadow-2xl backdrop-blur-xl">
                      <button
                        type="button"
                        onClick={() => handleQualitySelect(-1)}
                        className={`flex w-full items-center justify-between px-3.5 py-2 text-xs font-medium hover:bg-white/10 ${
                          selectedQuality === -1 ? 'text-[#00e599]' : 'text-slate-200'
                        }`}
                      >
                        <span>Auto</span>
                        {selectedQuality === -1 && <Check className="h-3.5 w-3.5" />}
                      </button>
                      {[...qualityLevels]
                        .sort((a, b) => b.height - a.height)
                        .map((lvl) => (
                          <button
                            key={lvl.index}
                            type="button"
                            onClick={() => handleQualitySelect(lvl.index)}
                            className={`flex w-full items-center justify-between px-3.5 py-2 text-xs font-medium hover:bg-white/10 ${
                              selectedQuality === lvl.index ? 'text-[#00e599]' : 'text-slate-200'
                            }`}
                          >
                            <span>{lvl.label}</span>
                            {selectedQuality === lvl.index && <Check className="h-3.5 w-3.5" />}
                          </button>
                        ))}
                    </div>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={() => void toggleFullscreen()}
                aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
                className="rounded-lg p-1.5 text-white transition-colors hover:bg-white/10 hover:text-[#00e599]"
              >
                {isFullscreen ? (
                  <Minimize className="h-5 w-5" />
                ) : (
                  <Maximize className="h-5 w-5" />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // =========================================================================
  // VISTA 1 (LANDING) & VISTA 2 (APP EXTRACTOR)
  // =========================================================================
  return (
    <div className="relative min-h-screen w-full overflow-x-hidden bg-[#0f111a] font-['Plus_Jakarta_Sans',system-ui,sans-serif] text-slate-100 selection:bg-[#00e599]/30 selection:text-[#00e599]">
      {/* Dynamic Background Layer */}
      <div className="pointer-events-none fixed inset-0 z-0 overflow-hidden bg-[#0f111a]">
        {activeView === 'app' && backdropUrl ? (
          <img
            key={backdropUrl}
            src={backdropUrl}
            alt={selectedMovie?.title || 'Fondo de película'}
            referrerPolicy="no-referrer"
            onError={() => setBackdropLoadError(true)}
            className="h-full w-full scale-105 object-cover opacity-35 blur-2xl transition-opacity duration-700"
          />
        ) : (
          <div className="h-full w-full bg-[radial-gradient(ellipse_at_top_left,_rgba(56,189,248,0.08)_0%,_transparent_45%),radial-gradient(ellipse_at_top_right,_rgba(0,229,153,0.08)_0%,_transparent_45%)]" />
        )}
        <div className="absolute inset-0 bg-gradient-to-b from-[#0f111a]/85 via-[#0f111a]/75 to-[#0f111a]" />
      </div>

      {/* Navbar */}
      <header className="relative z-20 border-b border-white/[0.06] bg-[#0f111a]/75 backdrop-blur-xl">
        <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-8 px-6 py-4">
          {/* Logo left */}
          <button
            type="button"
            onClick={() => setActiveView('landing')}
            className="flex items-baseline font-['Outfit',sans-serif] text-2xl font-extrabold tracking-tight whitespace-nowrap shrink-0 cursor-pointer"
          >
            <span className="text-white">Filmex</span>
            <span className="text-[#00e599]">Proxy</span>
          </button>

          {/* Right nav links + CTA */}
          <div className="flex items-center gap-6 sm:gap-8 shrink-0">
            <nav className="hidden items-center gap-7 text-sm font-medium text-slate-300 md:flex">
              <button
                type="button"
                onClick={() => scrollToSection('arquitectura')}
                className="cursor-pointer whitespace-nowrap shrink-0 transition-colors hover:text-white"
              >
                Arquitectura
              </button>
              <button
                type="button"
                onClick={() => setLicenseModalOpen(true)}
                className="cursor-pointer whitespace-nowrap shrink-0 transition-colors hover:text-white"
              >
                Comprar código fuente
              </button>
            </nav>

            <button
              type="button"
              onClick={() => setActiveView('app')}
              className="cursor-pointer rounded-full bg-[#00e599] px-5 py-2.5 text-xs font-bold tracking-wide text-[#0f111a] shadow-[0_0_20px_rgba(0,229,153,0.25)] transition-all hover:bg-[#19f0a8] whitespace-nowrap shrink-0"
            >
              Limpiar URL
            </button>
          </div>
        </div>
      </header>

      {/* =================================================================== */}
      {/* VISTA 1: LANDING PAGE                                               */}
      {/* =================================================================== */}
      {activeView === 'landing' && (
        <main className="relative z-10">
          {/* Hero Section (2 Columns) */}
          <section className="mx-auto grid w-full max-w-7xl grid-cols-1 items-stretch gap-12 px-6 pb-20 pt-14 lg:grid-cols-12 lg:gap-10 lg:pt-20">
            {/* Left Column */}
            <div className="flex flex-col justify-center lg:col-span-6">
              <h1 className="font-['Outfit',sans-serif] text-5xl font-extrabold leading-[1.02] tracking-tight [text-wrap:balance] sm:text-6xl xl:text-[64px]">
                <span className="block text-white">FILMEXPROXY</span>
                <span className="block bg-gradient-to-r from-sky-400 via-indigo-400 to-purple-500 bg-clip-text text-transparent">
                  CLEANER URL
                </span>
                <span className="block text-white">STREAMING</span>
              </h1>

              <p className="mt-6 max-w-xl text-base leading-relaxed text-slate-300 sm:text-lg">
                Proxy de extracción de alto rendimiento que intercepta enlaces de proveedores de
                video, elimina anuncios invasivos, redirecciones y popups, y entrega un flujo
                directo MP4 o HLS listo para reproducir con metadatos TMDB en tiempo real.
              </p>

              <div className="mt-9 flex flex-wrap items-center gap-4">
                <button
                  type="button"
                  onClick={() => setActiveView('app')}
                  className="cursor-pointer rounded-xl bg-[#00e599] px-7 py-3.5 text-sm font-bold tracking-wide text-[#0f111a] shadow-[0_0_28px_rgba(0,229,153,0.3)] transition-all hover:bg-[#19f0a8] whitespace-nowrap shrink-0"
                >
                  Probar Gratis
                </button>

                <button
                  type="button"
                  onClick={() => setLicenseModalOpen(true)}
                  className="cursor-pointer rounded-xl border border-white/15 bg-[#171a26] px-7 py-3.5 text-sm font-semibold text-white transition-colors hover:border-white/30 hover:bg-[#1e2232] whitespace-nowrap shrink-0"
                >
                  Comprar código fuente
                </button>
              </div>
            </div>

            {/* Right Column: Simulated Terminal / Code Editor */}
            <div className="flex flex-col justify-center lg:col-span-6">
              <div className="overflow-hidden rounded-2xl border border-white/10 bg-[#161923] shadow-[0_30px_90px_rgba(0,0,0,0.65)]">
                {/* Editor Top Chrome */}
                <div className="flex items-center justify-between border-b border-white/[0.07] bg-[#12141d] px-4 py-3">
                  <div className="flex items-center gap-2">
                    <span className="h-3 w-3 rounded-full bg-[#ff5f56]" />
                    <span className="h-3 w-3 rounded-full bg-[#ffbd2e]" />
                    <span className="h-3 w-3 rounded-full bg-[#27c93f]" />
                  </div>
                  <div className="flex items-center gap-2 font-['JetBrains_Mono',monospace] text-xs text-slate-400">
                    <Code2 className="h-3.5 w-3.5 text-[#00e599]" />
                    <span>extractor.py</span>
                  </div>
                  <div className="w-12" />
                </div>

                {/* Simulated Python Code */}
                <pre className="overflow-x-auto p-5 font-['JetBrains_Mono',monospace] text-xs leading-6 text-slate-300 sm:p-6 sm:text-[13px]">
                  <code>
                    <span className="text-purple-400">from</span>{' '}
                    <span className="text-sky-300">fastapi</span>{' '}
                    <span className="text-purple-400">import</span>{' '}
                    <span className="text-white">FastAPI, HTTPException</span>
                    {'\n'}
                    <span className="text-purple-400">from</span>{' '}
                    <span className="text-sky-300">playwright.async_api</span>{' '}
                    <span className="text-purple-400">import</span>{' '}
                    <span className="text-white">async_playwright</span>
                    {'\n\n'}
                    <span className="text-white">app = FastAPI(title=</span>
                    <span className="text-[#00e599]">"FilmexProxy Engine"</span>
                    <span className="text-white">)</span>
                    {'\n\n'}
                    <span className="text-sky-400">@app.post</span>
                    <span className="text-white">(</span>
                    <span className="text-[#00e599]">"/api/extract"</span>
                    <span className="text-white">)</span>
                    {'\n'}
                    <span className="text-purple-400">async def</span>{' '}
                    <span className="text-amber-300">extract_clean_stream</span>
                    <span className="text-white">(payload: dict):</span>
                    {'\n'}
                    {'    '}
                    <span className="text-white">source_url = payload.get(</span>
                    <span className="text-[#00e599]">"url"</span>
                    <span className="text-white">)</span>
                    {'\n'}
                    {'    '}
                    <span className="text-purple-400">async with</span>{' '}
                    <span className="text-white">async_playwright()</span>{' '}
                    <span className="text-purple-400">as</span>{' '}
                    <span className="text-white">pw:</span>
                    {'\n'}
                    {'        '}
                    <span className="text-white">browser = </span>
                    <span className="text-purple-400">await</span>{' '}
                    <span className="text-white">pw.chromium.launch(headless=</span>
                    <span className="text-amber-300">True</span>
                    <span className="text-white">)</span>
                    {'\n'}
                    {'        '}
                    <span className="text-white">page = </span>
                    <span className="text-purple-400">await</span>{' '}
                    <span className="text-white">browser.new_page()</span>
                    {'\n'}
                    {'        '}
                    <span className="text-slate-500"># Intercepta manifiesto HLS / MP4 sin publicidad</span>
                    {'\n'}
                    {'        '}
                    <span className="text-white">stream = </span>
                    <span className="text-purple-400">await</span>{' '}
                    <span className="text-amber-300">sniff_network_media</span>
                    <span className="text-white">(page, source_url)</span>
                    {'\n'}
                    {'        '}
                    <span className="text-purple-400">await</span>{' '}
                    <span className="text-white">browser.close()</span>
                    {'\n\n'}
                    {'    '}
                    <span className="text-purple-400">if not</span>{' '}
                    <span className="text-white">stream:</span>
                    {'\n'}
                    {'        '}
                    <span className="text-purple-400">raise</span>{' '}
                    <span className="text-white">HTTPException(status_code=</span>
                    <span className="text-amber-300">422</span>
                    <span className="text-white">, detail=</span>
                    <span className="text-[#00e599]">"Stream no encontrado"</span>
                    <span className="text-white">)</span>
                    {'\n\n'}
                    {'    '}
                    <span className="text-purple-400">return</span>{' '}
                    <span className="text-white">{'{'} </span>
                    <span className="text-[#00e599]">"status"</span>
                    <span className="text-white">: </span>
                    <span className="text-[#00e599]">"clean"</span>
                    <span className="text-white">, </span>
                    <span className="text-[#00e599]">"url"</span>
                    <span className="text-white">: stream {'}'}</span>
                  </code>
                </pre>
              </div>
            </div>
          </section>

          {/* Arquitectura Section */}
          <section
            id="arquitectura"
            className="mx-auto w-full max-w-7xl border-t border-white/[0.06] px-6 py-20"
          >
            <div className="mb-12 max-w-2xl">
              <h2 className="font-['Outfit',sans-serif] text-3xl font-bold tracking-tight text-white [text-wrap:balance] sm:text-4xl">
                Arquitectura diseñada para streaming sin fricción
              </h2>
              <p className="mt-3 text-sm leading-relaxed text-slate-400 sm:text-base">
                Tres capas desacopladas para resolver enlaces protegidos y entregar reproducción
                instantánea en cualquier navegador.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-8 md:grid-cols-3">
              <div className="rounded-2xl border border-white/[0.08] bg-[#141722]/75 p-7">
                <div className="mb-4 flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/10 text-sky-400">
                  <Cpu className="h-5 w-5" />
                </div>
                <h3 className="text-base font-bold text-white">01. Motor Python Headless</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Intercepta peticiones XHR y manifiestos m3u8 directamente en red, omitiendo scripts
                  de rastreo y capas publicitarias del proveedor.
                </p>
              </div>

              <div className="rounded-2xl border border-white/[0.08] bg-[#141722]/75 p-7">
                <div className="mb-4 flex h-10 w-10 items-center justify-center rounded-xl bg-[#00e599]/10 text-[#00e599]">
                  <ShieldCheck className="h-5 w-5" />
                </div>
                <h3 className="text-base font-bold text-white">02. Enlaces Limpios Directos</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  El endpoint /api/extract entrega una URL lista para copiar, abrir en una pestaña
                  externa o inyectar en nuestro reproductor adaptativo.
                </p>
              </div>

              <div className="rounded-2xl border border-white/[0.08] bg-[#141722]/75 p-7">
                <div className="mb-4 flex h-10 w-10 items-center justify-center rounded-xl bg-purple-500/10 text-purple-400">
                  <Layers className="h-5 w-5" />
                </div>
                <h3 className="text-base font-bold text-white">03. Reproductor HLS + TMDB</h3>
                <p className="mt-2 text-sm leading-relaxed text-slate-400">
                  Sincroniza automáticamente el backdrop y logo oficial en PNG transparente de TMDB
                  sobre un reproductor personalizado con hls.js.
                </p>
              </div>
            </div>
          </section>
        </main>
      )}

      {/* =================================================================== */}
      {/* VISTA 2: LA APP (TERMINAL EXTRACTOR)                                */}
      {/* =================================================================== */}
      {activeView === 'app' && (
        <main className="relative z-10 mx-auto flex min-h-[calc(100vh-76px)] w-full max-w-4xl flex-col items-center justify-center px-4 py-12 sm:px-6">
          {/* Terminal Window Container */}
          <div className="w-full overflow-hidden rounded-2xl border border-white/12 bg-[#141722]/85 shadow-[0_30px_100px_rgba(0,0,0,0.75)] backdrop-blur-2xl">
            {/* Terminal Chrome Header with 3 dots */}
            <div className="flex items-center justify-between border-b border-white/[0.08] bg-[#0f111a]/80 px-5 py-3.5">
              <div className="flex items-center gap-2">
                <span className="h-3 w-3 rounded-full bg-[#ff5f56]" />
                <span className="h-3 w-3 rounded-full bg-[#ffbd2e]" />
                <span className="h-3 w-3 rounded-full bg-[#27c93f]" />
              </div>

              <div className="flex items-center gap-2 font-['JetBrains_Mono',monospace] text-xs text-slate-400">
                <Terminal className="h-3.5 w-3.5 text-[#00e599]" />
                <span>filmexproxy — /api/extract</span>
              </div>

              <button
                type="button"
                onClick={() => setActiveView('landing')}
                className="text-xs font-medium text-slate-400 transition-colors hover:text-white"
              >
                Inicio
              </button>
            </div>

            {/* Terminal Body */}
            <div className="p-6 sm:p-10">
              {/* Header inside Terminal */}
              <div className="mb-8 text-center">
                {movieLogoUrl && !logoLoadError ? (
                  <div className="mb-4 flex min-h-[72px] items-center justify-center">
                    <img
                      src={movieLogoUrl}
                      alt={displayMovieTitle}
                      referrerPolicy="no-referrer"
                      onError={() => setLogoLoadError(true)}
                      className="max-h-20 w-auto max-w-[260px] object-contain drop-shadow-[0_8px_24px_rgba(0,0,0,0.85)]"
                    />
                  </div>
                ) : (
                  <h1 className="font-['Outfit',sans-serif] text-3xl font-extrabold tracking-tight sm:text-4xl">
                    <span className="text-white">Filmex</span>
                    <span className="text-[#00e599]">Proxy</span>
                  </h1>
                )}

                <p className="mx-auto mt-2.5 max-w-lg text-sm leading-relaxed text-slate-300">
                  Pega la URL de tu película en streaming y obtén un enlace MP4 limpio, sin anuncios
                </p>
              </div>

              {/* Form */}
              <form onSubmit={handleExtractSubmit} className="space-y-5">
                {/* Input 1: NOMBRE DE LA PELÍCULA */}
                <div className="relative">
                  <div className="mb-2 flex items-center justify-between">
                    <label
                      htmlFor="app-movie-name"
                      className="text-xs font-semibold tracking-wider text-slate-300"
                    >
                      NOMBRE DE LA PELÍCULA
                    </label>
                    {isSearchingTmdb && (
                      <span className="flex items-center gap-1.5 text-xs text-[#00e599]">
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        Buscando en TMDB
                      </span>
                    )}
                  </div>

                  <div className="relative">
                    <Search
                      className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                      aria-hidden="true"
                    />
                    <input
                      id="app-movie-name"
                      type="text"
                      value={movieQuery}
                      onFocus={() => {
                        if (tmdbResults.length > 0) setShowSuggestions(true);
                      }}
                      onChange={(e) => {
                        setMovieQuery(e.target.value);
                        setShowSuggestions(true);
                      }}
                      placeholder="Ej. Oppenheimer"
                      autoComplete="off"
                      className="w-full rounded-xl border border-white/10 bg-[#0f111a]/80 py-3.5 pl-11 pr-10 text-sm text-white placeholder-slate-500 outline-none transition-all focus:border-[#00e599]/70 focus:ring-2 focus:ring-[#00e599]/20"
                    />
                    {movieQuery && (
                      <button
                        type="button"
                        onClick={() => {
                          setMovieQuery('');
                          setSelectedMovie(null);
                          setMovieLogoUrl(null);
                          setTmdbResults([]);
                          setShowSuggestions(false);
                        }}
                        aria-label="Limpiar nombre"
                        className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>

                  {/* TMDB Suggestions Dropdown */}
                  {showSuggestions && tmdbResults.length > 0 && (
                    <div className="absolute left-0 right-0 top-full z-30 mt-2 overflow-hidden rounded-xl border border-white/10 bg-[#121521]/95 shadow-2xl backdrop-blur-xl">
                      <ul className="max-h-56 divide-y divide-white/5 overflow-y-auto">
                        {tmdbResults.map((movie) => (
                          <li key={movie.id}>
                            <button
                              type="button"
                              onClick={() => {
                                setMovieQuery(movie.title);
                                selectMovie(movie);
                              }}
                              className={`flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left text-sm transition-colors hover:bg-white/10 ${
                                selectedMovie?.id === movie.id
                                  ? 'bg-[#00e599]/10 text-[#00e599]'
                                  : 'text-slate-200'
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-3">
                                <Film className="h-4 w-4 shrink-0 text-slate-400" />
                                <span className="truncate font-medium">{movie.title}</span>
                              </div>
                              <span className="shrink-0 font-mono text-xs tabular-nums text-slate-400">
                                {movie.release_date ? movie.release_date.slice(0, 4) : '—'}
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>

                {/* Input 2: URL DEL PROVEEDOR */}
                <div>
                  <label
                    htmlFor="app-provider-url"
                    className="mb-2 block text-xs font-semibold tracking-wider text-slate-300"
                  >
                    URL DEL PROVEEDOR
                  </label>
                  <div className="relative">
                    <Link2
                      className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                      aria-hidden="true"
                    />
                    <input
                      id="app-provider-url"
                      type="url"
                      required
                      value={providerUrl}
                      onChange={(e) => setProviderUrl(e.target.value)}
                      placeholder="https://streamwish.to/e/..."
                      className="w-full rounded-xl border border-white/10 bg-[#0f111a]/80 py-3.5 pl-11 pr-10 text-sm text-white placeholder-slate-500 outline-none transition-all focus:border-[#00e599]/70 focus:ring-2 focus:ring-[#00e599]/20"
                    />
                    {providerUrl && (
                      <button
                        type="button"
                        onClick={() => setProviderUrl('')}
                        aria-label="Borrar URL"
                        className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Green Submit Button */}
                <button
                  type="submit"
                  disabled={isExtracting}
                  className="flex w-full cursor-pointer items-center justify-center gap-2.5 rounded-xl bg-[#00e599] px-6 py-3.5 text-sm font-bold tracking-wide text-[#0f111a] shadow-[0_0_24px_rgba(0,229,153,0.28)] transition-all hover:bg-[#19f0a8] disabled:cursor-not-allowed disabled:opacity-65 whitespace-nowrap"
                >
                  {isExtracting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>PROCESANDO...</span>
                    </>
                  ) : (
                    <>
                      <Zap className="h-4 w-4" />
                      <span>LIMPIAR URL</span>
                    </>
                  )}
                </button>
              </form>

              {/* Loading Message */}
              {isExtracting && (
                <div className="mt-6 flex items-center justify-center gap-3 rounded-xl border border-[#00e599]/25 bg-[#00e599]/5 px-4 py-4 text-sm font-medium text-[#00e599]">
                  <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                  <span>Limpiando URL, esto puede tardar unos segundos...</span>
                </div>
              )}

              {/* Diagnostic Error */}
              {diagnostic && (
                <div
                  role="alert"
                  className="mt-6 rounded-xl border border-rose-500/35 bg-rose-950/35 p-5"
                >
                  <div className="flex items-start gap-3">
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <h2 className="text-sm font-bold text-rose-200">
                          Error al extraer enlace
                          {diagnostic.statusCode ? ` · HTTP ${diagnostic.statusCode}` : ''}
                        </h2>
                        <span className="font-mono text-xs tabular-nums text-rose-300/80">
                          {diagnostic.timestamp}
                        </span>
                      </div>
                      <p className="text-sm text-rose-100">{diagnostic.message}</p>
                      {diagnostic.details && (
                        <pre className="max-h-32 overflow-auto rounded-lg border border-rose-500/20 bg-[#0f111a]/80 p-3 font-mono text-xs text-rose-200/90">
                          {diagnostic.details}
                        </pre>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Extraction Result */}
              {extractedUrl && !isExtracting && (
                <div className="mt-7 space-y-4 border-t border-white/10 pt-6">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs font-medium text-slate-400">
                      <span>Enlace generado vía /api/extract</span>
                      <span className="text-[#00e599]">Listo para reproducir</span>
                    </div>
                    <div className="flex items-center gap-2 rounded-xl border border-[#00e599]/30 bg-[#0f111a]/90 px-4 py-3 font-['JetBrains_Mono',monospace] text-xs text-slate-200">
                      <span className="truncate">{extractedUrl}</span>
                    </div>
                  </div>

                  {/* Result Action Buttons */}
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => setActiveView('player')}
                      className="inline-flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#00e599] px-5 py-3 text-xs font-bold tracking-wider text-[#0f111a] shadow-[0_0_20px_rgba(0,229,153,0.28)] transition-all hover:bg-[#19f0a8] whitespace-nowrap"
                    >
                      <Play className="h-4 w-4 fill-current" />
                      <span>REPRODUCIR</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleCopyUrl()}
                      className="inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-white/15 bg-[#191d2b] px-5 py-3 text-xs font-bold tracking-wider text-white transition-colors hover:border-[#00e599]/60 hover:text-[#00e599] whitespace-nowrap"
                    >
                      {copied ? (
                        <>
                          <Check className="h-4 w-4 text-[#00e599]" />
                          <span className="text-[#00e599]">COPIADO</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-4 w-4" />
                          <span>COPIAR</span>
                        </>
                      )}
                    </button>

                    <a
                      href={extractedUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center justify-center gap-2 rounded-xl border border-white/15 bg-[#191d2b] px-5 py-3 text-xs font-bold tracking-wider text-white transition-colors hover:border-[#00e599]/60 hover:text-[#00e599] whitespace-nowrap"
                    >
                      <ExternalLink className="h-4 w-4" />
                      <span>ABRIR EN OTRA PESTAÑA</span>
                    </a>
                  </div>
                </div>
              )}
            </div>
          </div>
        </main>
      )}

      {/* License / Source Code Modal */}
      {licenseModalOpen && (
        <div
          onClick={() => setLicenseModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg rounded-2xl border border-white/15 bg-[#141722] p-7 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white">
                  Código fuente completo · FilmexProxy
                </h2>
                <p className="mt-1 text-sm text-slate-400">
                  Despliega tu propia instancia privada en Docker o Cloud Run.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLicenseModalOpen(false)}
                aria-label="Cerrar ventana"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="mt-5 space-y-3 border-y border-white/10 py-5 text-sm text-slate-300">
              <div className="flex items-center justify-between">
                <span>Backend Python (FastAPI + Playwright)</span>
                <span className="font-semibold text-[#00e599]">Incluido</span>
              </div>
              <div className="flex items-center justify-between">
                <span>Frontend React + Tailwind + HLS Player</span>
                <span className="font-semibold text-[#00e599]">Incluido</span>
              </div>
              <div className="flex items-center justify-between">
                <span>Integración TMDB Backdrop & Logo PNG</span>
                <span className="font-semibold text-[#00e599]">Incluido</span>
              </div>
              <div className="flex items-center justify-between">
                <span>Dockerfile listo para producción</span>
                <span className="font-semibold text-[#00e599]">Incluido</span>
              </div>
            </div>

            <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setLicenseModalOpen(false)}
                className="rounded-xl border border-white/15 px-4 py-2.5 text-xs font-semibold text-slate-300 hover:bg-white/5 hover:text-white"
              >
                Cerrar
              </button>
              <button
                type="button"
                onClick={() => {
                  setLicenseModalOpen(false);
                  setActiveView('app');
                }}
                className="rounded-xl bg-[#00e599] px-5 py-2.5 text-xs font-bold text-[#0f111a] hover:bg-[#19f0a8]"
              >
                Probar Demo en Vivo
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
