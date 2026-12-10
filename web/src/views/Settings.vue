<script setup>
import { computed, onMounted, ref } from "vue";
import { api, session } from "../api.js";
import TotpSetup from "../components/TotpSetup.vue";

const sid = session.schoolId;
const school = ref(null);
const years = ref([]);
const classrooms = ref([]);
const subjects = ref([]);
const devices = ref([]);
const students = ref([]);
const teachers = ref([]);
const policies = ref([]);
const msg = ref("");
const newDeviceKey = ref("");

const year = ref({ name: "", startsOn: "", endsOn: "" });
const room = ref({ name: "", section: "", academicYearId: "" });
const subject = ref({ name: "", code: "" });
const device = ref({ name: "" });
const policy = ref({ appliesTo: "STUDENT", entryStart: "07:30", entryEnd: "08:15", lateAfter: "08:15", exitStart: "13:30", exitEnd: "14:30", workingWeekdays: [1, 2, 3, 4, 5, 6] });

async function load() {
  const [s, y, c, sub, d, p, stu, tea] = await Promise.all([
    api(`/schools/${sid}`),
    api(`/schools/${sid}/academic-years`),
    api(`/schools/${sid}/classrooms`),
    api(`/schools/${sid}/subjects`),
    api(`/schools/${sid}/devices`),
    api(`/schools/${sid}/attendance-policies`),
    api(`/schools/${sid}/students`),
    api(`/schools/${sid}/teachers`),
  ]);
  school.value = s.json.school;
  years.value = y.json.academicYears || [];
  classrooms.value = c.json.classrooms || [];
  subjects.value = sub.json.subjects || [];
  devices.value = d.json.devices || [];
  policies.value = p.json.policies || [];
  students.value = stu.json.students || [];
  teachers.value = tea.json.teachers || [];
  fillPolicyForm();
}

// The policy form must show the school's CURRENT active policy for the
// chosen scope — earlier it always opened on hardcoded defaults, so the
// admin never saw (and could not edit) the times actually in force.
function fillPolicyForm() {
  const active = policies.value.find((p) => p.isActive && p.appliesTo === policy.value.appliesTo);
  if (!active) return;
  policy.value = {
    appliesTo: active.appliesTo,
    entryStart: active.entryStart,
    entryEnd: active.entryEnd,
    lateAfter: active.lateAfter,
    exitStart: active.exitStart || "13:30",
    exitEnd: active.exitEnd || "14:30",
    workingWeekdays: active.workingWeekdays?.length ? active.workingWeekdays : [1, 2, 3, 4, 5, 6],
    graceMinutes: active.graceMinutes || 0,
  };
}

// Phase 36: har class ki puri tasveer — section, kitne students,
// incharge kaun, aur us class me kaun kya padhata hai.
const classRows = computed(() => classrooms.value.map((c) => {
  const teaching = [];
  let incharge = null;
  for (const t of teachers.value) {
    for (const a of t.classAssignments || []) if (a.classroomId === c.id) teaching.push({ teacher: t.displayName, subject: a.subject?.name || "" });
    for (const a of t.inchargeAssignments || []) if (a.classroomId === c.id) incharge = t.displayName;
  }
  return {
    ...c,
    studentCount: students.value.filter((x) => x.classroomId === c.id && x.status === "ACTIVE").length,
    incharge,
    teaching,
  };
}));
onMounted(load);
function note(r, ok) { msg.value = r.status < 300 ? ok : `Error: ${r.json.error || r.status}`; if (r.status < 300) load(); }

