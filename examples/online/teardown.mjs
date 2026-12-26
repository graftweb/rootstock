// Deletes the tenant that setup.mjs registered (its apps and their data with it).
//
//   ROOTSTOCK_OPERATOR_KEY=<key> ROOTSTOCK_ONLINE_STATE=<file> node online/teardown.mjs
import { createOperatorClient } from "@graftweb/rootstock-host";
import { readFile, rm } from "node:fs/promises";

const stateFile = process.env.ROOTSTOCK_ONLINE_STATE;
const operatorKey = process.env.ROOTSTOCK_OPERATOR_KEY;
if (!stateFile || !operatorKey) {
  console.error("ROOTSTOCK_ONLINE_STATE and ROOTSTOCK_OPERATOR_KEY are needed");
  process.exit(2);
}
let state;
try {
  state = JSON.parse(await readFile(stateFile, "utf8"));
} catch {
  console.log("no state file: nothing to delete");
  process.exit(0);
}
const operator = createOperatorClient({ url: state.url, operatorKey });
for (let i = 1; ; i++) {
  try {
    await operator.deleteTenant(state.tenant);
    console.log("deleted tenant " + state.tenant);
    break;
  } catch (e) {
    if (e?.code === "E_NOT_FOUND") {
      console.log("tenant " + state.tenant + " does not exist");
      break;
    }
    // As in setup.mjs: a server that still runs the previous version does not know the operator key.
    if (e?.code !== "E_UNAUTHENTICATED" || i === 15) throw e;
    await new Promise((r) => setTimeout(r, 2000));
  }
}
await rm(stateFile, { force: true });
