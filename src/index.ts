// chatmany Worker entry point. `fetch` serves the OAuth onboarding + owner API routes;
// `scheduled` runs the polling crons and the daily token refresh. The UI (Section 7A) will be
// added later and served from this same Worker.

import type { Env } from "./types";
import { buildRuntime, pollIntervalSeconds } from "./runtime";
import { pollComments } from "./poller/commentPoll";
import { pollMessages } from "./poller/messagePoll";
import { refreshTokenIfDue } from "./auth/refresh";
import { claimPollSlot } from "./db";
import { handleAuthorize, handleCallback, handleDisconnect, handleStatus } from "./routes/auth";
import { handleConfigExport, handleConfigImport } from "./routes/config";
import { handleWebhookAdmin, handleWebhookEvent, handleWebhookVerify } from "./routes/webhook";
import { handleApi } from "./routes/api";
import { isOwner, json, redirect } from "./routes/http";

/** Keeps a manual poll from overlapping one that is still running. */
const MANUAL_POLL_GAP_SECONDS = 30;
const POLL_CRON = "* * * * *";
const REFRESH_CRON = "0 3 * * *";
const CRON_JITTER_SECONDS = 10;

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(req, env);
    } catch (e) {
      // Unhandled, this is Cloudflare's own HTML error page, which the dashboard cannot explain.
      const url = new URL(req.url);
      const detail = e instanceof Error ? e.message : String(e);
      console.error(`[chatmany] ${req.method} ${url.pathname} failed: ${detail}`);
      const error = /no such (table|column)/i.test(detail)
        ? "The database isn't set up or is out of date. In your chatmany folder, run: npm run db:migrate:remote"
        : isOwner(req, url, env) ? detail : "internal error";
      return json({ error }, 500);
    }
  },

  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    if (event.cron === REFRESH_CRON) {
      const result = await refreshTokenIfDue(env);
      console.log(`[chatmany] token refresh: ${result.status}`);
      return;
    }
    if (event.cron === POLL_CRON) {
      // In webhook mode this drops to a slow reconciliation sweep rather than stopping — see
      // pollIntervalSeconds for why push alone loses leads. null means polling is off entirely.
      const interval = pollIntervalSeconds(env);
      if (interval === null) return;
      // Crons do not fire on an exact 60s beat. Ticks 59s apart used to be refused as "not due",
      // doubling the wait to 120s, so allow a little jitter.
      await runPoll(env, interval - CRON_JITTER_SECONDS);
    }
  },
} satisfies ExportedHandler<Env>;

async function handleRequest(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const { pathname } = url;
  const method = req.method.toUpperCase();

  // --- public routes ---
  if (pathname === "/health") return json({ ok: true, mode: env.MODE });

  // OAuth onboarding. /auth/callback must stay public — Instagram itself calls it, with no
  // owner token — so the takeover guard lives in handleCallback (it refuses to overwrite an
  // existing connection with a different account). /auth/authorize is owner-only, below.
  if (pathname === "/auth/callback" && method === "GET") return handleCallback(env, url);

  // Webhook (only meaningful when MODE=webhook; verification is always safe to answer).
  if (pathname === "/webhook" && method === "GET") return handleWebhookVerify(env, url);
  if (pathname === "/webhook" && method === "POST") return handleWebhookEvent(env, req);

  // --- owner-only API + admin routes ---
  if (pathname.startsWith("/api/")) {
    if (!isOwner(req, url, env)) return json({ error: "unauthorized" }, 401);
    return handleApi(env, req, url);
  }
  const ownerRoutes = new Set([
    "/auth/authorize",
    "/auth/status",
    "/auth/disconnect",
    "/config/import",
    "/config/export",
    "/admin/poll",
    "/admin/webhook",
  ]);
  if (ownerRoutes.has(pathname)) {
    if (!isOwner(req, url, env)) {
      // People open this address by hand. Send them to sign in, where the Connect button is.
      if (pathname === "/auth/authorize" && method === "GET") return redirect("/");
      return json({ error: "unauthorized" }, 401);
    }
    if (pathname === "/auth/authorize" && method === "GET") return handleAuthorize(env, url);
    if (pathname === "/auth/status" && method === "GET") return handleStatus(env);
    if (pathname === "/auth/disconnect" && method === "POST") return handleDisconnect(env);
    if (pathname === "/config/import" && method === "POST") return handleConfigImport(env, req);
    if (pathname === "/config/export" && method === "GET") return handleConfigExport(env);
    // Manual poll trigger for testing without waiting for cron.
    if (pathname === "/admin/poll" && method === "POST") {
      const outcome = await runPoll(env, MANUAL_POLL_GAP_SECONDS);
      if (outcome === "ran") return json({ ok: true, ran: "poll" });
      const note = outcome === "too_soon"
        ? `A poll ran less than ${MANUAL_POLL_GAP_SECONDS} seconds ago. Wait a moment and try again.`
        : "No Instagram account is connected, or its token has expired. Connect Instagram first.";
      return json({ ok: false, ran: null, note });
    }
    // Webhook subscription status / retry (see handleWebhookAdmin).
    if (pathname === "/admin/webhook" && (method === "GET" || method === "POST")) {
      return handleWebhookAdmin(env, method);
    }
    return json({ error: "method not allowed" }, 405);
  }

  // --- web UI (static assets + SPA fallback) ---
  // Matched static files are served by the assets binding automatically; this handles
  // client-side routes by returning index.html for navigations.
  const assetRes = await env.ASSETS.fetch(req);
  if (assetRes.status !== 404) return assetRes;
  if (method === "GET") {
    return env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), req));
  }
  return json({ error: "not found" }, 404);
}

/**
 * Run comment + message polls, honoring the caller's poll interval (>= cron granularity).
 * claimPollSlot is an atomic claim, not a plain check-then-act read/write — see its doc comment
 * in db.ts for why that distinction matters: it's what stops an overlapping cron tick or a
 * /admin/poll call racing the cron from both polling at once and double-sending a real DM.
 */
async function runPoll(env: Env, interval: number): Promise<"ran" | "too_soon" | "not_connected"> {
  const claimed = await claimPollSlot(env.DB, interval);
  if (!claimed) return "too_soon"; // not due yet, or another invocation already claimed this slot

  const rt = await buildRuntime(env);
  if (!rt) return "not_connected";

  // Isolated so one poll can never starve the other. pollComments used to run first with no
  // guard, which meant a throw there silently skipped the message poll for that whole tick.
  try {
    await pollComments(rt, env.DB);
  } catch (e) {
    console.warn(`[chatmany] pollComments failed: ${e instanceof Error ? e.message : e}`);
  }
  try {
    await pollMessages(rt, env.DB);
  } catch (e) {
    console.warn(`[chatmany] pollMessages failed: ${e instanceof Error ? e.message : e}`);
  }
  return "ran";
}
