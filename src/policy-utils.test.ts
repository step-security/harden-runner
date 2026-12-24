import {
  fetchPolicy,
  fetchPolicyFromStore,
  includeGHESServerEndpoint,
  mergeConfigs,
  mergeNamedPolicy,
  mergeStorePolicy,
} from "./policy-utils";
import { Configuration, PolicyResponse } from "./interfaces";
import { STEPSECURITY_API_URL } from "./configs";

const ORIGINAL_FETCH = globalThis.fetch;

describe("includeGHESServerEndpoint", () => {
  const serverUrl = "https://github.example.com";

  test("adds the GHES hostname with any port to a configured allow list", () => {
    expect(includeGHESServerEndpoint("example.com:443", true, serverUrl)).toBe(
      "example.com:443 github.example.com:*"
    );
  });

  test.each(["", "   ", "\n"])(
    "leaves an empty allow list unchanged (%j)",
    (allowedEndpoints) => {
      expect(includeGHESServerEndpoint(allowedEndpoints, true, serverUrl)).toBe(
        allowedEndpoints
      );
    }
  );

  test("does not add a GHES endpoint after merging an empty policy allow list", () => {
    const config = mergeConfigs(
      { allowed_endpoints: "", denied_endpoints: "" } as Configuration,
      { allowed_endpoints: [] }
    );

    expect(includeGHESServerEndpoint(config.allowed_endpoints, true, serverUrl)).toBe("");
  });

  test("does not add a duplicate GHES endpoint", () => {
    expect(includeGHESServerEndpoint("example.com:443 github.example.com:*", true, serverUrl)).toBe(
      "example.com:443 github.example.com:*"
    );
  });

  test("leaves GitHub.com allow lists unchanged", () => {
    expect(includeGHESServerEndpoint("example.com:443", false, "https://github.com")).toBe(
      "example.com:443"
    );
  });
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

type FetchImpl = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

function mockFetch(impl: FetchImpl) {
  globalThis.fetch = impl as typeof fetch;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// Mock fetch with a sequence of responses or errors. Each call consumes one entry.
function mockFetchSequence(entries: Array<Response | Error>) {
  let i = 0;
  mockFetch(async () => {
    const entry = entries[i++];
    if (!entry) throw new Error("fetch called more times than expected");
    if (entry instanceof Error) throw entry;
    return entry;
  });
}

// ==================== fetchPolicy ====================

test("success: fetching policy", async () => {
  const owner = "h0x0er";
  const policyName = "policy1";
  const response = {
    owner: "h0x0er",
    policyName: "policy1",
    allowed_endpoints: ["github.com:443"],
    egress_policy: "audit",
    disable_telemetry: false,
    disable_sudo: false,
    disable_file_monitoring: false,
  };

  const expectedUrl = `${STEPSECURITY_API_URL}/github/${owner}/actions/policies/${policyName}`;
  mockFetch(async (url, init) => {
    expect(String(url)).toBe(expectedUrl);
    expect((init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer xyz");
    expect((init?.headers as Record<string, string>)["Source"]).toBe("github-actions");
    return jsonResponse(200, response);
  });

  const policy = await fetchPolicy(owner, policyName, "xyz");
  expect(policy).toEqual(response);
});

test("fetchPolicy throws when idToken is empty", async () => {
  await expect(fetchPolicy("owner", "policy1", "")).rejects.toThrow(
    "[PolicyFetch]: id-token in empty"
  );
});

test("fetchPolicy retries on failure and succeeds", async () => {
  const response = {
    allowed_endpoints: ["example.com:443"],
    egress_policy: "block",
  };

  mockFetchSequence([
    new TypeError("fetch failed"),
    jsonResponse(200, response),
  ]);

  const policy = await fetchPolicy("test-owner", "test-policy", "token123");
  expect(policy).toEqual(response);
});

test("fetchPolicy throws after all retries exhausted", async () => {
  mockFetchSequence([
    new TypeError("fetch failed"),
    new TypeError("fetch failed"),
    new TypeError("fetch failed"),
  ]);

  await expect(
    fetchPolicy("test-owner", "test-policy", "token123")
  ).rejects.toThrow("[Policy Fetch]");
});

test("fetchPolicy preserves statusCode from error", async () => {
  // server returns 404 on every retry; the HttpStatusError raised internally
  // carries statusCode=404 which the outer error should expose.
  mockFetchSequence([
    jsonResponse(404, { message: "not found" }),
    jsonResponse(404, { message: "not found" }),
    jsonResponse(404, { message: "not found" }),
  ]);

  try {
    await fetchPolicy("test-owner", "test-policy", "token123");
    fail("should have thrown");
  } catch (err: any) {
    expect(err.message).toContain("[Policy Fetch]");
    expect(err.statusCode).toBe(404);
  }
});

// ==================== fetchPolicyFromStore ====================

test("success: fetches policy from store", async () => {
  const owner = "test-owner";
  const repo = "test-repo";
  const workflow = "ci.yml";
  const runId = "12345";
  const correlationId = "abc-def";
  const response = {
    allowed_endpoints: ["registry.npmjs.org:443", "github.com:443"],
    egress_policy: "block",
    disable_sudo: true,
    disable_file_monitoring: false,
  };

  mockFetch(async () => jsonResponse(200, response));

  const result = await fetchPolicyFromStore(owner, repo, "my-api-key", workflow, runId, correlationId);
  expect(result).toEqual({ policy: response, secureRegistry: false, policyName: "" });
});

test("fetchPolicyFromStore throws when apiKey is empty", async () => {
  await expect(
    fetchPolicyFromStore("owner", "repo", "", "ci.yml", "123", "abc")
  ).rejects.toThrow("[PolicyStoreFetch]: api-key is empty");
});

test("fetchPolicyFromStore returns no policy when policy not found (404)", async () => {
  mockFetch(async () => jsonResponse(404, { message: "not found" }));

  const result = await fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def");
  expect(result).toEqual({ policy: null, secureRegistry: false, policyName: "" });
});

test("fetchPolicyFromStore returns no policy when API returns empty policy", async () => {
  mockFetch(async () => jsonResponse(200, { allowed_endpoints: [], egress_policy: "", policy_name: "" }));

  const result = await fetchPolicyFromStore("test-owner", "nonexistent-repo", "my-api-key", "ci.yml", "12345", "abc-def");
  expect(result).toEqual({ policy: null, secureRegistry: false, policyName: "" });
});

test("a policy that only enables secure-registry has no egress rules but turns secure-registry on", async () => {
  mockFetch(async () =>
    jsonResponse(200, {
      allowed_endpoints: [],
      denied_endpoints: [],
      egress_policy: "",
      policy_name: "sr-only",
      lockdown: null,
      secure_registry: { enabled: true },
    })
  );

  const result = await fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def");
  expect(result).toEqual({ policy: null, secureRegistry: true, policyName: "sr-only" });
});

test("a policy with egress rules and secure-registry returns both", async () => {
  const response = {
    allowed_endpoints: ["github.com:443"],
    egress_policy: "block",
    policy_name: "org-block",
    secure_registry: { enabled: true },
  };
  mockFetch(async () => jsonResponse(200, response));

  const result = await fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def");
  expect(result).toEqual({ policy: response, secureRegistry: true, policyName: "org-block" });
});

test.each([
  [{ enabled: false }],
  [{}],
  [undefined],
])("secure_registry %j does not turn secure-registry on", async (block) => {
  mockFetch(async () =>
    jsonResponse(200, { allowed_endpoints: ["github.com:443"], egress_policy: "block", secure_registry: block })
  );

  const result = await fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def");
  expect(result.secureRegistry).toBe(false);
  expect(result.policy).not.toBeNull();
});

test("fetchPolicyFromStore retries on failure and succeeds", async () => {
  const response = {
    allowed_endpoints: ["example.com:443"],
    egress_policy: "audit",
  };

  mockFetchSequence([
    new TypeError("fetch failed"),
    jsonResponse(200, response),
  ]);

  const result = await fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def");
  expect(result.policy).toEqual(response);
});

test("fetchPolicyFromStore throws after all retries exhausted", async () => {
  mockFetchSequence([
    new TypeError("fetch failed"),
    new TypeError("fetch failed"),
    new TypeError("fetch failed"),
  ]);

  await expect(
    fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def")
  ).rejects.toThrow("[Policy Store Fetch]");
});

test("fetchPolicyFromStore preserves statusCode from error", async () => {
  mockFetchSequence([
    jsonResponse(401, { message: "Unauthorized" }),
    jsonResponse(401, { message: "Unauthorized" }),
    jsonResponse(401, { message: "Unauthorized" }),
  ]);

  try {
    await fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def");
    fail("should have thrown");
  } catch (err: any) {
    expect(err.message).toContain("[Policy Store Fetch]");
    expect(err.statusCode).toBe(401);
  }
});

test("fetchPolicyFromStore sends correct authorization header", async () => {
  const apiKey = "secret-key-123";

  mockFetch(async (_url, init) => {
    const headers = init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`vm-api-key ${apiKey}`);
    expect(headers["Source"]).toBe("github-actions");
    return jsonResponse(200, { allowed_endpoints: [], egress_policy: "audit" });
  });

  const result = await fetchPolicyFromStore("test-owner", "test-repo", apiKey, "ci.yml", "12345", "abc-def");
  expect(result.policy).toEqual({ allowed_endpoints: [], egress_policy: "audit" });
});

test("fetchPolicyFromStore returns within ~3s when server is slow (regression test for AggregateError)", async () => {
  mockFetch((_url, init) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        signal.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError"))
        );
      }
    });
  });

  const start = Date.now();
  await expect(
    fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def")
  ).rejects.toThrow("[Policy Store Fetch]");
  const elapsed = Date.now() - start;
  // 3 retries × (3s timeout + 1s sleep), but last sleep is unnecessary.
  // Bounded by 3 * 3s + 2 * 1s = 11s. Test passes if it doesn't hang for minutes.
  expect(elapsed).toBeLessThan(13_000);
}, 20_000);

