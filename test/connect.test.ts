import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseShortLivedToken } from "../src/auth/oauth";
import { getAuth, kvSet, now } from "../src/db";
import { extractEmail } from "../src/engine/match";
import worker from "../src/index";
import { pollComments } from "../src/poller/commentPoll";
import { redirectUri, setupProblem } from "../src/routes/auth";
import type { Runtime } from "../src/runtime";
import type { Env } from "../src/types";
import { makeTestDb } from "./helpers/fakeD1";

const ORIGIN = "https://chatmany.example.workers.dev";
const ACCOUNT = "17841405793187219"; // past 2^53
let env: Env;

const call = (path: string, init: RequestInit = {}, owner = true) =>
  worker.fetch(new Request(ORIGIN + path, { ...init, headers: owner ? { authorization: "Bearer tok" } : {} }), env);

const startConnect = async (): Promise<string> => {
  const { url } = (await (await call("/api/connect", { method: "POST" })).json()) as { url: string };
  return new URL(url).searchParams.get("state")!;
};

beforeEach(() => {
  env = {
    DB: makeTestDb(), APP_ID: " 123456 ", APP_SECRET: "s", OWNER_TOKEN: "tok", REDIRECT_URI: "",
    GRAPH_VERSION: "v23.0", MODE: "polling", POLL_INTERVAL_SECONDS: "60",
  } as unknown as Env;
  vi.stubGlobal("fetch", async (input: string) => {
    const { hostname, pathname } = new URL(input);
    if (hostname === "api.instagram.com") {
      return new Response(`{"data":[{"access_token":"short","user_id":${ACCOUNT},"permissions":"instagram_business_basic"}]}`);
    }
    if (pathname === "/access_token") return Response.json({ access_token: "long", expires_in: 5184000 });
    if (pathname.endsWith("/me")) return Response.json({ username: "ryan", account_type: "BUSINESS" });
    return Response.json({ success: true });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("connecting Instagram", () => {
  it("sends someone who opens /auth/authorize by hand to sign in, not to a raw 401", async () => {
    const res = await call("/auth/authorize", {}, false);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
  });

  it("connects, keeps every digit of the account id, and warns about missing permissions", async () => {
    const res = await call(`/auth/callback?code=c&state=${await startConnect()}`, {}, false);
    const page = await res.text();
    expect(res.status).toBe(200);
    expect(page).toContain("instagram_business_manage_messages");
    expect(page).toContain('href="/"');
    expect((await getAuth(env.DB))?.ig_user_id).toBe(ACCOUNT);
  });

  it("accepts each attempt once, and a second attempt does not cancel the first", async () => {
    const first = await startConnect();
    await startConnect();
    expect((await call(`/auth/callback?code=c&state=${first}`, {}, false)).status).toBe(200);
    expect((await call(`/auth/callback?code=c&state=${first}`, {}, false)).status).toBe(400);
    expect((await call("/auth/callback?code=c&state=made-up", {}, false)).status).toBe(400);
  });

  it("needs the owner token to start", async () => {
    expect((await call("/api/connect", { method: "POST" }, false)).status).toBe(401);
  });

  it("uses its own address unless a real REDIRECT_URI is set", () => {
    const own = `${ORIGIN}/auth/callback`;
    expect(redirectUri(env, ORIGIN)).toBe(own);
    expect(redirectUri({ ...env, REDIRECT_URI: "https://REPLACE-WITH-YOUR-WORKER-URL.workers.dev/auth/callback" }, ORIGIN)).toBe(own);
    expect(redirectUri({ ...env, REDIRECT_URI: "https://me.com/auth/callback" }, ORIGIN)).toBe("https://me.com/auth/callback");
  });

  it("explains setup mistakes before leaving for Instagram", () => {
    expect(setupProblem(env, ORIGIN)).toBeNull();
    expect(setupProblem({ ...env, APP_ID: "" }, ORIGIN)).toMatch(/isn't set/);
    expect(setupProblem({ ...env, APP_ID: "your-instagram-app-id" }, ORIGIN)).toMatch(/only numbers/);
    expect(setupProblem({ ...env, REDIRECT_URI: "https://me.com" }, ORIGIN)).toMatch(/must end in/);
  });

  it("reads both token response shapes", () => {
    const flat = parseShortLivedToken(`{"access_token":"t","user_id":${ACCOUNT},"permissions":["a","b"]}`);
    const wrapped = parseShortLivedToken(`{"data":[{"access_token":"t","user_id":"${ACCOUNT}","permissions":"a,b"}]}`);
    expect(flat).toEqual({ accessToken: "t", userId: ACCOUNT, permissions: ["a", "b"] });
    expect(wrapped).toEqual(flat);
    expect(() => parseShortLivedToken("{}")).toThrow(/access token/);
  });
});

describe("comment poll", () => {
  const campaign = {
    campaign_id: "c1", media_id: "m1", keywords: ["link"], reward: { type: "link", value: "x" },
    copy: { opening: "hi", delivery: "{reward}" },
  };
  const poll = async (comments: unknown[]) => {
    await env.DB.prepare("INSERT INTO campaigns (campaign_id, media_id, config_json, active, updated_at) VALUES ('c1','m1',?,1,0)")
      .bind(JSON.stringify(campaign)).run();
    const handled: string[] = [];
    await pollComments({
      igUserId: ACCOUNT, auth: { username: "Ryan" }, client: { getComments: async () => comments },
      engine: { handleComment: async (e: { comment_id: string }) => void handled.push(e.comment_id) },
    } as unknown as Runtime, env.DB);
    return handled;
  };
  const at = (age: number) => new Date((now() - age) * 1000).toISOString();

  it("skips the account's own comments and ones too old to answer", async () => {
    expect(await poll([
      { id: "own-id", text: "link", timestamp: at(5), from: { id: ACCOUNT } },
      { id: "own-name", text: "link", timestamp: at(5), from: { id: "other", username: "ryan" } },
      { id: "old", text: "link", timestamp: at(8 * 86400), from: { id: "f1", username: "fan" } },
      { id: "good", text: "link", timestamp: at(5), from: { id: "f2", username: "fan2" } },
    ])).toEqual(["good"]);
  });
});

it("a cron tick 59 seconds after the last one still polls", async () => {
  await kvSet(env.DB, "last_poll_ts", String(now() - 59));
  await worker.scheduled({ cron: "* * * * *" } as ScheduledController, env);
  const row = await env.DB.prepare("SELECT value FROM kv WHERE key = 'last_poll_ts'").first<{ value: string }>();
  expect(now() - Number(row!.value)).toBeLessThan(5);
});

it("strips sentence punctuation from a typed email", () => {
  expect(extractEmail("it's bob@x.com.")).toBe("bob@x.com");
  expect(extractEmail("<bob@x.com>, thanks!")).toBe("bob@x.com");
  expect(extractEmail("O'Brien: pat.o'brien+ig@mail.co.uk!")).toBe("pat.o'brien+ig@mail.co.uk");
  expect(extractEmail("email me @ home.")).toBeNull();
});
