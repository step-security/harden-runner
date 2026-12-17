import { STEPSECURITY_API_URL } from "./configs";
import * as core from "@actions/core";
import { getGHESInputs, isGHES } from "./common";

export async function isTLSEnabled(owner: string): Promise<boolean> {
  let tlsStatusOwner = owner;
  if (isGHES()) {
    const inputs = getGHESInputs();
    if (!inputs) {
      return false;
    }

    tlsStatusOwner = `${inputs.customer}::${inputs.server_name}::${owner}`;
  }

  const tlsStatusEndpoint = `${STEPSECURITY_API_URL}/github/${tlsStatusOwner}/actions/tls-inspection-status`;

  core.info(`[!] Checking TLS_STATUS: ${owner}`);
  let isTLS = true;
  try {
    const resp = await fetch(tlsStatusEndpoint, {
      signal: AbortSignal.timeout(3000),
    });
    if (resp.status === 200) {
      core.info(`[!] TLS_ENABLED: ${owner}`);
    } else if (resp.status === 403) {
      // Only 403 confirms that inspection is disabled.
      isTLS = false;
      core.info(`[!] TLS_NOT_ENABLED: ${owner}`);
    } else {
      core.info(`[!] TLS_STATUS returned ${resp.status}. Defaulting to TLS enabled.`);
    }
  } catch {
    core.info(`[!] Unable to check TLS_STATUS. Defaulting to TLS enabled.`);
  }

  // Leave explicit false to the Linux installer: the main step uses it on ARM64.
  if (!isTLS) return false;

  try {
    core.saveState("isTLS", true);
  } catch {
    core.warning("Could not record TLS state for post-step diagnostics.");
  }

  return true;
}

export function isGithubHosted() {
  const runnerEnvironment = process.env.RUNNER_ENVIRONMENT || "";
  return runnerEnvironment === "github-hosted";
}