// ==================== mergeConfigs ====================

test("merge configs", async () => {
  let localConfig: Configuration = {
    repo: "test/repo",
    run_id: "xyx",
    correlation_id: "aaaaa",
    working_directory: "/xyz",
    api_url: "xyz",
    telemetry_url: "xyz",
    allowed_endpoints: "",
    denied_endpoints: "",
    egress_policy: "audit",
    disable_telemetry: false,
    disable_sudo: false,
    disable_sudo_and_containers: false,
    disable_file_monitoring: false,
    private: "true",
    is_github_hosted: true,
    is_debug: false,
    one_time_key: "",
    api_key: "",
    use_policy_store: false,
    deploy_on_self_hosted_vm: false,
    is_ghes: false,
  };
  const policyResponse: PolicyResponse = {
    owner: "h0x0er",
    policyName: "policy1",
    allowed_endpoints: ["github.com:443", "google.com:443"],
    denied_endpoints: ["bad.example.com:443", "evil.example.com:443"],
    egress_policy: "audit",
    disable_telemetry: false,
    disable_sudo: false,
    disable_file_monitoring: false,
  };
  const expectedConfiguration: Configuration = {
    repo: "test/repo",
    run_id: "xyx",
    correlation_id: "aaaaa",
    working_directory: "/xyz",
    api_url: "xyz",
    telemetry_url: "xyz",
    allowed_endpoints: "github.com:443 google.com:443",
    denied_endpoints: "bad.example.com:443 evil.example.com:443",
    egress_policy: "audit",
    disable_telemetry: false,
    disable_sudo: false,
    disable_sudo_and_containers: false,
    disable_file_monitoring: false,
    private: "true",
    is_github_hosted: true,
    is_debug: false,
    one_time_key: "",
    api_key: "",
    use_policy_store: false,
    deploy_on_self_hosted_vm: false,
    is_ghes: false,
  };

  localConfig = mergeConfigs(localConfig, policyResponse);
  expect(localConfig).toStrictEqual(expectedConfiguration);
});

