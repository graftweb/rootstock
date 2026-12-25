// An app with a required secret: deploying it fails until the secret is set.
interface Env {
  API_TOKEN?: string;
}

export default {
  async fetch(_request: Request, env: Env): Promise<Response> {
    return Response.json({ set: typeof env.API_TOKEN === "string", length: env.API_TOKEN?.length ?? 0 });
  },
};
