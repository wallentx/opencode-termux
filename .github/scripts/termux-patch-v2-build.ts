#!/usr/bin/env bun

import { $ } from "bun"
import { createHash } from "node:crypto"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

const root = path.resolve(process.argv[2] ?? ".")
const buildFile = path.join(root, "packages/cli/script/build.ts")
const marker = "opencode-termux-v2-android"
let source = await readFile(buildFile, "utf8")

const irohCache = ".cache/iroh-android"
const irohBinding = "@number0/iroh-android-arm64"
const lock = Bun.JSONC.parse(await readFile(path.join(root, "bun.lock"), "utf8"))
if (source.includes('name: "iroh-binding"')) {
  await stageNativePackage("@number0/iroh", irohBinding, irohCache, "android")
  if (!source.includes(`${irohCache}/node_modules/${irohBinding}`)) {
    replace(
      "  const irohPackage =\n",
      `  const irohPackage = item.os === "android" ? path.join(dir, "${irohCache}/node_modules/${irohBinding}") :\n`,
    )
  }
}

// The persistent terminal is a separate process. Embed the locked static
// arm64 executable through upstream's asset loader, which verifies its digest
// whenever it materializes the helper in the private runtime directory.
const binding = "@opencode/pty-linux-arm64-musl"
const cache = ".cache/pty-android"
const version = await stageNativePackage("@opencode/pty", binding, cache, "linux", "musl")
const helper = path.join(root, "packages/cli", cache, "node_modules", binding, "bin/opencode-pty")
const elf = await $`readelf -h -l -d ${helper}`.text()
if (!/Machine:\s+AArch64/.test(elf) || /\b(INTERP|NEEDED)\b/.test(elf)) {
  throw new Error("Expected an Android-compatible static AArch64 opencode-pty")
}
const asset = {
  source: helper,
  version,
  sha256: createHash("sha256")
    .update(await readFile(helper))
    .digest("hex"),
}
const resolvePty = "  const opencodePty = await resolveOpencodePty({"
if (!source.includes('const opencodePty = item.os === "android"')) {
  replace(
    resolvePty,
    `  const opencodePty = item.os === "android" ? ${JSON.stringify(asset)} : await resolveOpencodePty({`,
  )
} else if (!source.includes(JSON.stringify(asset))) {
  throw new Error("The staged PTY helper differs from the patched build. Use a fresh checkout.")
}

// Direct /api/pty sessions use Bun.Terminal. Resolve the adapter only for the
// Android target so that builds for other platforms retain upstream's backend.
const plugin = '    name: "opencode-pty-binary",\n    setup(build) {'
if (!source.includes('from "./pty.android"')) {
  replace(
    plugin,
    `${plugin}
      if (item.os === "android") {
        build.onLoad({ filter: /pty[/\\\\]pty\\.bun\\.ts$/ }, () => ({
          loader: "js",
          contents: 'export { spawn } from "./pty.android"',
        }))
      }`,
  )
}
await copyFile(
  path.join(import.meta.dirname, "termux-v2-pty.bun.ts"),
  path.join(root, "packages/core/src/pty/pty.android.ts"),
)

const daemon = path.join(root, "packages/core/src/persistent-pty/daemon.ts")
const transport = await readFile(daemon, "utf8")
const spawn = 'const child = spawn(executable, ["daemon", "--runtime-dir", root, "--name", id], {'
const withSocketDir = `${spawn}
            // Android lacks /tmp and the daemon appends a UID and socket name.
            env: process.platform === "android" ? {
              ...process.env,
              OPENCODE_PTY_SOCKET_DIR: process.env.OPENCODE_PTY_SOCKET_DIR ||
                path.join(process.env.PREFIX || "/data/data/com.termux/files/usr", "tmp"),
            } : undefined,`
if (!transport.includes(withSocketDir)) {
  if (transport.split(spawn).length !== 2) throw new Error("Unexpected persistent PTY daemon spawn")
  await writeFile(
    daemon,
    transport.replace(spawn, () => withSocketDir),
  )
}

if (source.includes(marker)) {
  // A checkout patched by the previous version may still need the Iroh path.
  await writeFile(buildFile, source)
  console.log(`V2 Android build patch already applied to ${buildFile}`)
  process.exit(0)
}

