import {
  UpdateError,
  requestedOrLatestVersion,
  requestedOrNewerPinVersion,
  updateNewerPinVersion
} from "coolheaded/core/updateScript.ts";
import { Effect } from "effect";
import { expectTypeOf } from "bun:test";

interface LatestVersionError extends Error {
  readonly _tag: "LatestVersionError";
}

interface UpdateVersionError extends Error {
  readonly _tag: "UpdateVersionError";
}

function latestVersionError(): LatestVersionError {
  const tag: Readonly<{ _tag: "LatestVersionError" }> = { _tag: "LatestVersionError" };
  return Object.assign(new Error("latest"), tag);
}

function updateVersionError(): UpdateVersionError {
  const tag: Readonly<{ _tag: "UpdateVersionError" }> = { _tag: "UpdateVersionError" };
  return Object.assign(new Error("update"), tag);
}

function latest(): Effect.Effect<string, LatestVersionError> {
  return Effect.fail(latestVersionError());
}

function update(): Effect.Effect<void, UpdateVersionError> {
  return Effect.fail(updateVersionError());
}

const updateError = new UpdateError("pin");
const requestedOrLatest = requestedOrLatestVersion([], latest);
const requestedOrNewer = requestedOrNewerPinVersion([], latest, "pin.json");
const updated = updateNewerPinVersion([], latest, "pin.json", update);
type UpdateErrorType = typeof updateError;
type LatestChannel =
  typeof requestedOrLatest extends Effect.Effect<unknown, infer ErrorChannel>
    ? ErrorChannel
    : never;
type NewerChannel =
  typeof requestedOrNewer extends Effect.Effect<unknown, infer ErrorChannel> ? ErrorChannel : never;
type UpdatedChannel =
  typeof updated extends Effect.Effect<unknown, infer ErrorChannel> ? ErrorChannel : never;

expectTypeOf<typeof requestedOrLatest>().toEqualTypeOf<Effect.Effect<string, LatestVersionError>>();
expectTypeOf<typeof requestedOrNewer>().toEqualTypeOf<
  Effect.Effect<string | undefined, LatestVersionError | UpdateErrorType>
>();
expectTypeOf<typeof updated>().toEqualTypeOf<
  Effect.Effect<void, LatestVersionError | UpdateErrorType | UpdateVersionError>
>();
expectTypeOf<Error extends LatestChannel ? true : false>().toEqualTypeOf<false>();
expectTypeOf<Error extends NewerChannel ? true : false>().toEqualTypeOf<false>();
expectTypeOf<Error extends UpdatedChannel ? true : false>().toEqualTypeOf<false>();
