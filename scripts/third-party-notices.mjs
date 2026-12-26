// Writes THIRD-PARTY-NOTICES.md: the licences of the code that is copied into dist/. The web bundle carries these
// packages; dist/cli carries none (tsup leaves `dependencies` external, installed by npm with their own licences).
// Add a package here when the web app imports a new one. Run: npm run notices
import { readFileSync, writeFileSync } from "node:fs";

const BUNDLED = ["react", "react-dom", "scheduler", "zod", "vite"];
const at = (file) => new URL(`../${file}`, import.meta.url);

const sections = BUNDLED.map((name) => {
  const { version, license } = JSON.parse(readFileSync(at(`node_modules/${name}/package.json`), "utf8"));
  let text;
  if (name === "vite") {
    // only its own helper (module preload) reaches the bundle, not the packages Vite itself is built from
    text = readFileSync(at("node_modules/vite/LICENSE.md"), "utf8").split("# Licenses of bundled dependencies")[0].replace(/^# Vite core license\n/, "");
  } else text = readFileSync(at(`node_modules/${name}/LICENSE`), "utf8");
  return `## ${name} ${version} (${license})\n\n\`\`\`text\n${text.trim()}\n\`\`\`\n`;
});

writeFileSync(at("THIRD-PARTY-NOTICES.md"), `# Third-party notices

Frameback is MIT licensed (see LICENSE). The web interface it ships in \`dist/\` includes code from the projects below,
under their licences.

${sections.join("\n")}`);
