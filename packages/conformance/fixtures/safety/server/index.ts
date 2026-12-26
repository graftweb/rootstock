// An app for the deployment safety net. The suite deploys it with vars.MODE: "ok", "unhealthy"
// (its smoke check fails) or "failing" (its requests fail, so a canary of it is rolled back).
// Like the other fixtures it takes the health event on the wire, as POST EVENTS_PATH + "health".
import { EVENTS_PATH, type HealthEvent, type RootstockPlatform } from "@graftweb/rootstock-protocol";

interface Env {
  MODE: string;
  RS: RootstockPlatform;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (new URL(request.url).pathname === EVENTS_PATH + "health") {
      const event = (await request.json()) as HealthEvent;
      if (event.deployment !== env.RS.deployment.id) return new Response("checked the wrong deployment", { status: 500 });
      return env.MODE === "unhealthy" ? new Response("not ready", { status: 503 }) : new Response(null, { status: 204 });
    }
    if (env.MODE === "failing") return new Response("failing on purpose", { status: 500 });
    return Response.json({ version: env.RS.deployment.version });
  },
};
