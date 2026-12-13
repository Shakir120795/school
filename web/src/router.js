import { createRouter, createWebHistory } from "vue-router";
import { session, myRole } from "./api.js";
import { FLAVOR, flavorAllowsLogin, flavorHomeLogin } from "./flavor.js";

const routes = [
  { path: "/login", component: () => import("./views/Login.vue"), meta: { public: true } },
  { path: "/login/parent", component: () => import("./views/Login.vue"), meta: { public: true, variant: "parent" } },
  { path: "/login/teacher", component: () => import("./views/Login.vue"), meta: { public: true, variant: "teacher" } },
  { path: "/login/school", component: () => import("./views/Login.vue"), meta: { public: true, variant: "school" } },
  { path: "/login/admin", component: () => import("./views/Login.vue"), meta: { public: true, variant: "admin" } },
  { path: "/login/staff", redirect: "/login/school", meta: { public: true } },
  { path: "/privacy", component: () => import("./views/LegalPage.vue"), meta: { public: true, legal: "privacy" } },
  { path: "/terms", component: () => import("./views/LegalPage.vue"), meta: { public: true, legal: "terms" } },
  { path: "/safety", component: () => import("./views/LegalPage.vue"), meta: { public: true, legal: "safety" } },
  { path: "/", component: () => import("./views/Dashboard.vue") },
  { path: "/people", component: () => import("./views/People.vue") },
  { path: "/students", component: () => import("./views/MyStudents.vue") },
  { path: "/students/:studentId", component: () => import("./views/StudentProfile.vue") },
  { path: "/attendance", component: () => import("./views/Attendance.vue") },
  { path: "/scanner", component: () => import("./views/Scanner.vue") },
  { path: "/pickup", component: () => import("./views/Pickup.vue") },
  { path: "/rollcall", component: () => import("./views/RollCall.vue") },
  { path: "/homework", component: () => import("./views/Homework.vue") },
  { path: "/leave", component: () => import("./views/Leave.vue") },
  { path: "/fees", component: () => import("./views/Fees.vue") },
  { path: "/register", component: () => import("./views/Register.vue") },
  { path: "/kit", component: () => import("./views/Kit.vue") },
  { path: "/timetable", component: () => import("./views/Timetable.vue") },
  { path: "/exams", component: () => import("./views/Exams.vue") },
  { path: "/data", component: () => import("./views/ImportExport.vue") },
  { path: "/support", component: () => import("./views/Support.vue") },
  { path: "/console", component: () => import("./views/Console.vue") },
  { path: "/owner/schools/:id", component: () => import("./views/OwnerSchool.vue") },
  { path: "/owner/hisab", component: () => import("./views/OwnerHisab.vue") },
  { path: "/owner/activity", component: () => import("./views/OwnerActivity.vue") },
  { path: "/owner/support", component: () => import("./views/OwnerSupport.vue") },
  { path: "/view-as", component: () => import("./views/ViewAs.vue"), meta: { public: true } },
  { path: "/notices", component: () => import("./views/Notices.vue") },
  { path: "/notifications", component: () => import("./views/Notifications.vue") },
  { path: "/parent", component: () => import("./views/Parent.vue") },
  { path: "/parent/attendance/:studentId", component: () => import("./views/ParentHistory.vue") },
  { path: "/parent/record/:studentId", component: () => import("./views/ParentRecord.vue") },
  { path: "/team", component: () => import("./views/Team.vue") },
  { path: "/settings", component: () => import("./views/Settings.vue") },
  { path: "/:pathMatch(.*)*", redirect: "/" },
];

export const router = createRouter({ history: createWebHistory(), routes });

router.beforeEach((to) => {
  // Phase 42 flavor lock: app builds (parent/staff/owner) me sirf
  // apne login pages khulte hain — dusre flavor ke login par jao to
  // apne home login par wapas. Website (web flavor) par koi lock nahi.
  if (FLAVOR !== "web" && to.path.startsWith("/login")) {
    const variant = to.meta.variant || "chooser";
    if (!flavorAllowsLogin(variant)) return flavorHomeLogin();
  }
  if (to.meta.public) {
    // Login pages ALWAYS render their own form — even with a live
    // session (26 Oct correction, overriding the Phase 22 redirect):
    // the separate login links are the backbone of the future
    // per-role apps, so opening any /login page must
    // show that page. Login.vue handles the signed-in case in-page
    // with a "you are logged in" banner (dashboard / logout actions)
    // and replaces the session only on a successful sign-in.
    return true;
  }
  if (!session.accessToken) return flavorHomeLogin();
  const role = myRole();
  // The console is the platform owner's alone — every other role is
  // bounced to its own home, the page is never even rendered for them.
  if (to.path === "/console" && role !== "PLATFORM_ADMIN") return role === "PARENT" ? "/parent" : "/";
  // Phase 64: owner ka school-wise panel bhi sirf platform
  // owner ke liye — baaki sab apne home par.
  if (to.path.startsWith("/owner/") && role !== "PLATFORM_ADMIN") return role === "PARENT" ? "/parent" : "/";
  if (to.path === "/parent" && role !== "PARENT") return "/";
  if (["/people", "/settings"].includes(to.path) && !["SCHOOL_ADMIN", "PRINCIPAL", "PLATFORM_ADMIN"].includes(role)) return "/";
  if (to.path === "/students" && !["TEACHER", "SCHOOL_ADMIN", "PRINCIPAL"].includes(role)) return "/";
  if (/^\/students\/.+/.test(to.path) && !["TEACHER", "SCHOOL_ADMIN", "PRINCIPAL", "STAFF"].includes(role)) return role === "PARENT" ? "/parent" : "/";
  if (to.path === "/rollcall" && !["SCHOOL_ADMIN", "PRINCIPAL", "TEACHER"].includes(role)) return "/";
  if (to.path === "/scanner" && role === "PARENT") return "/parent";
  return true;
});

// Phase 92 (live bug, 13 Dec 2026): naya deploy hote hi purane
// khule tab ke page-chunks server se hat jate hain — sidebar click
// par chunk load fail hota aur page chup-chaap wahi ruk jata
// (shakir: "click karne par page open nahi ho raha, thodi der
// baad khul jata hai"). Ab chunk fail ho to page ek baar khud
// reload hokar naye version par aa jata hai; loop rokne ke liye
// sessionStorage me nishan lagta hai.
router.onError((err, to) => {
  const msg = String(err?.message || err || "");
  if (!/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(msg)) return;
  const KEY = "ss_chunk_reload";
  if (sessionStorage.getItem(KEY) === to.fullPath) return;
  sessionStorage.setItem(KEY, to.fullPath);
  window.location.assign(to.fullPath);
});
