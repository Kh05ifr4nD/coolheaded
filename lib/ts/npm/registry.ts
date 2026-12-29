function npmRegistryPackageUrl(packageName: string): string {
  return `https://registry.npmjs.org/${encodeURIComponent(packageName)}`;
}

function npmScopedTarballUrl(
  packageName: string,
  tarballBaseName: string,
  version: string
): string {
  return `https://registry.npmjs.org/${packageName}/-/${tarballBaseName}-${version}.tgz`;
}

export { npmRegistryPackageUrl, npmScopedTarballUrl };
