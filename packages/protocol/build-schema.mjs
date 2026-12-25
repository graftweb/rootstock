// Writes the manifest's JSON Schema to schema/rootstock.v1.json, published with the package so that jsDelivr serves
// it at its $id. Runs after tsc (it reads dist).
import { mkdir, writeFile } from "node:fs/promises";
import { manifestSchema } from "./dist/schema.js";

await mkdir(new URL("./schema/", import.meta.url), { recursive: true });
await writeFile(new URL("./schema/rootstock.v1.json", import.meta.url), JSON.stringify(manifestSchema, null, 2) + "\n");
