/*
 * The Rootstock plugin for Vite: vite build also builds the app's backend, so that one build gives the .graft (from
 * Graft's plugin) and the .rootstock, side by side. Use it with Graft's: plugins: [graft(), rootstock()].
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { Plugin, ResolvedConfig } from "vite";
import { PACKAGE_EXTENSION } from "@graftweb/rootstock-protocol";
import { build } from "./build.js";
import { CliError, formatIssues } from "./report.js";

export interface RootstockPluginOptions {
  /** The backend's directory, with rootstock.json: relative to the Vite root. Default: the root. */
  dir?: string;
  /** The worker entry, relative to dir. Default: as rootstock build finds it. */
  entry?: string;
  /** Where to write the .rootstock, relative to the Vite root, or false. Default: next to outDir, as Graft's .graft. */
  out?: string | false;
  minify?: boolean;
  /** Append an inline source map to the worker. Default true. */
  sourcemap?: boolean;
  /** Pack the backend's source under source/ and record it in provenance, as rootstock build --source. Default false. */
  source?: boolean;
}

/** graft.json as Graft's plugin wrote it into outDir, if it did. */
async function builtGraftManifest(outDir: string): Promise<{ id?: unknown; version?: unknown } | undefined> {
  const file = join(outDir, "graft.json");
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(await readFile(file, "utf8")) as { id?: unknown; version?: unknown };
  } catch {
    return undefined;
  }
}

export default function rootstock(options: RootstockPluginOptions = {}): Plugin {
  let config: ResolvedConfig;
  return {
    name: "rootstock",
    apply: "build",
    configResolved(c) {
      config = c;
    },
    // After Graft's plugin, which writes graft.json and the .graft when the bundle closes.
    closeBundle: {
      order: "post",
      sequential: true,
      async handler() {
        if (config.build.ssr) return;
        const dir = resolve(config.root, options.dir ?? ".");
        const outDir = resolve(config.root, config.build.outDir);
        try {
          const r = await build({
            dir,
            ...(options.entry ? { entry: options.entry } : {}),
            write: false,
            minify: options.minify ?? false,
            sourcemap: options.sourcemap ?? true,
            source: options.source ?? false,
          });
          if (r.issues.length) config.logger.warn(formatIssues(r.issues));
          const front = await builtGraftManifest(outDir);
          if (front && (front.id !== r.manifest.id || front.version !== r.manifest.version)) {
            config.logger.warn("[rootstock] graft.json is " + String(front.id) + "@" + String(front.version) + " and rootstock.json " + r.manifest.id + "@" + r.manifest.version + ": a front end and its backend share one id, and usually one version.");
          }
          if (options.out === false) return;
          const file = options.out ? resolve(config.root, options.out) : join(dirname(outDir), r.manifest.id + "-" + r.manifest.version + PACKAGE_EXTENSION);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, r.zip);
          config.logger.info("[rootstock] " + basename(file) + ": " + r.manifest.id + "@" + r.manifest.version + ", digest " + r.digest + ", " + r.files.size + " files, " + r.zip.byteLength + " bytes");
        } catch (e) {
          if (e instanceof CliError) this.error("[rootstock] " + e.message + (e.issues.length ? "\n" + formatIssues(e.issues) : "") + (e.hint ? "\n" + e.hint : ""));
          throw e;
        }
      },
    },
  };
}
