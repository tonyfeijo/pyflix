'use client';

import { useEffect } from 'react';

/**
 * Registra el service worker de PyFlix y busca versiones nuevas cuando el
 * usuario vuelve a la pestaña.
 *
 * No recarga la página automáticamente: si se está viendo una película, una
 * recarga en mitad de la reproducción sería peor que esperar al siguiente
 * arranque.
 */
export default function ServiceWorkerRegister() {
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    // En desarrollo estorba más que ayuda (assets viejos en caché).
    if (process.env.NODE_ENV !== 'production') return;

    let registro: ServiceWorkerRegistration | undefined;

    const registrar = async () => {
      try {
        registro = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      } catch {
        // Sin service worker la web sigue funcionando, solo pierde el modo app.
      }
    };

    const alVolver = () => {
      if (!document.hidden) void registro?.update().catch(() => {});
    };

    void registrar();
    document.addEventListener('visibilitychange', alVolver);
    return () => document.removeEventListener('visibilitychange', alVolver);
  }, []);

  return null;
}
