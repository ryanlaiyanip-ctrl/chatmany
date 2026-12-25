// Connection + poll health, in one place so /api/status (the dashboard) and /auth/status agree.

import { getAuth, kvSet, now } from "./db";
import { COMMENT_POLL_ERROR_KEY, getCommentPollError } from "./poller/commentPoll";
import { MESSAGE_POLL_ERROR_KEY, getPollAgeSeconds, getPollError } from "./poller/messagePoll";
import { pollIntervalSeconds } from "./runtime";
import type { Env } from "./types";

export async function clearPollErrors(db: D1Database): Promise<void> {
  await kvSet(db, COMMENT_POLL_ERROR_KEY, "");
  await kvSet(db, MESSAGE_POLL_ERROR_KEY, "");
}

export async function connectionStatus(env: Env): Promise<Record<string, unknown>> {
  const auth = await getAuth(env.DB);
  if (!auth) return { connected: false };
  const pollAge = await getPollAgeSeconds(env.DB);
  const pollError = await getPollError(env.DB);
  const commentPollError = await getCommentPollError(env.DB);

  // Stalled = several intervals with no completed poll. Scaled to the interval, because webhook mode
  // sweeps every 15 minutes by design; and measured from the last (re)connect at the latest, because
  // nothing polls while disconnected and a fresh install has never polled at all.
  const interval = pollIntervalSeconds(env);
  const sinceConnect = auth.refreshed_at ? now() - auth.refreshed_at : Infinity;
  const quietFor = Math.min(pollAge ?? Infinity, sinceConnect);
  const stalled = interval !== null && quietFor > Math.max(600, interval * 2 + 180);

  return {
    connected: true,
    username: auth.username,
    account_type: auth.account_type,
    profile_picture_url: auth.profile_picture_url,
    ig_user_id: auth.ig_user_id,
    expires_at: auth.expires_at,
    expires_in_days: Math.max(0, Math.round((auth.expires_at - now()) / 86400)),
    token_expired: auth.expires_at <= now(),
    // null means it has never run.
    poll_age_seconds: pollAge,
    poll_stalled: stalled,
    poll_healthy: pollAge !== null && !stalled && !pollError && !commentPollError,
    poll_error: pollError,
    comment_poll_error: commentPollError,
  };
}
