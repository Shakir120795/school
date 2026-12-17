<script setup>
// Kit (Phase 77) — school kit ki poori mapping ek jagah: kis bacche
// ko kaunsi cheez mili, kisko kya baaki hai. Items: ID card, tie,
// belt, cap, bag, books, dress (uniform). Tick Register wale hi API
// se lagte hain (ek hi data, do jagah entry nahi). Teacher ko sirf
// apni classes dikhti hain — server pehle se rok lagata hai.
import { computed, onMounted, ref } from "vue";
import { api, session } from "../api.js";
import { usePager } from "../composables/usePager.js";

// Phase 102: ID Card + Tie + Belt mandatory — teeno tick = kit
// issued. Baaki optional (har school sab nahi deta).
const KIT = [
  { key: "idCard", label: "ID Card", emoji: "🪪", mandatory: true },
  { key: "tie", label: "Tie", emoji: "👔", mandatory: true },
  { key: "belt", label: "Belt", emoji: "🎗️", mandatory: true },
  { key: "cap", label: "Cap", emoji: "🧢" },
  { key: "bag", label: "Bag", emoji: "🎒" },
  { key: "books", label: "Books", emoji: "📚" },
  { key: "dress", label: "Dress", emoji: "👕" },
];
const MANDATORY = KIT.filter((k) => k.mandatory).map((k) => k.key);
const kitIssued = (s) => s.kit && MANDATORY.every((k) => s.kit[k]);
const students = ref([]);
const classes = ref([]);
const classFilter = ref("");
const q = ref("");
const pendingItem = ref(""); // jis item ke "nahi mile" wale bacche dekhne hain
const kitReady = ref(false);
const loading = ref(true);
const error = ref("");
const msg = ref("");
const savingKey = ref("");
const bulkBusy = ref(false);

const classLabelOf = (c) => (c.section ? `${c.name}-${c.section}` : c.name);
const classKey = (label) => {
  const m = String(label || "").match(/(\d+)\s*-\s*(.+)/);
  return m ? [parseInt(m[1], 10), m[2]] : [999, String(label || "")];
};
const sorted = computed(() => [...students.value].sort((a, b) => {
  const [ga, sa] = classKey(a.classLabel); const [gb, sb] = classKey(b.classLabel);
  return ga - gb || String(sa).localeCompare(String(sb)) || a.fullName.localeCompare(b.fullName);
}));
const inClass = computed(() => sorted.value.filter((s) => !classFilter.value || s.classroomId === classFilter.value));
const filtered = computed(() => inClass.value.filter((s) =>
  (!q.value || `${s.fullName} ${s.admissionNo} ${s.classLabel}`.toLowerCase().includes(q.value.toLowerCase())) &&
  (!pendingItem.value || (s.kit && !s.kit[pendingItem.value]))));
const itemStats = computed(() => KIT.map((k) => {
  const got = inClass.value.filter((s) => s.kit && s.kit[k.key]).length;
  return { ...k, got, total: inClass.value.length, pending: inClass.value.length - got };
}));
const fullKitCount = computed(() => inClass.value.filter(kitIssued).length);
// Phase 102: prices + auto hisab — amount = tick items ke price,
// due = amount - paid.
const prices = ref({});
const priceInputs = ref({});
const isAdmin = ["SCHOOL_ADMIN", "PRINCIPAL"].includes(session.membership?.role);
const rs = (paise) => `₹${Math.round((paise || 0) / 100).toLocaleString("en-IN")}`;
const kitAmount = (s) => (s.kit ? KIT.reduce((a, k) => a + (s.kit[k.key] ? (prices.value[k.key] || 0) : 0), 0) + (s.kitExtraPaise || 0) : 0);
const kitDue = (s) => Math.max(0, kitAmount(s) - (s.kitPaidPaise || 0));
const moneyTotals = computed(() => ({
  amount: inClass.value.reduce((a, s) => a + kitAmount(s), 0),
  paid: inClass.value.reduce((a, s) => a + Math.min(s.kitPaidPaise || 0, kitAmount(s)), 0),
  due: inClass.value.reduce((a, s) => a + kitDue(s), 0),
}));
async function savePrices() {
  const body = {};
  for (const k of KIT) body[k.key] = Math.round((Number(priceInputs.value[k.key]) || 0) * 100);
  const r = await api(`/schools/${session.schoolId}/kit/prices`, { method: "PUT", body: { prices: body } });
  if (r.ok) { prices.value = body; msg.value = "✓ Kit prices saved — every student's amount updated automatically."; }
  else msg.value = "Prices could not be saved. Run Apply database updates from the owner Console first.";
}
async function collectKit(s) {
  const due = kitDue(s);
  const input = window.prompt(`Kit payment from ${s.fullName} (due ${rs(due)}). Amount in ₹:`, String(Math.round(due / 100)));
  if (input === null) return;
  const amount = Math.round((Number(input) || 0) * 100);
  if (amount <= 0) return;
  const r = await api(`/schools/${session.schoolId}/kit/${s.id}/pay`, { method: "POST", body: { amountPaise: amount } });
  if (r.ok) { s.kitPaidPaise = r.json.kitPaidPaise; msg.value = `✓ ${rs(amount)} collected from ${s.fullName}.`; }
  else msg.value = "Payment could not be saved.";
}
const activeItem = computed(() => KIT.find((k) => k.key === pendingItem.value) || null);
const activeClass = computed(() => classes.value.find((c) => c.id === classFilter.value) || null);

