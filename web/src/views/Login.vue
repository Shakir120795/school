<script setup>
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { login, loginWithOtp, loginWithTeacherOtp, loginWithOtpWidget, loginWithTotp, api, myRole, myMemberships, currentUser, session, friendlyError } from "../api.js";
import { t, lang, setLang, availableLangs } from "../i18n.js";
import { installState, promptInstall } from "../install.js";
import { flavorAllowsLogin } from "../flavor.js";

const installHelp = ref(false);
async function doInstall() {
  if (installState.value === "available") await promptInstall();
  else installHelp.value = !installHelp.value;
}

const router = useRouter();
const route = useRoute();
// Role-specific entry points: /login/parent, /login/teacher,
// /login/school and /login/admin each lock this page to ONE
// audience (these URLs are the future separate apps' starting
// points). Plain /login is only a chooser — three cards (Parent /
// Teacher / School), no form, no tabs — so no two audiences ever
// share a login screen. /login/admin is deliberately NOT linked
// anywhere in the UI: it is the platform owner's private link,
// reachable only by typing the URL directly.
const variant = route.meta.variant || "";
const locked = computed(() => variant !== "");
const isChooser = computed(() => variant === "");

const email = ref("");
const password = ref("");
const error = ref("");
const busy = ref(false);

// Phase 46 (shakir ki correction): login page par "You are
// logged in as…" wala banner, "Go to my dashboard" aur "Logout"
// buttons HATA diye — login nahi hua to logout dikhna hi galat
// tha, aur ID login hote hi apne aap dashboard khulta hai. Ab:
// - Is tab ki ID ISI page ki hai → seedha dashboard (redirect).
// - Dusri ID is tab me khuli hai (jaise operator) aur page parent
//   ka hai → saaf form dikhta hai, koi banner nahi; sign-in karte
//   hi ye tab nayi ID par chala jata hai (Phase 41 per-tab rule).
function homeForCurrentAccount() {
  if (!session.accessToken || !currentUser()) return null;
  if (currentUser().isPlatformAdmin) return "/console";
  return myRole() === "PARENT" ? "/parent" : "/";
}
function accountMatchesVariant() {
  if (!session.accessToken || !currentUser()) return false;
  if (variant === "admin") return !!currentUser().isPlatformAdmin;
  const roles = myMemberships().map((m) => m.role);
  if (variant === "parent") return roles.includes("PARENT");
  if (variant === "teacher") return roles.includes("TEACHER");
  if (variant === "school") return roles.some((x) => ["SCHOOL_ADMIN", "PRINCIPAL", "STAFF"].includes(x));
  return false;
}

// Snapshot/restore of the whole account book, so a sign-in attempt
// that fails (bad credentials or wrong-role page) changes nothing:
// a wrong-page sign-in is rolled back and whatever this tab was
// signed in as before stays exactly as it was.
function snapshotSession() { return session.snapshot(); }
function restoreSession(old) { session.restore(old); }

const phone = ref("");
const code = ref("");
const otpSent = ref(false);
const demoCode = ref("");
const notice = ref("");

