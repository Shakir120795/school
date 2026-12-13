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
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
