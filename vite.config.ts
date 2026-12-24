import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
// @ts-expect-error JS helper alongside the TS vite config
import { publishPagesShell } from "./scripts/pages-shell.mjs";


/** Version choisie dans package.json, affichée dans « À propos ». */
const appVersion: string = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
).version;

/** Hash court du dernier commit : GITHUB_SHA en CI, sinon git, sinon "dev". */
function gitCommit(): string {
  const fromEnv = process.env.GITHUB_SHA?.slice(0, 7);
  if (fromEnv) return fromEnv;
  try {
    return execSync("git rev-parse --short HEAD", { encoding: "utf8" }).trim() || "dev";
  } catch {
    return "dev";
  }
}

/** Date du build (JJ/MM/AAAA, heure du Luxembourg), affichée dans « À propos ». */
const buildDate = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Luxembourg",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
}).format(new Date());

/**
 * GitHub Pages project sites are served under `/<repo>/`. Vite wants a trailing
 * slash. An empty BASE_PATH (user site or custom domain) stays at the origin.
 */
function pagesBasePath(): string {
  const raw = process.env.BASE_PATH === undefined ? "/vis-a-vis/" : process.env.BASE_PATH.trim();
  if (raw === "" || raw === "/") return "/";
  const withLead = raw.startsWith("/") ? raw : `/${raw}`;
  return withLead.endsWith("/") ? withLead : `${withLead}/`;
}

// `--mode pages` emits a static client (`dist/client`) for GitHub Pages.
// Every production build is prerendered HTML. There is no server deploy.
export default defineConfig(({ command, mode }) => {
  if (mode === "pages") process.env.PAGES = "true";
  const isPages = process.env.PAGES === "true";

  return {
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
      __GIT_COMMIT__: JSON.stringify(gitCommit()),
      __BUILD_DATE__: JSON.stringify(buildDate),
    },
    base: isPages ? pagesBasePath() : "/",
    server: {
      host: "0.0.0.0",
      port: 8080,
      strictPort: true,
    },
    preview: {
      host: "127.0.0.1",
      port: 8081,
      strictPort: true,
    },
    resolve: { tsconfigPaths: true },
    optimizeDeps: {
      exclude: ["@huggingface/transformers", "onnxruntime-web"],
    },
    ssr: {
      external: ["@huggingface/transformers", "onnxruntime-node", "onnxruntime-web", "sharp"],
    },
    plugins: [
      tailwindcss(),
      tanstackStart(
        command === "build"
          ? {
              // Static HTML only. publishPagesShell copies index.html to 404.html
              // for GitHub Pages.
              prerender: {
                enabled: true,
                crawlLinks: false,
                autoStaticPathsDiscovery: true,
                ...(isPages ? { onSuccess: () => publishPagesShell() } : {}),
              },
            }
          : {},
      ),
      viteReact(),
    ],
  };
});