async function addYear() { note(await api(`/schools/${sid}/academic-years`, { method: "POST", body: year.value }), "Academic year added."); }
async function addRoom() { note(await api(`/schools/${sid}/classrooms`, { method: "POST", body: { ...room.value, academicYearId: room.value.academicYearId || years.value[0]?.id } }), "Classroom added."); }
async function addSubject() { note(await api(`/schools/${sid}/subjects`, { method: "POST", body: subject.value }), "Subject added."); }
const serialInputs = ref({});
const syncMsg = ref("");
async function saveSerial(d) {
  const r = await api(`/schools/${sid}/devices/${d.id}/serial`, { method: "PATCH", body: { serialNo: serialInputs.value[d.id] || "" } });
  if (r.status === 200) { syncMsg.value = `Serial saved for ${d.name}. The machine will connect by itself now.`; load(); }
  else syncMsg.value = r.json?.error === "SERIAL_IN_USE" ? "This serial number is already saved for another device." : `Could not save the serial (${r.json?.error || r.status}).`;
}
async function syncDevice(d) {
  syncMsg.value = "Syncing…";
  const r = await api(`/schools/${sid}/devices/${d.id}/sync`, { method: "POST", body: {} });
  if (r.status === 200) syncMsg.value = `${d.name}: ${r.json.queued} card(s)/PIN(s) bheje gaye machine ko.${r.json.skipped ? ` ${r.json.skipped} card(s) ke number app me nahi hain — unhe People me dobara link karo.` : ""} Machine apne aap le lega (thodi der me).`;
  else syncMsg.value = `Sync nahi ho paya (${r.json?.error || r.status}).`;
}
async function addDevice() {
  const r = await api(`/schools/${sid}/devices`, { method: "POST", body: device.value });
  if (r.status === 201) {
    newDeviceKey.value = r.json.deviceKey;
    msg.value = "Device created. Copy the key now — it is shown only once. Enter it on the gate device's Scanner page.";
    load();
  } else note(r);
}
async function savePolicy() {
  note(await api(`/schools/${sid}/attendance-policies`, { method: "POST", body: policy.value }), "Policy saved (now the active policy for this scope).");
}
async function saveSchool() {
  note(await api(`/schools/${sid}`, { method: "PATCH", body: { name: school.value.name, timezone: school.value.timezone, logoUrl: school.value.logoUrl || "", address: school.value.address || "", phone: school.value.phone || "", email: school.value.email || "" } }), "School settings saved.");
}

// Phase 44: logo photo direct upload — badi photo ko browser me hi
// 256px tak chhota karke data-URL banate hain, phir wahi logoUrl me
// Save hota hai (server data-image logos bhi accept karta hai).
// Isse school ko koi link/hosting nahi dhundhna padta.
async function onLogoFile(e) {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  if (!file.type.startsWith("image/")) { msg.value = "Error: please choose an image file."; return; }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const scale = Math.min(1, 256 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    let data = canvas.toDataURL("image/png");
    if (data.length > 340000) data = canvas.toDataURL("image/jpeg", 0.85);
    if (data.length > 340000) { msg.value = "Error: logo image is too large even after resizing."; return; }
    school.value.logoUrl = data;
    msg.value = "Logo ready — press Save to keep it.";
  } catch {
    msg.value = "Error: could not read that image.";
  } finally {
    URL.revokeObjectURL(url);
  }
}
</script>

