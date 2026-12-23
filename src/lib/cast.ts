/**
 * Utilidades para transmitir la reproducción a una TV.
 *
 * - Google Cast (Chromecast / Google TV / Android TV): se carga el SDK web
 *   oficial de Google solo en navegadores Chromium compatibles. El receptor
 *   por defecto no reproduce MKV, asi que se le envia la version HLS que
 *   Jellyfin transcodifica al vuelo (H.264 + AAC).
 * - AirPlay (Apple TV / TVs AirPlay 2): lo gestiona el propio <video> de Safari.
 * - App Android: el WebView no puede usar Google Cast por si solo; la app
 *   expone un puente `window.PyFlixNative` que usa su SDK nativo.
 *
 * Aqui no hay React: solo deteccion, carga del SDK y construccion de URLs.
 */

export interface CastPayload {
  /** URL HLS transcodificada por Jellyfin, lista para Chromecast. */
  url: string;
  title: string;
  subtitle?: string;
  posterUrl?: string;
  /** Segundo en el que estaba la reproducción local. */
  position: number;
}

/** ID del receptor por defecto de Google (no requiere registro). */
const DEFAULT_MEDIA_RECEIVER_APP_ID = 'CC1AD845';

/**
 * Convierte la URL directa de Jellyfin en la URL HLS para Chromecast.
 *
 * Entrada:  https://host/Videos/<id>/stream?static=true&api_key=<token>
 * Salida:   https://host/Videos/<id>/master.m3u8?...VideoCodec=h264&...
 *
 * Los parametros de calidad son los mismos que se probaron contra el tunel
 * (salida H.264/AAC; el original puede ser MKV o HEVC).
 */
export function buildCastStreamUrl(videoUrl: string | undefined): string | null {
  if (!videoUrl) return null;
  try {
    const parsed = new URL(videoUrl);
    const match = parsed.pathname.match(/^\/Videos\/([^/]+)\/stream(?:\.[^/]+)?\/?$/i);
    if (!match) return null;
    const apiKey = parsed.searchParams.get('api_key');
    if (!apiKey) return null;
    const itemId = match[1];
    const params = new URLSearchParams({
      MediaSourceId: itemId,
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      VideoBitrate: '12000000',
      AudioBitrate: '192000',
      MaxWidth: '1920',
      MaxHeight: '1080',
      api_key: apiKey,
    });
    return `${parsed.origin}/Videos/${encodeURIComponent(itemId)}/master.m3u8?${params.toString()}`;
  } catch {
    return null;
  }
}

/**
 * El SDK web de Cast solo funciona en navegadores Chromium con el componente
 * de Cast (Chrome de escritorio/Android). Se excluyen Safari, Firefox, iOS y
 * el WebView de la app Android, que ya tiene su propio puente nativo.
 */
export function isChromeCastBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  if (/Firefox\/|FxiOS|CriOS/i.test(ua)) return false;
  if (/; wv\)|PyFlixAndroid\//i.test(ua)) return false;
  return /Chrome\/\d+/i.test(ua);
}

/* Tipos minimos del SDK de Cast (solo lo que se usa aqui). */

export interface CastMediaInfo {
  metadata: { title?: string; subtitle?: string; images?: Array<{ url: string }> } | null;
}

export interface CastLoadRequest {
  autoplay?: boolean;
  currentTime?: number;
  media: CastMediaInfo;
}

export interface CastSessionLike {
  loadMedia(request: CastLoadRequest): Promise<unknown>;
  endSession(stopCasting: boolean): void;
  getCastDevice?: () => { friendlyName?: string } | null;
  getSessionObj?: () => { device?: { friendlyName?: string } | null } | null;
}

export interface ChromeCastMediaNamespace {
  MediaInfo: new (contentId: string, contentType: string) => CastMediaInfo;
  GenericMediaMetadata: new () => {
    title?: string;
    subtitle?: string;
    images?: Array<{ url: string }>;
  };
  LoadRequest: new (media: CastMediaInfo) => CastLoadRequest;
  /** "CC1AD845": receptor por defecto. */
  DEFAULT_MEDIA_RECEIVER_APP_ID?: string;
}

export interface ChromeCastNamespace {
  AutoJoinPolicy?: { ORIGIN_SCOPED?: string };
  media?: ChromeCastMediaNamespace;
}

export interface CastEventLike {
  sessionState?: string;
  [key: string]: unknown;
}