test("mergeConfigs does not override local allowed_endpoints if not empty", () => {
  let localConfig: Configuration = {
    repo: "test/repo",
    run_id: "xyx",
    correlation_id: "aaaaa",
    working_directory: "/xyz",
    api_url: "xyz",
    telemetry_url: "xyz",
    allowed_endpoints: "local.endpoint:443",
    denied_endpoints: "local-denied.endpoint:443",
    egress_policy: "audit",
    disable_telemetry: false,
    disable_sudo: false,
    disable_sudo_and_containers: false,
    disable_file_monitoring: false,
    private: "true",
    is_github_hosted: true,
    is_debug: false,
    one_time_key: "",
    api_key: "",
    use_policy_store: false,
    deploy_on_self_hosted_vm: false,
    is_ghes: false,
  };
  const policyResponse: PolicyResponse = {
    allowed_endpoints: ["remote.endpoint:443"],
    denied_endpoints: ["remote-denied.endpoint:443"],
    egress_policy: "block",
  };

  localConfig = mergeConfigs(localConfig, policyResponse);
  expect(localConfig.allowed_endpoints).toBe("local.endpoint:443");
  expect(localConfig.denied_endpoints).toBe("local-denied.endpoint:443");
  expect(localConfig.egress_policy).toBe("block");
});

