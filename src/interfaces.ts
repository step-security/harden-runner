import { PathRules } from "./path-rules";

export interface Configuration {
  repo: string;
  run_id: string;
  correlation_id: string;
  working_directory: string;
  api_url: string;
  telemetry_url: string;
  allowed_endpoints: string;
  denied_endpoints: string;
  egress_policy: string;
  disable_telemetry: boolean;
  disable_sudo: boolean;
  disable_sudo_and_containers: boolean;
  disable_file_monitoring: boolean;
  is_github_hosted: boolean;
  private: string;
  is_debug: boolean;
  one_time_key: string;
  api_key: string;
  use_policy_store: boolean;
  deploy_on_self_hosted_vm: boolean;
  customer?: string;
  server_name?: string;
  is_ghes: boolean;
  // the Policy Store's path rules, passed to the agent as is
  path_rules?: PathRules;
}

export interface PolicyResponse {
  owner?: string;
  policyName?: string;
  allowed_endpoints?: string[];
  denied_endpoints?: string[];
  disable_sudo?: boolean;
  disable_sudo_and_containers?: boolean;
  disable_file_monitoring?: boolean;
  disable_telemetry?: boolean;
  egress_policy?: string;
  policy_name?: string;
  secure_registry?: { enabled?: boolean };
  path_rules?: PathRules;
}

// policy is null when no policy with egress rules applies.
export interface PolicyStoreResult {
  policy: PolicyResponse | null;
  secureRegistry: boolean;
  policyName: string;
}