<template>
  <div>
    <h1 class="text-xl font-bold mb-3">Settings</h1>
    <p v-if="msg" class="card mb-3 !py-2 text-sm">{{ msg }}</p>

    <div v-if="school" class="card grid md:grid-cols-3 gap-3 mb-4">
      <div class="md:col-span-3 font-semibold">School</div>
      <div><label class="label">Name</label><input v-model="school.name" class="input" /></div>
      <div><label class="label">Timezone (IANA)</label><input v-model="school.timezone" class="input" /></div>
      <div><label class="label">School ID (for gate devices)</label><input :value="school.id" readonly class="input bg-slate-50" /></div>
      <div><label class="label">Logo URL (school photo/logo)</label><input v-model="school.logoUrl" class="input" placeholder="https://…/logo.png" /></div>
      <div><label class="label">…or upload logo photo</label><input type="file" accept="image/*" class="input" @change="onLogoFile" /><p class="text-xs text-slate-400 mt-1">Photo chhoti karke apne aap lag jayegi — phir Save dabao. Yehi logo dashboard, watermark aur parent app me dikhega.</p></div>
      <div><label class="label">Address</label><input v-model="school.address" class="input" /></div>
      <div><label class="label">Phone</label><input v-model="school.phone" class="input" /></div>
      <div><label class="label">Email</label><input v-model="school.email" class="input" /></div>
      <div v-if="school.logoUrl"><label class="label">Logo preview</label><img :src="school.logoUrl" class="w-14 h-14 object-contain border rounded-lg" alt="logo" /></div>
      <div><button class="btn btn-primary" @click="saveSchool">Save</button></div>
    </div>

    <div class="grid md:grid-cols-3 gap-4 mb-4">
      <form class="card grid gap-2" @submit.prevent="addYear">
        <div class="font-semibold">Academic year</div>
        <input v-model="year.name" required class="input" placeholder="2026-27" />
        <input v-model="year.startsOn" required type="date" class="input" />
        <input v-model="year.endsOn" required type="date" class="input" />
        <button class="btn btn-primary">Add year</button>
        <div class="flex flex-wrap gap-1"><span v-for="y in years" :key="y.id" class="chip bg-slate-100 text-slate-600 text-xs">{{ y.name }}</span><span v-if="!years.length" class="text-xs text-slate-400">No years yet</span></div>
      </form>
      <form class="card grid gap-2" @submit.prevent="addRoom">
        <div class="font-semibold">Classroom</div>
        <input v-model="room.name" required class="input" placeholder="Class (e.g. 5)" />
        <input v-model="room.section" class="input" placeholder="Section (e.g. A)" />
        <select v-model="room.academicYearId" class="input"><option value="">Year (default first)</option><option v-for="y in years" :key="y.id" :value="y.id">{{ y.name }}</option></select>
        <button class="btn btn-primary">Add classroom</button>
      </form>
      <form class="card grid gap-2" @submit.prevent="addSubject">
        <div class="font-semibold">Subject</div>
        <input v-model="subject.name" required class="input" placeholder="Mathematics" />
        <input v-model="subject.code" required class="input" placeholder="MATH" />
        <button class="btn btn-primary">Add subject</button>
        <div class="flex flex-wrap gap-1"><span v-for="sb in subjects" :key="sb.id" class="chip bg-slate-100 text-slate-600 text-xs">{{ sb.name }}<span v-if="sb.code"> · {{ sb.code }}</span></span><span v-if="!subjects.length" class="text-xs text-slate-400">No subjects yet</span></div>
      </form>
    </div>


    <div class="card mb-4">
      <div class="font-semibold mb-1">🏫 Classes in this school ({{ classRows.length }})</div>
      <p class="text-xs text-slate-400 mb-3">Every class with its section, student count, class incharge, and who teaches which subject in it.</p>
      <div class="grid gap-2">
        <div v-for="c in classRows" :key="c.id" class="border rounded-xl px-3 py-2.5">
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-bold">Class {{ c.name }}<span v-if="c.section">-{{ c.section }}</span></span>
            <span class="chip bg-slate-100 text-slate-600 text-xs">🎓 {{ c.studentCount }} students</span>
            <span v-if="c.incharge" class="chip bg-amber-50 text-amber-700 text-xs">⭐ Incharge: {{ c.incharge }}</span>
            <span v-else class="chip bg-slate-50 text-slate-400 text-xs">No incharge set</span>
          </div>
          <div v-if="c.teaching.length" class="flex flex-wrap gap-1.5 mt-2">
            <span v-for="(x, i) in c.teaching" :key="i" class="chip bg-sky-50 text-sky-700 text-xs">📚 {{ x.subject }} — {{ x.teacher }}</span>
          </div>
          <p v-else class="text-xs text-slate-400 mt-1.5">No teacher assigned yet — assign from Students & Staff → Teachers.</p>
        </div>
        <p v-if="!classRows.length" class="text-sm text-slate-400">No classes yet — add the first one above.</p>
      </div>
    </div>

    <form class="card grid sm:grid-cols-2 lg:grid-cols-3 gap-3 mb-4" @submit.prevent="savePolicy">
      <div class="sm:col-span-2 lg:col-span-3 font-semibold">Attendance policy (school-local times)</div>
      <select v-model="policy.appliesTo" class="input" @change="fillPolicyForm"><option>STUDENT</option><option>STAFF</option></select>
      <div><label class="label">Entry start</label><input v-model="policy.entryStart" type="time" class="input" /></div>
      <div><label class="label">Entry end</label><input v-model="policy.entryEnd" type="time" class="input" /></div>
      <div><label class="label">Late after</label><input v-model="policy.lateAfter" type="time" class="input" /></div>
      <div><label class="label">Exit start</label><input v-model="policy.exitStart" type="time" class="input" /></div>
      <div><label class="label">Exit end</label><input v-model="policy.exitEnd" type="time" class="input" /></div>
      <div class="flex items-end"><button class="btn btn-primary w-full">Save policy</button></div>
      <div class="sm:col-span-2 lg:col-span-3 text-xs text-slate-400">
        Active now: <span v-for="p in policies.filter(x => x.isActive)" :key="p.id" class="mr-3">{{ p.appliesTo }} {{ p.entryStart }}–{{ p.entryEnd }}, late after {{ p.lateAfter }}</span>
      </div>
    </form>

    <div class="card">
      <div class="font-semibold mb-2">Gate devices</div>
      <form class="flex gap-2 mb-3" @submit.prevent="addDevice">
        <input v-model="device.name" required class="input" placeholder="Device name (e.g. Main gate tablet)" />
        <button class="btn btn-primary">Create device</button>
      </form>
      <p v-if="newDeviceKey" class="text-sm bg-amber-50 border border-amber-200 rounded-xl p-3 mb-3">
        Device key (shown once): <code class="font-mono break-all">{{ newDeviceKey }}</code>
      </p>
      <div v-for="d in devices" :key="d.id" class="py-2 text-sm border-b border-slate-100 last:border-0">
        <div class="flex gap-2 items-center">
          <span class="font-medium">{{ d.name }}</span>
          <span class="badge" :class="d.status === 'ACTIVE' ? 'bg-green-100 text-green-700' : 'bg-slate-100 text-slate-500'">{{ d.status }}</span>
          <span class="text-slate-400 ml-auto">Last seen: {{ d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString("en-IN") : "never" }}</span>
        </div>
        <div class="flex flex-wrap gap-2 items-center mt-1.5">
          <input v-model="serialInputs[d.id]" class="input !w-56 !py-1.5 text-xs" :placeholder="d.serialNo ? `Serial: ${d.serialNo}` : 'Machine serial no. (SN)'" />
          <button type="button" class="btn btn-ghost !py-1.5 text-xs" @click="saveSerial(d)">Save serial</button>
          <button type="button" class="btn btn-ghost !py-1.5 text-xs" @click="syncDevice(d)">↻ Sync cards to machine</button>
        </div>
      </div>
      <p v-if="syncMsg" class="text-sm mt-2 text-slate-600">{{ syncMsg }}</p>
      <div class="mt-3 text-sm bg-slate-50 border border-slate-200 rounded-xl p-3">
        <div class="font-semibold mb-1">🪪 RFID / fingerprint machine (gate) — eSSL K30 Pro jaise ADMS wale device</div>
        <p class="text-slate-600">1) Upar device banao. 2) Machine ka <b>serial number (SN)</b> — machine ke sticker/menu me milta hai — us device ke neeche wale box me save karo. 3) Machine ke menu me <b>ADMS / Cloud Server</b> on karke server address <code class="font-mono">school.thedigitalwork.in</code> daalo aur LAN cable lagao — machine khud jud jayegi aur "Last seen" yahan dikhne lagega. Baccho ke card number app se <b>khud machine me sync</b> ho jate hain (card link karte hi); turant bhejna ho to "Sync cards to machine" dabao. Staff ke liye People me fingerprint PIN set karo aur machine par usi PIN par ungli register karo. Pehla tap = entry, dusra tap = exit; parents ko app me khabar milti hai.</p>
        <div class="font-semibold mb-1 mt-3">📶 WiFi card reader (purana option)</div>
        <p class="text-slate-600">Agar WiFi reader use ho raha hai to uski settings me har tap ko HTTP POST se <code class="font-mono break-all">https://school.thedigitalwork.in/attendance/nfc-scan</code> par bhejo — headers <code class="font-mono">X-School-Id</code> (upar dikha School ID) aur <code class="font-mono">X-Device-Key</code> (device banate waqt mili key), body <code class="font-mono">{"uid":"CARD-NUMBER"}</code>.</p>
      </div>
    </div>

    <div class="card mt-4">
      <h2 class="font-bold mb-2">🔐 Login 2FA (apne account ke liye)</h2>
      <TotpSetup />
    </div>
  </div>
</template>
