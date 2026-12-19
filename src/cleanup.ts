import * as core from "@actions/core";
import * as fs from "fs";
import * as common from "./common";
import * as cp from "child_process";
import * as path from "path";
import isDocker from "is-docker";
import { isARCRunner } from "./arc-runner";
import { isGithubHosted } from "./tls-inspect";
import { context } from "@actions/github";
import { isPlatformSupported, isAgentInstalled, detectThirdPartyRunnerProvider, redactSignedUrls } from "./utils";
import { finishSecureRegistry } from "./secure-registry-post";

// See setup.ts for rationale — Node 22+ kills the process on unhandled rejections.
process.on("unhandledRejection", (reason) => {
  const detail =
    reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
  core.warning(`Unhandled promise rejection during Post-step: ${detail}`);
});

(async () => {
  console.log("[harden-runner] post-step");

  const customProperties = context?.payload?.repository?.custom_properties || {};
  if (customProperties["skip-harden-runner"] === "true") {
    console.log("Skipping harden-runner: custom property 'skip-harden-runner' is set to 'true'");
    return;
  }

  const jobSummary = common.getJobSummaryMode();

  // Before the early returns below: the pre step configures npm in container
  // and ubuntu-slim jobs too, and its token must be revoked there as well.
  await finishSecureRegistry(jobSummary !== "never");

  if (!isPlatformSupported(process.platform)) {
    console.log(common.UNSUPPORTED_RUNNER_MESSAGE);
    return;
  }
  if (isGithubHosted() && isDocker()) {
    console.log(common.CONTAINER_MESSAGE);
    return;
  }

  if (isGithubHosted() && process.platform === "linux" && !process.env.USER) {
    console.log(common.UBUNTU_SLIM_MESSAGE);
    return;
  }

  if (isARCRunner()) {
    console.log(`[!] ${common.ARC_RUNNER_MESSAGE}`);
    return;
  }

  const thirdPartyProvider = detectThirdPartyRunnerProvider();

  // Self-hosted runners have no post step; a pre-baked agent is driven by the
  // runner's job hooks instead. GHES is the exception: the agent has no hooks
  // there, so the post step drives the event upload and prints the agent log.
  if (process.env.STATE_selfHosted === "true") {
    if (!common.isGHES()) {
      return;
    }
    if (!common.getGHESInputs()) {
      return;
    }
  }

  if (process.env.STATE_customVMImage === "true") {
    return;
  }

  if (
    String(process.env.STATE_monitorStatusCode) ===
    common.STATUS_HARDEN_RUNNER_UNAVAILABLE
  ) {
    console.log(common.HARDEN_RUNNER_UNAVAILABLE_MESSAGE);
    return;
  }

  const showDiagnostics = !(
    common.isPublicRepository(context.payload?.repository) &&
    (process.env.STATE_isTLS === "true" ||
      thirdPartyProvider !== null ||
      core.getInput("deploy-on-self-hosted-vm").toLowerCase() === "true")
  );

  switch (process.platform) {
    case "linux":
      if (thirdPartyProvider) {
        await handleAgentBravoCleanup(showDiagnostics);
      } else {
        await handleLinuxCleanup(showDiagnostics);
      }
      break;
    case "win32":
      await handleWindowsCleanup(showDiagnostics);
      break;
    case "darwin":
      await handleMacosCleanup(showDiagnostics);
      break;
  }

  try {
    await common.addSummary(jobSummary);
  } catch (exception) {
    console.log(exception);
  }
})();