async function load() {
  loading.value = true; error.value = "";
  try {
    const sid = session.schoolId;
    const [r, c] = await Promise.all([
      api(`/schools/${sid}/kit`),
      api(`/schools/${sid}/rollcall/classes`),
    ]);
    if (!r.ok) throw new Error(r.json.error || "load failed");
    students.value = r.json.students || [];
    prices.value = r.json.prices || {};
    priceInputs.value = Object.fromEntries(KIT.map((k) => [k.key, Math.round((prices.value[k.key] || 0) / 100) || ""]));
    kitReady.value = !!r.json.kitReady;
    classes.value = c.ok ? (c.json.classes || []) : [];
  } catch (e) { error.value = "Kit list could not be loaded — please try again."; }
  loading.value = false;
}
async function toggleKit(s, field) {
  if (!kitReady.value || !s.kit || savingKey.value) return;
  const next = !s.kit[field];
  savingKey.value = s.id + field;
  try {
    const r = await api(`/schools/${session.schoolId}/register/${s.id}/kit`, {
      method: "PATCH", body: { field, value: next },
    });
    if (r.ok) s.kit[field] = next;
    else if (r.json.error === "KIT_NOT_READY") kitReady.value = false;
  } finally { savingKey.value = ""; }
}
async function bulk(value) {
  if (!activeItem.value || !activeClass.value || bulkBusy.value) return;
  const label = `${activeItem.value.emoji} ${activeItem.value.label}`;
  const what = value ? `${label} will be marked received for ALL students in this class` : `${label} will be marked not received for all students in this class`;
  if (!window.confirm(`${what} — are you sure?`)) return;
  bulkBusy.value = true; msg.value = "";
  try {
    const r = await api(`/schools/${session.schoolId}/kit/bulk`, {
      method: "PATCH",
      body: { classroomId: activeClass.value.id, field: activeItem.value.key, value },
    });
    if (r.ok) {
      for (const s of students.value) {
        if (s.classroomId === activeClass.value.id && s.kit) s.kit[activeItem.value.key] = value;
      }
      msg.value = `✓ Done — ${label} ${value ? "marked" : "unmarked"} for ${r.json.updated} student(s).`;
    } else {
      msg.value = "Bulk update failed — please try again.";
    }
  } finally { bulkBusy.value = false; }
}
function pickItem(key) {
  pendingItem.value = pendingItem.value === key ? "" : key;
}
// Phase 103: reminder sirf pending walo ko + reissue requests.
const reissues = ref([]);
async function loadReissues() {
  const r = await api(`/schools/${session.schoolId}/kit/reissues`);
  if (r.ok) reissues.value = r.json.reissues || [];
}
async function remindKit() {
  if (!confirm("Send kit reminder to parents whose kit is not issued or kit amount is due? Parents with everything clear will not get anything.")) return;
  const r = await api(`/schools/${session.schoolId}/kit/remind`, { method: "POST", body: {} });
  msg.value = r.ok ? `✓ Reminder sent for ${r.json.reminded} student(s).` : "Reminder could not be sent.";
}
async function doneReissue(item) {
  const r = await api(`/schools/${session.schoolId}/kit/reissues/${item.id}/done`, { method: "POST", body: {} });
  if (r.ok) reissues.value = reissues.value.filter((x) => x.id !== item.id);
}
const pageSize = ref(20);
const pager = usePager(filtered, pageSize);
onMounted(async () => { await load(); loadReissues(); });
</script>

