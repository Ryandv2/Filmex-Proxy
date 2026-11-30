import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls, { type Level, type MediaPlaylist } from 'hls.js';
// Imagen opcional del hero: si existe en src/assets/images/ se usa; si no, se muestra el degradado.
const heroImageModules = import.meta.glob('./assets/images/hero_movie_still_*.{jpg,jpeg,png,webp}', {
  eager: true,
  import: 'default',
}) as Record<string, string>;
const heroMovieStill: string = Object.values(heroImageModules)[0] ?? '';
import {
  CircleAlert as AlertCircle,
  ArrowLeft,
  ArrowRight,
  Captions,
  Cast,
  Check,
  Copy,
  ExternalLink,
  Film,
  Image as ImageIcon,
  Languages,
  Layers,
  Link2,
  LoaderCircle as Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Tv,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';

type ViewMode = 'landing' | 'app';
type StepState = 1 | 2 | 3;
type SettingsTab = 'quality' | 'audio' | 'subtitles';

interface TmdbSearchResult {
  id: number;
  media_type: 'movie' | 'tv';
  title?: string;
  name?: string;
  release_date?: string;
  first_air_date?: string;
  backdrop_path: string | null;
  poster_path: string | null;
}

interface SelectedMedia {
  id: number;
  mediaType: 'movie' | 'tv';
  title: string;
  year: string;
  backdropUrl: string;
  originalTitle: string;
  originalBackdropUrl: string;
}

interface ExtractResponse {
  success?: boolean;
  error?: string;
  video?: {
    url?: string;
    proxy_url?: string;
  };
}

interface ImaAdDisplayContainer {
  initialize: () => void;
  destroy?: () => void;
}

interface ImaAdsRequest {
  adTagUrl: string;
  linearAdSlotWidth: number;
  linearAdSlotHeight: number;
  nonLinearAdSlotWidth: number;
  nonLinearAdSlotHeight: number;
}

interface ImaAdsManager {
  addEventListener: (event: string, handler: (e?: unknown) => void, useCapture?: boolean) => void;
  init: (width: number, height: number, viewMode: string) => void;
  start: () => void;
  resize: (width: number, height: number, viewMode: string) => void;
  destroy: () => void;
}

interface ImaAdsManagerLoadedEvent {
  getAdsManager: (contentPlayback: HTMLVideoElement) => ImaAdsManager;
}

interface ImaAdsLoader {
  addEventListener: (
    event: string,
    handler: (e: ImaAdsManagerLoadedEvent | unknown) => void,
    useCapture?: boolean
  ) => void;
  requestAds: (adsRequest: ImaAdsRequest) => void;
  contentComplete: () => void;
  destroy?: () => void;
}

interface ImaNamespace {
  AdDisplayContainer: new (
    containerElement: HTMLElement,
    videoElement: HTMLVideoElement
  ) => ImaAdDisplayContainer;
  AdsLoader: new (adDisplayContainer: ImaAdDisplayContainer) => ImaAdsLoader;
  AdsRequest: new () => ImaAdsRequest;
  AdsManagerLoadedEvent: {
    Type: {
      ADS_MANAGER_LOADED: string;
    };
  };
  AdErrorEvent: {
    Type: {
      AD_ERROR: string;
    };
  };
  AdEvent: {
    Type: {
      CONTENT_PAUSE_REQUESTED: string;
      CONTENT_RESUME_REQUESTED: string;
      ALL_ADS_COMPLETED: string;
    };
  };
  ViewMode: {
    NORMAL: string;
    FULLSCREEN: string;
  };
}

declare global {
  interface Window {
    google?: {
      ima?: ImaNamespace;
    };
  }
}

const TMDB_API_BASE = 'https://api.themoviedb.org/3';
const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p';
const GOOGLE_IMA_SDK_URL = 'https://imasdk.googleapis.com/js/sdkloader/ima3.js';


const TRACKING_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'ref',
  '_ga',
]);