test("mergeConfigs overrides disable_sudo_and_containers from remote", () => {
  let localConfig: Configuration = {
    repo: "test/repo",
    run_id: "xyx",
    correlation_id: "aaaaa",
    working_directory: "/xyz",
    api_url: "xyz",
    telemetry_url: "xyz",
    allowed_endpoints: "",
    denied_endpoints: "",
    egress_policy: "audit",
    disable_telemetry: false,
    disable_sudo: false,
    disable_sudo_and_containers: false,
    disable_file_monitoring: false,
    private: "true",
    is_github_hosted: true,
    is_debug: false,
    one_time_key: "",
    api_key: "",
    use_policy_store: false,
    deploy_on_self_hosted_vm: false,
    is_ghes: false,
  };
  const policyResponse: PolicyResponse = {
    allowed_endpoints: [],
    disable_sudo_and_containers: true,
  };

  localConfig = mergeConfigs(localConfig, policyResponse);
  expect(localConfig.disable_sudo_and_containers).toBe(true);
});

test("mergeConfigs does not override fields when remote values are undefined", () => {
  let localConfig: Configuration = {
    repo: "test/repo",
    run_id: "xyx",
    correlation_id: "aaaaa",
    working_directory: "/xyz",
    api_url: "xyz",
    telemetry_url: "xyz",
    allowed_endpoints: "",
    denied_endpoints: "",
    egress_policy: "block",
    disable_telemetry: false,
    disable_sudo: true,
    disable_sudo_and_containers: true,
    disable_file_monitoring: true,
    private: "true",
    is_github_hosted: true,
    is_debug: false,
    one_time_key: "",
    api_key: "",
    use_policy_store: false,
    deploy_on_self_hosted_vm: false,
    is_ghes: false,
  };
  const policyResponse: PolicyResponse = {
    allowed_endpoints: [],
  };

  localConfig = mergeConfigs(localConfig, policyResponse);
  expect(localConfig.disable_sudo).toBe(true);
  expect(localConfig.disable_sudo_and_containers).toBe(true);
  expect(localConfig.disable_file_monitoring).toBe(true);
  expect(localConfig.egress_policy).toBe("block");
  expect(localConfig.denied_endpoints).toBe("");
});

test("mergeConfigs handles remote policy without endpoint lists", () => {
  let localConfig: Configuration = {
    repo: "test/repo",
    run_id: "xyx",
    correlation_id: "aaaaa",
    working_directory: "/xyz",
    api_url: "xyz",
    telemetry_url: "xyz",
    allowed_endpoints: "",
    denied_endpoints: "",
    egress_policy: "audit",
    disable_telemetry: false,
    disable_sudo: false,
    disable_sudo_and_containers: false,
    disable_file_monitoring: false,
    private: "true",
    is_github_hosted: true,
    is_debug: false,
    one_time_key: "",
    api_key: "",
    use_policy_store: false,
    deploy_on_self_hosted_vm: false,
    is_ghes: false,
  };
  const policyResponse: PolicyResponse = {};

  localConfig = mergeConfigs(localConfig, policyResponse);
  expect(localConfig.allowed_endpoints).toBe("");
  expect(localConfig.denied_endpoints).toBe("");
});

// ==================== mergeNamedPolicy ====================

