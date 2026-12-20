'use client';

import { RotateCw, WifiOff } from 'lucide-react';

/**
 * Página de respaldo cuando el service worker no puede cargar nada de la red.
 * Se guarda en caché durante la instalación, así que debe ser estática.
 */
export default function OfflinePage() {
  return (
    <main className="flex min-h-[80vh] flex-col items-center justify-center px-6 text-center">
      <WifiOff className="mb-6 h-14 w-14 text-netflix-red" aria-hidden="true" />
      <h1 className="mb-3 text-3xl font-bold text-netflix-white">Sin conexión</h1>
      <p className="mb-8 max-w-md text-netflix-gray">
        PyFlix necesita internet para hablar con tu servidor de Jellyfin. Comprueba la conexión
        y vuelve a intentarlo.
      </p>
      <button type="button" onClick={() => window.location.reload()} className="btn-primary gap-2">
        <RotateCw className="h-5 w-5" aria-hidden="true" />
        <span>Reintentar</span>
      </button>
    </main>
  );
}
