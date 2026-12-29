import fs from "node:fs";

// Allow: SIZE_OK — one fail-closed transformation pipeline must evolve atomically with the bundle contract.

/**
 * @typedef {{
 *   readFileSync(file: string, encoding: "utf8"): string,
 *   writeFileSync(file: string, contents: string): void,
 * }} FileSystem
 * @typedef {{ readonly env: Readonly<Record<string, string | undefined>> }} NodeProcess
 */

/** @type {FileSystem} */
const nodeFs = fs;

/**
 * @param {unknown} value
 * @returns {value is NodeProcess}
 */
function isNodeProcess(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const env = Reflect.get(value, "env");
  return env !== null && typeof env === "object" && !Array.isArray(env);
}

/**
 * @param {string} root
 * @param {string} path
 * @returns {string}
 */
function joinPath(root, path) {
  return `${root.replace(/\/$/u, "")}/${path}`;
}

/**
 * @param {string} file
 * @param {string} source
 * @param {string} before
 * @param {string} after
 * @returns {string}
 */
function replaceExactly(file, source, before, after) {
  const first = source.indexOf(before);
  if (first === -1) {
    throw new Error(`${file}: expected runtime fragment is missing`);
  }
  if (source.includes(before, first + before.length)) {
    throw new Error(`${file}: expected one runtime fragment, found multiple`);
  }
  return `${source.slice(0, first)}${after}${source.slice(first + before.length)}`;
}

/**
 * Patch a single top-level function in the published bundle. Scope each
 * change to its caller so unrelated imports and bundler aliases can move.
 * @param {string} file
 * @param {string} source
 * @param {string} name
 * @param {(body: string) => string} transform
 * @returns {string}
 */
function patchFunction(file, source, name, transform) {
  const marker = new RegExp(`^(?:async )?function ${name}\\(`, "gmu");
  const matches = [...source.matchAll(marker)];
  const start = matches[0]?.index;
  if (matches.length !== 1 || start === undefined) {
    throw new Error(`${file}: expected a unique ${name}, found ${matches.length}`);
  }
  const end = source.indexOf("\n}", start);
  if (end === -1) {
    throw new Error(`${file}: missing end of ${name}`);
  }
  const body = source.slice(start, end + 2);
  return source.slice(0, start) + transform(body) + source.slice(end + 2);
}

/**
 * @param {string} file
 * @param {string} source
 * @param {RegExp} pattern
 * @param {string} replacement
 * @returns {string}
 */
function replacePattern(file, source, pattern, replacement) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== 1) {
    throw new Error(`${file}: expected one match for ${pattern.source}, found ${matches.length}`);
  }
  return source.replaceAll(pattern, replacement);
}

/**
 * @param {string} file
 * @param {string} initialSource
 * @returns {string}
 */
function hardenAtomicConfigWriter(file, initialSource) {
  let source = patchFunction(file, initialSource, "writeFileAtomicSync", (body) =>
    replaceExactly(
      file,
      body,
      'temporaryPath, data, { mode, flag: "wx" }',
      'temporaryPath, data, { mode: mode ?? CODEX_CONFIG_MODE, flag: "wx" }'
    )
  );
  source = patchFunction(file, source, "writeCodexConfig", (body) =>
    replaceExactly(
      file,
      body,
      "backup.path, backup.content, { mode: CODEX_CONFIG_MODE }",
      'backup.path, backup.content, { mode: CODEX_CONFIG_MODE, flag: "wx" }'
    )
  );
  source = patchFunction(
    file,
    source,
    "resolveSymlinkTarget",
    () => "function resolveSymlinkTarget(targetPath) { return nixFiles.checkedPath(targetPath); }"
  );
  if (file.endsWith("/bootstrap/dist/cli.js")) {
    return source;
  }
  return patchFunction(file, source, "runCodexInstaller", (body) =>
    replacePattern(
      file,
      body,
      /^ {2}const codexHome = .+;$/gmu,
      `$&
  for (const entry of ["config.toml", "plugins", ".tmp", "agents", "runtime", "bin"])
    nixFiles.checkedPath(codexHome + "/" + entry);`
    )
  );
}