async function handleAgentBravoCleanup(showDiagnostics: boolean) {
  // Non-usr-merged distros (e.g. Debian bullseye) only have /bin/echo.
  const echoBin = fs.existsSync("/usr/bin/echo") ? "/usr/bin/echo" : "/bin/echo";
  cp.execFileSync(echoBin, ["step_policy_jobend"]);

  const doneFile = "/home/agent/done.json";
  let counter = 0;
  while (true) {
    if (!fs.existsSync(doneFile)) {
      counter++;
      if (counter > 10) {
        console.log("timed out");
        break;
      }
      await sleep(1000);
    } else {
      if (showDiagnostics) console.log(fs.readFileSync(doneFile, "utf-8"));
      break;
    }
  }

  if (!showDiagnostics) return;

  const log = "/home/agent/agent.log";
  if (fs.existsSync(log)) {
    console.log("log:");
    console.log(redactSignedUrls(fs.readFileSync(log, "utf-8")));
  }

  const status = "/home/agent/agent.status";
  if (fs.existsSync(status)) {
    console.log("status:");
    console.log(fs.readFileSync(status, "utf-8"));
  }
}

async function handleLinuxCleanup(showDiagnostics: boolean) {

  // If Pre-step crashed before installing the agent, /home/agent doesn't exist;
  // bail out instead of throwing ENOENT on the writeFileSync below.
  if (!fs.existsSync("/home/agent")) {
    console.log(
      "Linux cleanup: /home/agent not found; agent was not installed (Pre-step likely failed). Skipping."
    );
    return;
  }

  if (isGithubHosted() && fs.existsSync("/home/agent/post_event.json")) {
    console.log("Post step already executed, skipping");
    return;
  }

  fs.writeFileSync(
    "/home/agent/post_event.json",
    JSON.stringify({ event: "post" })
  );

  const doneFile = "/home/agent/done.json";
  let counter = 0;
  while (true) {
    if (!fs.existsSync(doneFile)) {
      counter++;
      if (counter > 10) {
        console.log("timed out");

        break;
      }
      await sleep(1000);
    } else {
      // The file *does* exist
      break;
    }
  }

  if (!showDiagnostics) return;

  const log = "/home/agent/agent.log";
  if (fs.existsSync(log)) {
    console.log("log:");
    var content = fs.readFileSync(log, "utf-8");
    console.log(redactSignedUrls(content));
  }

  const daemonLog = "/home/agent/daemon.log";
  if (fs.existsSync(daemonLog)) {
    console.log("daemonLog:");
    var content = fs.readFileSync(daemonLog, "utf-8");
    console.log(redactSignedUrls(content));
  }

  var status = "/home/agent/agent.status";
  if (fs.existsSync(status)) {
    console.log("status:");
    var content = fs.readFileSync(status, "utf-8");
    console.log(content);
  }

  var disable_sudo = process.env.STATE_disableSudo;
  var disable_sudo_and_containers = process.env.STATE_disableSudoAndContainers;

  if (disable_sudo !== "true" && disable_sudo_and_containers !== "true") {
    try {
      var journalLog = cp.execSync(
        "sudo journalctl -u agent.service --lines=1000",
        {
          encoding: "utf8",
          maxBuffer: 1024 * 1024 * 10, // 10MB buffer
        }
      );
      console.log("agent.service log:");
      console.log(redactSignedUrls(journalLog));
    } catch (error) {
      console.log("Warning: Could not fetch service logs:", error.message);
    }
  }
}

async function handleMacosCleanup(showDiagnostics: boolean) {
  const post_event = "/opt/step-security/post_event.json";

  // If Pre-step crashed before installing the agent, /opt/step-security doesn't
  // exist; bail out instead of throwing ENOENT on the writeFileSync below.
  if (!fs.existsSync("/opt/step-security")) {
    console.log(
      "macOS cleanup: /opt/step-security not found; agent was not installed (Pre-step likely failed). Skipping."
    );
    return;
  }

  if (isGithubHosted() && fs.existsSync(post_event)) {
    console.log("Post step already executed, skipping");
    return;
  }

  fs.writeFileSync(post_event, JSON.stringify({ event: "post" }));

  // if agent is installed; wait for it to create done.json
  if (isAgentInstalled(process.platform)) {
    let macDone = "/opt/step-security/done.json";
    let counter = 0;
    while (true) {
      if (!fs.existsSync(macDone)) {
        counter++;
        if (counter > 10) {
          console.log("timed out");
          break;
        }
        await sleep(1000);
      } else {
        // The file *does* exist
        break;
      }
    }
  }

  if (!showDiagnostics) return;

  let macAgentLog = "/opt/step-security/agent.log";
  if (fs.existsSync(macAgentLog)) {
    console.log("macAgentLog:");
    var content = fs.readFileSync(macAgentLog, "utf-8");
    console.log(redactSignedUrls(content));
  } else {
    console.log("😭 macos agent.log file not found");
  }

  // Capture system log stream for harden-runner subsystem
  try {
    console.log("\nSystem log stream for io.stepsecurity.harden-runner:");
    const logStreamOutput = cp.execSync(
      "log show --predicate 'subsystem == \"io.stepsecurity.harden-runner\"' --info --last 10m",
      {
        encoding: "utf8",
        maxBuffer: 1024 * 1024 * 10, // 10MB buffer
        timeout: 5000, // 5 seconds timeout
      }
    );
    console.log(redactSignedUrls(logStreamOutput));
  } catch (error) {
    console.log("Warning: Could not fetch system log stream:", error.message);
  }
}

