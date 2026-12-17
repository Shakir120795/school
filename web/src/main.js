import { createApp } from "vue";
import App from "./App.vue";
import { router } from "./router.js";
import { initInstall, syncPwaForRoute } from "./install.js";
import "./style.css";

initInstall(); // capture the PWA install prompt as early as possible
// Phase 56: har page ke hisab se sahi PWA manifest (Parent/Staff/Owner).
syncPwaForRoute(window.location.pathname);
router.afterEach((to) => syncPwaForRoute(to.path));
createApp(App).use(router).mount("#app");

// PWA: register the app-shell service worker (production web only).
if ("serviceWorker" in navigator && import.meta.env.PROD && !window.Capacitor) {
  // Phase 119: load event ka intezaar mat karo — PWA me wo pehle hi
  // nikal chuka hota tha, SW register hi nahi hota tha.
  navigator.serviceWorker.register("/sw.js").then((reg) => {
    // Phase 123: naya deploy aate hi purana khula app khud naye
    // version par aa jaye — purana data/chunk atka na rahe.
    let reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloaded) return; reloaded = true; window.location.reload();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") reg.update().catch(() => {});
    });
  }).catch(() => {});
}

// Phase 123: installed PWA agle din khulta hai to wahi purana page
// memory me rehta tha — data kal ka, token expire, refresh kiye
// bina kuch load nahi. Ab app 5 minute se zyada band/background
// raha ho to wapas aate hi khud reload hokar taaza data layega.
let hiddenAt = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt > 5 * 60 * 1000) window.location.reload();
});
window.addEventListener("pageshow", (e) => { if (e.persisted) window.location.reload(); });
