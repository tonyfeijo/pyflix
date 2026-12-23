'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  buildCastStreamUrl,
  getCastDeviceName,
  initGoogleCast,
  isChromeCastBrowser,
  type CastEventLike,
  type CastPayload,
  type GoogleCastApi,
} from '@/lib/cast';

export type CastMethod = 'cast' | 'airplay' | 'native';

export interface CastingState {
  method: CastMethod;
  device: string;
}

interface NativeCastBridge {
  cast(payload: string): void;
  stopCast(): void;
}

interface WebKitVideo extends HTMLVideoElement {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
}

interface NativeCastWindow extends Window {
  PyFlixNative?: Partial<NativeCastBridge>;
  __pyflixCastNative?: (state: string, device?: string) => void;
}

function getNativeBridge(): NativeCastBridge | null {
  if (typeof window === 'undefined') return null;
  const native = (window as NativeCastWindow).PyFlixNative;
  if (native && typeof native.cast === 'function' && typeof native.stopCast === 'function') {
    return native as NativeCastBridge;
  }
  return null;
}

export interface UseTvCastOptions {
  videoRef: RefObject<HTMLVideoElement>;
  videoUrl?: string;
  title: string;
  subtitle?: string;
  poster?: string;
  /** Identifica el título/episodio: al cambiar se corta la transmisión. */
  mediaKey: string;
  /** Cambia si el <video> se remonta (reintento). */
  reloadKey: number;
}

export interface UseTvCastResult {
  /** Transmision activa (Chromecast o app Android). null = nada o AirPlay. */
  casting: CastingState | null;
  /** Aviso breve si algo falla al transmitir. */
  error: string | null;
  /** true mientras el <video> esta saliendo por AirPlay. */
  airPlayActive: boolean;
  /** true si este dispositivo puede transmitir a una TV. */
  canCast: boolean;
  /** Metodo que usara el boton de transmitir. */
  method: CastMethod | null;
  startCast: () => void;
  stopCast: () => void;
}

const SESSION_STATE_FAILED = 'SESSION_START_FAILED';

/**
 * Logica de "transmitir a la TV" para el reproductor.
 *
 * Orden de preferencia:
 * 1. Puente nativo de la app Android (window.PyFlixNative).
 * 2. AirPlay de Safari (iPhone/iPad/Mac).
 * 3. Google Cast web en Chrome (Chromecast / Google TV / Android TV).
 */
