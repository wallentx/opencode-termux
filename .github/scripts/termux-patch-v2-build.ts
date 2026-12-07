#!/usr/bin/env bun

import { $ } from "bun"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

const root = path.resolve(process.argv[2] ?? ".")
const buildFile = path.join(root, "packages/cli/script/build.ts")
const marker = "opencode-termux-v2-android"
let source = await readFile(buildFile, "utf8")

const irohCache = ".cache/iroh-android"
const irohBinding = "@number0/iroh-android-arm64"
if (source.includes('name: "iroh-binding"')) {
  await stageAndroidIroh()
  if (!source.includes(`${irohCache}/node_modules/${irohBinding}`)) {
    replace(
      "  const irohPackage =\n",
      `  const irohPackage = item.os === "android" ? path.join(dir, "${irohCache}/node_modules/${irohBinding}") :\n`,
    )
  }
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

// Linux installs omit this platform-specific optional dependency. Give Bun a
// one-package frozen lockfile using the version and digest selected upstream.
async function stageAndroidIroh() {
  const lock = Bun.JSONC.parse(await readFile(path.join(root, "bun.lock"), "utf8"))
  const version = lock.packages["@number0/iroh"]?.[2]?.optionalDependencies?.[irohBinding]
  const entry = lock.packages[irohBinding]
  if (
    !version ||
    entry?.[0] !== irohBinding + "@" + version ||
    entry[2]?.os !== "android" ||
    entry[2]?.cpu !== "arm64" ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry[3])
  ) {
    throw new Error(`Missing exact Android Iroh binding or integrity in bun.lock: ${irohBinding}`)
  }

  const directory = path.join(root, "packages/cli", irohCache)
  const manifest = { name: "opencode-android-iroh", dependencies: { [irohBinding]: version } }
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, "package.json"), JSON.stringify(manifest))
  await writeFile(
    path.join(directory, "bun.lock"),
    JSON.stringify({
      lockfileVersion: lock.lockfileVersion,
      configVersion: lock.configVersion,
      workspaces: { "": manifest },
      packages: { [irohBinding]: entry },
    }),
  )
  await $`bun install --os=android --cpu=arm64 --frozen-lockfile --ignore-scripts`.cwd(directory)
}
