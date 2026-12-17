import { context } from "@actions/github";
import * as core from "@actions/core";
import * as fs from "fs";
import * as cp from "child_process";
import { setImmediate } from "timers";
import { installAgent, installMacosAgent, installWindowsAgent } from "./install-agent";
import { isTLSEnabled } from "./tls-inspect";
import { addSummary, ARM64_WINDOWS_RUNNER_MESSAGE } from "./common";
import { finishSecureRegistry } from "./secure-registry-post";

jest.mock("@actions/core", () => ({
  getInput: jest.fn(), getBooleanInput: jest.fn(), isDebug: () => false,
  info: jest.fn(), saveState: jest.fn(), setFailed: jest.fn(), warning: jest.fn(),
}));
jest.mock("@actions/github", () => ({ context: { repo: { owner: "org" }, payload: {} } }));
jest.mock("is-docker", () => () => false);
jest.mock("./common", () => ({ ...jest.requireActual("./common"), addSummary: jest.fn() }));
jest.mock("./tls-inspect", () => ({ ...jest.requireActual("./tls-inspect"), isTLSEnabled: jest.fn() }));
jest.mock("./install-agent", () => ({ installAgent: jest.fn(), installMacosAgent: jest.fn(), installWindowsAgent: jest.fn() }));
jest.mock("./monitor", () => ({ postMonitor: async () => ({ status: 200, ok: false }) }));
jest.mock("./secure-registry", () => ({ sessionWaitsForMonitor: () => true, setupSecureRegistry: async () => ({}) }));
jest.mock("./secure-registry-post", () => ({ finishSecureRegistry: jest.fn() }));
jest.mock("fs", () => ({
  ...jest.requireActual("fs"),
  existsSync: jest.fn(), readFileSync: jest.fn(), writeFileSync: jest.fn(), appendFileSync: jest.fn(), unlinkSync: jest.fn(),
}));
jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"), execSync: jest.fn(), execFileSync: jest.fn(), spawn: jest.fn(),
}));

const repo = { name: "repo", owner: { login: "org" } };
const originalEnv = process.env;
const { platform: originalPlatform, arch: originalArch } = process;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
let listeners: NodeJS.UnhandledRejectionListener[];

beforeEach(() => {
  jest.resetAllMocks();
  listeners = process.listeners("unhandledRejection");
  process.env = { RUNNER_ENVIRONMENT: "github-hosted", USER: "runner", GITHUB_REPOSITORY: "org/repo" };
  Object.defineProperty(process, "platform", { value: "linux" });
  context.payload = { repository: { ...repo, visibility: "public" } };
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(process, "exit").mockImplementation(() => undefined as never);
  jest.mocked(core.getInput).mockImplementation((key) => key === "egress-policy" ? "audit" : "");
  jest.mocked(core.getBooleanInput).mockReturnValue(false);
});

afterEach(() => {
  for (const listener of process.listeners("unhandledRejection")) {
    if (!listeners.includes(listener)) process.removeListener("unhandledRejection", listener);
  }
  process.env = originalEnv;
  Object.defineProperty(process, "platform", { value: originalPlatform });
  Object.defineProperty(process, "arch", { value: originalArch });
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function runStep(step: "setup" | "cleanup") {
  jest.isolateModules(() => {
    // Share the mocks with the test while loading a fresh action entry point.
    require(step === "setup" ? "./setup" : "./cleanup");
  });
  await flush();
}

test.each([[true, false], [false, true]])(
  "hosted Linux uses the installer TLS check (%s from deny-list, %s for install)",
  async (denyListTLS, installTLS) => {
    jest.mocked(core.getInput).mockImplementation((key) => ({
      "egress-policy": "audit", "denied-endpoints": "example.test",
    })[key] || "");
    jest.mocked(isTLSEnabled).mockResolvedValueOnce(denyListTLS).mockResolvedValueOnce(installTLS);

    await runStep("setup");

    expect(isTLSEnabled).toHaveBeenCalledTimes(2);
    expect(installAgent).toHaveBeenCalledWith(installTLS, expect.any(String));
    expect(JSON.parse(jest.mocked(installAgent).mock.calls[0][1]).denied_endpoints)
      .toBe(denyListTLS ? "example.test" : "");
    expect(core.setFailed).not.toHaveBeenCalled();
  }
);

test.each([true, false])("an already-installed hosted agent still checks TLS (%s)", async (tls) => {
  jest.mocked(fs.existsSync).mockImplementation((file) => file === "/home/agent/agent.status");
  jest.mocked(isTLSEnabled).mockResolvedValue(tls);

  await runStep("setup");

  expect(isTLSEnabled).toHaveBeenCalledTimes(1);
  expect(installAgent).not.toHaveBeenCalled();
  expect(jest.mocked(core.saveState).mock.calls).toEqual(tls ? [["isTLS", true]] : []);
});

test("a GitHub-hosted custom VM doesn't look up TLS just for post diagnostics", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  process.env.STEP_SECURITY_HARDEN_RUNNER = "true";

  await runStep("setup");

  expect(isTLSEnabled).not.toHaveBeenCalled();
  expect(installMacosAgent).not.toHaveBeenCalled();
});

test.each([false, true])("third-party macOS checks TLS only if the deny list needs it (%s)", async (denyList) => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  process.env.RUNNER_ENVIRONMENT = "self-hosted";
  process.env.DEPOT_RUNNER = "1";
  jest.mocked(core.getInput).mockImplementation((key) => ({
    "egress-policy": "audit", "denied-endpoints": denyList ? "example.test" : "",
  })[key] || "");
  jest.mocked(isTLSEnabled).mockResolvedValue(false);
  jest.mocked(installMacosAgent).mockResolvedValue(true);

  await runStep("setup");

  expect(installMacosAgent).toHaveBeenCalledTimes(1);
  expect(isTLSEnabled).toHaveBeenCalledTimes(denyList ? 1 : 0);
});

