// OAuth onboarding routes (Section 4A). "Connect Instagram" → authorize redirect → callback
// code exchange → long-lived token stored in auth. Plus connection status + disconnect.

import { buildAuthorizeUrl, exchangeCodeForShortLivedToken, exchangeForLongLivedToken, missingScopes } from "../auth/oauth";
import { InstagramClient, WEBHOOK_FIELDS } from "../api/client";
import { clearAuth, getAuth, kvConsume, kvPrune, kvSet, now, saveAuth } from "../db";
import { clearPollErrors, connectionStatus } from "../health";
import type { Env } from "../types";
import { json, redirect, resultPage } from "./http";

const STATE_PREFIX = "oauth_state:";
const STATE_TTL = 3600; // long enough to log in, find a 2FA code, and approve

function randomState(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/**
 * The redirect URI sent to Instagram, for both the authorize step and the code exchange (Meta
 * requires the two to be identical).
 *
 * Defaults to this Worker's own address. It used to have to be typed into wrangler.toml, and leaving
 * the placeholder deployed fine and then dead-ended on Instagram. REDIRECT_URI still wins when set.
 */
export function redirectUri(env: Env, origin: string): string {
  const configured = (env.REDIRECT_URI ?? "").trim();
  return configured && !configured.includes("REPLACE-WITH") ? configured : `${origin}/auth/callback`;
}

/** Problems that would otherwise surface as a cryptic error on Instagram's page. Null when fine. */
export function setupProblem(env: Env, origin: string): string | null {
  const id = (env.APP_ID ?? "").trim();
  if (!id || !(env.APP_SECRET ?? "").trim()) {
    return "Your Instagram app ID or secret isn't set yet. Run: npx wrangler secret put APP_ID, then npx wrangler secret put APP_SECRET (setup step 2.7).";
  }
  if (!/^\d+$/.test(id)) {
    return "APP_ID should be only numbers. Copy the Instagram app ID again (setup step 1.6) and re-run: npx wrangler secret put APP_ID";
  }
  if (!redirectUri(env, origin).endsWith("/auth/callback")) {
    return "REDIRECT_URI in wrangler.toml must end in /auth/callback. Fix it, or set it to an empty string to use this site's own address, then deploy again.";
  }
  return null;
}

async function startOAuth(env: Env, origin: string): Promise<string> {
  // One row per attempt. A single shared slot meant a double-click, a prefetch or a second tab
  // overwrote the state, and the first approval came back to "Invalid state".
  const state = randomState();
  await kvPrune(env.DB, STATE_PREFIX, now() - STATE_TTL);
  await kvSet(env.DB, STATE_PREFIX + state, "1");
  return buildAuthorizeUrl(env.APP_ID.trim(), redirectUri(env, origin), state);
}

/** POST /api/connect — the Connect button. Returns the URL, so the owner token never enters one. */
export async function handleConnect(env: Env, url: URL): Promise<Response> {
  const problem = setupProblem(env, url.origin);
  if (problem) return json({ error: problem }, 400);
  return json({ url: await startOAuth(env, url.origin) });
}

/** GET /auth/authorize?token= — start the OAuth flow from a plain link. */
export async function handleAuthorize(env: Env, url: URL): Promise<Response> {
  const problem = setupProblem(env, url.origin);
  if (problem) return resultPage(`<h1>Almost there</h1><p>${escapeHtml(problem)}</p>`, 500);
  return redirect(await startOAuth(env, url.origin));
}

/** GET /auth/callback — exchange the code, verify the account is professional, store the token. */
export async function handleCallback(env: Env, url: URL): Promise<Response> {
  const error = url.searchParams.get("error");
  if (error) {
    const why = url.searchParams.get("error_description") ?? error;
    return resultPage(
      `<h1>Instagram wasn't connected</h1><p>${escapeHtml(why)}</p><p>Go back and click <b>Connect Instagram</b> to try again.</p>`,
      400,
    );
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code) return resultPage("<h1>Missing authorization code</h1>", 400);

  if (!state || !(await kvConsume(env.DB, STATE_PREFIX + state, now() - STATE_TTL))) {
    return resultPage(
      "<h1>That connection link expired</h1><p>Each one works once, for an hour. Go back and click <b>Connect Instagram</b> again.</p>",
      400,
    );
  }

  try {
    const short = await exchangeCodeForShortLivedToken(env.APP_ID.trim(), env.APP_SECRET.trim(), redirectUri(env, url.origin), code);
    // Diagnostic: Meta can silently grant fewer scopes than requested (e.g. a permission not yet
    // enabled for this app in the dashboard). Log what was actually granted vs. requested so a
    // "why can't I read comments" report can be root-caused without guessing.
    console.log(`[chatmany] OAuth granted permissions: ${JSON.stringify(short.permissions ?? "none reported")}`);
    const long = await exchangeForLongLivedToken(env.GRAPH_VERSION, env.APP_SECRET.trim(), short.accessToken);

    // Fetch the profile to enforce the professional-account requirement + power the UI preview.
    const client = new InstagramClient(long.accessToken, env.GRAPH_VERSION, "me");
    const me = await client.getMe();
    const accountType = (me.account_type ?? "").toUpperCase();
    if (accountType === "PERSONAL") {
      return resultPage(
        `<h1>Personal accounts aren't supported</h1>
         <p>chatmany needs an Instagram <b>Professional</b> (Creator or Business) account.</p>
         <p>In the Instagram app: <b>Settings → Account type and tools → Switch to professional account</b>, then reconnect.</p>`,
        400,
      );
    }

    // Takeover guard. /auth/callback is necessarily public (Instagram calls it), and auth is a
    // single global row, so without this check anyone who completes the flow would silently
    // replace the owner's stored token with their own account. Connecting a different account
    // requires an explicit Disconnect from the dashboard first.
    const incomingUserId = me.user_id ?? short.userId;
    const existing = await getAuth(env.DB);
    if (existing && existing.ig_user_id && existing.ig_user_id !== incomingUserId) {
      return resultPage(
        `<h1>Already connected</h1>
         <p>This chatmany instance is already connected to <b>@${escapeHtml(existing.username ?? existing.ig_user_id)}</b>.</p>
         <p>To connect a different account, open your dashboard and click <b>Disconnect</b> first.</p>`,
        409,
      );
    }

    await saveAuth(env.DB, {
      access_token: long.accessToken,
      expires_at: now() + long.expiresIn,
      ig_user_id: incomingUserId,
      username: me.username ?? null,
      account_type: me.account_type ?? null,
      profile_picture_url: me.profile_picture_url ?? null,
    });

    // Errors recorded against the old token say nothing about this one.
    await clearPollErrors(env.DB);

    const missing = missingScopes(short.permissions);
    const permissionNote = missing.length
      ? `<p>⚠️ <b>Some permissions were left off:</b> ${missing.map((m) => `<code>${m}</code>`).join(", ")}. ` +
        `Automations won't work without them. Click <b>Reconnect</b> in your dashboard and leave every switch on.</p>`
      : "";

    // Subscribe the account to the app's webhooks — ALWAYS, not only when MODE is "webhook".
    //
    // Pushed events are processed whatever MODE says (see routes/webhook.ts); MODE governs only the
    // cron cadence. So "polling" plus a configured callback URL is a real and desirable setup —
    // instant delivery, with a frequent poll underneath as a safety net — and this instance runs
    // exactly that. Gating the subscribe on MODE meant such a setup lost its subscription the next
    // time the owner reconnected Instagram, after a token expiry or a disconnect/reconnect. Push
    // would then stop dead, delivery would quietly drop back to poll speed, and nothing would say
    // why: no error, no log, just slower.
    //
    // Subscribing when no callback URL is registered costs one API call and delivers nothing, so
    // doing it unconditionally is safe. Non-fatal — the connection itself already succeeded, and
    // /admin/webhook can retry and report.
    let webhookNote = "";
    {
      try {
        const client2 = new InstagramClient(long.accessToken, env.GRAPH_VERSION, incomingUserId);
        await client2.subscribeToWebhooks();
        webhookNote = `<p>Subscribed this account to <code>${escapeHtml(WEBHOOK_FIELDS)}</code> webhooks. Events arrive instantly once the callback URL is set in your Meta app; polling keeps running underneath either way.</p>`;
      } catch (e) {
        const detail = escapeHtml(e instanceof Error ? e.message : String(e));
        console.warn(`[chatmany] webhook subscribe failed: ${detail}`);
        webhookNote =
          `<p>⚠️ Connected, but subscribing this account to webhooks failed:</p><pre>${detail}</pre>` +
          `<p>Polling still works. To get instant delivery, retry with <code>POST /admin/webhook</code> using your owner token.</p>`;
      }
    }

    return resultPage(
      `<h1>Connected ✅</h1>
       <p>@${escapeHtml(me.username ?? "your account")} is now connected to chatmany.</p>
       <p>Token valid ~60 days; it auto-refreshes. </p>
       ${permissionNote}
       ${webhookNote}`,
    );
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    // Meta's wording for this one names neither the cause nor the fix (docs/DEPLOY-FIELD-NOTES T3).
    const hint = /unsupported request|developer role/i.test(detail)
      ? `<p>This usually means the Instagram account hasn't accepted its <b>tester invite</b>. On a computer, go to instagram.com → Settings → Apps and websites → Tester invites → Accept (setup step 1.7), then connect again.</p>`
      : `<p>Go back and click <b>Connect Instagram</b> to try again.</p>`;
    return resultPage(`<h1>Connection failed</h1>${hint}<pre style="white-space:pre-wrap">${escapeHtml(detail)}</pre>`, 500);
  }
}

/** GET /auth/status — connection status (owner-only). Same answer as /api/status. */
export async function handleStatus(env: Env): Promise<Response> {
  return json(await connectionStatus(env));
}

/** POST /auth/disconnect — clear the token (owner-only). */
export async function handleDisconnect(env: Env): Promise<Response> {
  await clearAuth(env.DB);
  return json({ disconnected: true });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