// A job with the default block mode, no endpoints and no sudo restrictions.
function jobConfig(): Configuration {
  return {
    repo: "test/repo",
    run_id: "1",
    correlation_id: "c",
    working_directory: "/w",
    api_url: "a",
    telemetry_url: "t",
    allowed_endpoints: "",
    denied_endpoints: "",
    egress_policy: "block",
    disable_telemetry: false,
    disable_sudo: false,
    disable_sudo_and_containers: false,
    disable_file_monitoring: false,
    private: "true",
    is_github_hosted: true,
    is_debug: false,
    one_time_key: "",
    api_key: "",
    use_policy_store: false,
    deploy_on_self_hosted_vm: false,
    is_ghes: false,
  };
}

const SR = { secure_registry: { enabled: true } };

describe("mergeNamedPolicy", () => {
  test("keeps sudo restrictions and the job's egress mode when the policy omits egress", () => {
    const { config, egressFallback } = mergeNamedPolicy(jobConfig(), {
      ...SR,
      disable_sudo: true,
      disable_sudo_and_containers: true,
    });
    expect(egressFallback).toBe(false);
    expect(config).toStrictEqual({
      ...jobConfig(),
      disable_sudo: true,
      disable_sudo_and_containers: true,
    });
  });

  test("keeps block mode and merges the deny list when the policy omits egress", () => {
    const { config, egressFallback } = mergeNamedPolicy(jobConfig(), {
      ...SR,
      denied_endpoints: ["malicious.example:443"],
    });
    expect(egressFallback).toBe(false);
    expect(config).toStrictEqual({ ...jobConfig(), denied_endpoints: "malicious.example:443" });
  });

  test("an empty egress mode with no endpoint lists falls back to audit and keeps the other settings", () => {
    const { config, egressFallback } = mergeNamedPolicy(jobConfig(), {
      ...SR,
      egress_policy: "",
      allowed_endpoints: [],
      denied_endpoints: [],
      disable_sudo: true,
      disable_sudo_and_containers: true,
      disable_file_monitoring: true,
    });
    expect(egressFallback).toBe(true);
    expect(config).toStrictEqual({
      ...jobConfig(),
      egress_policy: "audit",
      disable_sudo: true,
      disable_sudo_and_containers: true,
      disable_file_monitoring: true,
    });
  });

  // Every policy shape: all fields other than egress_policy match plain
  // mergeConfigs, and egress_policy changes only in the fallback case.
  test.each<[string, PolicyResponse, boolean]>([
    ["egress omitted, sudo", { ...SR, disable_sudo: true, disable_sudo_and_containers: true }, false],
    ["egress omitted, deny list", { ...SR, denied_endpoints: ["malicious.example:443"] }, false],
    ["empty egress, no lists", { ...SR, egress_policy: "", allowed_endpoints: [], denied_endpoints: [] }, true],
    ["empty egress, no lists, sudo", { ...SR, egress_policy: "", disable_sudo: true }, true],
    ["empty egress, deny list", { ...SR, egress_policy: "", denied_endpoints: ["malicious.example:443"] }, false],
    ["empty egress, allow list", { ...SR, egress_policy: "", allowed_endpoints: ["github.com:443"] }, false],
    ["empty egress, secure-registry off", { secure_registry: { enabled: false }, egress_policy: "" }, false],
    ["empty egress, no secure-registry", { egress_policy: "" }, false],
    ["block with allow list", { ...SR, egress_policy: "block", allowed_endpoints: ["github.com:443"] }, false],
    ["audit, sudo", { ...SR, egress_policy: "audit", disable_sudo: true }, false],
    // Shapes the API actually sends: egress_policy is always present.
    ["API shape: empty egress, sudo", { ...SR, egress_policy: "", allowed_endpoints: [], disable_sudo: true, disable_sudo_and_containers: true }, true],
    ["API shape: empty egress, deny list", { ...SR, egress_policy: "", allowed_endpoints: [], denied_endpoints: ["malicious.example:443"] }, false],
    ["null allow list", { ...SR, egress_policy: "", allowed_endpoints: null as unknown as string[] }, true],
    ["null egress mode", { ...SR, egress_policy: null as unknown as string }, false],
    ["non-boolean enabled", { secure_registry: { enabled: "true" as unknown as boolean }, egress_policy: "" }, false],
  ])("%s", (_name, policy, fallback) => {
    const plain = mergeConfigs(jobConfig(), policy);
    const { config, egressFallback } = mergeNamedPolicy(jobConfig(), policy);
    expect(egressFallback).toBe(fallback);
    expect({ ...config, egress_policy: plain.egress_policy }).toStrictEqual(plain);
    expect(config.egress_policy).toBe(fallback ? "audit" : plain.egress_policy);
  });
});

