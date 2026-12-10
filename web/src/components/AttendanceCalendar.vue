<script setup>
// Phase 90: date-wise attendance calendar — har tareekh apne
// rang me (hara=present, peela=late, laal=absent), tareekh par
// touch karo to us din ki entry/exit time neeche dikhe.
import { computed, ref, watch } from "vue";

const props = defineProps({
  days: { type: Array, default: () => [] },
});

const byDate = computed(() => {
  const m = new Map();
  for (const d of props.days) m.set(String(d.localDate).slice(0, 10), d);
  return m;
});

function todayStr() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
}
const viewMonth = ref(todayStr().slice(0, 7)); // YYYY-MM
const selected = ref(todayStr());

watch(
  () => props.days,
  () => {
    // Data aane par sabse naye marked din wale mahine par khulo.
    const dates = props.days.map((d) => String(d.localDate).slice(0, 10)).sort();
    const last = dates[dates.length - 1];
    if (last) {
      viewMonth.value = last.slice(0, 7);
      selected.value = last;
    }
  },
  { immediate: true }
);

function shiftMonth(n) {
  const [y, m] = viewMonth.value.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  viewMonth.value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
const monthTitle = computed(() =>
  new Date(`${viewMonth.value}-02T00:00:00`).toLocaleDateString("en-IN", { month: "long", year: "numeric" })
);

const cells = computed(() => {
  const [y, m] = viewMonth.value.split("-").map(Number);
  const firstDow = new Date(y, m - 1, 1).getDay(); // 0=Sunday
  const total = new Date(y, m, 0).getDate();
  const out = [];
  for (let i = 0; i < firstDow; i++) out.push(null);
  for (let d = 1; d <= total; d++) {
    const dateStr = `${viewMonth.value}-${String(d).padStart(2, "0")}`;
    out.push({ date: d, dateStr, rec: byDate.value.get(dateStr) || null });
  }
  return out;
});

function cellClass(c) {
  if (!c) return "invisible";
  const base = "relative flex items-center justify-center h-11 sm:h-12 rounded-xl text-base font-bold cursor-pointer select-none ";
  const ring = c.dateStr === selected.value ? "ring-2 ring-slate-800 ring-offset-1 " : "";
  const today = c.dateStr === todayStr() ? "outline outline-2 outline-brand-600 " : "";
  const color = {
    PRESENT: "bg-green-500 text-white",
    LATE: "bg-amber-400 text-slate-900",
    ABSENT: "bg-red-500 text-white",
    ON_LEAVE: "bg-blue-400 text-white",
    HALF_DAY: "bg-purple-400 text-white",
  }[c.rec?.status] || "bg-slate-100 text-slate-400";
  return base + ring + today + color;
}

const selectedRec = computed(() => byDate.value.get(selected.value) || null);
function fmtTime(t) {
  if (!t) return "—";
  return new Date(t).toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit" });
}
function fmtDay(dateStr) {
  return new Date(`${dateStr}T00:00:00`).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
}
const statusLabel = (s) =>
  ({ PRESENT: "Present", LATE: "Late", ABSENT: "Absent", ON_LEAVE: "On leave", HALF_DAY: "Half day" })[s] || s;
</script>

<template>
  <div>
    <div class="flex items-center justify-between mb-2">
      <button type="button" class="btn btn-ghost !py-1 !px-3 text-lg" @click="shiftMonth(-1)">‹</button>
      <div class="font-bold text-lg">{{ monthTitle }}</div>
      <button type="button" class="btn btn-ghost !py-1 !px-3 text-lg" @click="shiftMonth(1)">›</button>
    </div>
    <div class="grid grid-cols-7 gap-1.5 text-center text-xs font-semibold text-slate-400 mb-1.5">
      <div>Sun</div><div>Mon</div><div>Tue</div><div>Wed</div><div>Thu</div><div>Fri</div><div>Sat</div>
    </div>
    <div class="grid grid-cols-7 gap-1.5">
      <div v-for="(c, i) in cells" :key="i" :class="cellClass(c)" @click="c && (selected = c.dateStr)">
        <span v-if="c">{{ c.date }}</span>
      </div>
    </div>

    <div class="flex flex-wrap gap-x-4 gap-y-1 mt-3 text-sm">
      <span class="flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-green-500 inline-block"></span>Present</span>
      <span class="flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-amber-400 inline-block"></span>Late</span>
      <span class="flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-red-500 inline-block"></span>Absent</span>
      <span class="flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-blue-400 inline-block"></span>On leave</span>
      <span class="flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-purple-400 inline-block"></span>Half day</span>
      <span class="flex items-center gap-1.5"><span class="w-3.5 h-3.5 rounded bg-slate-200 inline-block"></span>No record</span>
    </div>

    <div class="mt-3 rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 text-base">
      <span class="font-bold">{{ fmtDay(selected) }}</span>
      <template v-if="selectedRec">
        <span class="ml-2 font-semibold">{{ statusLabel(selectedRec.status) }}</span>
        <span v-if="selectedRec.entryAt" class="ml-3">🟢 Entry <b>{{ fmtTime(selectedRec.entryAt) }}</b></span>
        <span v-if="selectedRec.exitAt" class="ml-3">🔴 Exit <b>{{ fmtTime(selectedRec.exitAt) }}</b></span>
        <span v-if="selectedRec.isEarlyExit" class="ml-2 text-amber-600 text-sm">left early</span>
      </template>
      <span v-else class="ml-2 text-slate-400">No attendance marked this day.</span>
    </div>
  </div>
</template>
