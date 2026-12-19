import * as core from "@actions/core";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { addSummary, getJobSummaryMode, processLogLine } from "./common";
import { STEPSECURITY_API_URL } from "./configs";
import { getAnnotationLogs } from "./utils";

jest.mock("@actions/core", () => ({
  ...jest.requireActual("@actions/core"),
  warning: jest.fn(),
}));

// The annotation log lives at a fixed path on the runner; keep the tests off it.
jest.mock("./utils", () => ({
  ...jest.requireActual("./utils"),
  getAnnotationLogs: jest.fn(),
}));

const mockedCore = core as jest.Mocked<typeof core>;
const mockedGetAnnotationLogs = getAnnotationLogs as jest.Mock;

describe("processLogLine function", () => {
  it("correctly processes the log line and adds an entry to the array", () => {
    const tableEntries: {
      pid: string;
      process: string;
      domain: string;
      ipAddress: string;
      status: string;
    }[] = [];
    const logLine =
      "Thu, 15 Jun 2023 05:35:29 GMT:endpoint called ip address:port 104.16.24.35:443, domain: registry.npmjs.org., pid: 2135, process: node.";

    processLogLine(logLine, tableEntries);

    // Check if a single entry is added to the array
    expect(tableEntries.length).toBe(1);

    // Check if the entry's properties are set correctly
    const entry = tableEntries[0];
    expect(entry.pid).toBe("2135");
    expect(entry.process).toBe("node");
    expect(entry.domain).toBe("registry.npmjs.org.");
    expect(entry.ipAddress).toBe("104.16.24.35:443");
    expect(entry.status).toBe("✅ Allowed"); // Since the IP address is not '54.185.253.63', status should be '✔️ Allowed'
  });
});

describe("getJobSummaryMode", () => {
  const ORIGINAL_INPUT = process.env["INPUT_JOB-SUMMARY"];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (ORIGINAL_INPUT === undefined) {
      delete process.env["INPUT_JOB-SUMMARY"];
    } else {
      process.env["INPUT_JOB-SUMMARY"] = ORIGINAL_INPUT;
    }
  });

  test.each([
    ["auto", "auto"],
    ["always", "always"],
    ["never", "never"],
    ["", "auto"],
    [" Never ", "never"],
    ["ALWAYS", "always"],
  ])("%j resolves to %s", (input, expected) => {
    expect(getJobSummaryMode(input)).toBe(expected);
    expect(mockedCore.warning).not.toHaveBeenCalled();
  });

  test.each(["true", "false", "on-failure"])(
    "%j falls back to auto with a warning",
    (input) => {
      expect(getJobSummaryMode(input)).toBe("auto");
      expect(mockedCore.warning).toHaveBeenCalledWith(
        `job-summary must be auto, always or never, got "${input}". Defaulting to auto.`
      );
    }
  );

  it("reads the job-summary input", () => {
    process.env["INPUT_JOB-SUMMARY"] = "never";
    expect(getJobSummaryMode()).toBe("never");
  });

  it("defaults to auto when the input is not set", () => {
    delete process.env["INPUT_JOB-SUMMARY"];
    expect(getJobSummaryMode()).toBe("auto");
    expect(mockedCore.warning).not.toHaveBeenCalled();
  });
});

describe("addSummary", () => {
  const CORRELATION_ID = "109397cd-2698-483e-a6ee-6aa58e4f8fef";
  const SUMMARY_URL = `${STEPSECURITY_API_URL}/github/octo-org/octo-repo/actions/runs/42/correlation/${CORRELATION_ID}/job-markdown-summary`;
  const MARKDOWN = "### Network Activity Monitored by StepSecurity Harden-Runner\n";
  const ORIGINAL_ENV = { ...process.env };
  const ORIGINAL_FETCH = globalThis.fetch;

  let tmp: string;
  let summaryFile: string;
  let fetchedUrls: string[];

  beforeEach(() => {
    jest.clearAllMocks();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "summary-test-"));
    summaryFile = path.join(tmp, "step-summary.md");
    fs.writeFileSync(summaryFile, "");
    process.env.GITHUB_STEP_SUMMARY = summaryFile;
    // core.summary keeps the first path it resolved; each test has its own.
    (core.summary as unknown as { _filePath?: string })._filePath = undefined;
    core.summary.emptyBuffer();
    process.env.GITHUB_REPOSITORY = "octo-org/octo-repo";
    process.env.GITHUB_RUN_ID = "42";
    process.env.STATE_correlation_id = CORRELATION_ID;
    delete process.env.STATE_addSummary;
    mockedGetAnnotationLogs.mockReturnValue("");
    fetchedUrls = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input));
      return new Response(MARKDOWN, { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in ORIGINAL_ENV)) delete process.env[key];
    }
    Object.assign(process.env, ORIGINAL_ENV);
    globalThis.fetch = ORIGINAL_FETCH;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("auto writes the summary for the job the API selected", async () => {
    process.env.STATE_addSummary = "true";
    await addSummary("auto");
    expect(fetchedUrls).toEqual([SUMMARY_URL]);
    expect(fs.readFileSync(summaryFile, "utf8")).toBe(MARKDOWN);
  });

  it("auto is the default", async () => {
    process.env.STATE_addSummary = "true";
    await addSummary();
    expect(fs.readFileSync(summaryFile, "utf8")).toBe(MARKDOWN);
  });

  it("auto skips a job the API did not select", async () => {
    process.env.STATE_addSummary = "false";
    await addSummary("auto");
    expect(fetchedUrls).toEqual([]);
    expect(fs.readFileSync(summaryFile, "utf8")).toBe("");
  });

  it("always writes the summary for a job the API did not select", async () => {
    process.env.STATE_addSummary = "false";
    await addSummary("always");
    expect(fetchedUrls).toEqual([SUMMARY_URL]);
    expect(fs.readFileSync(summaryFile, "utf8")).toBe(MARKDOWN);
  });

  it("always still needs the correlation id saved by the pre step", async () => {
    delete process.env.STATE_correlation_id;
    await addSummary("always");
    expect(fetchedUrls).toEqual([]);
    expect(fs.readFileSync(summaryFile, "utf8")).toBe("");
  });

  it("never skips the job the API selected", async () => {
    process.env.STATE_addSummary = "true";
    await addSummary("never");
    expect(mockedGetAnnotationLogs).not.toHaveBeenCalled();
    expect(fetchedUrls).toEqual([]);
    expect(fs.readFileSync(summaryFile, "utf8")).toBe("");
  });

  it("never skips the subscription notice too", async () => {
    process.env.STATE_addSummary = "true";
    mockedGetAnnotationLogs.mockReturnValue("StepSecurity Harden Runner is disabled");
    await addSummary("never");
    expect(fs.readFileSync(summaryFile, "utf8")).toBe("");
  });
});
