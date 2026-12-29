import { compare as compareSemvers, valid } from "semver";

type VersionSchemeName = "calendar" | "semver";

interface VersionScheme {
  readonly compare: (left: string, right: string) => number;
  readonly description: string;
  readonly isValid: (version: string) => boolean;
  readonly name: VersionSchemeName;
}

function canonicalSemver(version: string): string | null {
  const buildMetadataIndex = version.indexOf("+");
  const precedenceVersion =
    buildMetadataIndex === -1 ? version : version.slice(0, buildMetadataIndex);

  return valid(version) === precedenceVersion ? version : null;
}

function parseSemver(version: string): string {
  const parsed = canonicalSemver(version);
  if (parsed === null) {
    throw new TypeError(`Invalid SemVer: ${version}`);
  }

  return parsed;
}

function compareVersions(left: string, right: string): number {
  return compareSemvers(parseSemver(left), parseSemver(right));
}

function isSemver(version: string): boolean {
  return canonicalSemver(version) !== null;
}

function calendarDate(version: string): string | null {
  const calendar = version.replace(
    /^0-unstable-(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})$/u,
    "$<year>.$<month>.$<day>"
  );
  if (!/^\d{4}\.\d{2}\.\d{2}$/u.test(calendar)) {
    return null;
  }

  // ISO round-tripping rejects days normalized into the following month.
  const iso = calendar.replaceAll(".", "-");
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso) ? iso : null;
}

function isCalendarVersion(version: string): boolean {
  return calendarDate(version) !== null;
}

function compareCalendarVersions(left: string, right: string): number {
  const first = calendarDate(left);
  const second = calendarDate(right);
  if (first === null || second === null) {
    throw new TypeError(`Invalid calendar version: ${first === null ? left : right}`);
  }
  return Math.sign(first.localeCompare(second));
}

const semverVersionScheme: VersionScheme = {
  compare: compareVersions,
  description: "SemVer",
  isValid: isSemver,
  name: "semver"
};

const calendarVersionScheme: VersionScheme = {
  compare: compareCalendarVersions,
  description: "calendar version",
  isValid: isCalendarVersion,
  name: "calendar"
};

function versionSchemeFromName(name: string | undefined): VersionScheme {
  switch (name) {
    case undefined:
    case "":
    case "semver": {
      return semverVersionScheme;
    }
    case "calendar": {
      return calendarVersionScheme;
    }
    default: {
      throw new TypeError(`Unknown version scheme: ${name}`);
    }
  }
}

export {
  calendarVersionScheme,
  compareCalendarVersions,
  compareVersions,
  isCalendarVersion,
  isSemver,
  semverVersionScheme,
  versionSchemeFromName
};
export type { VersionScheme, VersionSchemeName };
