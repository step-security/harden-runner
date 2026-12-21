import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as core from "@actions/core";
import { PathRulesWaitOptions, waitForPathRules } from "./path-rules";
import { mergeConfigs } from "./policy-utils";
import { Configuration } from "./interfaces";

jest.mock("@actions/core");

const JOB = "job-correlation-id";
const BLOCK = { mode: "block", hash: "sha256:ab", hosts: [] };

function options(timeoutMs = 2000): PathRulesWaitOptions {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "path-rules-"));
  return { statusFile: path.join(dir, "path_rules.status"), timeoutMs, pollIntervalMs: 20 };
}

function writeStatus(file: string, status: Record<string, unknown>): void {
  fs.writeFileSync(file, JSON.stringify(status));
}

const applied = {
  correlation_id: JOB,
  hash: "sha256:ab",
  mode_requested: "block",
  mode_effective: "block",
  hosts: 11,
};

beforeEach(() => jest.clearAllMocks());

describe("mergeConfigs path_rules", () => {
  test("passes the policy's path rules to the agent config", () => {
    const rules = { mode: "block", hash: "sha256:ab", hosts: [{ host: "github.com", rules: [] }] };
    const c = mergeConfigs({ allowed_endpoints: "", denied_endpoints: "" } as Configuration, {
      egress_policy: "audit",
      path_rules: rules,
    });
    expect(c.path_rules).toEqual(rules);
  });

  test("no path rules in the policy: none in the config", () => {
    const c = mergeConfigs({ allowed_endpoints: "", denied_endpoints: "" } as Configuration, {
      egress_policy: "audit",
    });
    expect(c.path_rules).toBeUndefined();
  });
});

describe("waitForPathRules", () => {
  test("no path rules or audit mode: no wait", async () => {
    const o = options();
    const start = Date.now();
    expect(await waitForPathRules(undefined, JOB, o)).toBe("skipped");
    expect(await waitForPathRules({ mode: "audit" }, JOB, o)).toBe("skipped");
    expect(Date.now() - start).toBeLessThan(100);
  });

  test("block: returns as soon as the agent confirms", async () => {
    const o = options();
    writeStatus(o.statusFile, applied);
    expect(await waitForPathRules(BLOCK, JOB, o)).toBe("applied");
    expect(core.info).toHaveBeenCalledWith("Path rules applied: block mode, 11 hosts (sha256:ab)");
  });

  test("block: waits for a status written during the wait", async () => {
    const o = options();
    setTimeout(() => writeStatus(o.statusFile, applied), 200);
    const start = Date.now();
    expect(await waitForPathRules(BLOCK, JOB, o)).toBe("applied");
    expect(Date.now() - start).toBeGreaterThanOrEqual(150);
  });

  test("block: a previous job's status does not end the wait", async () => {
    const o = options(300);
    writeStatus(o.statusFile, { ...applied, correlation_id: "previous-job" });
    expect(await waitForPathRules(BLOCK, JOB, o)).toBe("timeout");
  });

  test("block: the agent's error is reported, the job continues", async () => {
    const o = options();
    writeStatus(o.statusFile, { ...applied, mode_effective: "", error: "HTTPS monitoring is not running" });
    expect(await waitForPathRules(BLOCK, JOB, o)).toBe("failed");
    expect(core.warning).toHaveBeenCalledWith(
      "Path rules were not applied: HTTPS monitoring is not running. The job runs without them.",
      { title: "StepSecurity path rules" }
    );
  });

  test("block: a kernel that cannot refuse runs the rules in audit", async () => {
    const o = options();
    writeStatus(o.statusFile, { ...applied, mode_effective: "audit" });
    expect(await waitForPathRules(BLOCK, JOB, o)).toBe("not_enforced");
  });

  test("block: no status in time is a timeout, bounded", async () => {
    const o = options(300);
    const start = Date.now();
    expect(await waitForPathRules(BLOCK, JOB, o)).toBe("timeout");
    expect(Date.now() - start).toBeLessThan(1000);
    expect(core.warning).toHaveBeenCalledTimes(1);
  });

  test("block: an unreadable file is waited past, not trusted", async () => {
    const o = options();
    fs.writeFileSync(o.statusFile, "{not json");
    setTimeout(() => writeStatus(o.statusFile, applied), 150);
    expect(await waitForPathRules(BLOCK, JOB, o)).toBe("applied");
  });
});
