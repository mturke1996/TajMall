'use client';

import { useEffect, useState, useCallback, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';

/**
 * Service Worker registration.
 * Provides offline app-shell caching (see public/sw.js) and update prompts.
 * Does NOT queue writes made while offline — see the note inside register()
 * below before adding a "sync-transactions" background sync.
 */
/**
 * Asks the service worker to drop cached shell pages (call on sign-out).
 * Safe to call anywhere: no-op without a controlling service worker.
 */
export function clearUserCache(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.controller?.postMessage({ type: 'CLEAR_USER_CACHE' });
}

export function RegisterServiceWorker() {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!('serviceWorker' in navigator)) return;
    if (new URL(window.location.href).searchParams.has('nosw')) return;

    const sw = navigator.serviceWorker;
    let disposed = false;
    let refreshing = false;
    // Only the tab whose user pressed "تحديث" reloads; other tabs are told instead of being
    // reloaded under the user's feet (unsaved forms).
    let updateRequestedHere = false;
    let updateTimer: ReturnType<typeof setInterval> | null = null;
    let registration: ServiceWorkerRegistration | null = null;
    let authUnsubscribe: (() => void) | null = null;
    const hadController = !!sw.controller;

    const promptUpdate = (worker: ServiceWorker) => {
      toast.info('تحديث جديد متاح', {
        description: 'هناك نسخة جديدة من التطبيق متاحة.',
        id: 'pwa-sw-updatefound',
        duration: Infinity,
        action: {
          label: 'تحديث',
          onClick: () => {
            updateRequestedHere = true;
            worker.postMessage({ type: 'SKIP_WAITING' });
          },
        },
      });
    };

    const handleControllerChange = () => {
      if (refreshing) return;
      if (updateRequestedHere) {
        refreshing = true;
        window.location.reload();
      } else if (hadController) {
        toast.info('تم تحديث التطبيق', {
          id: 'pwa-sw-updated-elsewhere',
          description: 'أعد تحميل الصفحة لاستخدام النسخة الجديدة.',
        });
      }
    };
    sw.addEventListener('controllerchange', handleControllerChange);

    const handleUpdateFound = () => {
      const newWorker = registration?.installing;
      if (!newWorker) return;
      newWorker.addEventListener('statechange', () => {
        if (!disposed && newWorker.state === 'installed' && sw.controller) promptUpdate(newWorker);
      });
    };

    const register = async () => {
      try {
        const reg = await sw.register('/sw.js', { scope: '/', updateViaCache: 'imports' });
        if (disposed) return;
        registration = reg;
        reg.addEventListener('updatefound', handleUpdateFound);
        // A worker may already be waiting from an earlier visit.
        if (reg.waiting && sw.controller) promptUpdate(reg.waiting);
        updateTimer = setInterval(() => {
          reg.update().catch(() => undefined);
        }, 60 * 60 * 1000);

        // ملاحظة: لا توجد طابور مزامنة فعلي للبيانات دون اتصال. العمل دون اتصال
        // يغطي فقط عرض الواجهة المخزَّنة (app shell)، لا حفظ معاملات جديدة. أي طابور
        // حقيقي (IndexedDB + معالج sync) يحتاج تصميماً مخصصاً لتفادي التعارضات في
        // بيانات مالية.
      } catch (error) {
        console.error('[PWA] Service Worker registration failed:', error);
      }
    };

    // Clear cached shell pages on sign-out (this tab or another — supabase-js broadcasts
    // auth events across tabs), so the next user of a shared device can't open the previous
    // user's cached dashboard offline.
    try {
      const { data } = createSupabaseBrowserClient().auth.onAuthStateChange((event) => {
        if (event === 'SIGNED_OUT') clearUserCache();
      });
      authUnsubscribe = () => data.subscription.unsubscribe();
    } catch {
      /* Supabase env missing (e.g. static preview) — nothing to clear on. */
    }

    if (document.readyState === 'complete') {
      void register();
    } else {
      window.addEventListener('load', register, { once: true });
    }

    return () => {
      disposed = true;
      window.removeEventListener('load', register);
      sw.removeEventListener('controllerchange', handleControllerChange);
      registration?.removeEventListener('updatefound', handleUpdateFound);
      if (updateTimer) clearInterval(updateTimer);
      authUnsubscribe?.();
    };
  }, []);

  // Listen for online/offline events
  useEffect(() => {
    const handleOnline = () => {
      toast.success('تم استعادة الاتصال', {
        description: 'أصبحت متصلاً بالإنترنت مرة أخرى.',
      });
    };

    const handleOffline = () => {
      toast.warning('وضع عدم الاتصال', {
        description: 'أنت تعمل بلا اتصال — الصفحات المفتوحة تبقى متاحة، لكن حفظ بيانات جديدة يتطلب استعادة الاتصال أولاً.',
        duration: 5000,
      });
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return null;
}

/**
 * Hook to check online status
 */
export function useOnlineStatus() {
  return useSyncExternalStore(
    (onChange) => {
      window.addEventListener('online', onChange);
      window.addEventListener('offline', onChange);
      return () => {
        window.removeEventListener('online', onChange);
        window.removeEventListener('offline', onChange);
      };
    },
    () => navigator.onLine,
    () => true,
  );
}

/** Chromium-only event; not in lib.dom.d.ts. */
type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
};

/**
 * Hook for PWA install prompt
 */
export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstallable, setIsInstallable] = useState(false);

  useEffect(() => {
    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
      setIsInstallable(true);
    };

    // Already-installed apps never fire beforeinstallprompt, so isInstallable stays false.
    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    };
  }, []);

  const handleInstall = useCallback(async () => {
    if (!deferredPrompt) return;

    deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;

    if (outcome === 'accepted') {
      toast.success('تم تثبيت التطبيق');
    }

    setDeferredPrompt(null);
    setIsInstallable(false);
  }, [deferredPrompt]);

  return { isInstallable, handleInstall };
}