// Parent login mode is decided by the server (PARENT_AUTH_MODE):
// "password" = school-issued login ID + password (current default);
// "otp" = mobile number + OTP (the original Phase 9 flow, kept intact
// and re-enabled any time by flipping that one server setting).
// Phase 158: parent/teacher login OTP hi hai — form pehle se OTP
// wala khule, ID/password ek pal ke liye bhi na dikhe (config
// fetch ke aadhe second me password form flash hota tha). Config
// agar bole OTP band hai, tabhi password form par jao.
const parentMode = ref("otp");
// Phase 83: teacher OTP option sirf tab jab server par MSG91 ready ho.
const teacherOtpAvailable = ref(true);
const teacherMode = ref("otp"); // "password" | "otp"
// Phase 85: MSG91 widget config server se aati hai (widgetId +
// tokenAuth browser ke liye hi hote hain). Widget ho to OTP
// browser se MSG91 ke through jata hai, hamari UI waisi hi
// rehti hai (exposeMethods mode, koi popup nahi).
const otpWidget = ref(null);
let widgetReadyPromise = null;
function loadOtpWidget() {
  if (!otpWidget.value) return Promise.resolve(false);
  if (widgetReadyPromise) return widgetReadyPromise;
  widgetReadyPromise = new Promise((resolve) => {
    const init = () => {
      try {
        window.initSendOTP({
          widgetId: otpWidget.value.widgetId,
          tokenAuth: otpWidget.value.tokenAuth,
          exposeMethods: true,
          success: () => {},
          failure: () => {},
        });
        // MSG91 methods init ke kuch der baad expose hote hain —
        // sendOtp milne tak ruko, warna pehla click fail hota hai.
        let tries = 0;
        const wait = () => {
          if (typeof window.sendOtp === "function") return resolve(true);
          if (++tries > 50) return resolve(false);
          setTimeout(wait, 100);
        };
        wait();
      } catch { resolve(false); }
    };
    if (window.initSendOTP) { init(); return; }
    const s = document.createElement("script");
    s.src = "https://verify.msg91.com/otp-provider.js";
    s.onload = init;
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
  });
  return widgetReadyPromise;
}
function widgetCall(method, arg) {
  return new Promise((resolve) => {
    try {
      window[method](arg, (data) => resolve({ ok: true, data }), (err) => resolve({ ok: false, err }));
    } catch (e) { resolve({ ok: false, err: e }); }
  });
}
function widgetErrText(err) {
  const msg = err?.message || err?.error || err?.msg || (typeof err === "string" ? err : "");
  return msg ? ` (MSG91: ${String(msg).slice(0, 120)})` : "";
}
onMounted(async () => {
  // Phase 46: is tab ki ID ka apna page hai (ya chooser hai) to
  // form dikhane ki jagah seedha dashboard bhej do.
  const home = homeForCurrentAccount();
  if (home && (isChooser.value || accountMatchesVariant())) {
    router.replace(home);
    return;
  }
  const r = await api("/auth/config", { school: false }).catch(() => null);
  if (r && r.status === 200 && r.json.parentAuthMode) parentMode.value = r.json.parentAuthMode;
  if (r && r.status === 200) teacherOtpAvailable.value = !!r.json.teacherOtp;
  // Phase 158: OTP form pehle se khula hai; config bole OTP band
  // hai tabhi password form par wapas jao.
  if (r && r.status === 200 && !teacherOtpAvailable.value) teacherMode.value = "password";
  if (r && r.status === 200 && r.json.otpWidget) {
    otpWidget.value = r.json.otpWidget;
    loadOtpWidget();
  }
});

// Phase 46: har login page ke neeche dusre logins ka saaf
// section — Parent / Teacher / School. (Admin/owner ka link
// jaan-bujh kar kahin nahi: wo owner ka private link hai.)
const OTHER_LOGINS = [
  { key: "parent", to: "/login/parent", icon: "👨‍👩‍👧", name: "Parent Login", sub: "Your children's attendance, fees and notices" },
  { key: "teacher", to: "/login/teacher", icon: "🧑‍🏫", name: "Teacher Login", sub: "Your classes, roll-call and homework" },
  { key: "school", to: "/login/school", icon: "🏫", name: "School Login", sub: "School admin & office team" },
];

const pageTitle = computed(() => {
  if (variant === "parent") return "Parent Login";
  if (variant === "teacher") return "Teacher Login";
  if (variant === "school") return "School Login";
  if (variant === "admin") return "Admin Login";
  return "";
});
const pageNote = computed(() => {
  if (variant === "parent") return parentMode.value === "password"
    ? "Use the login ID & password given by your school office."
    : "Use the mobile number given to your school. No password needed — we send an OTP.";
  if (variant === "teacher") return teacherMode.value === "otp"
    ? "Use the mobile number given to your school. No password needed — we send an OTP."
    : "Use the email & password given by your school office.";
  if (variant === "school") return "For the school office — the admin and office team sign in with the email & password issued for their school.";
  if (variant === "admin") return "For the platform owner only — this controls every school on Smart Campus.";
  return "";
});