<template>
  <section>
    <div class="flex items-end justify-between gap-2 flex-wrap">
      <h1 class="text-xl font-extrabold">🎒 School Kit</h1>
      <span class="text-xs text-slate-500">Who received what, and what is still pending — the full picture in one place.</span>
    </div>

    <div v-if="error" class="card bg-rose-50 text-rose-600 text-sm font-semibold mt-3">{{ error }}</div>
    <div v-if="msg" class="card bg-emerald-50 text-emerald-700 text-sm font-semibold mt-3">{{ msg }}</div>
    <div v-if="!kitReady && !loading" class="card bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold mt-3">
      ⚠️ Kit ticks are not live yet — run <b>Apply database updates</b> from the owner Console.
    </div>

    <div v-if="isAdmin && !Object.values(prices).some((v) => v > 0)" class="card mt-3 bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold">
      ⚠️ Kit prices are not set yet — set them at the bottom of this page ("Kit item prices"). Student amounts and dues will then calculate automatically.
    </div>
    <div v-if="isAdmin" class="mt-3 flex flex-wrap gap-2">
      <button type="button" class="btn btn-primary" @click="remindKit">🔔 Remind pending parents</button>
      <span class="text-xs text-slate-400 self-center">Only parents whose kit is not issued or kit amount is due. Clear cases get nothing.</span>
    </div>
    <div v-if="reissues.length" class="card mt-3 border border-amber-200 bg-amber-50">
      <h2 class="font-bold mb-2">🔁 Reissue requests from parents ({{ reissues.length }})</h2>
      <div v-for="r in reissues" :key="r.id" class="flex flex-wrap items-center gap-2 text-sm py-1.5 border-b border-amber-100 last:border-0">
        <span class="font-semibold">{{ r.fullName }}</span>
        <span class="text-xs text-slate-500">Adm. {{ r.admissionNo }}</span>
        <span class="chip bg-white text-amber-700 font-bold">New {{ r.itemLabel }}</span>
        <button type="button" class="btn btn-ghost !py-1 ml-auto" @click="doneReissue(r)">✓ Given</button>
      </div>
    </div>

    <div class="flex flex-wrap gap-1.5 mt-4">
      <button type="button" class="chip !px-3 !py-1.5 font-bold" :class="classFilter === '' ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-600'" @click="classFilter = ''">All classes ({{ students.length }})</button>
      <button v-for="c in classes" :key="c.id" type="button" class="chip !px-3 !py-1.5 font-bold" :class="classFilter === c.id ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-600'" @click="classFilter = c.id">{{ classLabelOf(c) }}</button>
    </div>
    <input v-model="q" class="input mt-3" type="search" placeholder="Search student, admission no…" />

    <div class="grid grid-cols-2 sm:grid-cols-3 gap-3 mt-3">
      <div class="card !mb-0 text-center"><div class="text-2xl font-extrabold">{{ inClass.length }}</div><div class="text-xs text-slate-500 font-semibold">Students</div></div>
      <div class="card !mb-0 text-center"><div class="text-2xl font-extrabold text-emerald-600">{{ fullKitCount }}</div><div class="text-xs text-slate-500 font-semibold">Kit issued (ID+ Tie+ Belt)</div></div>
      <div class="card !mb-0 text-center"><div class="text-2xl font-extrabold text-amber-600">{{ inClass.length - fullKitCount }}</div><div class="text-xs text-slate-500 font-semibold">Kit pending</div></div>
    </div>

    <div class="mt-4">
      <div class="text-xs font-bold text-slate-500 mb-1.5">ITEM-WISE STATUS — tap an item to see only the students who have <u>not</u> received it:</div>
      <div class="flex flex-wrap gap-1.5">
        <button v-for="k in itemStats" :key="k.key" type="button"
          class="chip !px-3 !py-2 font-bold"
          :class="pendingItem === k.key ? 'bg-amber-500 text-white' : k.pending === 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'"
          @click="pickItem(k.key)">{{ k.emoji }} {{ k.label }} · {{ k.got }}/{{ k.total }} received<span v-if="k.pending"> · {{ k.pending }} pending</span><span v-else> ✓</span></button>
      </div>
    </div>

    <div v-if="activeItem && activeClass" class="card bg-brand-50 border border-brand-100 mt-3 flex flex-wrap items-center gap-2">
      <span class="text-sm font-bold text-brand-800">{{ activeItem.emoji }} {{ activeItem.label }} — Class {{ classLabelOf(activeClass) }}:</span>
      <button type="button" class="btn btn-primary !py-1.5" :disabled="bulkBusy || !kitReady" @click="bulk(true)">✓ Give to all</button>
      <button type="button" class="btn btn-ghost !py-1.5" :disabled="bulkBusy || !kitReady" @click="bulk(false)">Take back from all</button>
    </div>
    <p v-else-if="activeItem" class="text-xs text-slate-400 mt-2">Pick a class above to use bulk marking.</p>

    <div class="card mt-3 !p-0 overflow-hidden">
      <div v-if="loading" class="p-4 text-slate-500 text-sm animate-pulse">Loading kit…</div>
      <div v-else-if="!filtered.length" class="p-4 text-slate-500 text-sm">
        {{ activeItem ? `Everyone in this list has received ${activeItem.label} 🎉` : "No students in this class." }}
      </div>
      <div v-for="s in pager.pageItems.value" :key="s.id" class="px-4 py-3 border-b border-slate-100 last:border-0">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="font-bold">{{ s.fullName }}</span>
          <span class="chip bg-slate-100 text-slate-500">{{ s.classLabel }}</span>
          <span class="text-xs text-slate-400">Adm. {{ s.admissionNo }}</span>
          <span v-if="kitIssued(s)" class="chip bg-emerald-100 text-emerald-700 font-bold ml-auto">🎉 Kit issued</span>
        </div>
        <div class="flex flex-wrap gap-1.5 mt-2">
          <button v-for="k in KIT" :key="k.key" type="button"
            :disabled="!kitReady || savingKey === s.id + k.key"
            class="chip !px-2.5 !py-1.5 font-bold disabled:opacity-50"
            :class="s.kit && s.kit[k.key] ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-500'"
            @click="toggleKit(s, k.key)">{{ k.emoji }} {{ k.label }}{{ k.mandatory ? ' *' : '' }}<span v-if="prices[k.key]"> · {{ rs(prices[k.key]) }}</span> {{ s.kit && s.kit[k.key] ? '✓' : '✗' }}</button>
        </div>
        <div v-if="kitAmount(s) > 0" class="flex flex-wrap items-center gap-2 mt-2 text-sm">
          <span class="chip bg-slate-100 text-slate-600 font-bold">Kit amount {{ rs(kitAmount(s)) }}</span>
          <span class="chip bg-emerald-100 text-emerald-700 font-bold">Paid {{ rs(Math.min(s.kitPaidPaise || 0, kitAmount(s))) }}</span>
          <span v-if="kitDue(s) > 0" class="chip bg-rose-100 text-rose-700 font-bold">Due {{ rs(kitDue(s)) }}</span>
          <span v-else class="chip bg-emerald-600 text-white font-bold">Fully paid ✓</span>
          <button v-if="kitDue(s) > 0" type="button" class="btn btn-ghost !py-1 ml-auto" @click="collectKit(s)">💰 Collect</button>
        </div>
      </div>
    </div>


    <div class="flex flex-wrap items-center gap-2 mt-3 text-sm">
      <span class="text-slate-500">Per page:</span>
      <button v-for="n in [10, 20, 50]" :key="n" type="button" class="chip !px-3 !py-1 font-bold" :class="pageSize === n ? 'bg-brand-600 text-white' : 'bg-slate-100 text-slate-600'" @click="pageSize = n">{{ n }}</button>
      <span class="ml-auto text-slate-500">{{ pager.from.value }}–{{ pager.to.value }} of {{ pager.total.value }}</span>
      <button type="button" class="btn btn-ghost !py-1" :disabled="pager.page.value <= 1" @click="pager.page.value -= 1">← Prev</button>
      <span class="font-semibold">{{ pager.page.value }} / {{ pager.totalPages.value }}</span>
      <button type="button" class="btn btn-ghost !py-1" :disabled="pager.page.value >= pager.totalPages.value" @click="pager.page.value += 1">Next →</button>
    </div>
    <div v-if="isAdmin" class="card mt-3">
      <h2 class="font-bold mb-1">💰 Kit item prices</h2>
      <p class="text-sm text-slate-500 mb-3">Set each item's price once. A student's kit amount is calculated automatically from the items ticked for them. Items marked * are mandatory — kit is issued when ID Card, Tie and Belt are all ticked. The rest are optional.</p>
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div v-for="k in KIT" :key="k.key">
          <label class="label">{{ k.emoji }} {{ k.label }}{{ k.mandatory ? " *" : "" }} (₹)</label>
          <input v-model="priceInputs[k.key]" type="number" min="0" class="input" placeholder="0" />
        </div>
      </div>
      <button type="button" class="btn btn-primary mt-3" @click="savePrices">Save prices</button>
      <div class="flex flex-wrap gap-2 mt-3 text-sm">
        <span class="chip bg-slate-100 text-slate-600 font-bold">Total kit amount {{ rs(moneyTotals.amount) }}</span>
        <span class="chip bg-emerald-100 text-emerald-700 font-bold">Collected {{ rs(moneyTotals.paid) }}</span>
        <span class="chip bg-rose-100 text-rose-700 font-bold">Due {{ rs(moneyTotals.due) }}</span>
      </div>
    </div>
  </section>
</template>
