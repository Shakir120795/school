<script setup>
// Phase 82: 2FA enrollment card — owner Console + school Settings
// dono jagah yahi component. QR scan -> code confirm -> backup codes.
import { onMounted, ref } from "vue";
import QRCode from "qrcode";
import { api } from "../api.js";

const ready = ref(false);
const enabled = ref(false);
const backupLeft = ref(0);
const busy = ref(false);
const error = ref("");
const notice = ref("");

// setup state
const secret = ref("");
const qrImg = ref("");
const setupCode = ref("");
const backupCodes = ref([]);

// disable state
const showDisable = ref(false);
const disablePassword = ref("");
const disableCode = ref("");

async function load() {
  const r = await api("/auth/totp/status", { school: false }).catch(() => null);
  if (r && r.status === 200) {
    ready.value = !!r.json.ready;
    enabled.value = !!r.json.enabled;
    backupLeft.value = r.json.backupCodesLeft || 0;
  }
}
onMounted(load);

async function startSetup() {
  busy.value = true; error.value = ""; notice.value = "";
  const r = await api("/auth/totp/setup", { method: "POST", body: {}, school: false }).catch(() => null);
  busy.value = false;
  if (!r || r.status !== 200) { error.value = "Could not start 2FA setup. Try again."; return; }
  secret.value = r.json.secret;
  qrImg.value = await QRCode.toDataURL(r.json.otpauthUrl, { width: 220, margin: 1 }).catch(() => "");
}

async function confirmEnable() {
  busy.value = true; error.value = "";
  const r = await api("/auth/totp/enable", { method: "POST", body: { code: setupCode.value.trim() }, school: false }).catch(() => null);
  busy.value = false;
  if (!r || r.status !== 200) {
    error.value = r?.json?.error === "TOTP_INVALID" ? "Wrong code — check the app and try again." : "Could not enable 2FA.";
    return;
  }
  backupCodes.value = r.json.backupCodes || [];
  secret.value = ""; qrImg.value = ""; setupCode.value = "";
  notice.value = "2FA is ON. From your next sign-in, password + authenticator code both will be needed.";
  await load();
}

async function disable() {
  busy.value = true; error.value = "";
  const r = await api("/auth/totp/disable", {
    method: "POST",
    body: { password: disablePassword.value, code: disableCode.value.trim() },
    school: false,
  }).catch(() => null);
  busy.value = false;
  if (!r || r.status !== 200) {
    error.value = r?.json?.error === "INVALID_CREDENTIALS" ? "Wrong password."
      : r?.json?.error === "TOTP_INVALID" ? "Wrong code."
      : "Could not turn off 2FA.";
    return;
  }
  showDisable.value = false; disablePassword.value = ""; disableCode.value = "";
  backupCodes.value = [];
  notice.value = "2FA is OFF. Sign-in is password-only again.";
  await load();
}
</script>

<template>
  <div>
    <p v-if="!ready" class="text-sm text-slate-500">
      The 2FA table is not on the server yet — run <b>Database Update</b> first, then this card will work.
    </p>
    <template v-else>
      <p class="text-sm mb-3">
        Status:
        <b v-if="enabled" class="text-green-700">✅ ON</b>
        <b v-else class="text-amber-700">⚠️ OFF</b>
        <span v-if="enabled" class="text-slate-500"> · {{ backupLeft }} backup code(s) left</span>
      </p>
      <p v-if="notice" class="text-sm text-brand-700 mb-3">{{ notice }}</p>
      <p v-if="error" class="text-sm text-red-600 mb-3">{{ error }}</p>

      <div v-if="backupCodes.length" class="rounded-2xl border border-amber-200 bg-amber-50 p-4 mb-3">
        <p class="font-bold text-sm mb-1">🗝️ Backup codes — write them down and keep them safe</p>
        <p class="text-xs text-slate-600 mb-2">If you lose your phone, one of these codes works at login. Each code works once. They will not be shown again.</p>
        <div class="grid grid-cols-2 gap-1 font-mono font-bold text-sm">
          <span v-for="c in backupCodes" :key="c">{{ c }}</span>
        </div>
        <button class="btn btn-ghost !py-1.5 text-xs mt-3" @click="backupCodes = []">I have saved them</button>
      </div>

      <template v-if="!enabled && !secret">
        <p class="text-sm text-slate-500 mb-3">
          A second lock over your password: sign-in will also need a 6-digit code from an authenticator app (Google Authenticator).
        </p>
        <button class="btn btn-primary !w-auto px-5" :disabled="busy" @click="startSetup">Turn on 2FA</button>
      </template>

      <template v-if="!enabled && secret">
        <p class="text-sm mb-2"><b>Step 1:</b> Scan this QR with your authenticator app.</p>
        <img v-if="qrImg" :src="qrImg" alt="2FA QR code" class="w-44 h-44 rounded-2xl border border-slate-200 mb-2" />
        <p class="text-xs text-slate-500 mb-3">If scanning does not work, enter this key manually: <code class="font-mono font-bold break-all">{{ secret }}</code></p>
        <p class="text-sm mb-2"><b>Step 2:</b> Enter the 6-digit code shown in the app.</p>
        <div class="flex gap-2">
          <input v-model="setupCode" type="text" inputmode="numeric" maxlength="6" class="input !w-40 !text-xl !tracking-[0.3em] text-center font-bold" placeholder="••••••" />
          <button class="btn btn-primary !w-auto px-5" :disabled="busy" @click="confirmEnable">Confirm & Turn ON</button>
        </div>
      </template>

      <template v-if="enabled">
        <button v-if="!showDisable" class="btn btn-ghost !w-auto px-4 text-sm" @click="showDisable = true">Turn off 2FA</button>
        <div v-else class="grid gap-2 max-w-sm">
          <p class="text-sm text-slate-500">To turn it off, enter your password and an authenticator (or backup) code.</p>
          <input v-model="disablePassword" type="password" class="input" placeholder="Your password" />
          <input v-model="disableCode" type="text" inputmode="numeric" class="input" placeholder="6-digit code / backup code" />
          <div class="flex gap-2">
            <button class="btn btn-primary !w-auto px-5" :disabled="busy" @click="disable">Confirm turn OFF</button>
            <button class="btn btn-ghost !w-auto px-4" @click="showDisable = false">Cancel</button>
          </div>
        </div>
      </template>
    </template>
  </div>
</template>
