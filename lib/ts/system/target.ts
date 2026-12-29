import systemConfig from "./targets.json" with { type: "json" };

type SupportedSystem = keyof typeof systemConfig;
type SystemTarget = Readonly<
  (typeof systemConfig)[SupportedSystem] & { readonly system: SupportedSystem }
>;

function isSupportedSystem(value: string): value is SupportedSystem {
  return Object.hasOwn(systemConfig, value);
}

const SUPPORTED_SYSTEMS: readonly SupportedSystem[] = Object.keys(systemConfig).filter(
  (system: string): system is SupportedSystem => isSupportedSystem(system)
);
const SYSTEM_TARGETS: readonly SystemTarget[] = SUPPORTED_SYSTEMS.map((system) => ({
  ...systemConfig[system],
  system
}));

function parsePackageSystems(value: unknown): readonly SupportedSystem[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new TypeError("Package systems must be a non-empty array");
  }

  const values: readonly unknown[] = value;
  const systems: SupportedSystem[] = [];
  for (const system of values) {
    if (typeof system !== "string" || !isSupportedSystem(system)) {
      throw new TypeError(`Unsupported package system: ${String(system)}`);
    }
    if (systems.includes(system)) {
      throw new TypeError(`Duplicate package system: ${system}`);
    }
    systems.push(system);
  }
  return systems;
}

export { SUPPORTED_SYSTEMS, SYSTEM_TARGETS, isSupportedSystem, parsePackageSystems };
export type { SupportedSystem, SystemTarget };