async function sendOtp() {
  busy.value = true; error.value = ""; notice.value = "";
  if (otpWidget.value) {
    const digits = phone.value.replace(/\D/g, "").slice(-10);
    if (digits.length !== 10) { busy.value = false; error.value = "Enter a valid 10-digit mobile number."; return; }
    await loadOtpWidget();
    const w = await widgetCall("sendOtp", `91${digits}`);
    busy.value = false;
    if (w.ok) {
      otpSent.value = true;
      notice.value = "OTP sent to your mobile number. It is valid for a few minutes.";
    } else error.value = "Could not send OTP. Check the number and try again." + widgetErrText(w.err);
    return;
  }
  const r = await api("/auth/parent-otp/request", { method: "POST", body: { phone: phone.value.trim() }, school: false }).catch(() => null);
  busy.value = false;
  if (!r) { error.value = "Network error. Try again."; return; }
  if (r.status === 202) {
    otpSent.value = true;
    demoCode.value = r.json.demoCode || "";
    notice.value = "If this number is registered with your school, an OTP has been sent. It is valid for 5 minutes.";
  } else if (r.status === 429) error.value = "Too many attempts. Wait a bit and try again.";
  else error.value = r.json.error === "INVALID_PHONE" ? "Enter a valid 10-digit mobile number." : "Could not send OTP.";
}

async function verifyOtp() {
  busy.value = true; error.value = "";
  if (otpWidget.value) {
    const w = await widgetCall("verifyOtp", code.value.trim());
    if (!w.ok) { busy.value = false; error.value = "Wrong OTP. Check and try again."; return; }
    const token = w.data?.message || w.data?.token || w.data;
    const r = await loginWithOtpWidget(token, "parent");
    busy.value = false;
    if (r.status !== 200) {
      error.value = r.json.error === "NOT_WHITELISTED"
        ? "This number is not registered with any school. Ask the school office to add your mobile number."
        : `Login failed (${r.json.error || r.status})`;
      return;
    }
    router.push("/parent");
    return;
  }
  const r = await loginWithOtp(phone.value.trim(), code.value.trim());
  busy.value = false;
  if (r.status !== 200) {
    error.value = r.json.error === "OTP_INVALID" ? "Wrong OTP. Check and try again."
      : r.json.error === "OTP_EXPIRED_OR_MISSING" ? "OTP expired. Tap Resend."
      : r.json.error === "NOT_WHITELISTED" ? "This number is not registered with any school. Ask the school office to add your mobile number."
      : `Login failed (${r.json.error || r.status})`;
    return;
  }
  router.push("/parent");
}

// Phase 83: teacher OTP — parent wale hi phone/code state, alag endpoints.
async function sendTeacherOtp() {
  busy.value = true; error.value = ""; notice.value = "";
  pendingSnapshot = snapshotSession();
  if (otpWidget.value) {
    const digits = phone.value.replace(/\D/g, "").slice(-10);
    if (digits.length !== 10) { busy.value = false; error.value = "Enter a valid 10-digit mobile number."; return; }
    await loadOtpWidget();
    const w = await widgetCall("sendOtp", `91${digits}`);
    busy.value = false;
    if (w.ok) {
      otpSent.value = true;
      notice.value = "OTP sent to your mobile number. It is valid for a few minutes.";
    } else error.value = "Could not send OTP. Check the number and try again." + widgetErrText(w.err);
    return;
  }
  const r = await api("/auth/teacher-otp/request", { method: "POST", body: { phone: phone.value.trim() }, school: false }).catch(() => null);
  busy.value = false;
  if (!r) { error.value = "Network error. Try again."; return; }
  if (r.status === 202) {
    otpSent.value = true;
    notice.value = "If this number is registered as a teacher with your school, an OTP has been sent. It is valid for 5 minutes.";
  } else if (r.status === 429) error.value = "Too many attempts. Wait a bit and try again.";
  else error.value = r.json.error === "INVALID_PHONE" ? "Enter a valid 10-digit mobile number." : "Could not send OTP.";
}