/**
 * @param {string} file
 * @param {string} initialSource
 * @returns {string}
 */
function hardenCleanupConfig(file, initialSource) {
  let source = patchFunction(file, initialSource, "cleanupCodexLightConfigText", (body) => {
    const scoped = replacePattern(
      file,
      body,
      /^ {4}nextConfig = \w+\(nextConfig, \(header\) => header === `marketplaces\.\$\{marketplace\}`\);\n/gmu,
      ""
    );
    return replaceExactly(
      file,
      replaceExactly(
        file,
        scoped,
        "cleanupCodexLightConfigText(config)",
        "cleanupCodexLightConfigText(config, managedAgentNames)"
      ),
      "removeManagedAgentBlocks(nextConfig)",
      "removeManagedAgentBlocks(nextConfig, managedAgentNames)"
    );
  });
  source = replaceExactly(
    file,
    source,
    `return pluginKey !== null && pluginKey.endsWith(\`@\${marketplace}\`);`,
    `return pluginKey === \`omo@\${marketplace}\`;`
  );
  source = replaceExactly(
    file,
    source,
    `return hookKey.slice(0, separator).endsWith(\`@\${marketplace}\`);`,
    `return hookKey.slice(0, separator) === \`omo@\${marketplace}\`;`
  );
  source = patchFunction(file, source, "removeManagedAgentBlocks", (body) => {
    const scoped = replacePattern(
      file,
      body,
      /removeManagedAgentBlocks\(config\) \{\n {2}const managedAgentNames = new Set\(\w+\);/gu,
      "removeManagedAgentBlocks(config, managedAgentNames) {"
    );
    return replaceExactly(
      file,
      scoped,
      `return !section.text.includes(\`config_file = \${JSON.stringify(\`./agents/\${agentName}.toml\`)}\`);`,
      `return !section.text.split("\\n").some(line => line.trim() === \`config_file = \${JSON.stringify(\`./agents/\${agentName}.toml\`)}\`);`
    );
  });
  source = patchFunction(file, source, "cleanupCodexConfig", (body) => {
    const timestamp = /\b(?<format>formatBackupTimestamp\d*)\(now\?\.\(\) \?\? new Date\b/u.exec(
      body
    )?.groups?.format;
    if (timestamp === undefined) {
      throw new Error(`${file}: missing backup timestamp formatter`);
    }
    return `function cleanupCodexConfig(codexHome, configPath, now, agents, options) {
  const names = new Set([...agents.keys()].map(file => nixFiles.agentName(file)));
  return nixFiles.cleanupConfig(codexHome, configPath,
    original => cleanupCodexLightConfigText(
      options.ownsDefaultRole ? withoutDefaultAgentRole(original) : original, names),
    () => ${timestamp}(now?.() ?? new Date()));
}`;
  });
  return replaceExactly(
    file,
    source,
    "await cleanupCodexConfig(configPath, input.now, {",
    "cleanupCodexConfig(codexHome, configPath, input.now, agentPaths, {"
  );
}

/**
 * @param {string} file
 * @param {string} source
 * @returns {string}
 */
function scopeMarketplace(file, source) {
  const scoped = replaceExactly(
    file,
    source,
    '(codexHome, "plugins", "cache", "sisyphuslabs")',
    '(codexHome, "plugins", "cache", "sisyphuslabs", "omo")'
  );
  return replaceExactly(
    file,
    scoped,
    '(codexHome, ".tmp", "marketplaces", "sisyphuslabs")',
    '(codexHome, ".tmp", "marketplaces", "sisyphuslabs", "plugins", "omo")'
  );
}

/**
 * @param {string} file
 * @param {string} initialSource
 * @returns {string}
 */
function hardenCleanup(file, initialSource) {
  let source = hardenCleanupConfig(file, initialSource);
  source = replaceExactly(
    file,
    source,
    "const defaultRoleOwner = atRoot ?",
    `nixFiles.checkedPath(codexHome + "/agents/.lazycodex-default.sha256", codexHome);
  const defaultRoleOwner = atRoot ?`
  );
  for (const name of ["validateManagedCleanupTarget", "managedGlobalStatePaths"]) {
    source = patchFunction(file, source, name, (body) => scopeMarketplace(file, body));
  }
  source = patchFunction(file, source, "removeManagedPathBestEffort", (body) => {
    const guarded = replacePattern(
      file,
      body,
      /const skip = validateManagedCleanupTarget\(\{ codexHome: seams\.codexHome, (?<target>\w+) \}\);/gu,
      'const skip = validateManagedCleanupTarget({ codexHome: seams.codexHome, $<target> }) ?? (nixFiles.safePath(seams.codexHome, $<target>) ? null : skipped($<target>, "unsafe cleanup path"));'
    );
    return replacePattern(
      file,
      guarded,
      /const removedOnRetry = await attemptRemove\((?<target>\w+)\);/gu,
      "const removedOnRetry = nixFiles.safePath(seams.codexHome, $<target>) && await attemptRemove($<target>);"
    );
  });
  source = patchFunction(file, source, "collectInstalledAgentPaths", (body) => {
    const scoped = replacePattern(
      file,
      body,
      /if \(await (?<target>\w+)\(versionRoot\)\)/gu,
      "if (nixFiles.safePath(codexHome, versionRoot) && await $<target>(versionRoot))"
    );
    return replacePattern(
      file,
      scoped,
      / {2}const paths = new Set[\s\S]+$/gu,
      `  const owned = new Map();
  for (const manifest of manifestPaths) {
    for (const [file, hash] of nixFiles.ownedAgents(codexHome, manifest))
      owned.set(file, hash);
  }
  return owned;
}`
    );
  });
  for (const name of [
    "readManagedAgentPathsFromConfig",
    "readInstalledAgentManifest",
    "isSafeManagedAgentPath",
    "removeManifestListedAgentLinks"
  ]) {
    source = patchFunction(file, source, name, () => "");
  }
  return replaceExactly(
    file,
    source,
    "await removeManifestListedAgentLinks(codexHome, agentPaths.filter((path) => path !== defaultRole))",
    "nixFiles.removeOwnedAgents(codexHome, agentPaths)"
  );
}

/** @type {unknown} */
const processCandidate = Reflect.get(globalThis, "process");
if (!isNodeProcess(processCandidate)) {
  throw new TypeError("missing Node process environment");
}
const packageRoot = processCandidate.env.LAZYCODEX_PACKAGE_ROOT;
if (packageRoot === undefined || packageRoot.length === 0) {
  throw new Error("missing LAZYCODEX_PACKAGE_ROOT");
}

const managedFiles = processCandidate.env.LAZYCODEX_MANAGED_FILES;
if (typeof managedFiles !== "string" || managedFiles.length === 0) {
  throw new Error("missing managed files module");
}

for (const bundle of [
  "dist/cli-node/index.js",
  "dist/cli/index.js",
  "packages/omo-codex/scripts/install-dist/install-local.mjs",
  "packages/omo-codex/plugin/components/bootstrap/dist/cli.js"
]) {
  const file = joinPath(packageRoot, bundle);
  const original = nodeFs.readFileSync(file, "utf8");
  let source = hardenAtomicConfigWriter(file, original);
  source = patchFunction(file, source, "writeManifest", (body) =>
    replaceExactly(
      file,
      body,
      "const payload = { agents: [...agentPaths].sort() };",
      "const payload = { agents: [...agentPaths].sort(), nixAgentHashes: nixFiles.agentHashes(agentPaths) };"
    )
  );
  if (bundle.startsWith("dist/")) {
    source = hardenCleanup(file, source);
  }
  nodeFs.writeFileSync(
    file,
    `${source}\nimport * as nixFiles from ${JSON.stringify(managedFiles)};\n`
  );
}