test.each([false, true])("Windows ARM64 preserves the installer message and checks TLS only for deny-list setup (%s)", async (denyList) => {
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "arch", { value: "arm64" });
  jest.mocked(core.getInput).mockImplementation((key) => ({
    "egress-policy": "audit", "denied-endpoints": denyList ? "example.test" : "",
  })[key] || "");
  jest.mocked(isTLSEnabled).mockResolvedValue(true);
  jest.mocked(installWindowsAgent).mockImplementation(jest.requireActual("./install-agent").installWindowsAgent);

  await runStep("setup");

  expect(installWindowsAgent).toHaveBeenCalledTimes(1);
  expect(console.log).toHaveBeenCalledWith(ARM64_WINDOWS_RUNNER_MESSAGE);
  expect(isTLSEnabled).toHaveBeenCalledTimes(denyList ? 1 : 0);
});

test("public macOS installs alongside the TLS lookup and waits for it on failure", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  let resolveTLS!: (tls: boolean) => void;
  jest.mocked(isTLSEnabled).mockReturnValue(new Promise((resolve) => { resolveTLS = resolve; }));
  jest.mocked(installMacosAgent).mockRejectedValue(new Error("install failed"));

  await runStep("setup");
  expect(installMacosAgent).toHaveBeenCalledTimes(1);
  expect(isTLSEnabled).toHaveBeenCalledTimes(1);
  expect(core.setFailed).not.toHaveBeenCalled();
  expect(process.exit).not.toHaveBeenCalled();

  resolveTLS(true);
  await flush();
  expect(core.saveState).toHaveBeenCalledWith("isTLS", true);
  expect(core.setFailed).toHaveBeenCalledWith("install failed");
  expect(process.exit).toHaveBeenCalledWith(0);
});

test.each([
  [{ visibility: "public" }, "true", false],
  [{ private: false }, "true", false],
  [{ visibility: "public" }, "false", true],
  [{ visibility: "public" }, undefined, true],
  [{ visibility: "private" }, "true", true],
  [{ visibility: "internal", private: false }, "true", true],
  [undefined, "true", true],
])("Linux post with repository %j and isTLS=%s (prints: %s)", async (repository, tls, prints) => {
  context.payload = { repository: repository && { ...repo, ...repository } };
  if (tls !== undefined) process.env.STATE_isTLS = tls;
  jest.mocked(fs.existsSync).mockImplementation((file) => file !== "/home/agent/post_event.json");
  jest.mocked(fs.readFileSync).mockReturnValue("agent diagnostic");
  jest.mocked(cp.execSync).mockReturnValue("service diagnostic" as never);

  await runStep("cleanup");

  expect(fs.writeFileSync).toHaveBeenCalledWith("/home/agent/post_event.json", '{"event":"post"}');
  expect(finishSecureRegistry).toHaveBeenCalledTimes(1);
  expect(addSummary).toHaveBeenCalledTimes(1);
  expect(isTLSEnabled).not.toHaveBeenCalled();
  expect(jest.mocked(fs.readFileSync).mock.calls).toHaveLength(prints ? 3 : 0);
  expect(cp.execSync).toHaveBeenCalledTimes(prints ? 1 : 0);
  expect(jest.mocked(console.log).mock.calls.flat().includes("agent diagnostic")).toBe(prints);
});