function replace(before: string, after: string) {
  const matches = source.split(before).length - 1
  if (matches !== 1) throw new Error(`Expected one V2 build match, found ${matches}: ${before.slice(0, 80)}`)
  source = source.replace(before, () => after)
}

replace(
  `const allTargets: {
  os: string
  arch: "arm64" | "x64"
  abi?: "musl"
  avx2?: false
}[] = [`,
  `const allTargets: {
  os: string
  arch: "arm64" | "x64"
  abi?: "musl"
  avx2?: false
}[] = [
  // ${marker}
  { os: "android", arch: "arm64" },`,
)

replace(
  `  const parcelWatcherPackage = \`@parcel/watcher-\${item.os}-\${item.arch}\${item.os === "linux" ? \`-\${item.abi ?? "glibc"}\` : ""}\`
  const parcelWatcherPlugin: BunPlugin = {
    name: "parcel-watcher-binding",
    setup(build) {
      build.onLoad({ filter: /filesystem[/\\\\]watcher-binding\\.ts$/ }, () => ({
        contents: \`export default () => require(\${JSON.stringify(parcelWatcherPackage)})\`,
        loader: "js",
      }))
    },
  }`,
  `  const parcelWatcherPackage =
    item.os === "android"
      ? undefined
      : \`@parcel/watcher-\${item.os}-\${item.arch}\${item.os === "linux" ? \`-\${item.abi ?? "glibc"}\` : ""}\`
  const parcelWatcherPlugin: BunPlugin = {
    name: "parcel-watcher-binding",
    setup(build) {
      build.onLoad({ filter: /filesystem[/\\\\]watcher-binding\\.ts$/ }, () => ({
        contents: parcelWatcherPackage
          ? \`export default () => require(\${JSON.stringify(parcelWatcherPackage)})\`
          : "export default () => undefined",
        loader: "js",
      }))
    },
  }`,
)

replace(
  `  const executablePath = await compileExecutable(item)
  console.log(\`building \${name}\`)`,
  `  const executablePath =
    item.os === "android" ? process.env.OPENCODE_ANDROID_BUN : await compileExecutable(item)
  if (item.os === "android" && !executablePath) throw new Error("OPENCODE_ANDROID_BUN is required")
  console.log(\`building \${name}\`)`,
)

replace(
  `    tsconfig: "./tsconfig.json",`,
  `    tsconfig: "./tsconfig.json",
    conditions: item.os === "android" ? ["android", "bun", "node"] : ["bun", "node"],`,
)

await writeFile(buildFile, source)
await copyFile(
  path.resolve(import.meta.dirname, "termux-v2-opentui-android.ts"),
  path.join(root, "packages/cli/script/opentui-android.ts"),
)
console.log(`Applied V2 Android build patch to ${buildFile}`)

// Linux host installs omit cross-target optional dependencies. Give Bun a
// one-package frozen lockfile using the version and digest selected upstream.
async function stageNativePackage(parent: string, name: string, cache: string, os: string, libc?: string) {
  const version = lock.packages[parent]?.[2]?.optionalDependencies?.[name]
  const entry = lock.packages[name]
  if (
    !version ||
    entry?.[0] !== name + "@" + version ||
    entry[2]?.os !== os ||
    entry[2]?.cpu !== "arm64" ||
    entry[2]?.libc !== libc ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry[3])
  ) {
    throw new Error(`Missing exact native package or integrity in bun.lock: ${name}`)
  }

  const directory = path.join(root, "packages/cli", cache)
  const manifest = { name: "opencode-android-native", dependencies: { [name]: version } }
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, "package.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(directory, "bun.lock"),
    JSON.stringify({
      lockfileVersion: lock.lockfileVersion,
      configVersion: lock.configVersion,
      workspaces: { "": manifest },
      packages: { [name]: entry },
    }),
  )
  const flags = libc ? [`--libc=${libc}`] : []
  await $`bun install --os=${os} --cpu=arm64 ${flags} --frozen-lockfile --ignore-scripts`.cwd(directory)
  return version
}
