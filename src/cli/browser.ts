import open from "open";
import { childEnv } from "../core/index.js";

/** Opens the page in the browser. Call it once the server has started (it has its copy of the connections by then). */
export async function openBrowser(url: string): Promise<void> {
  // `open` passes on this process's environment and takes no other, so the publishing keys leave it
  const kept = childEnv();
  for (const k of Object.keys(process.env)) if (!(k in kept)) delete process.env[k];
  try {
    await open(url);
  } catch (e) {
    console.error(`frameback: could not open a browser (${(e as Error).message}); open the URL above manually`);
  }
}