async function verifyTeacherOtp() {
  busy.value = true; error.value = "";
  if (otpWidget.value) {
    const w = await widgetCall("verifyOtp", code.value.trim());
    if (!w.ok) { busy.value = false; error.value = "Wrong OTP. Check and try again."; return; }
    const token = w.data?.message || w.data?.token || w.data;
    const r = await loginWithOtpWidget(token, "teacher");
    busy.value = false;
    if (r.status !== 200) {
      error.value = r.json.error === "NOT_WHITELISTED"
        ? "This number is not registered as a teacher. Ask the school office to add your mobile number."
        : `Login failed (${r.json.error || r.status})`;
      return;
    }
    finishLogin(pendingSnapshot);
    return;
  }
  const r = await loginWithTeacherOtp(phone.value.trim(), code.value.trim());
  busy.value = false;
  if (r.status !== 200) {
    error.value = r.json.error === "OTP_INVALID" ? "Wrong OTP. Check and try again."
      : r.json.error === "OTP_EXPIRED_OR_MISSING" ? "OTP expired. Tap Resend."
      : r.json.error === "NOT_WHITELISTED" ? "This number is not registered as a teacher. Ask the school office to add your mobile number."
      : `Login failed (${r.json.error || r.status})`;
    return;
  }
  finishLogin(pendingSnapshot);
}

// Phase 82: 2FA wala dusra kadam — password sahi, ab authenticator
// code. Snapshot rollback yahan bhi waisa hi hai jaisa submit me.
const needsTotp = ref(false);
const totpToken = ref("");
const totpCode = ref("");
let pendingSnapshot = null;

async function verifyTotpStep() {
  busy.value = true;
  error.value = "";
  const r = await loginWithTotp(totpToken.value, totpCode.value.trim());
  busy.value = false;
  if (r.status !== 200) {
    error.value = r.json.error === "TOTP_INVALID"
      ? "Wrong code. Check your authenticator app and try again."
      : r.json.error === "TOTP_TOKEN_EXPIRED"
        ? "This took too long — please sign in again."
        : friendlyError(r.json.error) || `Login failed (${r.status})`;
    if (r.json.error === "TOTP_TOKEN_EXPIRED") { needsTotp.value = false; totpCode.value = ""; }
    return;
  }
  finishLogin(pendingSnapshot);
}

async function submit() {
  busy.value = true;
  error.value = "";
  const old = snapshotSession();
  const r = await login(email.value.trim(), password.value);
  busy.value = false;
  if (r.status !== 200) {
    error.value = friendlyError(r.json.error) || `Login failed (${r.status})`;
    return;
  }
  if (r.json.requiresTotp) {
    pendingSnapshot = old;
    totpToken.value = r.json.totpToken;
    needsTotp.value = true;
    return;
  }
  finishLogin(old);
}

function finishLogin(old) {
  // Role-locked pages (Phase 23): the credentials are valid but the
  // account belongs to a different audience — say so clearly instead
  // of silently landing on the wrong app. A wrong-page attempt is a
  // FAILED attempt: the pre-attempt state is restored untouched.
  const roles = myMemberships().map((m) => m.role);
  const wrongPage = (msg) => { restoreSession(old); error.value = msg; };
  if (variant === "parent" && !roles.includes("PARENT")) { wrongPage("This page is for parents only. Your account is not a parent account — please use the Teacher or School login page."); return; }
  if (variant === "teacher" && !roles.includes("TEACHER")) { wrongPage("This page is for teachers only. Your account does not have a teacher role."); return; }
  if (variant === "school" && !roles.some((x) => ["SCHOOL_ADMIN", "PRINCIPAL", "STAFF"].includes(x))) { wrongPage("This page is for the school office — admin and office team. Teachers use the Teacher login page, parents use the Parent login page."); return; }
  if (variant === "admin" && !currentUser()?.isPlatformAdmin) { wrongPage("This page is only for the platform admin."); return; }
  // Success: THIS tab now shows the new account; accounts open in
  // other tabs stay signed in as they were (Phase 41 — accessible
  // together, but never via a switch link).
  if (currentUser()?.isPlatformAdmin) { router.push("/console"); return; }
  router.push(myRole() === "PARENT" ? "/parent" : "/");
}
</script>

