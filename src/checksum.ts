import * as core from "@actions/core";
import * as crypto from "crypto";
import * as fs from "fs";

export const CHECKSUMS = {
  tls: {
    amd64: "f8929cc9bbdfab28add5247c6764d98d21a394743c742b707c0dd1cac12c0101", // v1.10.1
    arm64: "0e7543a9dede2c5eea8f127b3b760e95ef7a8d2a90a561338cde70b3ec170634", // v1.10.1
  },
  non_tls: {
    amd64: "804116410d1a061f68de628c1554aeb5033aa1fb39d8458bc8c14bc4db9d75de", // v0.18.2
    arm64: "c7ca7039e0c4ce062fa6a1e17895975fae9b6f0b76039b3c7bd5f92ce7b6ab50", // v0.18.2
  },
  bravo: {
    amd64: "403b88a7084d38bd8d2288e24612c4576bf1fca033f6f98421fa9470237c4c4e", // v1.10.1
    arm64: "61eee9f1bcf6b4d61ccccdf40bea2650f5fde10a588c832a10778c88bedc1825", // v1.10.1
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