export function useTvCast({
  videoRef,
  videoUrl,
  title,
  subtitle,
  poster,
  mediaKey,
  reloadKey,
}: UseTvCastOptions): UseTvCastResult {
  const [casting, setCasting] = useState<CastingState | null>(null);
  const [castError, setCastError] = useState<string | null>(null);
  const [airPlaySupported, setAirPlaySupported] = useState(false);
  const [airPlayActive, setAirPlayActive] = useState(false);
  const [nativeCastReady, setNativeCastReady] = useState(false);
  const [googleCastReady, setGoogleCastReady] = useState(false);
  const [castState, setCastState] = useState<string | null>(null);

  const castingRef = useRef<CastingState | null>(null);
  const googleCastRef = useRef<GoogleCastApi | null>(null);
  const pendingCastRef = useRef<CastPayload | null>(null);
  const resumeAfterCastRef = useRef(false);
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Datos actuales para callbacks estables.
  const mediaRef = useRef({ videoUrl, title, subtitle, poster });
  mediaRef.current = { videoUrl, title, subtitle, poster };

  const showError = useCallback((message: string) => {
    setCastError(message);
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    errorTimerRef.current = setTimeout(() => setCastError(null), 6000);
  }, []);

  const buildPayload = useCallback((): CastPayload | null => {
    const current = mediaRef.current;
    const hlsUrl = buildCastStreamUrl(current.videoUrl);
    if (!hlsUrl) return null;
    let posterUrl: string | undefined;
    if (current.poster) {
      try {
        posterUrl = new URL(current.poster, window.location.origin).href;
      } catch {
        posterUrl = undefined;
      }
    }
    return {
      url: hlsUrl,
      title: current.title,
      subtitle: current.subtitle,
      posterUrl,
      position: Math.max(0, Math.floor(videoRef.current?.currentTime ?? 0)),
    };
  }, [videoRef]);

  const beginCasting = useCallback(
    (method: CastMethod, device: string) => {
      if (castingRef.current) return;
      const video = videoRef.current;
      resumeAfterCastRef.current = Boolean(video && !video.paused && !video.ended);
      video?.pause();
      const next: CastingState = { method, device };
      castingRef.current = next;
      setCasting(next);
    },
    [videoRef]
  );

  const finishCasting = useCallback(
    (resume: boolean) => {
      if (!castingRef.current) return;
      castingRef.current = null;
      setCasting(null);
      const video = videoRef.current;
      if (resume && video && resumeAfterCastRef.current) {
        video.play().catch(() => {});
      }
      resumeAfterCastRef.current = false;
    },
    [videoRef]
  );

  const loadOnCastSession = useCallback(
    async (api: GoogleCastApi, payload: CastPayload) => {
      const session = api.context.getCurrentSession();
      const media = api.chromeCast.media;
      if (!session || !media) return;
      try {
        const mediaInfo = new media.MediaInfo(payload.url, 'application/x-mpegURL');
        const metadata = new media.GenericMediaMetadata();
        metadata.title = payload.title;
        if (payload.subtitle) metadata.subtitle = payload.subtitle;
        if (payload.posterUrl) metadata.images = [{ url: payload.posterUrl }];
        mediaInfo.metadata = metadata;
        const request = new media.LoadRequest(mediaInfo);
        request.autoplay = true;
        request.currentTime = payload.position;
        await session.loadMedia(request);
        beginCasting('cast', getCastDeviceName(session));
      } catch {
        pendingCastRef.current = null;
        showError('No se pudo transmitir este título a la TV. Inténtalo con otro.');
      }
    },
    [beginCasting, showError]
  );

  // Avisos que llegan desde la app Android (puente nativo).
  useEffect(() => {
    const win = window as NativeCastWindow;
    const bridge = getNativeBridge();
    if (bridge) setNativeCastReady(true);

    const handler = (state: string, device?: string) => {
      if (state === 'connected') {
        beginCasting('native', device?.trim() || 'TV');
      } else if (state === 'disconnected') {
        finishCasting(true);
      } else if (state === 'error') {
        finishCasting(true);
        showError('No se pudo transmitir a la TV.');
      }
    };
    win.__pyflixCastNative = handler;
    return () => {
      if (win.__pyflixCastNative === handler) delete win.__pyflixCastNative;
    };
  }, [beginCasting, finishCasting, showError]);

  // AirPlay (Safari en iPhone, iPad y Mac).
  useEffect(() => {
    const video = videoRef.current as WebKitVideo | null;
    if (!video) return;
    video.setAttribute('x-webkit-airplay', 'allow');
    const supported = typeof video.webkitShowPlaybackTargetPicker === 'function';
    setAirPlaySupported(supported);
    if (!supported) {
      setAirPlayActive(false);
      return;
    }
    const onWirelessChange = () => {
      setAirPlayActive(Boolean(video.webkitCurrentPlaybackTargetIsWireless));
    };
    onWirelessChange();
    video.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', onWirelessChange);
    return () => {
      video.removeEventListener('webkitcurrentplaybacktargetiswirelesschanged', onWirelessChange);
    };
  }, [videoRef, reloadKey, mediaKey]);

  // Google Cast web (Chrome). El SDK se carga una vez y se escuchan los cambios.
  useEffect(() => {
    if (!isChromeCastBrowser()) return;
    let cancelled = false;
    let removeListeners: (() => void) | null = null;

    const setup = async () => {
      const api = await initGoogleCast();
      if (!api || cancelled) return;
      googleCastRef.current = api;
      setGoogleCastReady(true);
      setCastState(api.context.getCastState());

      const { framework, context } = api;
      const eventTypes = framework.CastContextEventType;
      const states = framework.SessionState;
      const stateEvent = eventTypes?.CAST_STATE_CHANGED ?? 'caststatechanged';
      const sessionEvent = eventTypes?.SESSION_STATE_CHANGED ?? 'sessionstatechanged';
      const sessionStarted = states?.SESSION_STARTED ?? 'SESSION_STARTED';
      const sessionResumed = states?.SESSION_RESUMED ?? 'SESSION_RESUMED';
      const sessionEnded = states?.SESSION_ENDED ?? 'SESSION_ENDED';

      const onCastState = () => {
        setCastState(context.getCastState());
      };
      const onSessionState = (event: CastEventLike) => {
        const sessionState = typeof event.sessionState === 'string' ? event.sessionState : '';
        if (sessionState === sessionStarted || sessionState === sessionResumed) {
          const pending = pendingCastRef.current;
          if (pending) {
            pendingCastRef.current = null;
            void loadOnCastSession(api, pending);
          }
        } else if (sessionState === sessionEnded) {
          if (castingRef.current?.method === 'cast') finishCasting(true);
        } else if (sessionState === SESSION_STATE_FAILED) {
          pendingCastRef.current = null;
          showError('No se pudo conectar con la TV.');
        }
      };

      context.addEventListener(stateEvent, onCastState);
      context.addEventListener(sessionEvent, onSessionState);
      removeListeners = () => {
        context.removeEventListener(stateEvent, onCastState);
        context.removeEventListener(sessionEvent, onSessionState);
      };
    };
    void setup();

    return () => {
      cancelled = true;
      removeListeners?.();
      if (errorTimerRef.current) {
        clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
    };
  }, [finishCasting, loadOnCastSession, showError]);

  // Al cambiar de título/episodio o cerrar el reproductor, se corta la emision.
  useEffect(() => {
    return () => {
      const current = castingRef.current;
      if (!current) return;
      castingRef.current = null;
      resumeAfterCastRef.current = false;
      if (current.method === 'native') {
        getNativeBridge()?.stopCast();
      } else if (current.method === 'cast') {
        const session = googleCastRef.current?.context.getCurrentSession();
        try {
          session?.endSession(true);
        } catch {
          /* la sesion ya estaba cerrada */
        }
      }
    };
  }, [mediaKey]);

  // Nuevo título/episodio: limpia el estado visual y lo pendiente.
  useEffect(() => {
    pendingCastRef.current = null;
    castingRef.current = null;
    setCasting(null);
    setCastError(null);
  }, [mediaKey]);

  const startCast = useCallback(() => {
    if (castingRef.current) return;
    const payload = buildPayload();
    if (!payload) {
      showError('Este título no se puede transmitir a la TV.');
      return;
    }

    // 1. App Android: su SDK nativo abre el selector de Chromecast.
    const bridge = getNativeBridge();
    if (bridge) {
      try {
        bridge.cast(JSON.stringify(payload));
      } catch {
        showError('No se pudo abrir la lista de TVs.');
      }
      return;
    }

    // 2. iPhone/iPad/Mac Safari: selector nativo de AirPlay.
    const video = videoRef.current as WebKitVideo | null;
    if (video && typeof video.webkitShowPlaybackTargetPicker === 'function') {
      try {
        video.webkitShowPlaybackTargetPicker();
      } catch {
        showError('No se pudo abrir AirPlay.');
      }
      return;
    }

    // 3. Chrome: Google Cast.
    const api = googleCastRef.current;
    if (!api) {
      showError('No hay ninguna TV disponible para transmitir.');
      return;
    }
    const existing = api.context.getCurrentSession();
    if (existing) {
      void loadOnCastSession(api, payload);
      return;
    }
    pendingCastRef.current = payload;
    try {
      const result = api.context.requestSession();
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        (result as Promise<unknown>).catch(() => {
          pendingCastRef.current = null;
          showError('No se pudo abrir la lista de dispositivos.');
        });
      }
    } catch {
      pendingCastRef.current = null;
      showError('No se pudo abrir la lista de dispositivos.');
    }
  }, [buildPayload, loadOnCastSession, showError, videoRef]);

  const stopCast = useCallback(() => {
    const current = castingRef.current;
    if (!current) return;
    if (current.method === 'native') {
      getNativeBridge()?.stopCast();
      finishCasting(true);
      return;
    }
    if (current.method === 'cast') {
      const session = googleCastRef.current?.context.getCurrentSession();
      try {
        session?.endSession(true);
      } catch {
        /* la sesion ya estaba cerrada */
      }
      finishCasting(true);
    }
  }, [finishCasting]);

  const noDevicesState =
    googleCastRef.current?.framework.CastState?.NO_DEVICES_AVAILABLE ?? 'NO_DEVICES_AVAILABLE';
  const googleCastAvailable =
    googleCastReady && castState !== null && castState !== noDevicesState;

  const method: CastMethod | null = nativeCastReady
    ? 'native'
    : airPlaySupported
      ? 'airplay'
      : googleCastAvailable
        ? 'cast'
        : null;

  return {
    casting,
    error: castError,
    airPlayActive,
    canCast: method !== null,
    method,
    startCast,
    stopCast,
  };
}
