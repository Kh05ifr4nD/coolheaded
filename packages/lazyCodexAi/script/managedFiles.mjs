import crypto from "node:crypto";
import nodeFs from "node:fs";
import nodePath from "node:path";

/**
 * @typedef {{isFile(): boolean, isDirectory(): boolean, isSymbolicLink(): boolean}} Stats
 * @typedef {{flag: string, mode: number}} WriteOptions
 * @typedef {{update(text: string): Hash, digest(encoding: "hex"): string}} Hash
 * @type {{
 *   constants: {O_NOFOLLOW: number, O_NONBLOCK: number},
 *   lstatSync(file: string, options: {throwIfNoEntry: false}): Stats | undefined,
 *   fstatSync(fd: number): Stats,
 *   openSync(file: string, flags: number): number,
 *   readFileSync(fd: number, encoding: "utf8"): string,
 *   closeSync(fd: number): void,
 *   readdirSync(dir: string, options: {withFileTypes: true}): {name: string, isDirectory(): boolean}[],
 *   writeFileSync(file: string, text: string, options: WriteOptions): void,
 *   renameSync(from: string, to: string): void,
 *   unlinkSync(file: string): void,
 * }}
 */
const fs = nodeFs;
/** @type {{sep: string, join(...parts: string[]): string, dirname(file: string): string, basename(file: string, suffix?: string): string, relative(from: string, to: string): string, isAbsolute(file: string): boolean}} */
const path = nodePath;
/** @type {{createHash(algorithm: "sha256"): Hash}} */
const nodeCrypto = crypto;
const privateMode = 0o600;

/** @param {string} root @param {string} target @returns {boolean} */
function safePath(root, target) {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
    return false;
  }
  let current = root;
  for (const segment of ["", ...relative.split(path.sep)]) {
    current = path.join(current, segment);
    const stats = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stats === undefined) {
      return true;
    }
    if (stats.isSymbolicLink() || (current !== target && !stats.isDirectory())) {
      return false;
    }
  }
  return true;
}

/** @param {string} file @param {string} [root] @returns {string} */
function checkedPath(file, root = path.dirname(file)) {
  if (!safePath(root, file)) {
    throw new Error(`Refusing unsafe Codex path: ${file}`);
  }
  return file;
}

/** @param {string} file @param {{skipSpecial?: boolean}} options @returns {string | null} */
function regularText(file, { skipSpecial = false } = {}) {
  try {
    const descriptor = fs.openSync(file, fs.constants.O_NOFOLLOW + fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(descriptor).isFile()) {
        if (skipSpecial) {
          return null;
        }
        throw new Error(`Expected a regular file: ${file}`);
      }
      return fs.readFileSync(descriptor, "utf8");
    } finally {
      fs.closeSync(descriptor);
    }
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : null;
    if (
      code === "ENOENT" ||
      (skipSpecial && (code === "EISDIR" || code === "ENXIO" || code === "ELOOP"))
    ) {
      return null;
    }
    throw error;
  }
}

/** @param {string} file @returns {string | null} */
function digest(file) {
  const contents = regularText(file, { skipSpecial: true });
  return contents === null ? null : nodeCrypto.createHash("sha256").update(contents).digest("hex");
}

/** @param {readonly string[]} agents @returns {Record<string, string>} */
function agentHashes(agents) {
  return Object.fromEntries(
    agents.map((file) => {
      const hash = digest(file);
      if (hash === null) {
        throw new Error(`Cannot record installed agent: ${file}`);
      }
      /** @type {[string, string]} */
      const entry = [path.basename(file), hash];
      return entry;
    })
  );
}

/**
 * Old manifests recorded paths only. Match the original template before adopting a file.
 * @param {string} root
 * @param {string} name
 * @returns {string | null}
 */
function legacyDigest(root, name) {
  const components = path.join(root, "components");
  if (fs.lstatSync(components, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return null;
  }
  for (const component of fs.readdirSync(components, { withFileTypes: true })) {
    const template = path.join(components, component.name, "agents", name);
    if (component.isDirectory() && safePath(components, template)) {
      const hash = digest(template);
      if (hash !== null) {
        return hash;
      }
    }
  }
  return null;
}

/**
 * @param {string} home
 * @param {string} manifest
 * @returns {Map<string, string>}
 */
function ownedAgents(home, manifest) {
  const owned = new Map();
  if (!safePath(home, manifest)) {
    return owned;
  }
  const text = regularText(manifest);
  if (text === null) {
    return owned;
  }
  const receipt = JSON.parse(text);
  if (!Array.isArray(receipt?.agents)) {
    return owned;
  }
  const directory = path.join(home, "agents");
  for (const file of receipt.agents) {
    if (
      typeof file === "string" &&
      file.endsWith(".toml") &&
      // The installer tracks its generated default role separately by receipt.
      file !== path.join(directory, "default.toml") &&
      file === path.join(directory, path.basename(file)) &&
      safePath(home, file)
    ) {
      const name = path.basename(file);
      const expected =
        receipt.nixAgentHashes === undefined
          ? legacyDigest(path.dirname(manifest), name)
          : receipt.nixAgentHashes?.[name];
      if (typeof expected === "string" && expected === digest(file)) {
        owned.set(file, expected);
      }
    }
  }
  return owned;
}

/**
 * @param {string} home
 * @param {ReadonlyMap<string, string>} owned
 * @returns {{removed: string[], skipped: string[]}}
 */
function removeOwnedAgents(home, owned) {
  const removed = [];
  const skipped = [];
  for (const [file, hash] of owned) {
    if (!safePath(home, file) || digest(file) !== hash) {
      skipped.push(file);
    } else {
      fs.unlinkSync(file);
      removed.push(file);
    }
  }
  return { removed, skipped };
}

/**
 * @param {string} home
 * @param {string} file
 * @param {(text: string) => string} transform
 * @param {() => string} timestamp
 * @returns {{changed: boolean, backupPath?: string}}
 */
function cleanupConfig(home, file, transform, timestamp) {
  if (!safePath(home, file)) {
    throw new Error(`Refusing unsafe Codex config path: ${file}`);
  }
  const original = regularText(file);
  if (original === null) {
    return { changed: false };
  }
  const next = transform(original);
  if (next === original) {
    return { changed: false };
  }
  const backupPath = `${file}.backup-${timestamp()}`;
  const temporaryPath = `${file}.tmp-${process.pid}-${Date.now()}`;
  const exclusive = { flag: "wx", mode: privateMode };
  fs.writeFileSync(backupPath, original, exclusive);
  fs.writeFileSync(temporaryPath, `${next.trimEnd()}\n`, exclusive);
  try {
    fs.renameSync(temporaryPath, file);
  } catch (error) {
    fs.unlinkSync(temporaryPath);
    throw error;
  }
  return { backupPath, changed: true };
}

/** @param {string} file @returns {string} */
function agentName(file) {
  return path.basename(file, ".toml");
}

export {
  agentHashes,
  agentName,
  checkedPath,
  cleanupConfig,
  ownedAgents,
  removeOwnedAgents,
  safePath
};
