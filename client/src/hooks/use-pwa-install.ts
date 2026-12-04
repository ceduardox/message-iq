import { useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

function isStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const media = window.matchMedia?.("(display-mode: standalone)").matches;
  const iosStandalone = (window.navigator as any).standalone === true;
  return Boolean(media || iosStandalone);
}

export function usePwaInstall() {
  const [canInstall, setCanInstall] = useState(false);
  const [installed, setInstalled] = useState(() => isStandalone());

  useEffect(() => {
    const refresh = () => {
      const deferred = (window as any).__deferredPwaPrompt as BeforeInstallPromptEvent | null;
      setInstalled(isStandalone());
      setCanInstall(Boolean(deferred) && !isStandalone());
    };

    refresh();
    window.addEventListener("pwa-install-available", refresh);
    window.addEventListener("pwa-installed", refresh);
    const media = window.matchMedia?.("(display-mode: standalone)");
    media?.addEventListener?.("change", refresh);

    return () => {
      window.removeEventListener("pwa-install-available", refresh);
      window.removeEventListener("pwa-installed", refresh);
      media?.removeEventListener?.("change", refresh);
    };
  }, []);

  const promptInstall = async (): Promise<"accepted" | "dismissed" | "unavailable"> => {
    const deferred = (window as any).__deferredPwaPrompt as BeforeInstallPromptEvent | null;
    if (!deferred) return "unavailable";
    try {
      await deferred.prompt();
      const choice = await deferred.userChoice;
      (window as any).__deferredPwaPrompt = null;
      setCanInstall(false);
      return choice?.outcome === "accepted" ? "accepted" : "dismissed";
    } catch {
      return "unavailable";
    }
  };

  return { canInstall: canInstall && !installed, installed, promptInstall };
}
