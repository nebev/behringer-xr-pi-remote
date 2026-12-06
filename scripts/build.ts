/**
 * Builds standalone release binaries with `bun build --compile`.
 * The web UI (public/) is embedded in each binary, so a release is a single file.
 *
 *   bun run build                 # all targets
 *   bun run build linux-arm64     # just the targets named
 */
import { $, Glob } from "bun";
import { rm, mkdir } from "node:fs/promises";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const buildDir = join(root, "build");

const targets: Record<string, { bunTarget: string; file: string }> = {
    "linux-x64": { bunTarget: "bun-linux-x64", file: "behringer-remote-linux-x64" },
    "linux-arm64": { bunTarget: "bun-linux-arm64", file: "behringer-remote-linux-arm64" }, // Raspberry Pi (64-bit OS)
    "windows-x64": { bunTarget: "bun-windows-x64", file: "behringer-remote-windows-x64.exe" },
    "macos-x64": { bunTarget: "bun-darwin-x64", file: "behringer-remote-macos-x64" },
    "macos-arm64": { bunTarget: "bun-darwin-arm64", file: "behringer-remote-macos-arm64" },
};

const requested = process.argv.slice(2);
const unknown = requested.filter((t) => !targets[t]);
if (unknown.length) {
    console.error(`Unknown target(s): ${unknown.join(", ")}. Choose from: ${Object.keys(targets).join(", ")}`);
    process.exit(1);
}
const selected = requested.length ? requested : Object.keys(targets);

console.log("Removing existing build directory");
await rm(buildDir, { recursive: true, force: true });
await mkdir(buildDir, { recursive: true });

// Generate an entry point that embeds every file in public/ and then starts the server
const files = Array.from(new Glob("**/*").scanSync({ cwd: join(root, "public"), onlyFiles: true })).sort();
const imports = files.map((f, i) => `import f${i} from ${JSON.stringify(relative(buildDir, join(root, "public", f)))} with { type: "file" };`);
const map = files.map((f, i) => `  ${JSON.stringify("/" + f.split("\\").join("/"))}: f${i},`);
await Bun.write(join(buildDir, "assets.ts"), `${imports.join("\n")}\n\n(globalThis as any).__EMBEDDED_ASSETS = {\n${map.join("\n")}\n};\n`);
// Import order matters: assets must be registered before the server starts
await Bun.write(join(buildDir, "entry.ts"), `import "./assets";\nimport "../src/index";\n`);
console.log(`Embedding ${files.length} files from public/`);

for (const name of selected) {
    const { bunTarget, file } = targets[name];
    console.log(`Building ${file}`);
    await $`bun build --compile --minify --target=${bunTarget} ${join(buildDir, "entry.ts")} --outfile ${join(buildDir, file)}`.quiet();
}

await rm(join(buildDir, "assets.ts"));
await rm(join(buildDir, "entry.ts"));
console.log(`Done. Binaries are in ${relative(root, buildDir)}/`);