export interface CastContextLike {
  setOptions(options: { receiverApplicationId: string; autoJoinPolicy?: string }): void;
  getCastState(): string;
  getCurrentSession(): CastSessionLike | null;
  requestSession(): Promise<unknown> | void;
  addEventListener(type: string, listener: (event: CastEventLike) => void): void;
  removeEventListener(type: string, listener: (event: CastEventLike) => void): void;
}

export interface CastFrameworkLike {
  CastContext: { getInstance(): CastContextLike };
  CastContextEventType?: {
    CAST_STATE_CHANGED?: string;
    SESSION_STATE_CHANGED?: string;
  };
  CastState?: {
    NO_DEVICES_AVAILABLE?: string;
    NOT_CONNECTED?: string;
    CONNECTING?: string;
    CONNECTED?: string;
  };
  SessionState?: {
    SESSION_STARTED?: string;
    SESSION_RESUMED?: string;
    SESSION_ENDED?: string;
    SESSION_START_FAILED?: string;
  };
}

export interface GoogleCastApi {
  context: CastContextLike;
  framework: CastFrameworkLike;
  chromeCast: ChromeCastNamespace;
}

interface CastGlobals {
  cast?: { framework?: CastFrameworkLike };
  chrome?: { cast?: ChromeCastNamespace };
  __onGCastApiAvailable?: ((isAvailable: boolean) => void) | unknown;
}

function readCastGlobals(): { framework: CastFrameworkLike; chromeCast: ChromeCastNamespace } | null {
  const globals = window as unknown as CastGlobals;
  const framework = globals.cast?.framework;
  const chromeCast = globals.chrome?.cast;
  if (!framework?.CastContext || !chromeCast?.media) return null;
  return { framework, chromeCast };
}

let googleCastPromise: Promise<GoogleCastApi | null> | null = null;
let googleCastConfigured = false;

function configureGoogleCast(): GoogleCastApi | null {
  const globals = readCastGlobals();
  if (!globals) return null;
  const context = globals.framework.CastContext.getInstance();
  if (!googleCastConfigured) {
    const receiverApplicationId =
      globals.chromeCast.media?.DEFAULT_MEDIA_RECEIVER_APP_ID ?? DEFAULT_MEDIA_RECEIVER_APP_ID;
    context.setOptions({
      receiverApplicationId,
      autoJoinPolicy: globals.chromeCast.AutoJoinPolicy?.ORIGIN_SCOPED ?? 'origin_scoped',
    });
    googleCastConfigured = true;
  }
  return { context, framework: globals.framework, chromeCast: globals.chromeCast };
}

/**
 * Carga el SDK de Google Cast una sola vez y lo configura con el receptor por
 * defecto. Devuelve null si el navegador no puede transmitir (Safari, sin
 * extensión de Cast, sin red...). Nunca lanza.
 */
export function initGoogleCast(): Promise<GoogleCastApi | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  if (googleCastPromise) return googleCastPromise;

  googleCastPromise = new Promise<GoogleCastApi | null>((resolve) => {
    let finished = false;
    let timer = 0;
    const finish = (api: GoogleCastApi | null) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      resolve(api);
    };
    const tryConfigure = () => {
      const api = configureGoogleCast();
      if (api) finish(api);
      return api;
    };

    if (!isChromeCastBrowser()) {
      finish(null);
      return;
    }
    const globals = window as unknown as CastGlobals;
    const previousCallback = globals.__onGCastApiAvailable;
    globals.__onGCastApiAvailable = (isAvailable: boolean) => {
      if (typeof previousCallback === 'function') {
        (previousCallback as (value: boolean) => void)(isAvailable);
      }
      if (isAvailable) tryConfigure();
      else finish(null);
    };

    const script = document.createElement('script');
    script.src = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';
    script.async = true;
    script.onload = () => {
      // El SDK avisa por __onGCastApiAvailable; por si acaso, se sondea un poco.
      let tries = 0;
      const poll = () => {
        if (finished) return;
        if (tryConfigure()) return;
        if (tries++ < 25) window.setTimeout(poll, 200);
        else finish(null);
      };
      poll();
    };
    script.onerror = () => finish(null);
    timer = window.setTimeout(() => finish(configureGoogleCast()), 9000);
    document.head.appendChild(script);
  });

  return googleCastPromise;
}

/** Nombre legible de la TV conectada. */
export function getCastDeviceName(session: CastSessionLike | null | undefined): string {
  if (!session) return 'TV';
  const device = session.getCastDevice?.() ?? session.getSessionObj?.()?.device ?? null;
  const name = device?.friendlyName?.trim();
  return name || 'TV';
}