test.each(["public", "private"])("Bravo still signals job end; diagnostics depend on repo visibility (%s)", async (visibility) => {
  process.env.RUNNER_ENVIRONMENT = "self-hosted";
  process.env.DEPOT_RUNNER = "1";
  context.payload = { repository: { ...repo, visibility } };
  jest.mocked(fs.existsSync).mockReturnValue(true);
  jest.mocked(fs.readFileSync).mockReturnValue("agent diagnostic");

  await runStep("cleanup");

  expect(cp.execFileSync).toHaveBeenCalledWith("/usr/bin/echo", ["step_policy_jobend"]);
  expect(fs.existsSync).toHaveBeenCalledWith("/home/agent/done.json");
  expect(fs.readFileSync).toHaveBeenCalledTimes(visibility === "public" ? 0 : 3);
  expect(addSummary).toHaveBeenCalledTimes(1);
});

test.each([
  { ghes: true, status: true, deploy: true, tls: true, save: false },
  { ghes: true, status: false, deploy: false, tls: true, save: true },
  { ghes: true, status: false, deploy: true, tls: false, save: true },
  { ghes: true, status: false, deploy: true, tls: true, save: true },
  { ghes: false, status: true, deploy: true, tls: true, save: false },
])("self-hosted pre-step resolves TLS for GHES cleanup: %j", async ({ ghes, status, deploy, tls, save }) => {
  process.env.RUNNER_ENVIRONMENT = "self-hosted";
  if (ghes) process.env.GITHUB_SERVER_URL = "https://ghes.example.test";
  jest.mocked(core.getBooleanInput).mockImplementation((key) => key === "deploy-on-self-hosted-vm" && deploy);
  jest.mocked(core.getInput).mockImplementation((key) => ({
    "egress-policy": "audit", customer: "customer", "server-name": "server",
  })[key] || "");
  jest.mocked(fs.existsSync).mockImplementation((file) => file === "/home/agent" || (status && file === "/home/agent/agent.status"));
  jest.mocked(isTLSEnabled).mockResolvedValue(tls);
  jest.mocked(installAgent).mockResolvedValue(false);

  await runStep("setup");

  expect(isTLSEnabled).toHaveBeenCalledTimes(save ? 1 : 0);
  expect(installAgent).toHaveBeenCalledTimes(deploy && !status && tls ? 1 : 0);
  expect(core.setFailed).not.toHaveBeenCalled();
});

test.each([
  ["public", undefined, false, true],
  ["public", "false", false, true],
  ["public", "true", false, false],
  ["public", undefined, true, false],
  ["private", undefined, true, true],
] as const)("self-hosted GHES finalizes without a post lookup (%s, isTLS=%s, deploy=%s)", async (visibility, tls, deploy, prints) => {
  process.env.GITHUB_SERVER_URL = "https://ghes.example.test";
  process.env.RUNNER_ENVIRONMENT = "self-hosted";
  process.env.STATE_selfHosted = "true";
  context.payload = { repository: { ...repo, visibility } };
  if (tls !== undefined) process.env.STATE_isTLS = tls;
  jest.mocked(core.getInput).mockImplementation((name) =>
    name === "deploy-on-self-hosted-vm" ? String(deploy) : "configured"
  );
  jest.mocked(fs.existsSync).mockReturnValue(true);
  jest.mocked(fs.readFileSync).mockReturnValue("agent diagnostic");
  jest.mocked(cp.execSync).mockReturnValue("service diagnostic" as never);

  await runStep("cleanup");

  expect(fs.writeFileSync).toHaveBeenCalledWith("/home/agent/post_event.json", '{"event":"post"}');
  expect(isTLSEnabled).not.toHaveBeenCalled();
  expect(fs.readFileSync).toHaveBeenCalledTimes(prints ? 3 : 0);
  expect(addSummary).toHaveBeenCalledTimes(1);
});

test("Windows still shuts the agent down when its log is hidden", async () => {
  jest.useFakeTimers();
  Object.defineProperty(process, "platform", { value: "win32" });
  Object.defineProperty(process, "arch", { value: "x64" });
  process.env.STATE_isTLS = "true";
  jest.mocked(fs.existsSync).mockImplementation((file) => !String(file).endsWith("post_event.json"));
  jest.mocked(fs.readFileSync).mockReturnValue("123");
  jest.mocked(cp.spawn).mockReturnValue({ unref: jest.fn() } as unknown as cp.ChildProcess);
  const kill = jest.spyOn(process, "kill").mockReturnValueOnce(true).mockReturnValueOnce(true)
    .mockImplementation(() => { throw new Error("process exited"); });

  await runStep("cleanup");
  jest.advanceTimersByTime(1000);
  await flush();

  expect(kill).toHaveBeenCalledWith(123, "SIGINT");
  expect(fs.unlinkSync).toHaveBeenCalledTimes(1);
  expect(fs.readFileSync).toHaveBeenCalledTimes(1); // PID only
  expect(addSummary).toHaveBeenCalledTimes(1);
});
