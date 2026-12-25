// The npm packages a release publishes, in dependency order: a package comes after the ones it depends on.
export const PACKAGES = [
  { dir: "protocol", name: "@graftweb/rootstock-protocol" },
  { dir: "host", name: "@graftweb/rootstock-host" },
  { dir: "worker", name: "@graftweb/rootstock" },
  { dir: "server", name: "@graftweb/rootstock-server" },
  { dir: "graft", name: "@graftweb/rootstock-graft" },
  { dir: "cli", name: "@graftweb/rootstock-cli" },
];

// Workspaces that are never published but depend on the published ones (directories from the repository's root):
// their dependencies on them follow the release's version, so that npm install still resolves them to the workspaces.
export const PRIVATE = ["packages/conformance", "examples"];

// Version constants in the sources (packages/<file>), set to the release's version before the build. None yet.
export const VERSION_CONSTANTS = [];
