import type {
  InvalidPackageHashConfigError,
  PackageHashConfig
} from "coolheaded/pin/packageHashConfig.ts";
import type { SriHash, parseSriHash } from "coolheaded/pin/sriHash.ts";
import type { npmHashConfigForSystems, npmHashesForSystems } from "coolheaded/npm/platformHash.ts";
import type { Effect } from "effect";
import type { InvalidNpmMetadataError } from "coolheaded/npm/registry.ts";
import type { SupportedSystem } from "coolheaded/system/target.ts";
import { expectTypeOf } from "bun:test";

type ReadonlyHashes = Readonly<Partial<Record<SupportedSystem, SriHash>>>;
type ReadonlySingleHash = Readonly<{ readonly "aarch64-darwin": SriHash }>;
type NpmHashesEffect = ReturnType<typeof npmHashesForSystems>;
type NpmHashConfigEffect = ReturnType<typeof npmHashConfigForSystems>;

expectTypeOf<"sha256-invalid" extends SriHash ? true : false>().toEqualTypeOf<false>();
expectTypeOf<
  "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" extends SriHash ? true : false
>().toEqualTypeOf<false>();
expectTypeOf<string extends SriHash ? true : false>().toEqualTypeOf<false>();
expectTypeOf<ReturnType<typeof parseSriHash>>().toEqualTypeOf<SriHash>();
expectTypeOf<ReadonlySingleHash extends ReadonlyHashes ? true : false>().toEqualTypeOf<true>();
expectTypeOf<PackageHashConfig>().toEqualTypeOf<{
  readonly binaryVersion?: string;
  readonly platformPackageHashes: ReadonlyHashes;
  readonly version: string;
}>();
expectTypeOf<PackageHashConfig>().not.toBeAny();
expectTypeOf<PackageHashConfig>().not.toBeUnknown();
expectTypeOf<NpmHashesEffect>().toEqualTypeOf<
  Effect.Effect<Record<string, string>, InvalidNpmMetadataError>
>();
expectTypeOf<NpmHashesEffect>().not.toBeAny();
expectTypeOf<NpmHashesEffect>().not.toBeUnknown();
expectTypeOf<NpmHashConfigEffect>().toEqualTypeOf<
  Effect.Effect<PackageHashConfig, InvalidNpmMetadataError | InvalidPackageHashConfigError>
>();
