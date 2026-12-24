import * as core from "@actions/core";
import * as fs from "fs";

// In block mode harden-runner waits until the agent has applied the policy's
// path rules and written this file, so the next step does not run without them.
// A timeout or an agent error does not fail the job: it continues with a warning.
export const PATH_RULES_STATUS_FILE = "/home/agent/path_rules.status";
export const PATH_RULES_WAIT_TIMEOUT_MS = 30000;
const PATH_RULES_POLL_INTERVAL_MS = 250;

// The workflow-policy response's path_rules (passed to the agent as is).
export interface PathRules {
  mode?: string;
  hash?: string;
  hosts?: unknown[];
  error?: string;
}

// not_enforced: the kernel cannot refuse requests, so the agent only reports.
export type PathRulesWaitResult =
  | "applied"
  | "not_enforced"
  | "failed"
  | "timeout"
  | "skipped";

export interface PathRulesWaitOptions {
  statusFile: string;
  timeoutMs: number;
  pollIntervalMs: number;
}

const DEFAULT_OPTIONS: PathRulesWaitOptions = {
  statusFile: PATH_RULES_STATUS_FILE,
  timeoutMs: PATH_RULES_WAIT_TIMEOUT_MS,
  pollIntervalMs: PATH_RULES_POLL_INTERVAL_MS,
};

const ANNOTATION_TITLE = "StepSecurity path rules";

// Audit mode does not wait: nothing is refused there.
export async function waitForPathRules(
  rules: PathRules | undefined,
  correlationId: string,
  options: PathRulesWaitOptions = DEFAULT_OPTIONS
): Promise<PathRulesWaitResult> {
  if (rules?.mode !== "block") {
    if (rules?.mode === "audit") {
      core.info("Path rules are in audit mode; not waiting for them");
    }
    return "skipped";
  }

  core.info("Path rules are in block mode, waiting for the agent to apply them...");
  const start = Date.now();
  while (true) {
    const status = readStatus(options.statusFile, correlationId);
    if (status) {
      return reportStatus(status);
    }
    const elapsedMs = Date.now() - start;
    if (elapsedMs >= options.timeoutMs) {
      const seconds = Math.round(options.timeoutMs / 1000);
      core.warning(
        `The agent did not confirm the path rules within ${seconds}s. The job continues; requests in its next steps may not be checked.`,
        { title: ANNOTATION_TITLE }
      );
      return "timeout";
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(options.pollIntervalMs, options.timeoutMs - elapsedMs))
    );
  }
}

interface PathRulesStatus {
  correlationId: string;
  hash: string;
  modeEffective: string;
  hosts: number;
  error: string;
}

// readStatus returns the status the agent wrote for this job, or null when
// there is none yet. A status of another job (a stale file) is ignored.
function readStatus(statusFile: string, correlationId: string): PathRulesStatus | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(statusFile, "utf-8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const status: PathRulesStatus = {
    correlationId: stringField(raw.correlation_id),
    hash: stringField(raw.hash),
    modeEffective: stringField(raw.mode_effective),
    hosts: typeof raw.hosts === "number" ? raw.hosts : 0,
    error: stringField(raw.error),
  };
  return status.correlationId === correlationId ? status : null;
}

function reportStatus(status: PathRulesStatus): PathRulesWaitResult {
  if (status.error) {
    core.warning(`Path rules were not applied: ${status.error}. The job runs without them.`, {
      title: ANNOTATION_TITLE,
    });
    return "failed";
  }
  if (status.modeEffective === "block") {
    core.info(`Path rules applied: block mode, ${status.hosts} hosts (${status.hash})`);
    return "applied";
  }
  if (status.modeEffective === "audit") {
    core.warning(
      "This runner's kernel cannot refuse requests, so path rules run in audit mode: requests they block are reported, not refused.",
      { title: ANNOTATION_TITLE }
    );
    return "not_enforced";
  }
  core.warning("Path rules were not applied. The job runs without them.", {
    title: ANNOTATION_TITLE,
  });
  return "failed";
}

function stringField(value: unknown): string {
  return typeof value === "string" ? value : "";
}
