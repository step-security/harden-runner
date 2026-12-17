import * as core from "@actions/core";
import { context } from "@actions/github";
import { STEPSECURITY_API_URL } from "./configs";
import { isGHES } from "./common";
import { isTLSEnabled } from "./tls-inspect";

jest.mock("@actions/core", () => ({ ...jest.requireActual("@actions/core"), saveState: jest.fn(), warning: jest.fn() }));

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_PAYLOAD = context.payload;

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  context.payload = ORIGINAL_PAYLOAD;
  jest.resetAllMocks();
  delete process.env.GITHUB_SERVER_URL;
  delete process.env.INPUT_CUSTOMER;
  delete process.env["INPUT_SERVER-NAME"];
});

function mockFetch(impl: typeof fetch) {
  globalThis.fetch = impl as typeof fetch;
}

test("tls-inspect enabled", async () => {
  const owner = "h0x0er";
  const expectedUrl = `${STEPSECURITY_API_URL}/github/${owner}/actions/tls-inspection-status`;

  mockFetch(async (url, _init) => {
    expect(String(url)).toBe(expectedUrl);
    return new Response("", { status: 200 });
  });

  const got = await isTLSEnabled(owner);
  expect(got).toBe(true);
});

test("tls-inspect not enabled", async () => {
  const owner = "step-security";

  mockFetch(async () => new Response("", { status: 403 }));

  const got = await isTLSEnabled(owner);
  expect(got).toBe(false);
});

test.each([
  { visibility: "public", status: 200, isTLS: true },
  { visibility: "public", status: 403, isTLS: false },
  { visibility: "public", status: 503, isTLS: true },
  { visibility: "private", status: 200, isTLS: true },
  { visibility: "internal", status: 403, isTLS: false },
  { visibility: undefined, status: 200, isTLS: true },
])("TLS lookup saves only true regardless of repository visibility (%j)", async ({ visibility, status, isTLS }) => {
  context.payload = { repository: { name: "repo", owner: { login: "example-org" }, visibility } };
  mockFetch(async () => new Response("", { status }));

  await expect(isTLSEnabled("example-org")).resolves.toBe(isTLS);
  expect(jest.mocked(core.saveState).mock.calls).toEqual(isTLS ? [["isTLS", true]] : []);
});

test("a state write failure does not change the TLS result", async () => {
  mockFetch(async () => new Response("", { status: 200 }));
  jest.mocked(core.saveState).mockImplementation(() => { throw new Error("state unavailable"); });

  await expect(isTLSEnabled("example-org")).resolves.toBe(true);
  expect(core.warning).toHaveBeenCalledTimes(1);
});

test.each([429, 500, 502, 503, 504, 401, 404])(
  "tls-inspect defaults to enabled when the API fails with %p",
  async (status: number) => {
    mockFetch(async () => new Response("", { status }));

    const got = await isTLSEnabled("throttled-org");
    expect(got).toBe(true);
  }
);

test("tls-inspect qualifies owner in GHES", async () => {
  const owner = "ghes-org";
  const customer = "acme";
  const serverName = "ghes-prod";
  const serverUrl = "https://github.example.com";
  const expectedUrl = `${STEPSECURITY_API_URL}/github/${customer}::${serverName}::${owner}/actions/tls-inspection-status`;
  process.env.GITHUB_SERVER_URL = serverUrl;
  process.env.INPUT_CUSTOMER = customer;
  process.env["INPUT_SERVER-NAME"] = serverName;

  mockFetch(async (url, init) => {
    expect(String(url)).toBe(expectedUrl);
    expect(init?.method).toBeUndefined();
    expect(init?.body).toBeUndefined();
    return new Response("", { status: 200 });
  });

  const got = await isTLSEnabled(owner);
  expect(got).toBe(true);
});

test("tls-inspect returns false when GHES inputs are missing", async () => {
  process.env.GITHUB_SERVER_URL = "https://github.example.com";
  process.env.INPUT_CUSTOMER = "acme";

  mockFetch(async () => {
    throw new Error("fetch should not be called");
  });

  const got = await isTLSEnabled("ghes-org");
  expect(got).toBe(false);
});

test("isGHES returns false for GitHub.com", () => {
  expect(isGHES()).toBe(false);
  expect(isGHES("https://github.com")).toBe(false);
});

test("isGHES returns true for GitHub Enterprise Server", () => {
  process.env.GITHUB_SERVER_URL = "https://github.example.com";

  expect(isGHES()).toBe(true);
  expect(isGHES("https://github.enterprise.local")).toBe(true);
});

test("isTLSEnabled returns true within ~3s when server is slow (regression test for AggregateError)", async () => {
  const owner = "slow-org";

  mockFetch((_url, init) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      }
    });
  });

  const start = Date.now();
  const result = await isTLSEnabled(owner);
  const elapsed = Date.now() - start;

  expect(result).toBe(true);
  expect(elapsed).toBeLessThan(3500);
}, 10_000);

test("isTLSEnabled returns true on connection error without hanging", async () => {
  const owner = "broken-org";

  mockFetch(async () => {
    const err = new TypeError("fetch failed");
    (err as Error & { cause?: unknown }).cause = Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" });
    throw err;
  });

  const start = Date.now();
  const result = await isTLSEnabled(owner);
  const elapsed = Date.now() - start;

  expect(result).toBe(true);
  expect(elapsed).toBeLessThan(3500);
});