test("mergeNamedPolicy keeps endpoints the job set as inputs", () => {
  const job = { ...jobConfig(), allowed_endpoints: "github.com:443" };
  const { config, egressFallback } = mergeNamedPolicy(job, { ...SR, egress_policy: "", allowed_endpoints: [] });
  expect(egressFallback).toBe(true);
  expect(config).toStrictEqual({ ...jobConfig(), allowed_endpoints: "github.com:443", egress_policy: "audit" });
});

// ==================== path rules from the Policy Store ====================

const pathRulesOnly = {
  mode: "block",
  hosts: [{ host: "github.com", case_sensitive: false, rules: [{ methods: ["POST"], path: "/example-org/", action: "allow" }] }],
};

test("fetchPolicyFromStore keeps a policy that only sets path rules", async () => {
  const response = { allowed_endpoints: [], egress_policy: "", policy_name: "paths", path_rules: pathRulesOnly };
  mockFetch(async () => jsonResponse(200, response));

  const result = await fetchPolicyFromStore("test-owner", "test-repo", "my-api-key", "ci.yml", "12345", "abc-def");
  expect(result).toEqual({ policy: response, secureRegistry: false, policyName: "paths" });
});

test("mergeStorePolicy: path rules only pass the rules and default egress to audit", () => {
  const local = { egress_policy: "block", allowed_endpoints: "", denied_endpoints: "" } as any;
  const { config, egressFallback } = mergeStorePolicy(local, {
    allowed_endpoints: [],
    egress_policy: "",
    path_rules: pathRulesOnly,
  } as any);
  expect(egressFallback).toBe(true);
  expect(config.egress_policy).toBe("audit");
  expect(config.path_rules).toEqual(pathRulesOnly);
});

test("mergeStorePolicy: path rules with an egress mode keep that mode", () => {
  const local = { egress_policy: "audit", allowed_endpoints: "", denied_endpoints: "" } as any;
  const { config, egressFallback } = mergeStorePolicy(local, {
    allowed_endpoints: ["github.com:443"],
    egress_policy: "block",
    path_rules: pathRulesOnly,
  } as any);
  expect(egressFallback).toBe(false);
  expect(config.egress_policy).toBe("block");
  expect(config.allowed_endpoints).toBe("github.com:443");
  expect(config.path_rules).toEqual(pathRulesOnly);
});

test("mergeStorePolicy: a policy without path rules is merged as before", () => {
  const local = { egress_policy: "audit", allowed_endpoints: "", denied_endpoints: "" } as any;
  const { config, egressFallback } = mergeStorePolicy(local, {
    allowed_endpoints: ["github.com:443"],
    egress_policy: "block",
  } as any);
  expect(egressFallback).toBe(false);
  expect(config.egress_policy).toBe("block");
  expect(config.path_rules).toBeUndefined();
});

test("mergeNamedPolicy: a named policy with only path rules defaults egress to audit", () => {
  const local = { egress_policy: "block", allowed_endpoints: "", denied_endpoints: "" } as any;
  const { config, egressFallback } = mergeNamedPolicy(local, {
    allowed_endpoints: [],
    egress_policy: "",
    path_rules: pathRulesOnly,
  } as any);
  expect(egressFallback).toBe(true);
  expect(config.egress_policy).toBe("audit");
  expect(config.path_rules).toEqual(pathRulesOnly);
});

test("mergeNamedPolicy: path rules with an egress mode keep that mode", () => {
  const local = { egress_policy: "audit", allowed_endpoints: "", denied_endpoints: "" } as any;
  const { config, egressFallback } = mergeNamedPolicy(local, {
    allowed_endpoints: [],
    egress_policy: "block",
    path_rules: pathRulesOnly,
  } as any);
  expect(egressFallback).toBe(false);
  expect(config.egress_policy).toBe("block");
});
