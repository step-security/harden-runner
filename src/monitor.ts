import { STATUS_HARDEN_RUNNER_UNAVAILABLE } from "./common";

export const DEFAULT_MONITOR_TIMEOUT_MS = 3000;
export const MAX_MONITOR_TIMEOUT_MS = 60000;

// Parses the monitor-timeout input. An empty value gives the default; anything
// other than a whole number of milliseconds from 1 to MAX_MONITOR_TIMEOUT_MS
// is an error.
export function parseMonitorTimeout(input: string): number {
  const value = input.trim();
  if (value === "") return DEFAULT_MONITOR_TIMEOUT_MS;
  const ms = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_MONITOR_TIMEOUT_MS) {
    throw new Error(
      `monitor-timeout must be a whole number of milliseconds from 1 to ${MAX_MONITOR_TIMEOUT_MS}, got "${input}"`
    );
  }
  return ms;
}

// Posts to the /monitor endpoint, making up to 3 attempts with a timeout of
// timeoutMs each (3s by default).
// A timeout, a network error, or a status other than 200/409 is retried. 200 and
// 409 (Harden Runner unavailable) are final. Returns the last response received,
// or undefined if no attempt got a response.
export async function postMonitor(
  url: string,
  body: unknown,
  apiUrl: string,
  timeoutMs: number = DEFAULT_MONITOR_TIMEOUT_MS
): Promise<Response | undefined> {
  let resp: Response | undefined;
  for (let retry = 0; retry < 3; retry++) {
    try {
      resp = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (resp.status === 200 || String(resp.status) === STATUS_HARDEN_RUNNER_UNAVAILABLE) break;
      console.log(`monitor call returned ${resp.status} (attempt ${retry + 1}/3)`);
    } catch (e) {
      console.log(`error in connecting to ${apiUrl} (attempt ${retry + 1}/3): ${e}`);
    }
  }
  return resp;
}
