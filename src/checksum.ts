import * as core from "@actions/core";
import * as crypto from "crypto";
import * as fs from "fs";

export const CHECKSUMS = {
  tls: {
    amd64: "1a013617b57c6c455658f6e4f7ce74599a1d843cbd015a0a6276f415eedfedac", // v1.10.2
    arm64: "a4b3116b37e512d4e435e435efa6e7cbeb202be463e4c47bcbdc48e2302740d7", // v1.10.2
  },
  non_tls: {
    amd64: "804116410d1a061f68de628c1554aeb5033aa1fb39d8458bc8c14bc4db9d75de", // v0.18.2
    arm64: "c7ca7039e0c4ce062fa6a1e17895975fae9b6f0b76039b3c7bd5f92ce7b6ab50", // v0.18.2
  },
  bravo: {
    amd64: "3e50e7ddb7c45678607987a1871d2e87eae76e1d734a82866116dd4d0f34396b", // v1.10.2
    arm64: "d94dde8533b5be36a70bcb0da7c7560ac2d9ae1b383e0374d6759e368f7b4d25", // v1.10.2
  },
  darwin: "0e0964799818e8a63cf785bb00d70c3b1eeb9d0d0bfbcace364be7a469ee13aa", // v0.0.9
  windows: {
    amd64: "1fada923697ec6bcfd64ac29f0751fe92861d269de073af4aa79b5bf6e2b4071", // v1.0.10
  },
};

// verifyChecksum returns true if checksum is valid
export function verifyChecksum(
  downloadPath: string,
  isTLS: boolean,
  variant: string,
  platform: string,
  agentType: "default" | "bravo" = "default"
) {
  const fileBuffer: Buffer = fs.readFileSync(downloadPath);
  const checksum: string = crypto
    .createHash("sha256")
    .update(fileBuffer)
    .digest("hex"); // checksum of downloaded file

  let expectedChecksum: string = "";

  switch (platform) {
    case "linux":
      if (agentType === "bravo") {
        expectedChecksum = CHECKSUMS["bravo"][variant];
      } else {
        expectedChecksum = isTLS
          ? CHECKSUMS["tls"][variant]
          : CHECKSUMS["non_tls"][variant];
      }
      break;
    case "darwin":
      expectedChecksum = CHECKSUMS["darwin"];
      break;
    case "win32":
      expectedChecksum = CHECKSUMS["windows"][variant];
      break;
    default:
      console.log(`Unsupported platform: ${platform}`);
      return false;
  }

  if (checksum !== expectedChecksum) {
    core.setFailed(
      `❌ Checksum verification failed, expected ${expectedChecksum} instead got ${checksum}`
    );
    return false;
  }

  core.info(`✅ Checksum verification passed. checksum=${checksum}`);
  return true;
}