async function handleWindowsCleanup(showDiagnostics: boolean) {
  // windows cleanup
  const agentDir = process.env.STATE_agentDir || "C:\\agent";
  const postEventFile = path.join(agentDir, "post_event.json");

  // If Pre-step crashed before installing the agent, agentDir doesn't exist;
  // bail out instead of throwing ENOENT on the writeFileSync below.
  if (!fs.existsSync(agentDir)) {
    console.log(
      `Windows cleanup: ${agentDir} not found; agent was not installed (Pre-step likely failed). Skipping.`
    );
    return;
  }

  if (isGithubHosted() && fs.existsSync(postEventFile)) {
    console.log("Windows post step already executed, skipping");
    return;
  }

  if (process.arch === "arm64") {
    console.log(common.ARM64_WINDOWS_RUNNER_MESSAGE);
    return;
  }

  const p = cp.spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "query user; exit $LASTEXITCODE",
    ],
    { stdio: ["ignore", "pipe", "pipe"], shell: false, windowsHide: true }
  );
  p.unref();

  fs.writeFileSync(postEventFile, JSON.stringify({ event: "post" }));

  // if agent is installed; wait for it to create done.json
  if (isAgentInstalled(process.platform)) {
    const doneFile = path.join(agentDir, "done.json");
    let counter = 0;
    while (true) {
      if (!fs.existsSync(doneFile)) {
        counter++;
        if (counter > 10) {
          console.log("timed out");
          break;
        }
        await sleep(1000);
      } else {
        break;
      }
    }
  }

  console.log("stopping windows agent process...");
  const pidFile = path.join(agentDir, "agent.pid");

  try {
    if (!fs.existsSync(pidFile)) {
      console.log("PID file not found. Agent may not be running.");
      return;
    }

    const pid = parseInt(fs.readFileSync(pidFile, "utf8").trim());
    console.log(`agent PID from file: ${pid}`);

    try {
      process.kill(pid, 0); // signal 0 just checks if process exists
    } catch {
      console.log("agent process not running.");
      fs.unlinkSync(pidFile);
      return;
    }

    console.log(`stopping agent process (PID: ${pid})...`);
    process.kill(pid, "SIGINT");

    let gracefulShutdown = false;
    for (let i = 0; i < 10; i++) {
      await sleep(1000);

      try {
        process.kill(pid, 0); // check if still exists
      } catch {
        gracefulShutdown = true;
        console.log("agent process stopped gracefully");
        break;
      }
    }

    if (!gracefulShutdown) {
      console.log("graceful shutdown timeout (10s), forcing termination...");
      process.kill(pid, "SIGKILL");
      console.log("agent process terminated forcefully");
    }

    if (fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
      console.log("PID file cleaned up");
    }
  } catch (error) {
    console.log("warning: error stopping agent process:", error.message);
  }

  if (!showDiagnostics) return;

  const log = path.join(agentDir, "agent.log");
  if (fs.existsSync(log)) {
    console.log("agent log:");
    const content = fs.readFileSync(log, "utf-8");
    console.log(redactSignedUrls(content));
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
