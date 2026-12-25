// Bundles the platform worker into one ES module, dist/worker.js, for workerd and wrangler.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

export async function bundle(outfile = root + "dist/worker.js") {
  await build({
    entryPoints: [root + "src/index.ts"],
    outfile,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:*", "node:*"],
    sourcemap: true,
    logLevel: "warning",
    alias: { "@graftweb/rootstock-protocol": fileURLToPath(new URL("../../protocol/src/index.ts", import.meta.url)) },
  });
  return outfile;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await bundle(process.argv[2]);
