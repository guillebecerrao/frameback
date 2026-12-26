/** Publishing connections (name, provider and key) given by the environment; see `src/server/publish/connections.ts`. */
export const CONNECTION_ENV_PREFIX = "FRAMEBACK_PUBLISH_CONNECTION_";

/** The environment for every process Frameback starts: this one's, without the publishing keys. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !k.toUpperCase().startsWith(CONNECTION_ENV_PREFIX)));
}
