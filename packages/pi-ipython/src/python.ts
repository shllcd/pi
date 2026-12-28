import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const PYTHON_VERSION = "3.13";
const DEFAULT_PACKAGES = [
  "requests",
  "httpx",
  "pyyaml",
  "tomli",
  "python-dotenv",
  "pandas",
  "numpy",
  "scipy",
  "beautifulsoup4",
  "cloudpickle",
  "lxml",
  "pydantic",
  "tyro",
  "pillow",
] as const;
const MARKER_FILE = ".pi-ipython-bootstrap.json";

export interface PythonEnvironmentOptions {
  readonly agentDir: string;
  readonly override: string | undefined;
  readonly path: string | undefined;
  readonly home: string;
}

interface Marker {
  readonly python: string;
  readonly packages: readonly string[];
}

function packageHash(): string {
  return createHash("sha256")
    .update(JSON.stringify([PYTHON_VERSION, ...DEFAULT_PACKAGES]))
    .digest("hex")
    .slice(0, 16);
}

function venvPython(venvDir: string): string {
  return process.platform === "win32" ? path.join(venvDir, "Scripts", "python.exe") : path.join(venvDir, "bin", "python");
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findUv(pathValue: string | undefined, home: string): Promise<string | undefined> {
  const name = process.platform === "win32" ? "uv.exe" : "uv";
  const dirs = [...new Set([...(pathValue ?? "").split(path.delimiter).filter(Boolean), path.join(home, ".local", "bin")])];
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

function run(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} ${args[0] ?? ""} failed with exit code ${code}\n${stderr.trim()}`));
    });
  });
}

async function hasMarker(venvDir: string, python: string): Promise<boolean> {
  if (!(await isExecutable(python))) return false;
  try {
    const marker = JSON.parse(await readFile(path.join(venvDir, MARKER_FILE), "utf8")) as Partial<Marker>;
    return marker.python === PYTHON_VERSION && JSON.stringify(marker.packages) === JSON.stringify(DEFAULT_PACKAGES);
  } catch {
    return false;
  }
}

export async function resolvePython(options: PythonEnvironmentOptions): Promise<string> {
  if (options.override) return options.override;
  const uv = await findUv(options.path, options.home);
  if (!uv) return "python3";
  const venvDir = path.join(options.agentDir, "pi-ipython", `venv-${PYTHON_VERSION}-${packageHash()}`);
  const python = venvPython(venvDir);
  if (await hasMarker(venvDir, python)) return python;
  await mkdir(path.dirname(venvDir), { recursive: true });
  await run(
    uv,
    ["venv", "--no-config", "--no-project", "--seed", "--allow-existing", "--python", PYTHON_VERSION, venvDir],
    options.agentDir,
  );
  await run(uv, ["pip", "install", "--no-config", "--python", python, ...DEFAULT_PACKAGES], options.agentDir);
  const marker: Marker = { python: PYTHON_VERSION, packages: DEFAULT_PACKAGES };
  await writeFile(path.join(venvDir, MARKER_FILE), `${JSON.stringify(marker)}\n`);
  return python;
}
