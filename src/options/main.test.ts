// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { APP_KEY, TOKENS_KEY } from "../background/strava.js";

/*
 * The options page against the real `options.html` and a `chrome.storage` stand-in
 * that fires `onChanged` the way Chrome does, from any writer. `main.ts` runs when
 * it is imported, so it is imported once and the tests run in order on that page.
 */

const REDIRECT = "https://abcdefghijklmnop.chromiumapp.org/";
const store = new Map<string, unknown>();
/** Every request the page makes; none may reach the network from a test. */
const requests: string[] = [];
const listeners: ((changes: Record<string, unknown>, area: string) => void)[] = [];
const changed = (changes: Record<string, unknown>) => listeners.forEach((listen) => listen(changes, "local"));

beforeAll(async () => {
  const html = readFileSync(resolve(process.cwd(), "public/options.html"), "utf8");
  document.documentElement.innerHTML = html.replace(/<script[^>]*><\/script>/, "");
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(url);
    return new Response("{}", { status: 200 });
  });
  vi.stubGlobal("chrome", {
    storage: {
      local: {
        get: async (key: string) => (store.has(key) ? { [key]: store.get(key) } : {}),
        set: async (items: Record<string, unknown>) => {
          for (const [key, value] of Object.entries(items)) store.set(key, value);
          changed(items);
        },
        remove: async (key: string) => {
          if (store.delete(key)) changed({ [key]: {} });
        },
      },
      onChanged: { addListener: (listen: (typeof listeners)[number]) => listeners.push(listen) },
    },
    identity: { getRedirectURL: () => REDIRECT },
    runtime: { openOptionsPage: async () => {} },
  });
  await import("./main.js");
});

const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const text = (id: string) => document.getElementById(id)!.textContent;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the options page", () => {
  it("prints the callback domain to register, and starts not set up", async () => {
    await settle();
    expect(text("callback")).toBe("abcdefghijklmnop.chromiumapp.org");
    expect(text("status")).toBe("Not set up.");
  });

  it("saves the app, trimmed, and says the first upload will connect", async () => {
    field("clientId").value = " 12345 ";
    field("clientSecret").value = "s3cret";
    document.querySelector<HTMLFormElement>("form#app")!.requestSubmit();
    await settle();
    expect(store.get(APP_KEY)).toEqual({ clientId: "12345", clientSecret: "s3cret" });
    expect(text("saved")).toContain("Saved");
    expect(text("status")).toMatch(/^Not connected yet/);
    expect(field("clientId").value).toBe("12345");
  });

  it("shows a connection the worker made, without touching what the rider is typing", async () => {
    field("clientSecret").value = "rotated-but-not-saved";
    // An upload in another tab signs in: the worker writes the tokens, not the app.
    await chrome.storage.local.set({ [TOKENS_KEY]: { accessToken: "AT", refreshToken: "RT", expiresAt: 4102444800, scope: "read,activity:write,activity:read_all" } });
    await settle();
    expect(text("status")).toMatch(/^Connected/);
    expect(field("clientSecret").value).toBe("rotated-but-not-saved");
  });

  it("revokes the token and forgets everything on disconnect", async () => {
    document.getElementById("disconnect")!.click();
    await settle();
    await settle();
    expect(requests).toEqual(["https://www.strava.com/oauth/deauthorize"]);
    expect(store.size).toBe(0);
    expect(text("status")).toBe("Not set up.");
    expect(field("clientId").value).toBe("");
    expect(field("clientSecret").value).toBe("");
  });

  it("lists excluded rides, counts one again, and clears the rest", async () => {
    expect(document.getElementById("excludedNone")!.hidden).toBe(false);
    await chrome.storage.local.set({
      excludedRides: [
        { id: "a", startedAt: "2026-09-01T07:00:00Z", excludedAt: "2026-11-01T12:00:00Z" },
        { id: "b", startedAt: "2026-09-02T07:00:00Z", excludedAt: "2026-11-01T12:00:00Z" },
      ],
    });
    await settle();
    const items = () => [...document.querySelectorAll("#excludedList li")];
    expect(items()).toHaveLength(2);
    expect(document.getElementById("excludedNone")!.hidden).toBe(true);

    items()[0]!.querySelector("button")!.click();
    await settle();
    expect(items()).toHaveLength(1);

    document.getElementById("clearExcluded")!.click();
    await settle();
    expect(items()).toHaveLength(0);
    expect(store.has("excludedRides")).toBe(false);
  });

  it("lists the rider's targets, clears one, and clears the rest", async () => {
    expect(document.getElementById("targetsNone")!.hidden).toBe(false);
    await chrome.storage.local.set({
      recordTargets: [
        { machineType: "upright_bike", windowSeconds: 300, watts: 240, setAt: "2026-10-30T07:00:00Z" },
        { machineType: "upright_bike", windowSeconds: 1200, watts: 170, setAt: "2026-10-30T07:00:00Z" },
      ],
    });
    await settle();
    const items = () => [...document.querySelectorAll("#targetList li")];
    expect(items().map((li) => li.querySelector("span")!.textContent)).toEqual([
      expect.stringMatching(/^Upright bike, 5 min: 240 W \(set /),
      expect.stringMatching(/^Upright bike, 20 min: 170 W \(set /),
    ]);
    items()[0]!.querySelector("button")!.click();
    await settle();
    expect(items()).toHaveLength(1);
    document.getElementById("clearTargets")!.click();
    await settle();
    expect(store.has("recordTargets")).toBe(false);
  });
  it("saves the ceiling's weight and table, refuses a pound figure, and clears it", async () => {
    expect(field("riderWeight").value).toBe("");
    expect(document.getElementById("clearRider")!.hidden).toBe(true);
    field("riderWeight").value = "176";
    (document.getElementById("riderSex") as HTMLSelectElement).value = "female";
    document.querySelector<HTMLFormElement>("form#riderForm")!.requestSubmit();
    await settle();
    expect(store.get("ceilingRider")).toEqual({ weightKg: 176, sex: "female", setAt: expect.any(String) });

    field("riderWeight").value = "380";
    document.querySelector<HTMLFormElement>("form#riderForm")!.requestSubmit();
    await settle();
    expect(text("riderSaved")).toMatch(/30 to 200/);
    expect((store.get("ceilingRider") as { weightKg: number }).weightKg).toBe(176);

    document.getElementById("clearRider")!.click();
    await settle();
    expect(store.has("ceilingRider")).toBe(false);
    expect(field("riderWeight").value).toBe("");
  });
});
