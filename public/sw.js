/*
 * Service worker de PyFlix.
 *
 * Objetivo: que la app instalada abra al instante y muestre algo útil sin
 * conexión. El vídeo y el catálogo siempre van por red (no se cachean), porque
 * dependen del servidor de Jellyfin y de la URL del túnel.
 *
 * Estrategias:
 * - Navegación  -> red primero; si falla, copia guardada y, si no, /offline.
 * - Estáticos   -> caché primero (JS, CSS, fuentes, imágenes optimizadas).
 * - Resto       -> sirve lo guardado y actualiza en segundo plano.
 * - /api/*      -> nunca se toca: el catálogo y el proxy de imágenes son
 *                  dinámicos y con token.
 */

const VERSION = 'pyflix-v1';
const SHELL_CACHE = `${VERSION}-shell`;
const ASSETS_CACHE = `${VERSION}-assets`;

/** Máximo de elementos en la caché de estáticos para no crecer sin control. */
const MAX_ASSETS = 80;

/** Armazón mínimo para arrancar sin red. */
const SHELL = [
  '/',
  '/offline',
  '/site.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // Si un recurso falla, no se aborta la instalación por él.
      await Promise.all(
        SHELL.map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => undefined)
        )
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const claves = await caches.keys();
      await Promise.all(
        claves.filter((clave) => !clave.startsWith(VERSION)).map((clave) => caches.delete(clave))
      );
      await self.clients.claim();
    })()
  );
});

// Permite que la página pida activar una versión nueva cuando le convenga.
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

/** ¿Es un recurso que no cambia de contenido entre despliegues? */
function esEstatico(pathname) {
  return (
    pathname.startsWith('/_next/static') ||
    /\.(?:png|jpe?g|gif|webp|avif|svg|ico|woff2?|css|js|json)$/i.test(pathname)
  );
}

/** Recorta la caché dejando los elementos más recientes. */
async function recortar(cache, maximo) {
  const claves = await cache.keys();
  if (claves.length <= maximo) return;
  await Promise.all(claves.slice(0, claves.length - maximo).map((clave) => cache.delete(clave)));
}

async function redPrimero(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const respuesta = await fetch(request);
    if (respuesta && respuesta.ok) await cache.put(request, respuesta.clone());
    return respuesta;
  } catch {
    const guardada = await cache.match(request, { ignoreSearch: true });
    if (guardada) return guardada;
    const offline = await caches.match('/offline');
    if (offline) return offline;
    return new Response('Sin conexión', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function cachePrimero(request) {
  const cache = await caches.open(ASSETS_CACHE);
  const guardada = await cache.match(request);
  if (guardada) return guardada;

  const respuesta = await fetch(request);
  if (respuesta && respuesta.ok) {
    await cache.put(request, respuesta.clone());
    await recortar(cache, MAX_ASSETS);
  }
  return respuesta;
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(ASSETS_CACHE);
  const guardada = await cache.match(request);

  const actualizacion = fetch(request)
    .then(async (respuesta) => {
      if (respuesta && respuesta.ok) {
        await cache.put(request, respuesta.clone());
        await recortar(cache, MAX_ASSETS);
      }
      return respuesta;
    })
    .catch(() => undefined);

  if (guardada) {
    // Se responde al momento y la actualización sigue en segundo plano.
    return guardada;
  }
  return (await actualizacion) ?? Response.error();
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // El vídeo y las carátulas llegan del túnel: otro origen, no se tocan.
  if (url.origin !== self.location.origin) return;
  // Catálogo, sincronización y proxy de imágenes: siempre red.
  if (url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(redPrimero(request));
    return;
  }

  if (esEstatico(url.pathname)) {
    event.respondWith(cachePrimero(request));
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});
