import { useEffect } from "react";

// Syncs prefers-color-scheme to html.dark and data-theme so HeroUI v3's
// .dark/[data-theme="dark"] rules track Chrome and Playwright color-scheme emulation.
export function useColorScheme() {
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = (isDark) => {
      const root = document.documentElement;
      root.classList.toggle("dark", isDark);
      root.classList.toggle("light", !isDark);
      root.dataset.theme = isDark ? "dark" : "light";
    };
    apply(media.matches);
    const onChange = (event) => apply(event.matches);
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", onChange);
      return () => media.removeEventListener("change", onChange);
    }
    media.addListener(onChange);
    return () => media.removeListener(onChange);
  }, []);
}