function cleanProviderUrl(raw: string): string {
  const trimmed = raw.trim();
  const parsed = new URL(trimmed);
  for (const key of [...parsed.searchParams.keys()]) {
    if (TRACKING_PARAMS.has(key.toLowerCase())) {
      parsed.searchParams.delete(key);
    }
  }
  return parsed.toString();
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatTrackLabel(track: MediaPlaylist, fallbackPrefix: string, index: number): string {
  if (track.name && track.name.trim()) return track.name.trim();
  if (track.lang && track.lang.trim()) {
    const langMap: Record<string, string> = {
      es: 'Español',
      spa: 'Español',
      'es-419': 'Español (Latino)',
      'es-es': 'Español (España)',
      en: 'Inglés',
      eng: 'Inglés',
      fr: 'Francés',
      fra: 'Francés',
      pt: 'Portugués',
      por: 'Portugués',
      de: 'Alemán',
      it: 'Italiano',
      ja: 'Japonés',
      jpn: 'Japonés',
      ko: 'Coreano',
    };
    const normalized = track.lang.toLowerCase();
    return langMap[normalized] || track.lang.toUpperCase();
  }
  return `${fallbackPrefix} ${index + 1}`;
}

// Se rellena en runtime desde /api/config (TMDB_API_KEY de Render); no requiere recompilar.
let runtimeTmdbKey = '';

function buildTmdbHeadersAndQuery(): {
  headers: Record<string, string>;
  apiKeyParam: string;
  hasCredentials: boolean;
} {
  const envToken = (import.meta.env.VITE_TMDB_TOKEN as string | undefined)?.trim() || '';
  const envKey = (import.meta.env.VITE_TMDB_API_KEY as string | undefined)?.trim() || '';
  // Un token v4 (Bearer) es largo; una API key v3 mide 32 caracteres.
  const token = envToken || (runtimeTmdbKey.length > 40 ? runtimeTmdbKey : '');
  const apiKey = envKey || (runtimeTmdbKey && runtimeTmdbKey.length <= 40 ? runtimeTmdbKey : '');

  if (token) {
    return {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      apiKeyParam: '',
      hasCredentials: true,
    };
  }

  if (apiKey) {
    return {
      headers: {
        Accept: 'application/json',
      },
      apiKeyParam: `&api_key=${encodeURIComponent(apiKey)}`,
      hasCredentials: true,
    };
  }

  return {
    headers: { Accept: 'application/json' },
    apiKeyParam: '',
    hasCredentials: false,
  };
}

function Skip15Icon({
  direction,
  className = 'h-8 w-8 sm:h-10 sm:w-10',
}: {
  direction: 'back' | 'forward';
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 36 36"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      {direction === 'back' ? (
        <>
          <path
            d="M11.2 10.6A11.5 11.5 0 1 1 6.5 18"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
          <path
            d="M11.5 6.5L10.8 11.2L15.5 11.5"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      ) : (
        <>
          <path
            d="M24.8 10.6A11.5 11.5 0 1 0 29.5 18"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
          />
          <path
            d="M24.5 6.5L25.2 11.2L20.5 11.5"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
      <text
        x="18"
        y="21.5"
        textAnchor="middle"
        fill="currentColor"
        fontSize="10"
        fontWeight="700"
        fontFamily="var(--font-sans)"
      >
        15
      </text>
    </svg>
  );
}

export default function App() {
  const [currentView, setCurrentView] = useState<ViewMode>('landing');
  const [heroImageFailed, setHeroImageFailed] = useState(false);
  const [isBenefitsVisible, setIsBenefitsVisible] = useState(false);
  const benefitsSectionRef = useRef<HTMLElement | null>(null);
  const [currentStep, setCurrentStep] = useState<StepState>(1);

  // Estado 1: Formulario y búsqueda TMDB
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<TmdbSearchResult[]>([]);
  const [isSearchingTmdb, setIsSearchingTmdb] = useState(false);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [tmdbNotice, setTmdbNotice] = useState<string | null>(null);
  const [selectedMedia, setSelectedMedia] = useState<SelectedMedia | null>(null);

  // Campos manuales/editables (rellenables desde TMDB o a mano)
  const [movieTitle, setMovieTitle] = useState('');
  const [movieYear, setMovieYear] = useState('');
  const [backdropUrl, setBackdropUrl] = useState('');
  const [tmdbBackdrops, setTmdbBackdrops] = useState<Array<{ thumbUrl: string; fullUrl: string }>>(
    []
  );
  const [isLoadingBackdrops, setIsLoadingBackdrops] = useState(false);

  const [providerUrl, setProviderUrl] = useState('');
  const [vastUrl, setVastUrl] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Estado 2 y 3: Extracción y reproducción
  const [extractedVideoUrl, setExtractedVideoUrl] = useState('');
  const [activeVastUrl, setActiveVastUrl] = useState('');
  const [copiedLink, setCopiedLink] = useState(false);

  // Referencias del reproductor
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const adContainerRef = useRef<HTMLDivElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const extractAbortRef = useRef<AbortController | null>(null);
  const controlsTimerRef = useRef<number | null>(null);
  const castTimerRef = useRef<number | null>(null);
  const searchBoxRef = useRef<HTMLDivElement | null>(null);

  // Referencias y estado de anuncios VAST (Google IMA SDK)
  const adDisplayContainerRef = useRef<ImaAdDisplayContainer | null>(null);
  const adsLoaderRef = useRef<ImaAdsLoader | null>(null);
  const adsManagerRef = useRef<ImaAdsManager | null>(null);
  const adTimeoutRef = useRef<number | null>(null);
  const hasAttemptedPrerollRef = useRef(false);
  const adRequestTimedOutRef = useRef(false);
  const [imaReady, setImaReady] = useState(false);
  const [imaLoadFailed, setImaLoadFailed] = useState(false);
  const [isAdLoading, setIsAdLoading] = useState(false);
  const [isAdPlaying, setIsAdPlaying] = useState(false);

  // Estado de reproducción
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [playerError, setPlayerError] = useState<string | null>(null);

  // Detección automática de capacidades HLS
  const [qualityLevels, setQualityLevels] = useState<Level[]>([]);
  const [selectedLevel, setSelectedLevel] = useState<number>(-1);
  const [audioTracks, setAudioTracks] = useState<MediaPlaylist[]>([]);
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<number>(0);
  const [subtitleTracks, setSubtitleTracks] = useState<MediaPlaylist[]>([]);
  const [selectedSubtitleTrack, setSelectedSubtitleTrack] = useState<number>(-1);

  // Modal de Ajustes y Google Cast
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsTab>('quality');
  const [castMessage, setCastMessage] = useState<string | null>(null);
  const [isCastConnected, setIsCastConnected] = useState(false);

  const hasQualityOptions = qualityLevels.length > 1;
  const hasAudioOptions = audioTracks.length > 1;
  const hasSubtitleOptions = subtitleTracks.length > 0;
  const hasAnySettings = hasQualityOptions || hasAudioOptions || hasSubtitleOptions;

  // Leer la clave de TMDB desde el backend al iniciar
  useEffect(() => {
    fetch('/api/config')
      .then((r) => r.json())
      .then((c: { tmdbKey?: string }) => {
        if (typeof c?.tmdbKey === 'string') runtimeTmdbKey = c.tmdbKey.trim();
      })
      .catch(() => {});
  }, []);

  const absoluteVideoUrl = useMemo(() => {
    if (!extractedVideoUrl) return '';
    try {
      return new URL(extractedVideoUrl, window.location.origin).href;
    } catch {
      return extractedVideoUrl;
    }
  }, [extractedVideoUrl]);

  // Ajustar pestaña activa automáticamente según capacidades disponibles
  useEffect(() => {
    if (hasQualityOptions) {
      setActiveSettingsTab((prev) =>
        prev === 'audio' && hasAudioOptions
          ? 'audio'
          : prev === 'subtitles' && hasSubtitleOptions
            ? 'subtitles'
            : 'quality'
      );
    } else if (hasAudioOptions) {
      setActiveSettingsTab((prev) =>
        prev === 'subtitles' && hasSubtitleOptions ? 'subtitles' : 'audio'
      );
    } else if (hasSubtitleOptions) {
      setActiveSettingsTab('subtitles');
    }
  }, [hasQualityOptions, hasAudioOptions, hasSubtitleOptions]);

  // Cerrar dropdown de búsqueda al hacer clic fuera
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(event.target as Node)) {
        setIsDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Búsqueda TMDB con debounce de 500ms
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setSearchResults([]);
      setIsDropdownOpen(false);
      setTmdbNotice(null);
      return;
    }

    if (selectedMedia && trimmed === selectedMedia.originalTitle) {
      return;
    }

    const { headers, apiKeyParam, hasCredentials } = buildTmdbHeadersAndQuery();
    if (!hasCredentials) {
      setSearchResults([]);
      setIsDropdownOpen(false);
      setTmdbNotice(
        'Configura VITE_TMDB_API_KEY o VITE_TMDB_TOKEN en el entorno para buscar títulos en TMDB.'
      );
      return;
    }

    setTmdbNotice(null);
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setIsSearchingTmdb(true);
      try {
        const url = `${TMDB_API_BASE}/search/multi?query=${encodeURIComponent(
          trimmed
        )}&include_adult=false&language=es-ES&page=1${apiKeyParam}`;
        const res = await fetch(url, { headers, signal: controller.signal });

        if (!res.ok) {
          throw new Error(`TMDB respondió con estado ${res.status}`);
        }

        const data = (await res.json()) as { results?: TmdbSearchResult[] };
        const filtered = (data.results || [])
          .filter((item) => item.media_type === 'movie' || item.media_type === 'tv')
          .slice(0, 8);

        setSearchResults(filtered);
        setIsDropdownOpen(true);
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          setTmdbNotice('No se pudo consultar TMDB en este momento.');
          setSearchResults([]);
        }
      } finally {
        setIsSearchingTmdb(false);
      }
    }, 500);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, selectedMedia]);

  const runTmdbSearch = useCallback(async (queryText: string, signal?: AbortSignal) => {
    const trimmed = queryText.trim();
    if (!trimmed) return;

    const { headers, apiKeyParam, hasCredentials } = buildTmdbHeadersAndQuery();
    if (!hasCredentials) {
      setSearchResults([]);
      setIsDropdownOpen(false);
      setTmdbNotice(
        'Configura VITE_TMDB_API_KEY o VITE_TMDB_TOKEN en el entorno para buscar en TMDB, o rellena los campos manualmente.'
      );
      return;
    }

    setTmdbNotice(null);
    setIsSearchingTmdb(true);
    try {
      const url = `${TMDB_API_BASE}/search/multi?query=${encodeURIComponent(
        trimmed
      )}&include_adult=false&language=es-ES&page=1${apiKeyParam}`;
      const res = await fetch(url, { headers, signal });

      if (!res.ok) {
        throw new Error(`TMDB respondió con estado ${res.status}`);
      }

      const data = (await res.json()) as { results?: TmdbSearchResult[] };
      const filtered = (data.results || [])
        .filter((item) => item.media_type === 'movie' || item.media_type === 'tv')
        .slice(0, 8);

      setSearchResults(filtered);
      setIsDropdownOpen(true);
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setTmdbNotice('No se pudo consultar TMDB en este momento.');
        setSearchResults([]);
      }
    } finally {
      setIsSearchingTmdb(false);
    }
  }, []);

  const fetchTmdbBackdrops = useCallback(
    async (id: number, mediaType: 'movie' | 'tv', defaultBackdropPath: string | null) => {
      const { headers, apiKeyParam, hasCredentials } = buildTmdbHeadersAndQuery();
      const fallback = defaultBackdropPath
        ? [
            {
              thumbUrl: `${TMDB_IMAGE_BASE}/w300${defaultBackdropPath}`,
              fullUrl: `${TMDB_IMAGE_BASE}/original${defaultBackdropPath}`,
            },
          ]
        : [];

      if (!hasCredentials) {
        setTmdbBackdrops(fallback);
        return;
      }

      setIsLoadingBackdrops(true);
      try {
        const url = `${TMDB_API_BASE}/${mediaType}/${id}/images?include_image_language=null,es,en${apiKeyParam}`;
        const res = await fetch(url, { headers });
        if (!res.ok) {
          setTmdbBackdrops(fallback);
          return;
        }

        const data = (await res.json()) as {
          backdrops?: Array<{ file_path: string }>;
        };

        const rawBackdrops = data.backdrops || [];
        const uniquePaths: string[] = [];
        if (defaultBackdropPath) {
          uniquePaths.push(defaultBackdropPath);
        }
        for (const entry of rawBackdrops) {
          if (entry.file_path && !uniquePaths.includes(entry.file_path)) {
            uniquePaths.push(entry.file_path);
          }
          if (uniquePaths.length >= 5) break;
        }

        const formatted = uniquePaths.slice(0, 5).map((filePath) => ({
          thumbUrl: `${TMDB_IMAGE_BASE}/w300${filePath}`,
          fullUrl: `${TMDB_IMAGE_BASE}/original${filePath}`,
        }));

        setTmdbBackdrops(formatted.length > 0 ? formatted : fallback);
        if (formatted.length > 0 && !defaultBackdropPath) {
          setBackdropUrl(formatted[0].fullUrl);
        }
      } catch {
        setTmdbBackdrops(fallback);
      } finally {
        setIsLoadingBackdrops(false);
      }
    },
    []
  );

  const handleSelectMedia = (item: TmdbSearchResult) => {
    const title = item.title || item.name || 'Sin título';
    const rawDate = item.release_date || item.first_air_date || '';
    const year = rawDate ? rawDate.slice(0, 4) : '';
    const tmdbBackdrop = item.backdrop_path
      ? `${TMDB_IMAGE_BASE}/original${item.backdrop_path}`
      : '';

    setSearchQuery(title);
    setMovieTitle(title);
    setMovieYear(year);
    setBackdropUrl(tmdbBackdrop);
    setIsDropdownOpen(false);
    setSelectedMedia({
      id: item.id,
      mediaType: item.media_type,
      title,
      year,
      backdropUrl: tmdbBackdrop,
      originalTitle: title,
      originalBackdropUrl: tmdbBackdrop,
    });

    fetchTmdbBackdrops(item.id, item.media_type, item.backdrop_path);
  };

  // Enviar formulario -> Estado 2 -> POST /api/extract -> Estado 3
  const handleFormSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setErrorMessage(null);

    if (!providerUrl.trim()) {
      setErrorMessage('Ingresa la URL del proveedor para extraer el enlace de video.');
      return;
    }

    let cleanedUrl: string;
    try {
      cleanedUrl = cleanProviderUrl(providerUrl);
      setProviderUrl(cleanedUrl);
    } catch {
      setErrorMessage('La URL ingresada no es válida. Asegúrate de incluir http:// o https://');
      return;
    }

    setCurrentStep(2);

    const controller = new AbortController();
    extractAbortRef.current = controller;

    try {
      const response = await fetch('/api/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: cleanedUrl }),
        signal: controller.signal,
      });

      const payload = (await response.json().catch(() => ({}))) as ExtractResponse;

      if (!response.ok) {
        throw new Error(
          payload.error || 'No se pudo extraer el enlace de video desde el proveedor.'
        );
      }

      const resolvedUrl = payload.video?.proxy_url || payload.video?.url;
      if (!resolvedUrl) {
        throw new Error('La respuesta del servidor no contiene una URL de video válida.');
      }

      hasAttemptedPrerollRef.current = false;
      setImaLoadFailed(false);
      setIsAdLoading(false);
      setIsAdPlaying(false);
      setActiveVastUrl(vastUrl.trim());
      setExtractedVideoUrl(resolvedUrl);
      setPlayerError(null);
      setIsPlaying(false);
      setIsBuffering(true);
      setCurrentTime(0);
      setDuration(0);
      setBufferedEnd(0);
      setQualityLevels([]);
      setSelectedLevel(-1);
      setAudioTracks([]);
      setSelectedAudioTrack(0);
      setSubtitleTracks([]);
      setSelectedSubtitleTrack(-1);
      setIsSettingsOpen(false);
      setCastMessage(null);
      setCurrentStep(3);
    } catch (err) {
      if ((err as Error).name === 'AbortError') {
        setCurrentStep(1);
        return;
      }
      const message =
        err instanceof Error ? err.message : 'Ocurrió un error al extraer el video.';
      setErrorMessage(message);
      setCurrentStep(1);
    } finally {
      extractAbortRef.current = null;
    }
  };

  const handleCancelExtraction = () => {
    if (extractAbortRef.current) {
      extractAbortRef.current.abort();
      extractAbortRef.current = null;
    }
    setCurrentStep(1);
  };

  // Inicializar hls.js y detectar calidades, audios y subtítulos en Estado 3
  useEffect(() => {
    if (currentStep !== 3 || !extractedVideoUrl || !videoRef.current) {
      return;
    }

    const video = videoRef.current;
    setPlayerError(null);
    setIsBuffering(true);
    setIsPlaying(false);

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const lower = extractedVideoUrl.toLowerCase();
    const isDirectMp4 =
      (lower.endsWith('.mp4') || lower.endsWith('.webm')) && !lower.includes('m3u8');

    if (!isDirectMp4 && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 90,
      });
      hlsRef.current = hls;

      hls.loadSource(extractedVideoUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        setQualityLevels(data.levels || hls.levels || []);
        setSelectedLevel(hls.autoLevelEnabled ? -1 : hls.currentLevel);

        const parsedAudio = hls.audioTracks || [];
        setAudioTracks(parsedAudio);
        if (hls.audioTrack >= 0) {
          setSelectedAudioTrack(hls.audioTrack);
        }

        const parsedSubs = hls.subtitleTracks || [];
        setSubtitleTracks(parsedSubs);
        setSelectedSubtitleTrack(hls.subtitleTrack);

        setIsBuffering(false);
      });

      hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        if (hls.autoLevelEnabled) {
          setSelectedLevel(-1);
        } else {
          setSelectedLevel(data.level);
        }
      });

      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_event, data) => {
        const tracks = data.audioTracks || hls.audioTracks || [];
        setAudioTracks([...tracks]);
        if (hls.audioTrack >= 0) {
          setSelectedAudioTrack(hls.audioTrack);
        }
      });

      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => {
        setSelectedAudioTrack(data.id);
      });

      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, (_event, data) => {
        const tracks = data.subtitleTracks || hls.subtitleTracks || [];
        setSubtitleTracks([...tracks]);
        setSelectedSubtitleTrack(hls.subtitleTrack);
      });

      hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, (_event, data) => {
        setSelectedSubtitleTrack(data.id);
      });

      let recoveredOnce = false;
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;

        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && !recoveredOnce) {
          recoveredOnce = true;
          hls.startLoad();
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recoveredOnce) {
          recoveredOnce = true;
          hls.recoverMediaError();
          return;
        }

        setIsBuffering(false);
        setPlayerError(
          'No se pudo cargar el stream HLS. Verifica que el enlace sea accesible o ábrelo en otra pestaña.'
        );
      });

      return () => {
        hls.destroy();
        hlsRef.current = null;
      };
    }

    // Fallback nativo (Safari HLS o MP4 directo)
    video.src = extractedVideoUrl;
    const onCanPlay = () => setIsBuffering(false);
    const onNativeError = () => {
      setIsBuffering(false);
      setPlayerError('El navegador no pudo reproducir este formato de video.');
    };

    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('error', onNativeError);

    return () => {
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('error', onNativeError);
      video.removeAttribute('src');
      video.load();
    };
  }, [currentStep, extractedVideoUrl]);

  // Sincronizar eventos del elemento <video>
  useEffect(() => {
    const video = videoRef.current;
    if (!video || currentStep !== 3) return;

    const handlePlay = () => setIsPlaying(true);
    const handlePause = () => setIsPlaying(false);
    const handleWaiting = () => setIsBuffering(true);
    const handlePlaying = () => {
      setIsPlaying(true);
      setIsBuffering(false);
    };
    const handleCanPlay = () => setIsBuffering(false);
    const handleTimeUpdate = () => {
      setCurrentTime(video.currentTime || 0);
      if (video.buffered.length > 0) {
        setBufferedEnd(video.buffered.end(video.buffered.length - 1));
      }
    };
    const handleLoadedMetadata = () => {
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    };
    const handleDurationChange = () => {
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
    };
    const handleVolumeChange = () => {
      setVolume(video.volume);
      setIsMuted(video.muted);
    };

    video.addEventListener('play', handlePlay);
    video.addEventListener('pause', handlePause);
    video.addEventListener('waiting', handleWaiting);
    video.addEventListener('playing', handlePlaying);
    video.addEventListener('canplay', handleCanPlay);
    video.addEventListener('timeupdate', handleTimeUpdate);
    video.addEventListener('loadedmetadata', handleLoadedMetadata);
    video.addEventListener('durationchange', handleDurationChange);
    video.addEventListener('volumechange', handleVolumeChange);

    return () => {
      video.removeEventListener('play', handlePlay);
      video.removeEventListener('pause', handlePause);
      video.removeEventListener('waiting', handleWaiting);
      video.removeEventListener('playing', handlePlaying);
      video.removeEventListener('canplay', handleCanPlay);
      video.removeEventListener('timeupdate', handleTimeUpdate);
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      video.removeEventListener('durationchange', handleDurationChange);
      video.removeEventListener('volumechange', handleVolumeChange);
    };
  }, [currentStep]);

  // Cargar dinámicamente el SDK de Google IMA (ima3.js) solo si hay URL VAST
  useEffect(() => {
    if (currentStep !== 3 || !activeVastUrl) {
      return;
    }

    if (window.google?.ima) {
      setImaReady(true);
      setImaLoadFailed(false);
      return;
    }

    const existingScript = document.querySelector<HTMLScriptElement>(
      `script[src="${GOOGLE_IMA_SDK_URL}"]`
    );

    if (existingScript) {
      const onLoad = () => {
        if (window.google?.ima) {
          setImaReady(true);
          setImaLoadFailed(false);
        } else {
          setImaLoadFailed(true);
        }
      };
      const onError = () => setImaLoadFailed(true);
      existingScript.addEventListener('load', onLoad);
      existingScript.addEventListener('error', onError);
      return () => {
        existingScript.removeEventListener('load', onLoad);
        existingScript.removeEventListener('error', onError);
      };
    }

    const script = document.createElement('script');
    script.src = GOOGLE_IMA_SDK_URL;
    script.async = true;
    script.onload = () => {
      if (window.google?.ima) {
        setImaReady(true);
        setImaLoadFailed(false);
      } else {
        setImaLoadFailed(true);
      }
    };
    script.onerror = () => {
      setImaLoadFailed(true);
    };
    document.head.appendChild(script);
  }, [currentStep, activeVastUrl]);

  // Inicializar AdDisplayContainer y AdsLoader cuando ima3.js, la URL VAST y los contenedores estén listos
  useEffect(() => {
    if (
      currentStep !== 3 ||
      !activeVastUrl ||
      !imaReady ||
      !adContainerRef.current ||
      !videoRef.current
    ) {
      return;
    }

    const ima = window.google?.ima;
    if (!ima) {
      setImaLoadFailed(true);
      return;
    }

    const adContainer = adContainerRef.current;
    const video = videoRef.current;

    const adDisplayContainer = new ima.AdDisplayContainer(adContainer, video);
    const adsLoader = new ima.AdsLoader(adDisplayContainer);

    adDisplayContainerRef.current = adDisplayContainer;
    adsLoaderRef.current = adsLoader;

    const resumeContentVideo = () => {
      if (adTimeoutRef.current) {
        window.clearTimeout(adTimeoutRef.current);
        adTimeoutRef.current = null;
      }
      setIsAdLoading(false);
      setIsAdPlaying(false);
      if (video.paused || video.ended) {
        video.play().catch(() => {});
      }
    };

    const onAdsManagerLoaded = (rawEvent: ImaAdsManagerLoadedEvent | unknown) => {
      if (adTimeoutRef.current) {
        window.clearTimeout(adTimeoutRef.current);
        adTimeoutRef.current = null;
      }
      if (adRequestTimedOutRef.current) {
        return;
      }

      const loadedEvent = rawEvent as ImaAdsManagerLoadedEvent;
      let adsManager: ImaAdsManager;
      try {
        adsManager = loadedEvent.getAdsManager(video);
      } catch {
        resumeContentVideo();
        return;
      }

      adsManagerRef.current = adsManager;

      adsManager.addEventListener(ima.AdEvent.Type.CONTENT_PAUSE_REQUESTED, () => {
        video.pause();
        setIsAdLoading(false);
        setIsAdPlaying(true);
      });

      adsManager.addEventListener(ima.AdEvent.Type.CONTENT_RESUME_REQUESTED, () => {
        resumeContentVideo();
      });

      adsManager.addEventListener(ima.AdEvent.Type.ALL_ADS_COMPLETED, () => {
        adsManager.destroy();
        if (adsManagerRef.current === adsManager) {
          adsManagerRef.current = null;
        }
        resumeContentVideo();
      });

      adsManager.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, () => {
        adsManager.destroy();
        if (adsManagerRef.current === adsManager) {
          adsManagerRef.current = null;
        }
        resumeContentVideo();
      });

      try {
        const width = playerContainerRef.current?.clientWidth || window.innerWidth;
        const height = playerContainerRef.current?.clientHeight || window.innerHeight;
        const viewMode = document.fullscreenElement
          ? ima.ViewMode.FULLSCREEN
          : ima.ViewMode.NORMAL;
        adsManager.init(width, height, viewMode);
        adsManager.start();
      } catch {
        adsManager.destroy();
        adsManagerRef.current = null;
        resumeContentVideo();
      }
    };

    const onAdsLoaderError = () => {
      if (adsManagerRef.current) {
        adsManagerRef.current.destroy();
        adsManagerRef.current = null;
      }
      resumeContentVideo();
    };

    adsLoader.addEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, onAdsManagerLoaded);
    adsLoader.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, onAdsLoaderError);

    const handleEnded = () => {
      adsLoader.contentComplete();
    };
    video.addEventListener('ended', handleEnded);

    const handleResize = () => {
      if (!adsManagerRef.current) return;
      const width = playerContainerRef.current?.clientWidth || window.innerWidth;
      const height = playerContainerRef.current?.clientHeight || window.innerHeight;
      const viewMode = document.fullscreenElement
        ? ima.ViewMode.FULLSCREEN
        : ima.ViewMode.NORMAL;
      try {
        adsManagerRef.current.resize(width, height, viewMode);
      } catch {
        // Ignorar si aún no está inicializado
      }
    };

    window.addEventListener('resize', handleResize);
    document.addEventListener('fullscreenchange', handleResize);

    return () => {
      window.removeEventListener('resize', handleResize);
      document.removeEventListener('fullscreenchange', handleResize);
      video.removeEventListener('ended', handleEnded);
      if (adTimeoutRef.current) {
        window.clearTimeout(adTimeoutRef.current);
        adTimeoutRef.current = null;
      }
      if (adsManagerRef.current) {
        adsManagerRef.current.destroy();
        adsManagerRef.current = null;
      }
      if (adsLoaderRef.current?.destroy) {
        adsLoaderRef.current.destroy();
      }
      adsLoaderRef.current = null;
      if (adDisplayContainerRef.current?.destroy) {
        adDisplayContainerRef.current.destroy();
      }
      adDisplayContainerRef.current = null;
    };
  }, [currentStep, activeVastUrl, imaReady]);

  // Detectar cambios en pantalla completa
  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Auto-ocultar controles cuando está reproduciendo y el modal de ajustes está cerrado
  const resetControlsHideTimer = useCallback(() => {
    setShowControls(true);
    if (controlsTimerRef.current) {
      window.clearTimeout(controlsTimerRef.current);
    }
    if (isPlaying && !isSettingsOpen) {
      controlsTimerRef.current = window.setTimeout(() => {
        setShowControls(false);
      }, 3000);
    }
  }, [isPlaying, isSettingsOpen]);

  useEffect(() => {
    if (!isPlaying || isSettingsOpen) {
      setShowControls(true);
      if (controlsTimerRef.current) {
        window.clearTimeout(controlsTimerRef.current);
      }
    } else {
      resetControlsHideTimer();
    }
  }, [isPlaying, isSettingsOpen, resetControlsHideTimer]);

  const togglePlayPause = useCallback(async () => {
    const video = videoRef.current;
    if (!video || isAdPlaying || isAdLoading) return;

    if (video.paused || video.ended) {
      // Si el usuario proporcionó URL VAST, solicitar anuncio pre-roll antes de reproducir el video
      const ima = window.google?.ima;
      if (
        activeVastUrl &&
        !hasAttemptedPrerollRef.current &&
        !imaLoadFailed &&
        imaReady &&
        ima &&
        adDisplayContainerRef.current &&
        adsLoaderRef.current
      ) {
        hasAttemptedPrerollRef.current = true;
        adRequestTimedOutRef.current = false;
        setIsAdLoading(true);
        try {
          adDisplayContainerRef.current.initialize();
          const adsRequest = new ima.AdsRequest();
          adsRequest.adTagUrl = activeVastUrl;
          const width = playerContainerRef.current?.clientWidth || window.innerWidth;
          const height = playerContainerRef.current?.clientHeight || window.innerHeight;
          adsRequest.linearAdSlotWidth = width;
          adsRequest.linearAdSlotHeight = height;
          adsRequest.nonLinearAdSlotWidth = width;
          adsRequest.nonLinearAdSlotHeight = Math.max(150, Math.round(height / 3));

          adsLoaderRef.current.requestAds(adsRequest);

          // Respaldo de seguridad si la petición VAST tarda demasiado o se bloquea
          adTimeoutRef.current = window.setTimeout(() => {
            adRequestTimedOutRef.current = true;
            setIsAdLoading(false);
            setIsAdPlaying(false);
            video.play().catch(() => {});
          }, 6000);
          return;
        } catch {
          setIsAdLoading(false);
          setIsAdPlaying(false);
        }
      }

      try {
        await video.play();
      } catch {
        setPlayerError('No se pudo iniciar la reproducción del video.');
      }
    } else {
      video.pause();
    }
  }, [activeVastUrl, imaLoadFailed, imaReady, isAdLoading, isAdPlaying]);

  const seekBy = useCallback((deltaSeconds: number) => {
    const video = videoRef.current;
    if (!video) return;
    const maxDuration = Number.isFinite(video.duration) ? video.duration : 0;
    const next = Math.max(0, Math.min(maxDuration || video.currentTime + deltaSeconds, video.currentTime + deltaSeconds));
    video.currentTime = next;
    setCurrentTime(next);
  }, []);

  const handleSeekChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    if (!video) return;
    const targetTime = parseFloat(event.target.value);
    video.currentTime = targetTime;
    setCurrentTime(targetTime);
  };

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
  }, []);

  const handleVolumeSlider = (event: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    if (!video) return;
    const nextVolume = parseFloat(event.target.value);
    video.volume = nextVolume;
    video.muted = nextVolume === 0;
  };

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
      // Fullscreen rechazado por navegador
    }
  }, []);

  // Handlers del Menú de Ajustes (Calidad, Audio, Subtítulos)
  const handleSelectQuality = (levelIndex: number) => {
    if (hlsRef.current) {
      hlsRef.current.currentLevel = levelIndex;
    }
    setSelectedLevel(levelIndex);
  };

  const handleSelectAudioTrack = (trackIndex: number) => {
    if (hlsRef.current) {
      hlsRef.current.audioTrack = trackIndex;
    }
    setSelectedAudioTrack(trackIndex);
  };

  const handleSelectSubtitleTrack = (trackIndex: number) => {
    if (hlsRef.current) {
      hlsRef.current.subtitleTrack = trackIndex;
      hlsRef.current.subtitleDisplay = trackIndex !== -1;
    }
    setSelectedSubtitleTrack(trackIndex);
  };

  // Atajos de teclado del reproductor
  useEffect(() => {
    if (currentView !== 'app' || currentStep !== 3) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) {
        return;
      }
      if (isAdPlaying || isAdLoading) {
        return;
      }
      if (event.key === 'Escape' && isSettingsOpen) {
        setIsSettingsOpen(false);
        return;
      }
      if (event.code === 'Space' || event.key.toLowerCase() === 'k') {
        event.preventDefault();
        togglePlayPause();
      } else if (event.key.toLowerCase() === 'f') {
        event.preventDefault();
        toggleFullscreen();
      } else if (event.key.toLowerCase() === 'm') {
        event.preventDefault();
        toggleMute();
      } else if (event.code === 'ArrowRight') {
        event.preventDefault();
        seekBy(15);
      } else if (event.code === 'ArrowLeft') {
        event.preventDefault();
        seekBy(-15);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentView, currentStep, isAdLoading, isAdPlaying, isSettingsOpen, togglePlayPause, toggleFullscreen, toggleMute, seekBy]);

  // Google Cast / AirPlay Remote Playback API
  const showTemporaryCastMessage = useCallback((message: string, durationMs = 3500) => {
    setCastMessage(message);
    if (castTimerRef.current) {
      window.clearTimeout(castTimerRef.current);
    }
    if (durationMs > 0) {
      castTimerRef.current = window.setTimeout(() => {
        setCastMessage(null);
      }, durationMs);
    }
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || currentStep !== 3) return;
    const remote = (video as HTMLVideoElement & { remote?: RemotePlayback }).remote;
    if (!remote) return;

    const handleConnect = () => {
      setIsCastConnected(true);
      showTemporaryCastMessage('Conectado a dispositivo externo', 3000);
    };
    const handleConnecting = () => {
      showTemporaryCastMessage('Conectando con dispositivo...', 0);
    };
    const handleDisconnect = () => {
      setIsCastConnected(false);
      showTemporaryCastMessage('Desconectado de la pantalla externa', 2500);
    };

    remote.addEventListener('connect', handleConnect);
    remote.addEventListener('connecting', handleConnecting);
    remote.addEventListener('disconnect', handleDisconnect);

    return () => {
      remote.removeEventListener('connect', handleConnect);
      remote.removeEventListener('connecting', handleConnecting);
      remote.removeEventListener('disconnect', handleDisconnect);
    };
  }, [currentStep, showTemporaryCastMessage]);

  const handleCast = useCallback(async () => {
    const video = videoRef.current as
      | (HTMLVideoElement & {
          remote?: RemotePlayback;
          webkitShowPlaybackTargetPicker?: () => void;
        })
      | null;

    if (!video) return;

    if (video.remote && typeof video.remote.prompt === 'function') {
      try {
        await video.remote.prompt();
        if (video.remote.state === 'connected') {
          setIsCastConnected(true);
          showTemporaryCastMessage('Transmitiendo en dispositivo externo', 3000);
        }
        return;
      } catch (err) {
        const errorName = err instanceof DOMException ? err.name : '';
        if (errorName === 'AbortError') {
          return;
        }
        if (errorName === 'NotSupportedError' || errorName === 'NotFoundError') {
          showTemporaryCastMessage('Cast no disponible en este navegador', 3500);
          return;
        }
      }
    }

    if (typeof video.webkitShowPlaybackTargetPicker === 'function') {
      try {
        video.webkitShowPlaybackTargetPicker();
        return;
      } catch {
        // Continúa al aviso de no disponible
      }
    }

    showTemporaryCastMessage('Cast no disponible en este navegador', 3500);
  }, [showTemporaryCastMessage]);

  const handleBackToSearch = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
    if (castTimerRef.current) {
      window.clearTimeout(castTimerRef.current);
    }
    if (adTimeoutRef.current) {
      window.clearTimeout(adTimeoutRef.current);
      adTimeoutRef.current = null;
    }
    if (adsManagerRef.current) {
      adsManagerRef.current.destroy();
      adsManagerRef.current = null;
    }
    hasAttemptedPrerollRef.current = false;
    setIsAdLoading(false);
    setIsAdPlaying(false);
    setActiveVastUrl('');
    setCastMessage(null);
    setIsCastConnected(false);
    setIsSettingsOpen(false);
    setExtractedVideoUrl('');
    setPlayerError(null);
    setIsPlaying(false);
    setCurrentStep(1);
  };

  const handleCopyLink = async () => {
    if (!absoluteVideoUrl) return;
    try {
      await navigator.clipboard.writeText(absoluteVideoUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2200);
    } catch {
      setCopiedLink(false);
    }
  };

  const handleOpenApp = () => {
    setCurrentView('app');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleOpenLanding = () => {
    if (currentStep === 3) {
      handleBackToSearch();
    } else if (currentStep === 2) {
      handleCancelExtraction();
    }
    setCurrentView('landing');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Animación en cascada de las 3 tarjetas de Beneficios con IntersectionObserver
  useEffect(() => {
    if (currentView !== 'landing') {
      setIsBenefitsVisible(false);
      return;
    }

    if (
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setIsBenefitsVisible(true);
      return;
    }

    const target = benefitsSectionRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') {
      setIsBenefitsVisible(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsBenefitsVisible(true);
          observer.disconnect();
        }
      },
      { threshold: 0.15, rootMargin: '0px 0px -40px 0px' }
    );

    observer.observe(target);
    return () => observer.disconnect();
  }, [currentView]);

  const progressPercent = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
  const bufferedPercent = duration > 0 ? Math.min(100, (bufferedEnd / duration) * 100) : 0;
  const controlsVisible = !isAdPlaying && (showControls || !isPlaying || isSettingsOpen);
  const showPlayerBackdrop =
    Boolean(backdropUrl.trim()) && (!isPlaying || isBuffering || isAdLoading) && !isAdPlaying;

  const benefitCards = [
    {
      title: 'Sin Anuncios',
      description: 'Elimina la publicidad invasiva y reproduce sin interrupciones.',
      icon: ShieldCheck,
    },
    {
      title: 'Calidad ExoPlayer',
      description: 'Controles intuitivos, selección de calidad y subtítulos automáticos.',
      icon: Tv,
    },
    {
      title: 'Integración TMDB',
      description: 'Fondos y metadatos automáticos con TMDB.',
      icon: Layers,
    },
  ];

  return (
    <div className="relative min-h-screen w-full bg-[#0f111a] text-slate-100 overflow-x-hidden">
      {/* =====================================================================
          VISTA 1: LANDING PAGE SaaS
         ===================================================================== */}
      {currentView === 'landing' && (
        <div className="relative min-h-screen w-full bg-[#0f111a] text-slate-100">
          {/* Degradados radiales azul/morado sutiles en las esquinas */}
          <div
            aria-hidden="true"
            className="pointer-events-none fixed inset-0"
            style={{
              background:
                'radial-gradient(circle at 8% 10%, rgba(59, 130, 246, 0.16), transparent 40%), radial-gradient(circle at 92% 12%, rgba(139, 92, 246, 0.16), transparent 42%), radial-gradient(circle at 50% 85%, rgba(0, 229, 153, 0.06), transparent 45%)',
            }}
          />

          {/* 1. BARRA DE NAVEGACIÓN (Navbar limpia) */}
          <header className="sticky top-0 z-40 border-b border-white/10 bg-[#0f111a]/80 backdrop-blur-xl">
            <div className="mx-auto flex max-w-7xl items-center justify-between gap-8 px-4 py-4 sm:px-8">
              <a
                href="#top"
                className="text-xl font-extrabold tracking-tight text-white whitespace-nowrap shrink-0"
              >
                Filmex<span className="text-[#00e599]">Proxy</span>
              </a>

              <div className="flex items-center shrink-0">
                <button
                  type="button"
                  onClick={handleOpenApp}
                  className="inline-flex items-center gap-2 min-h-[40px] rounded-xl bg-[#00e599] hover:bg-[#19f0a8] active:scale-[0.98] px-5 py-2 text-xs sm:text-sm font-bold tracking-wide text-[#07130e] shadow-[0_8px_24px_rgba(0,229,153,0.22)] transition-all cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                >
                  <Zap className="h-4 w-4" />
                  <span>LIMPIAR URL</span>
                </button>
              </div>
            </div>
          </header>

          <main id="top" className="relative z-10">
            {/* 2. HERO SECTION (Centrado + Mockup flotante del reproductor) */}
            <section className="mx-auto max-w-6xl px-4 pt-14 pb-20 sm:px-8 lg:pt-20 lg:pb-24">
              <div className="mx-auto max-w-3xl text-center space-y-6">
                <div className="space-y-3">
                  <h1 className="text-4xl sm:text-6xl font-extrabold tracking-tight text-white text-balance">
                    FILMEXPROXY
                  </h1>
                  <p className="text-lg sm:text-2xl font-extrabold tracking-wide bg-gradient-to-r from-[#00e599] via-sky-400 to-violet-400 bg-clip-text text-transparent">
                    STREAMING SIN LÍMITES
                  </p>
                </div>

                <p className="mx-auto max-w-2xl text-base sm:text-lg leading-relaxed text-slate-300">
                  Pega el enlace de tu proveedor, extrae el video real y disfruta de una experiencia
                  de reproducción premium con controles de calidad, subtítulos y Cast.
                </p>

                <div className="flex items-center justify-center pt-2">
                  <button
                    type="button"
                    onClick={handleOpenApp}
                    className="inline-flex items-center justify-center gap-2.5 min-h-[52px] rounded-xl bg-[#00e599] hover:bg-[#19f0a8] active:scale-[0.99] px-8 py-3.5 text-sm sm:text-base font-bold tracking-wide text-[#07130e] shadow-[0_14px_36px_rgba(0,229,153,0.3)] transition-all cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                  >
                    <Zap className="h-4 w-4" />
                    <span>LIMPIAR URL</span>
                  </button>
                </div>
              </div>

              {/* Visual: Mockup flotante del reproductor final */}
              <div className="mt-14 sm:mt-16 mx-auto max-w-5xl">
                <div className="relative rounded-2xl border border-white/15 bg-[#090b12] shadow-[0_36px_100px_rgba(0,0,0,0.75)] overflow-hidden">
                  <div className="relative aspect-video w-full overflow-hidden">
                    {heroMovieStill && !heroImageFailed ? (
                      <img
                        src={heroMovieStill}
                        alt="Vista previa del reproductor cinematográfico FilmexProxy"
                        referrerPolicy="no-referrer"
                        onError={() => setHeroImageFailed(true)}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div
                        className="h-full w-full flex flex-col items-center justify-center gap-3"
                        style={{
                          background:
                            'radial-gradient(circle at 30% 35%, rgba(56, 189, 248, 0.25), transparent 55%), radial-gradient(circle at 75% 65%, rgba(0, 229, 153, 0.2), transparent 50%), #0b0e17',
                        }}
                      >
                        <Film className="h-12 w-12 text-[#00e599]/80" />
                        <span className="text-sm font-medium text-slate-300">
                          Reproductor cinematográfico FilmexProxy
                        </span>
                      </div>
                    )}

                    {/* Scrim cinematográfico para contraste 4.5:1 */}
                    <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/25 to-black/45" />

                    {/* Controles centrales simulados estilo ExoPlayer */}
                    <div className="absolute inset-0 flex items-center justify-center gap-8 sm:gap-14">
                      <button
                        type="button"
                        onClick={handleOpenApp}
                        aria-label="Retroceder 15 segundos en la demo"
                        className="h-12 w-12 sm:h-14 sm:w-14 flex items-center justify-center rounded-full bg-black/45 hover:bg-black/65 text-white backdrop-blur-sm transition-transform hover:scale-105 cursor-pointer"
                      >
                        <Skip15Icon direction="back" className="h-7 w-7 sm:h-8 sm:w-8" />
                      </button>

                      <button
                        type="button"
                        onClick={handleOpenApp}
                        aria-label="Reproducir en la demo interactiva"
                        className="h-16 w-16 sm:h-20 sm:w-20 flex items-center justify-center rounded-full bg-white/20 hover:bg-[#00e599] text-white hover:text-[#07130e] backdrop-blur-md border border-white/25 transition-all hover:scale-105 cursor-pointer shadow-2xl"
                      >
                        <Play className="h-7 w-7 sm:h-9 sm:w-9 fill-current ml-1" />
                      </button>

                      <button
                        type="button"
                        onClick={handleOpenApp}
                        aria-label="Adelantar 15 segundos en la demo"
                        className="h-12 w-12 sm:h-14 sm:w-14 flex items-center justify-center rounded-full bg-black/45 hover:bg-black/65 text-white backdrop-blur-sm transition-transform hover:scale-105 cursor-pointer"
                      >
                        <Skip15Icon direction="forward" className="h-7 w-7 sm:h-8 sm:w-8" />
                      </button>
                    </div>

                    {/* Barra inferior simulada de controles del reproductor */}
                    <div className="absolute inset-x-0 bottom-0 px-4 pb-4 pt-10 sm:px-7 sm:pb-6">
                      {/* Barra de progreso */}
                      <div className="relative h-1.5 w-full rounded-full bg-white/25 overflow-hidden mb-3 sm:mb-4">
                        <div className="absolute inset-y-0 left-0 w-3/4 rounded-full bg-white/35" />
                        <div className="relative h-full w-2/5 rounded-full bg-white" />
                      </div>

                      <div className="flex items-center justify-between gap-4">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 text-sm sm:text-base font-bold text-white truncate">
                            <span className="truncate">Horizonte Oculto</span>
                            <span aria-hidden="true" className="text-slate-400">
                              ·
                            </span>
                            <span className="font-normal text-slate-300 tabular-nums">2026</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-3 sm:gap-4 text-white/90 shrink-0">
                          <span className="hidden sm:inline font-mono text-xs tabular-nums text-slate-200">
                            42:18 / 02:14:00
                          </span>
                          <Volume2 className="h-4 w-4 sm:h-5 sm:w-5" />
                          <Cast className="h-4 w-4 sm:h-5 sm:w-5" />
                          <Settings className="h-4 w-4 sm:h-5 sm:w-5" />
                          <Maximize className="h-4 w-4 sm:h-5 sm:w-5" />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            {/* 3. SECCIÓN DE BENEFICIOS (Grid de 3 tarjetas visuales con animación fade-in + slide-up en cascada) */}
            <section
              ref={benefitsSectionRef}
              className="mx-auto max-w-6xl px-4 py-14 sm:px-8 lg:py-20"
            >
              <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                {benefitCards.map((benefit, index) => {
                  const Icon = benefit.icon;
                  return (
                    <div
                      key={benefit.title}
                      style={{
                        transitionDelay: isBenefitsVisible ? `${index * 150}ms` : '0ms',
                      }}
                      className={`transition-[opacity,transform] duration-700 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:opacity-100 motion-reduce:translate-y-0 ${
                        isBenefitsVisible
                          ? 'opacity-100 translate-y-0'
                          : 'opacity-0 translate-y-10'
                      }`}
                    >
                      <article className="group h-full rounded-2xl border border-white/10 bg-[#161925]/75 p-7 transition-all duration-300 hover:-translate-y-2 hover:border-[#00e599]/50 hover:shadow-[0_0_20px_rgba(0,229,153,0.15)]">
                        <div className="mb-5 flex h-12 w-12 items-center justify-center rounded-xl bg-white/5 text-slate-300 transition-colors duration-300 group-hover:bg-[#00e599]/15 group-hover:text-[#00e599]">
                          <Icon className="h-6 w-6 transition-colors duration-300 group-hover:text-[#00e599]" />
                        </div>
                        <h2 className="text-xl font-bold text-white mb-2.5">{benefit.title}</h2>
                        <p className="text-sm sm:text-base leading-relaxed text-slate-300">
                          {benefit.description}
                        </p>
                      </article>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 4. CALL TO ACTION (CTA) FINAL */}
            <section className="mx-auto max-w-5xl px-4 pt-10 pb-20 sm:px-8 lg:pb-24">
              <div className="relative overflow-hidden rounded-3xl border border-white/10 bg-[#161925]/70 backdrop-blur-2xl px-6 py-14 text-center shadow-[0_24px_80px_rgba(0,0,0,0.5)] sm:px-12 sm:py-16">
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0"
                  style={{
                    background:
                      'radial-gradient(circle at 50% 0%, rgba(0, 229, 153, 0.14), transparent 60%)',
                  }}
                />
                <div className="relative z-10 mx-auto max-w-xl">
                  <h2 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-white text-balance">
                    ¿Listo para probarlo?
                  </h2>
                  <div className="mt-8 flex justify-center">
                    <button
                      type="button"
                      onClick={handleOpenApp}
                      className="inline-flex items-center justify-center gap-2.5 min-h-[52px] rounded-xl bg-[#00e599] hover:bg-[#19f0a8] active:scale-[0.99] px-8 py-3.5 text-sm sm:text-base font-bold tracking-wide text-[#07130e] shadow-[0_14px_36px_rgba(0,229,153,0.3)] transition-all cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599]"
                    >
                      <span>ACCEDER A LA HERRAMIENTA</span>
                      <ArrowRight className="h-5 w-5" />
                    </button>
                  </div>
                </div>
              </div>
            </section>
          </main>

          {/* Footer discreto */}
          <footer className="border-t border-white/10 py-8">
            <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 text-sm text-slate-400 sm:px-8">
              <span className="font-bold text-white">
                Filmex<span className="text-[#00e599]">Proxy</span>
              </span>
              <button
                type="button"
                onClick={handleOpenApp}
                className="text-[#00e599] hover:text-[#19f0a8] text-xs sm:text-sm font-semibold tracking-wide transition-colors cursor-pointer"
              >
                ACCEDER A LA HERRAMIENTA
              </button>
            </div>
          </footer>
        </div>
      )}

      {/* =====================================================================
          VISTA 2: APP FUNCIONAL (Formulario / Carga / Reproductor)
         ===================================================================== */}
      {currentView === 'app' && (
        <>
          {/* =================================================================
              ESTADO 1: FORMULARIO (Landing de la App)
             ================================================================= */}
          {currentStep === 1 && (
            <div className="relative min-h-screen w-full flex flex-col items-center justify-center px-4 py-12 sm:px-6">
              <div
                className="pointer-events-none fixed inset-0"
                style={{
                  background:
                    'radial-gradient(circle at 50% 25%, rgba(0, 229, 153, 0.11), transparent 55%), radial-gradient(circle at 80% 80%, rgba(16, 185, 129, 0.06), transparent 50%)',
                }}
              />

              <main className="relative z-10 w-full max-w-2xl">
                <div className="mb-4 flex items-center justify-between">
                  <button
                    type="button"
                    onClick={handleOpenLanding}
                    className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-[#161925]/70 hover:bg-[#161925] px-3.5 py-2 text-xs sm:text-sm font-medium text-slate-300 hover:text-white transition-colors cursor-pointer"
                  >
                    <ArrowLeft className="h-4 w-4 text-[#00e599]" />
                    <span>Volver a la presentación</span>
                  </button>
                </div>

                <div className="rounded-2xl bg-[#161925]/75 backdrop-blur-2xl border border-white/10 shadow-[0_24px_80px_rgba(0,0,0,0.65)] p-6 sm:p-10">
                  {/* Título */}
                  <div className="text-center mb-8">
                    <h1 className="text-4xl sm:text-5xl font-extrabold tracking-tight text-white">
                      Filmex<span className="text-[#00e599]">Proxy</span>
                    </h1>
                    <p className="mt-2.5 text-sm sm:text-base text-slate-400">
                      Extrae enlaces HLS y reproduce con detección automática de calidades, audios y
                      subtítulos.
                    </p>
                  </div>

              {/* Error si falló la extracción */}
              {errorMessage && (
                <div
                  role="alert"
                  className="mb-6 flex items-start gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3.5 text-sm text-rose-200"
                >
                  <AlertCircle className="h-5 w-5 shrink-0 text-rose-400 mt-0.5" />
                  <div className="flex-1">
                    <p className="font-medium text-rose-100">No se pudo cargar el video</p>
                    <p className="mt-0.5 text-rose-200/90">{errorMessage}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setErrorMessage(null)}
                    aria-label="Cerrar error"
                    className="text-rose-300 hover:text-white transition-colors"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              )}

              <form onSubmit={handleFormSubmit} className="space-y-6">
                {/* Input 1: BUSCAR PELÍCULA O SERIE (TMDB opcional) */}
                <div ref={searchBoxRef} className="relative">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <label
                      htmlFor="tmdb-search"
                      className="block text-xs font-semibold tracking-wider text-slate-300"
                    >
                      BUSCAR PELÍCULA O SERIE (TMDB)
                    </label>
                    <button
                      type="button"
                      onClick={() => runTmdbSearch(searchQuery || movieTitle)}
                      disabled={isSearchingTmdb || !(searchQuery.trim() || movieTitle.trim())}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 disabled:opacity-40 disabled:pointer-events-none px-2.5 py-1 text-[11px] font-semibold text-[#00e599] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Search className="h-3 w-3" />
                      <span>Buscar en TMDB</span>
                    </button>
                  </div>
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                    <input
                      id="tmdb-search"
                      type="text"
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        if (selectedMedia && e.target.value !== selectedMedia.originalTitle) {
                          setSelectedMedia(null);
                        }
                      }}
                      onFocus={() => {
                        if (searchResults.length > 0 && !selectedMedia) {
                          setIsDropdownOpen(true);
                        }
                      }}
                      placeholder="Busca en TMDB o rellena manualmente abajo..."
                      autoComplete="off"
                      className="w-full rounded-xl bg-[#0f111a]/85 border border-white/10 pl-11 pr-11 py-3.5 text-sm sm:text-base text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00e599] focus:ring-2 focus:ring-[#00e599]/20 transition-all"
                    />
                    {isSearchingTmdb ? (
                      <Loader2 className="absolute right-4 top-1/2 -translate-y-1/2 h-4 w-4 animate-spin text-[#00e599]" />
                    ) : (
                      searchQuery && (
                        <button
                          type="button"
                          onClick={() => {
                            setSearchQuery('');
                            setSelectedMedia(null);
                            setSearchResults([]);
                            setIsDropdownOpen(false);
                          }}
                          aria-label="Limpiar búsqueda"
                          className="absolute right-3.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-white transition-colors"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )
                    )}
                  </div>

                  {tmdbNotice && (
                    <p className="mt-2 text-xs text-amber-300/90">{tmdbNotice}</p>
                  )}

                  {/* Dropdown TMDB */}
                  {isDropdownOpen && searchResults.length > 0 && (
                    <div className="absolute left-0 right-0 mt-2 max-h-72 overflow-y-auto rounded-xl bg-[#141724]/95 backdrop-blur-xl border border-white/12 shadow-2xl z-30 divide-y divide-white/5">
                      {searchResults.map((item) => {
                        const title = item.title || item.name || 'Sin título';
                        const rawDate = item.release_date || item.first_air_date || '';
                        const year = rawDate ? rawDate.slice(0, 4) : '—';
                        const mediaLabel = item.media_type === 'tv' ? 'Serie' : 'Película';

                        return (
                          <button
                            key={`${item.media_type}-${item.id}`}
                            type="button"
                            onClick={() => handleSelectMedia(item)}
                            className="w-full flex items-center gap-3.5 px-4 py-3 text-left hover:bg-white/[0.06] focus-visible:bg-white/[0.08] focus:outline-none transition-colors"
                          >
                            {item.poster_path ? (
                              <img
                                src={`${TMDB_IMAGE_BASE}/w92${item.poster_path}`}
                                alt={title}
                                referrerPolicy="no-referrer"
                                className="h-12 w-9 shrink-0 rounded-md object-cover bg-slate-800"
                              />
                            ) : (
                              <div className="h-12 w-9 shrink-0 rounded-md bg-slate-800/90 flex items-center justify-center text-slate-500">
                                {item.media_type === 'tv' ? (
                                  <Tv className="h-4 w-4" />
                                ) : (
                                  <Film className="h-4 w-4" />
                                )}
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-semibold text-white truncate">{title}</p>
                              <div className="mt-0.5 flex items-center gap-2 text-xs text-slate-400">
                                <span>{mediaLabel}</span>
                                <span aria-hidden="true">·</span>
                                <span className="tabular-nums">{year}</span>
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Campos manuales editables: TÍTULO DE LA PELÍCULA, AÑO y URL DEL BACKDROP */}
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-4">
                  <div className="sm:col-span-3">
                    <label
                      htmlFor="manual-movie-title"
                      className="block text-xs font-semibold tracking-wider text-slate-300 mb-2"
                    >
                      TÍTULO DE LA PELÍCULA
                    </label>
                    <div className="relative">
                      <Film className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                      <input
                        id="manual-movie-title"
                        type="text"
                        value={movieTitle}
                        onChange={(e) => setMovieTitle(e.target.value)}
                        placeholder="Ej. Shrek 2"
                        className="w-full rounded-xl bg-[#0f111a]/85 border border-white/10 pl-11 pr-9 py-3.5 text-sm sm:text-base text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00e599] focus:ring-2 focus:ring-[#00e599]/20 transition-all"
                      />
                      {movieTitle && (
                        <button
                          type="button"
                          onClick={() => setMovieTitle('')}
                          aria-label="Borrar título"
                          className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-white transition-colors"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="manual-movie-year"
                      className="block text-xs font-semibold tracking-wider text-slate-300 mb-2"
                    >
                      AÑO
                    </label>
                    <input
                      id="manual-movie-year"
                      type="text"
                      inputMode="numeric"
                      maxLength={4}
                      value={movieYear}
                      onChange={(e) => setMovieYear(e.target.value)}
                      placeholder="2004"
                      className="w-full rounded-xl bg-[#0f111a]/85 border border-white/10 px-4 py-3.5 text-sm sm:text-base font-mono tabular-nums text-white placeholder:text-slate-500 focus:outline-none focus:border-[#00e599] focus:ring-2 focus:ring-[#00e599]/20 transition-all"
                    />
                  </div>
                </div>

                {/* Galería de Backdrops (Previsualización grande + miniaturas + URL manual) */}
                <div className="space-y-3 rounded-xl bg-[#0f111a]/60 border border-white/10 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold tracking-wider text-slate-300">
                      IMAGEN DE FONDO (BACKDROP)
                    </span>
                    {selectedMedia && (
                      <button
                        type="button"
                        onClick={() => {
                          setMovieTitle(selectedMedia.originalTitle);
                          setMovieYear(selectedMedia.year);
                          setBackdropUrl(selectedMedia.originalBackdropUrl);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 hover:bg-white/10 px-2.5 py-1 text-[11px] font-medium text-slate-300 hover:text-white transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <RotateCcw className="h-3 w-3 text-[#00e599]" />
                        <span>Restaurar TMDB</span>
                      </button>
                    )}
                  </div>

                  {/* Previsualización principal en grande encima de la galería */}
                  {backdropUrl.trim() && (
                    <div className="relative h-40 sm:h-48 w-full overflow-hidden rounded-xl border border-white/10 bg-slate-950">
                      <img
                        src={backdropUrl.trim()}
                        alt={movieTitle.trim() || 'Previsualización del backdrop'}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent" />
                      <div className="absolute inset-x-0 bottom-0 p-3 flex items-center justify-between gap-2">
                        <p className="text-sm font-semibold text-white truncate">
                          {movieTitle.trim() || 'Fondo seleccionado'}
                          {movieYear.trim() ? ` · ${movieYear.trim()}` : ''}
                        </p>
                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#00e599] shrink-0">
                          <Check className="h-3.5 w-3.5" />
                          <span>Activo</span>
                        </span>
                      </div>
                    </div>
                  )}

                  {/* Fila horizontal de miniaturas de TMDB (hasta 5) */}
                  {(isLoadingBackdrops || tmdbBackdrops.length > 0) && (
                    <div>
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-[11px] font-medium text-slate-400">
                          Galería de TMDB ({tmdbBackdrops.length} opciones)
                        </span>
                        {isLoadingBackdrops && (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-[#00e599]" />
                        )}
                      </div>
                      <div className="flex items-center gap-2.5 overflow-x-auto pb-1">
                        {tmdbBackdrops.map((item, index) => {
                          const isSelected = backdropUrl.trim() === item.fullUrl;
                          return (
                            <button
                              key={item.fullUrl}
                              type="button"
                              onClick={() => setBackdropUrl(item.fullUrl)}
                              aria-label={`Seleccionar fondo ${index + 1}`}
                              className={`relative h-16 w-28 shrink-0 overflow-hidden rounded-lg transition-all cursor-pointer ${
                                isSelected
                                  ? 'border-2 border-[#00e599] ring-2 ring-[#00e599]/30 opacity-100'
                                  : 'border border-white/15 opacity-70 hover:opacity-100 hover:border-white/35'
                              }`}
                            >
                              <img
                                src={item.thumbUrl}
                                alt={`Backdrop ${index + 1}`}
                                referrerPolicy="no-referrer"
                                className="h-full w-full object-cover"
                              />
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Opción manual: pegar URL de imagen personalizada debajo de la galería */}
                  <div>
                    <label
                      htmlFor="manual-backdrop-url"
                      className="block text-[11px] font-semibold tracking-wider text-slate-400 mb-1.5"
                    >
                      URL DEL BACKDROP (MANUAL O PERSONALIZADA)
                    </label>
                    <div className="relative">
                      <ImageIcon className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                      <input
                        id="manual-backdrop-url"
                        type="url"
                        value={backdropUrl}
                        onChange={(e) => setBackdropUrl(e.target.value)}
                        placeholder="https://..."
                        className="w-full rounded-xl bg-[#0f111a]/85 border border-white/10 pl-11 pr-10 py-3 text-xs sm:text-sm font-mono text-white placeholder:font-sans placeholder:text-slate-500 focus:outline-none focus:border-[#00e599] focus:ring-2 focus:ring-[#00e599]/20 transition-all"
                      />
                      {backdropUrl && (
                        <button
                          type="button"
                          onClick={() => setBackdropUrl('')}
                          aria-label="Borrar URL del backdrop"
                          className="absolute right-3.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-white transition-colors"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Input 2: URL DEL PROVEEDOR */}
                <div>
                  <label
                    htmlFor="provider-url"
                    className="block text-xs font-semibold tracking-wider text-slate-300 mb-2"
                  >
                    URL DEL PROVEEDOR
                  </label>
                  <div className="relative">
                    <Link2 className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                    <input
                      id="provider-url"
                      type="url"
                      required
                      value={providerUrl}
                      onChange={(e) => setProviderUrl(e.target.value)}
                      placeholder="https://proveedor.ejemplo/embed/... o enlace .m3u8"
                      className="w-full rounded-xl bg-[#0f111a]/85 border border-white/10 pl-11 pr-10 py-3.5 text-sm sm:text-base font-mono text-white placeholder:font-sans placeholder:text-slate-500 focus:outline-none focus:border-[#00e599] focus:ring-2 focus:ring-[#00e599]/20 transition-all"
                    />
                    {providerUrl && (
                      <button
                        type="button"
                        onClick={() => setProviderUrl('')}
                        aria-label="Borrar URL"
                        className="absolute right-3.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-white transition-colors"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Input 3: URL DE ANUNCIO VAST (Opcional) */}
                <div>
                  <label
                    htmlFor="vast-url"
                    className="block text-xs font-semibold tracking-wider text-slate-300 mb-2"
                  >
                    URL DE ANUNCIO VAST (Opcional)
                  </label>
                  <div className="relative">
                    <Tv className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                    <input
                      id="vast-url"
                      type="url"
                      value={vastUrl}
                      onChange={(e) => setVastUrl(e.target.value)}
                      placeholder="https://pubads.g.doubleclick.net/..."
                      className="w-full rounded-xl bg-[#0f111a]/85 border border-white/10 pl-11 pr-10 py-3.5 text-sm sm:text-base font-mono text-white placeholder:font-sans placeholder:text-slate-500 focus:outline-none focus:border-[#00e599] focus:ring-2 focus:ring-[#00e599]/20 transition-all"
                    />
                    {vastUrl && (
                      <button
                        type="button"
                        onClick={() => setVastUrl('')}
                        aria-label="Borrar URL VAST"
                        className="absolute right-3.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-white transition-colors"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Botón principal */}
                <button
                  type="submit"
                  className="w-full min-h-[48px] rounded-xl bg-[#00e599] hover:bg-[#19f0a8] active:scale-[0.99] text-[#07130e] font-bold text-sm sm:text-base tracking-wide shadow-[0_10px_30px_rgba(0,229,153,0.28)] transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00e599] focus-visible:ring-offset-2 focus-visible:ring-offset-[#161925]"
                >
                  LIMPIAR URL Y CARGAR
                </button>
              </form>
            </div>
          </main>
        </div>
      )}

      {/* =====================================================================
          ESTADO 2: CARGANDO
         ===================================================================== */}
      {currentStep === 2 && (
        <div className="relative min-h-screen w-full bg-[#0f111a] flex flex-col items-center justify-center px-6">
          <div className="flex flex-col items-center text-center max-w-md">
            <div className="relative h-16 w-16 flex items-center justify-center">
              <div className="absolute inset-0 rounded-full border-4 border-white/10" />
              <div className="absolute inset-0 rounded-full border-4 border-transparent border-t-[#00e599] animate-spin" />
            </div>

            <p className="mt-6 text-lg sm:text-xl font-semibold text-white">
              Extrayendo enlace...
            </p>
            {movieTitle.trim() && (
              <p className="mt-1.5 text-sm text-slate-400">
                {movieTitle.trim()}
                {movieYear.trim() ? ` · ${movieYear.trim()}` : ''}
              </p>
            )}

            <button
              type="button"
              onClick={handleCancelExtraction}
              className="mt-8 px-5 py-2.5 rounded-xl border border-white/15 bg-white/5 hover:bg-white/10 text-sm font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}

      {/* =====================================================================
          ESTADO 3: REPRODUCTOR INMERSIVO (Estilo Netflix / Disney+)
         ===================================================================== */}
      {currentStep === 3 && (
        <div
          ref={playerContainerRef}
          onMouseMove={resetControlsHideTimer}
          onMouseLeave={() => {
            if (isPlaying && !isSettingsOpen) setShowControls(false);
          }}
          className="fixed inset-0 w-screen h-screen bg-black overflow-hidden select-none"
        >
          {/* Backdrop cinematográfico de TMDB/manual detrás del video (nítido al pausar o cargar) */}
          {backdropUrl.trim() && (
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-0 z-0 transition-opacity duration-500 ease-out ${
                showPlayerBackdrop ? 'opacity-100' : 'opacity-0'
              }`}
            >
              <img
                src={backdropUrl.trim()}
                alt={movieTitle.trim() || 'Backdrop'}
                referrerPolicy="no-referrer"
                className="absolute inset-0 h-full w-full object-cover"
              />
              <div className="absolute inset-0 bg-black/40 bg-gradient-to-t from-black/80 via-transparent to-black/40" />
            </div>
          )}

          {/* Video protagonista al 100% de la pantalla */}
          <video
            ref={videoRef}
            playsInline
            preload="auto"
            onClick={() => {
              if (isAdPlaying || isAdLoading) return;
              if (isSettingsOpen) {
                setIsSettingsOpen(false);
              } else {
                togglePlayPause();
              }
            }}
            onDoubleClick={() => {
              if (!isAdPlaying) toggleFullscreen();
            }}
            className="relative z-10 w-full h-full object-contain bg-transparent cursor-pointer"
          />

          {/* Contenedor superpuesto para anuncios VAST de Google IMA SDK */}
          {activeVastUrl && (
            <div
              ref={adContainerRef}
              className={`absolute inset-0 z-20 ${
                isAdPlaying ? 'pointer-events-auto' : 'pointer-events-none'
              }`}
            />
          )}

          {/* Barra superior discreta para volver / copiar / abrir */}
          <div
            className={`absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-4 bg-gradient-to-b from-black/80 via-black/40 to-transparent px-4 py-4 sm:px-8 sm:py-6 transition-opacity duration-200 ${
              controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
            }`}
          >
            <button
              type="button"
              onClick={handleBackToSearch}
              className="inline-flex items-center gap-2 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md px-4 py-2 text-xs sm:text-sm font-semibold text-white transition-colors cursor-pointer"
            >
              <ArrowLeft className="h-4 w-4" />
              <span>Volver</span>
            </button>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleCopyLink}
                title="Copiar enlace"
                aria-label="Copiar enlace"
                className="inline-flex items-center gap-1.5 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md px-3.5 py-2 text-xs font-medium text-white transition-colors cursor-pointer"
              >
                {copiedLink ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[#00e599]" />
                    <span className="text-[#00e599]">Copiado</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">Copiar enlace</span>
                  </>
                )}
              </button>

              <a
                href={absoluteVideoUrl}
                target="_blank"
                rel="noopener noreferrer"
                title="Abrir en otra pestaña"
                aria-label="Abrir en otra pestaña"
                className="inline-flex items-center gap-1.5 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md px-3.5 py-2 text-xs font-medium text-white transition-colors"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">Nueva pestaña</span>
              </a>
            </div>
          </div>

          {/* Aviso de Google Cast / AirPlay */}
          {castMessage && (
            <div
              role="status"
              className="absolute top-16 right-4 sm:right-8 z-30 flex items-center gap-2.5 rounded-xl bg-black/80 backdrop-blur-xl border border-white/15 px-4 py-2.5 text-xs sm:text-sm font-medium text-white shadow-2xl"
            >
              <Cast className="h-4 w-4 shrink-0 text-[#00e599]" />
              <span>{castMessage}</span>
            </div>
          )}

          {/* Indicador de buffering o carga de anuncio en el centro */}
          {(isBuffering || isAdLoading) && !playerError && !isAdPlaying && (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center">
              <div className="h-14 w-14 rounded-full bg-black/50 backdrop-blur-md flex items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-white" />
              </div>
            </div>
          )}

          {/* CENTRO: 3 botones gigantes con efecto blur/transparente al pausar o hacer hover */}
          {!playerError && !isAdPlaying && !isAdLoading && (
            <div
              className={`pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-8 sm:gap-16 transition-opacity duration-200 ${
                controlsVisible && !isSettingsOpen ? 'opacity-100' : 'opacity-0'
              }`}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  seekBy(-15);
                  resetControlsHideTimer();
                }}
                aria-label="Retroceder 15 segundos"
                className="pointer-events-auto h-16 w-16 sm:h-20 sm:w-20 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/15 text-white flex items-center justify-center transition-all hover:scale-105 active:scale-95 cursor-pointer"
              >
                <Skip15Icon direction="back" />
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  togglePlayPause();
                  resetControlsHideTimer();
                }}
                aria-label={isPlaying ? 'Pausar' : 'Reproducir'}
                className="pointer-events-auto h-20 w-20 sm:h-24 sm:w-24 rounded-full bg-white/15 hover:bg-white/25 backdrop-blur-md border border-white/20 text-white flex items-center justify-center shadow-2xl transition-all hover:scale-105 active:scale-95 cursor-pointer"
              >
                {isPlaying ? (
                  <Pause className="h-9 w-9 sm:h-11 sm:w-11 fill-current" />
                ) : (
                  <Play className="h-9 w-9 sm:h-11 sm:w-11 fill-current ml-1" />
                )}
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  seekBy(15);
                  resetControlsHideTimer();
                }}
                aria-label="Adelantar 15 segundos"
                className="pointer-events-auto h-16 w-16 sm:h-20 sm:w-20 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/15 text-white flex items-center justify-center transition-all hover:scale-105 active:scale-95 cursor-pointer"
              >
                <Skip15Icon direction="forward" />
              </button>
            </div>
          )}

          {/* Error de reproducción */}
          {playerError && (
            <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-black/95 p-6 text-center">
              <AlertCircle className="h-12 w-12 text-rose-400 mb-3" />
              <p className="text-base sm:text-lg font-semibold text-white max-w-md">
                {playerError}
              </p>
              <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={handleBackToSearch}
                  className="px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-sm font-semibold text-white transition-colors cursor-pointer"
                >
                  Volver a buscar
                </button>
                <a
                  href={absoluteVideoUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-5 py-2.5 rounded-xl bg-[#00e599] hover:bg-[#19f0a8] text-sm font-bold text-[#07130e] transition-colors"
                >
                  Abrir en otra pestaña
                </a>
              </div>
            </div>
          )}

          {/* Modal / Panel de Ajustes estilo Netflix (solo cuando hay capacidades detectadas) */}
          {isSettingsOpen && hasAnySettings && (
            <div
              onClick={(e) => e.stopPropagation()}
              className="absolute right-4 sm:right-8 bottom-24 z-30 w-[calc(100vw-2rem)] max-w-sm rounded-2xl bg-[#14161f]/95 backdrop-blur-2xl border border-white/15 shadow-[0_24px_60px_rgba(0,0,0,0.85)] overflow-hidden"
            >
              {/* Header del modal con pestañas dinámicas */}
              <div className="flex items-center justify-between border-b border-white/10 px-4 py-3">
                <div className="flex items-center gap-1">
                  {hasQualityOptions && (
                    <button
                      type="button"
                      onClick={() => setActiveSettingsTab('quality')}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                        activeSettingsTab === 'quality'
                          ? 'bg-white text-black'
                          : 'text-slate-300 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      <SlidersHorizontal className="h-3.5 w-3.5" />
                      <span>Calidad</span>
                    </button>
                  )}

                  {hasAudioOptions && (
                    <button
                      type="button"
                      onClick={() => setActiveSettingsTab('audio')}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                        activeSettingsTab === 'audio'
                          ? 'bg-white text-black'
                          : 'text-slate-300 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      <Languages className="h-3.5 w-3.5" />
                      <span>Audio</span>
                    </button>
                  )}

                  {hasSubtitleOptions && (
                    <button
                      type="button"
                      onClick={() => setActiveSettingsTab('subtitles')}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors cursor-pointer ${
                        activeSettingsTab === 'subtitles'
                          ? 'bg-white text-black'
                          : 'text-slate-300 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      <Captions className="h-3.5 w-3.5" />
                      <span>Subtítulos</span>
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setIsSettingsOpen(false)}
                  aria-label="Cerrar ajustes"
                  className="p-1 text-slate-400 hover:text-white transition-colors cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Lista de opciones de la pestaña activa */}
              <div className="max-h-64 overflow-y-auto p-2 space-y-1">
                {activeSettingsTab === 'quality' && hasQualityOptions && (
                  <>
                    <button
                      type="button"
                      onClick={() => handleSelectQuality(-1)}
                      className={`w-full flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm transition-colors cursor-pointer ${
                        selectedLevel === -1
                          ? 'bg-white/15 text-white font-semibold'
                          : 'text-slate-300 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      <span>Auto (Recomendado)</span>
                      {selectedLevel === -1 && <Check className="h-4 w-4 text-[#00e599]" />}
                    </button>

                    {qualityLevels.map((lvl, idx) => {
                      const label = lvl.height ? `${lvl.height}p` : `Nivel ${idx + 1}`;
                      const kbps = lvl.bitrate ? `${Math.round(lvl.bitrate / 1000)} kbps` : '';
                      return (
                        <button
                          key={`${label}-${idx}`}
                          type="button"
                          onClick={() => handleSelectQuality(idx)}
                          className={`w-full flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm transition-colors cursor-pointer ${
                            selectedLevel === idx
                              ? 'bg-white/15 text-white font-semibold'
                              : 'text-slate-300 hover:bg-white/10 hover:text-white'
                          }`}
                        >
                          <span>
                            {label}
                            {kbps && (
                              <span className="ml-2 text-xs font-mono text-slate-400">{kbps}</span>
                            )}
                          </span>
                          {selectedLevel === idx && <Check className="h-4 w-4 text-[#00e599]" />}
                        </button>
                      );
                    })}
                  </>
                )}

                {activeSettingsTab === 'audio' && hasAudioOptions && (
                  <>
                    {audioTracks.map((track, idx) => (
                      <button
                        key={`audio-${track.name}-${idx}`}
                        type="button"
                        onClick={() => handleSelectAudioTrack(idx)}
                        className={`w-full flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm transition-colors cursor-pointer ${
                          selectedAudioTrack === idx
                            ? 'bg-white/15 text-white font-semibold'
                            : 'text-slate-300 hover:bg-white/10 hover:text-white'
                        }`}
                      >
                        <span>{formatTrackLabel(track, 'Audio', idx)}</span>
                        {selectedAudioTrack === idx && <Check className="h-4 w-4 text-[#00e599]" />}
                      </button>
                    ))}
                  </>
                )}

                {activeSettingsTab === 'subtitles' && hasSubtitleOptions && (
                  <>
                    <button
                      type="button"
                      onClick={() => handleSelectSubtitleTrack(-1)}
                      className={`w-full flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm transition-colors cursor-pointer ${
                        selectedSubtitleTrack === -1
                          ? 'bg-white/15 text-white font-semibold'
                          : 'text-slate-300 hover:bg-white/10 hover:text-white'
                      }`}
                    >
                      <span>Desactivado</span>
                      {selectedSubtitleTrack === -1 && (
                        <Check className="h-4 w-4 text-[#00e599]" />
                      )}
                    </button>

                    {subtitleTracks.map((track, idx) => (
                      <button
                        key={`sub-${track.name}-${idx}`}
                        type="button"
                        onClick={() => handleSelectSubtitleTrack(idx)}
                        className={`w-full flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm transition-colors cursor-pointer ${
                          selectedSubtitleTrack === idx
                            ? 'bg-white/15 text-white font-semibold'
                            : 'text-slate-300 hover:bg-white/10 hover:text-white'
                        }`}
                      >
                        <span>{formatTrackLabel(track, 'Subtítulo', idx)}</span>
                        {selectedSubtitleTrack === idx && (
                          <Check className="h-4 w-4 text-[#00e599]" />
                        )}
                      </button>
                    ))}
                  </>
                )}
              </div>
            </div>
          )}

          {/* BARRA INFERIOR DE CONTROLES (Estilo Netflix / Disney+) */}
          <div
            className={`absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/95 via-black/70 to-transparent pt-16 pb-5 px-4 sm:px-8 transition-opacity duration-200 ${
              controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
            }`}
          >
            {/* Barra de progreso delgada blanca */}
            <div className="relative group/seek flex items-center h-4 mb-3">
              <div className="relative w-full h-1 group-hover/seek:h-1.5 rounded-full bg-white/25 overflow-hidden transition-all">
                <div
                  className="absolute inset-y-0 left-0 bg-white/40"
                  style={{ width: `${bufferedPercent}%` }}
                />
                <div
                  className="absolute inset-y-0 left-0 bg-white"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
              <input
                type="range"
                aria-label="Progreso de reproducción"
                min={0}
                max={duration || 0}
                step={0.1}
                value={currentTime}
                onChange={handleSeekChange}
                className="filmex-range absolute inset-0 w-full h-full opacity-0 group-hover/seek:opacity-100"
              />
            </div>

            {/* Fila inferior: Izquierda (Título · Año + Tiempo) | Derecha (Volumen, Cast, Ajustes, Fullscreen) */}
            <div className="flex items-center justify-between gap-4">
              {/* Abajo izquierda */}
              <div className="flex items-center gap-3 min-w-0">
                <div className="min-w-0">
                  <p className="text-sm sm:text-base font-semibold text-white truncate">
                    {movieTitle.trim() ? (
                      <>
                        {movieTitle.trim()}
                        {movieYear.trim() ? (
                          <span className="text-slate-300 font-normal">
                            {' '}
                            · {movieYear.trim()}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      'Reproducción directa'
                    )}
                  </p>
                </div>

                <span
                  aria-hidden="true"
                  className="hidden sm:inline text-white/30"
                >
                  |
                </span>

                <span className="text-xs sm:text-sm font-mono tabular-nums text-slate-200 whitespace-nowrap shrink-0">
                  {formatTime(currentTime)} <span className="text-white/40">/</span>{' '}
                  {formatTime(duration)}
                </span>
              </div>

              {/* Abajo derecha: Volumen, Cast, Ajustes (solo si hay opciones), Pantalla Completa */}
              <div className="flex items-center gap-1 sm:gap-2 shrink-0">
                {/* Volumen */}
                <div className="flex items-center gap-1.5 group/vol">
                  <button
                    type="button"
                    onClick={toggleMute}
                    aria-label={isMuted || volume === 0 ? 'Activar sonido' : 'Silenciar'}
                    className="h-10 w-10 flex items-center justify-center rounded-lg text-white hover:bg-white/10 transition-colors cursor-pointer"
                  >
                    {isMuted || volume === 0 ? (
                      <VolumeX className="h-5 w-5 text-slate-400" />
                    ) : (
                      <Volume2 className="h-5 w-5" />
                    )}
                  </button>
                  <input
                    type="range"
                    aria-label="Volumen"
                    min={0}
                    max={1}
                    step={0.05}
                    value={isMuted ? 0 : volume}
                    onChange={handleVolumeSlider}
                    className="filmex-range hidden md:block w-20 h-1 rounded-full bg-white/25"
                  />
                </div>

                {/* Google Cast / AirPlay */}
                <button
                  type="button"
                  onClick={handleCast}
                  aria-label="Transmitir a Chromecast o AirPlay"
                  title="Transmitir (Cast)"
                  className={`h-10 w-10 flex items-center justify-center rounded-lg hover:bg-white/10 transition-colors cursor-pointer ${
                    isCastConnected ? 'text-[#00e599]' : 'text-white'
                  }`}
                >
                  <Cast className="h-5 w-5" />
                </button>

                {/* Ajustes: OCULTO si el stream no tiene calidades múltiples, audios ni subtítulos */}
                {hasAnySettings && (
                  <button
                    type="button"
                    onClick={() => setIsSettingsOpen((prev) => !prev)}
                    aria-label="Ajustes de reproducción"
                    aria-expanded={isSettingsOpen}
                    title="Ajustes (Calidad, Audio, Subtítulos)"
                    className={`h-10 w-10 flex items-center justify-center rounded-lg hover:bg-white/10 transition-colors cursor-pointer ${
                      isSettingsOpen ? 'bg-white/15 text-[#00e599]' : 'text-white'
                    }`}
                  >
                    <Settings className="h-5 w-5" />
                  </button>
                )}

                {/* Pantalla Completa */}
                <button
                  type="button"
                  onClick={toggleFullscreen}
                  aria-label={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
                  title={isFullscreen ? 'Salir de pantalla completa' : 'Pantalla completa'}
                  className="h-10 w-10 flex items-center justify-center rounded-lg text-white hover:bg-white/10 transition-colors cursor-pointer"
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
      )}
        </>
      )}
    </div>
  );
}
