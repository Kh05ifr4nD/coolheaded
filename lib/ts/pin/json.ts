import { SUPPORTED_SYSTEMS } from "coolheaded/system/target.ts";
import { writeTextFile } from "coolheaded/core/updateScript.ts";

type PinSystem = (typeof SUPPORTED_SYSTEMS)[number];

const JSON_INDENT = 2;
interface PinJsonConfig {
  readonly binaryVersion?: string;
  readonly npmVendorHash?: string;
  readonly packageHash?: string;
  readonly platformPackageHashes?: Readonly<Partial<Record<PinSystem, string>>>;
  readonly rev?: string;
  readonly version: string;
}

function serializePinJson(config: PinJsonConfig): string {
  const fields = [
    "version",
    "binaryVersion",
    "rev",
    "packageHash",
    "platformPackageHashes",
    ...SUPPORTED_SYSTEMS,
    "npmVendorHash"
  ];
  return `${JSON.stringify(config, fields, JSON_INDENT)}\n`;
}

function writePinJson(path: string, config: PinJsonConfig): ReturnType<typeof writeTextFile> {
  return writeTextFile(path, serializePinJson(config));
}

export { serializePinJson, writePinJson };
