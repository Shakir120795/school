// MSG91 OTP Widget (Phase 85, 11 Dec 2026).
//
// Shakir ke paas MSG91 ki widget wali keys hain (AUTH_KEY +
// WIDGET_ID + WIDGET_TOKEN), DLT template/sender nahi — widget
// me MSG91 apna DLT-registered sender/template use karta hai,
// isliye school ko alag DLT approval nahi chahiye.
//
// Flow: browser widget OTP bhejta/verify karta hai (hamari UI,
// exposeMethods mode), success par JWT access-token milta hai.
// Wo token yahan server par MSG91 se verify hota hai — tabhi
// verified mobile number milta hai, phir whitelist check hota
// hai (parent = guardian number, teacher = Team page wala
// number). Browser par kabhi bharosa nahi.
//
// Env: MSG91_AUTH_KEY (server secret), MSG91_WIDGET_ID,
// MSG91_WIDGET_TOKEN (widgetId/tokenAuth browser me jate hain —
// MSG91 ka design hi aisa hai, ye auth key nahi hai).
import { normalizePhone } from "./otp.js";

export function widgetReady() {
  return Boolean(
    process.env.MSG91_AUTH_KEY &&
    process.env.MSG91_WIDGET_ID &&
    process.env.MSG91_WIDGET_TOKEN
  );
}

export function widgetPublicConfig() {
  if (!widgetReady()) return null;
  return {
    widgetId: process.env.MSG91_WIDGET_ID,
    tokenAuth: process.env.MSG91_WIDGET_TOKEN,
  };
}

// POST https://api.msg91.com/api/v5/widget/verifyAccessToken
// header authkey + body { "access-token": <jwt> }
// -> { type: "success", message: "<verified mobile>" }
// Dhyaan: authkey par IP security on ho sakti hai — verify fail
// ho to MSG91 panel me server IP (65.0.170.39) whitelist karna
// pad sakta hai. Error payload HTTP 200 par bhi aa sakta hai,
// isliye type check zaroori hai.
export async function verifyWidgetAccessToken(accessToken) {
  if (!widgetReady()) return { ok: false, error: "OTP_NOT_AVAILABLE" };
  if (!accessToken || typeof accessToken !== "string") {
    return { ok: false, error: "OTP_INVALID" };
  }
  try {
    const r = await fetch("https://api.msg91.com/api/v5/widget/verifyAccessToken", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        authkey: process.env.MSG91_AUTH_KEY,
      },
      body: JSON.stringify({ "access-token": accessToken }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await r.json().catch(() => null);
    if (!r.ok || !data || data.type !== "success") {
      console.error("[msg91-widget] verify failed:", r.status, JSON.stringify(data).slice(0, 300));
      return { ok: false, error: "OTP_INVALID" };
    }
    const phone = normalizePhone(data.message);
    if (phone.length !== 10) return { ok: false, error: "OTP_INVALID" };
    return { ok: true, phone };
  } catch (e) {
    console.error("[msg91-widget] verify error:", e.message);
    return { ok: false, error: "SMS_FAILED" };
  }
}
