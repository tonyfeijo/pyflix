'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { Download, Share, X } from 'lucide-react';

/** El evento no está en los tipos estándar de TypeScript. */
interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

const CLAVE_DESCARTADO = 'pyflix_install_dismissed';

/**
 * Aviso discreto para instalar PyFlix como aplicación.
 *
 * - Android/Chrome y escritorio: usa el diálogo nativo (`beforeinstallprompt`).
 * - iPhone/iPad: no existe ese evento, así que se explica el gesto de Compartir.
 * - No aparece si ya está instalada, si se descartó antes o dentro del reproductor.
 */
export default function InstallPrompt() {
  const pathname = usePathname();
  const [evento, setEvento] = useState<BeforeInstallPromptEvent | null>(null);
  const [visible, setVisible] = useState(false);
  const [esIOS, setEsIOS] = useState(false);

  useEffect(() => {
    if (pathname?.startsWith('/watch')) {
      setVisible(false);
      return;
    }

    // Ya instalada: no hay nada que ofrecer.
    if (window.matchMedia('(display-mode: standalone)').matches) return;

    try {
      if (localStorage.getItem(CLAVE_DESCARTADO)) return;
    } catch {
      return;
    }

    const alPoderInstalar = (event: Event) => {
      event.preventDefault();
      setEvento(event as BeforeInstallPromptEvent);
      setVisible(true);
    };

    window.addEventListener('beforeinstallprompt', alPoderInstalar);

    // iOS: Safari no dispara el evento; se muestra la instrucción.
    const esSafariIOS =
      /iphone|ipad|ipod/i.test(navigator.userAgent) &&
      /safari/i.test(navigator.userAgent) &&
      !/crios|fxios/i.test(navigator.userAgent);

    let temporizador: ReturnType<typeof setTimeout> | undefined;
    if (esSafariIOS) {
      setEsIOS(true);
      temporizador = setTimeout(() => setVisible(true), 4000);
    }

    const alInstalar = () => setVisible(false);
    window.addEventListener('appinstalled', alInstalar);

    return () => {
      window.removeEventListener('beforeinstallprompt', alPoderInstalar);
      window.removeEventListener('appinstalled', alInstalar);
      if (temporizador) clearTimeout(temporizador);
    };
  }, [pathname]);

  const descartar = () => {
    setVisible(false);
    try {
      localStorage.setItem(CLAVE_DESCARTADO, '1');
    } catch {
      /* almacenamiento bloqueado */
    }
  };

  const instalar = async () => {
    if (!evento) return;
    await evento.prompt();
    const eleccion = await evento.userChoice;
    if (eleccion.outcome === 'accepted') setVisible(false);
    setEvento(null);
  };

  if (!visible) return null;

  return (
    <div
      className="fixed inset-x-3 bottom-3 z-40 mx-auto max-w-md rounded-2xl border border-white/10 bg-netflix-card/95 p-4 shadow-netflix-lg backdrop-blur sm:inset-x-auto sm:right-6"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-start gap-3">
        <div className="mt-0.5 rounded-xl bg-netflix-red/15 p-2 text-netflix-red">
          {esIOS ? <Share className="h-5 w-5" /> : <Download className="h-5 w-5" />}
        </div>

        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-netflix-white">Instala PyFlix</p>
          <p className="mt-1 text-xs leading-relaxed text-netflix-gray">
            {esIOS
              ? 'Toca Compartir y luego «Añadir a pantalla de inicio» para abrirla como una app.'
              : 'Añádela a tu pantalla de inicio y ábrela a pantalla completa, sin barra del navegador.'}
          </p>

          {!esIOS && (
            <button type="button" onClick={instalar} className="btn-primary mt-3 px-4 py-1.5 text-sm">
              Instalar
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={descartar}
          className="rounded-full p-1 text-netflix-gray transition-colors hover:text-white"
          aria-label="Ahora no"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