<template>
  <div class="min-h-dvh flex flex-col items-center justify-center p-4 bg-white safe-t safe-b">
    <div class="text-center text-white mb-6">
      <img src="/icons/icon-192.png?v=3" alt="Smart Campus" class="w-28 h-28 rounded-[26px] mx-auto shadow-2xl mb-3" />
      <div class="text-4xl font-extrabold tracking-tight"><span class="text-emerald-500">Smart</span> <span class="text-[#07332a]">Campus</span></div>
      <p class="text-xs font-semibold uppercase tracking-[0.28em] text-slate-500 mt-1">Attendance & Communication</p>
    </div>
    <div class="card login-card w-full max-w-sm !rounded-[28px] !p-6 shadow-2xl">
      <!-- CHOOSER (plain /login): three doors, no form. The admin
           door is unlisted on purpose — /login/admin is the owner's
           private direct link only. -->
      <template v-if="isChooser">
        <div class="text-lg font-bold mb-1">Choose your login</div>
        <p class="text-sm text-slate-500 mb-4">Each role has its own login page — choose yours.</p>
        <div class="grid gap-2">
          <router-link v-if="flavorAllowsLogin('parent')" to="/login/parent" class="flex items-center gap-3 rounded-2xl border border-slate-200 px-4 py-3 hover:bg-slate-50">
            <span class="text-2xl">👨‍👩‍👧</span>
            <span><span class="block font-bold">Parent Login</span><span class="block text-xs text-slate-500">Your children's attendance, fees and notices</span></span>
          </router-link>
          <router-link v-if="flavorAllowsLogin('teacher')" to="/login/teacher" class="flex items-center gap-3 rounded-2xl border border-slate-200 px-4 py-3 hover:bg-slate-50">
            <span class="text-2xl">🧑‍🏫</span>
            <span><span class="block font-bold">Teacher Login</span><span class="block text-xs text-slate-500">Your classes, roll-call and homework</span></span>
          </router-link>
          <router-link v-if="flavorAllowsLogin('school')" to="/login/school" class="flex items-center gap-3 rounded-2xl border border-slate-200 px-4 py-3 hover:bg-slate-50">
            <span class="text-2xl">🏫</span>
            <span><span class="block font-bold">School Login</span><span class="block text-xs text-slate-500">School admin & office team</span></span>
          </router-link>
        </div>
      </template>

      <!-- Phase 82: 2FA dusra kadam (password ke baad) -->
      <form v-if="needsTotp" @submit.prevent="verifyTotpStep">
        <div class="text-lg font-bold mb-1">🔐 Two-factor code</div>
        <p class="text-sm text-slate-500 mb-4">Password accepted. Now enter the 6-digit code from your authenticator app (or one backup code).</p>
        <label class="label">Authenticator code</label>
        <input v-model="totpCode" type="text" inputmode="numeric" autocomplete="one-time-code" required class="input mb-3 !text-2xl !tracking-[0.3em] text-center font-bold" placeholder="••••••" />
        <p v-if="error" class="text-sm text-red-600 mb-3">{{ error }}</p>
        <button class="btn btn-primary w-full !py-3 !text-base" :disabled="busy">{{ busy ? "Checking…" : "Verify & Sign in" }}</button>
        <button type="button" class="w-full text-sm text-slate-500 mt-3 underline" @click="needsTotp = false; totpCode = ''; error = ''">Back</button>
      </form>

      <!-- PARENT -->
      <template v-if="!needsTotp && variant === 'parent'">
        <form v-if="parentMode === 'password'" @submit.prevent="submit">
          <div class="text-lg font-bold mb-1">{{ pageTitle }}</div>
          <p class="text-sm text-slate-500 mb-4">{{ pageNote }}</p>
          <label class="label">Login ID (email)</label>
          <input v-model="email" type="email" required class="input mb-3" placeholder="you@example.com" />
          <label class="label">Password</label>
          <input v-model="password" type="password" required class="input mb-4" placeholder="••••••••" />
          <p v-if="error" class="text-sm text-red-600 mb-3">{{ error }}</p>
          <button class="btn btn-primary w-full !py-3 !text-base" :disabled="busy">{{ busy ? "Signing in…" : "Sign in" }}</button>
          <p class="text-xs text-slate-400 mt-3 text-center">{{ t("login.forgot") }}</p>
        </form>

        <form v-else @submit.prevent="otpSent ? verifyOtp() : sendOtp()">
          <div class="text-lg font-bold mb-1">{{ pageTitle }}</div>
          <p class="text-sm text-slate-500 mb-4">{{ pageNote }}</p>
          <label class="label">Mobile number</label>
          <input v-model="phone" type="tel" inputmode="numeric" maxlength="13" required class="input mb-2 !text-lg tracking-wide" placeholder="10-digit mobile number" :disabled="otpSent" />
          <p class="text-sm font-semibold text-brand-700 mb-3">The OTP will come on WhatsApp.</p>
          <template v-if="otpSent">
            <label class="label">Enter OTP</label>
            <input v-model="code" type="text" inputmode="numeric" maxlength="6" required class="input mb-2 !text-2xl !tracking-[0.4em] text-center font-bold" placeholder="••••••" />
            <p v-if="demoCode" class="text-sm bg-amber-50 border border-amber-200 text-amber-800 rounded-xl px-3 py-2 mb-3">Pilot demo OTP: <b>{{ demoCode }}</b> (real SMS will replace this in production)</p>
          </template>
          <p v-if="notice" class="text-sm text-brand-700 mb-3">{{ notice }}</p>
          <p v-if="error" class="text-sm text-red-600 mb-3">{{ error }}</p>
          <button class="btn btn-primary w-full !py-3 !text-base" :disabled="busy">{{ busy ? "Please wait…" : otpSent ? "Verify & Login" : "Send OTP" }}</button>
          <button v-if="otpSent" type="button" class="w-full text-sm text-slate-500 mt-3 underline" @click="otpSent = false; code = ''">Change number / Resend</button>
        </form>
      </template>

      <!-- TEACHER OTP (Phase 83, MSG91 ready hone par) -->
      <form v-else-if="!needsTotp && variant === 'teacher' && teacherMode === 'otp'" @submit.prevent="otpSent ? verifyTeacherOtp() : sendTeacherOtp()">
        <div class="text-lg font-bold mb-1">{{ pageTitle }}</div>
        <p class="text-sm text-slate-500 mb-4">Use the mobile number given to your school office. No password needed — we send an OTP.</p>
        <label class="label">Mobile number</label>
        <input v-model="phone" type="tel" inputmode="numeric" maxlength="13" required class="input mb-2 !text-lg tracking-wide" placeholder="10-digit mobile number" :disabled="otpSent" />
        <p class="text-sm font-semibold text-brand-700 mb-3">The OTP will come on WhatsApp.</p>
        <template v-if="otpSent">
          <label class="label">Enter OTP</label>
          <input v-model="code" type="text" inputmode="numeric" maxlength="6" required class="input mb-2 !text-2xl !tracking-[0.4em] text-center font-bold" placeholder="••••••" />
        </template>
        <p v-if="notice" class="text-sm text-brand-700 mb-3">{{ notice }}</p>
        <p v-if="error" class="text-sm text-red-600 mb-3">{{ error }}</p>
        <button class="btn btn-primary w-full !py-3 !text-base" :disabled="busy">{{ busy ? "Please wait…" : otpSent ? "Verify & Login" : "Send OTP" }}</button>
        <button v-if="otpSent" type="button" class="w-full text-sm text-slate-500 mt-3 underline" @click="otpSent = false; code = ''">Change number / Resend</button>
        <button v-if="!teacherOtpAvailable" type="button" class="w-full text-sm text-slate-500 mt-3 underline" @click="teacherMode = 'password'; otpSent = false; code = ''; error = ''; notice = ''">Use email & password instead</button>
      </form>

      <!-- TEACHER / SCHOOL / ADMIN -->
      <form v-else-if="!needsTotp && locked" @submit.prevent="submit">
        <div class="text-lg font-bold mb-1">{{ pageTitle }}</div>
        <p class="text-sm text-slate-500 mb-4">{{ pageNote }}</p>
        <label class="label">Email</label>
        <input v-model="email" type="email" required class="input mb-3" placeholder="you@school.example" />
        <label class="label">Password</label>
        <input v-model="password" type="password" required class="input mb-4" placeholder="••••••••" />
        <p v-if="error" class="text-sm text-red-600 mb-3">{{ error }}</p>
        <button class="btn btn-primary w-full !py-3 !text-base" :disabled="busy">{{ busy ? "Signing in…" : "Sign in" }}</button>
        <button v-if="variant === 'teacher' && teacherOtpAvailable && teacherMode === 'password'" type="button" class="w-full text-sm text-brand-700 font-semibold mt-3 underline" @click="teacherMode = 'otp'; error = ''">📱 Login with mobile OTP instead</button>
        <p class="text-xs text-slate-400 mt-3 text-center">{{ t("login.forgot") }}</p>
      </form>

      <!-- Phase 46: dusre logins ka saaf section — jo page khula
           hai wo "You are here" banke rehta hai, baaki do par tap
           karke unke login page par jao. -->
      <div v-if="locked" class="mt-5 pt-4 border-t border-slate-100">
        <div class="text-[11px] font-bold tracking-wide text-slate-400 text-center mb-2">OTHER LOGINS</div>
        <div class="grid gap-2">
          <template v-for="l in OTHER_LOGINS" :key="l.key">
            <div v-if="l.key === variant" class="flex items-center gap-3 rounded-2xl border-2 border-brand-600 bg-brand-50 px-4 py-3">
              <span class="text-2xl">{{ l.icon }}</span>
              <span class="flex-1"><span class="block font-bold">{{ l.name }}</span><span class="block text-xs text-slate-500">{{ l.sub }}</span></span>
              <span class="chip bg-brand-600 text-white shrink-0">You are here</span>
            </div>
            <router-link v-else-if="flavorAllowsLogin(l.key)" :to="l.to" class="flex items-center gap-3 rounded-2xl border border-slate-200 px-4 py-3 hover:bg-slate-50">
              <span class="text-2xl">{{ l.icon }}</span>
              <span><span class="block font-bold">{{ l.name }}</span><span class="block text-xs text-slate-500">{{ l.sub }}</span></span>
            </router-link>
          </template>
        </div>
      </div>
      <!-- Phase 61: bhasha login page par hi — parent pehle din
           se apni bhasha chun sake. -->
      <div class="mt-5 pt-4 border-t border-slate-100 flex items-center justify-center gap-2 text-sm text-slate-500">
        <span>🌐 {{ t("common.language") }}</span>
        <select :value="lang" class="input !py-1.5 !text-xs !w-auto" @change="setLang($event.target.value)">
          <option v-for="l in availableLangs" :key="l.code" :value="l.code">{{ l.label }}</option>
        </select>
      </div>
    </div>
    <button v-if="installState === 'available' || installState === 'menu'" type="button" class="btn mt-5 !w-auto px-5 !py-2.5 bg-emerald-600 text-white hover:bg-emerald-700" @click="doInstall">📲 Install App</button>
    <p v-if="installState === 'menu' && installHelp" class="text-xs text-slate-500 mt-2 text-center max-w-xs">Open your browser menu (<b>⋮</b>) → tap <b>“Install app”</b> (or <b>“Add to Home screen”</b>). On a computer, click the install icon in the address bar.</p>
    <p v-else-if="installState === 'ios'" class="text-xs text-slate-500 mt-5 text-center max-w-xs">📲 <b>Install the app:</b> tap the <b>Share</b> button → <b>“Add to Home Screen”</b> → <b>Add</b></p>
    <p v-if="variant === 'parent'" class="text-xs text-slate-500 mt-5 flex flex-wrap justify-center gap-x-3 gap-y-1">
      <router-link to="/privacy" class="underline">Privacy Policy</router-link>
      <router-link to="/terms" class="underline">Terms of Service</router-link>
      <router-link to="/safety" class="underline">Safety & Security</router-link>
    </p>
    <p v-if="installState === 'hidden'" class="text-[11px] text-slate-400 mt-2">Install: browser menu → “Add to Home screen”</p>
  </div>
</template>

<style scoped>
/* Phase 132: reverse colours — white page, dark login card. */
.login-card {
  background: linear-gradient(to bottom, #0a2436, #0b2e3f, #07332a) !important;
  color: #fff;
  border: none;
}
.login-card .text-slate-500, .login-card .text-slate-400 { color: rgba(255,255,255,.65) !important; }
.login-card .border-slate-200, .login-card .border-slate-100 { border-color: rgba(255,255,255,.18) !important; }
.login-card a.rounded-2xl { background: rgba(255,255,255,.06); }
.login-card a.rounded-2xl:hover { background: rgba(255,255,255,.12) !important; }
.login-card .label { color: rgba(255,255,255,.75); }
.login-card .input { background: rgba(255,255,255,.96); color: #0f172a; }
.login-card .text-brand-700 { color: #6ee7b7 !important; }
.login-card .text-red-600 { color: #fca5a5 !important; }
</style>
