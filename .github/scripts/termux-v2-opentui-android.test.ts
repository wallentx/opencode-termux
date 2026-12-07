import { afterEach, describe, expect, test } from "bun:test"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { runInNewContext } from "node:vm"

const directories: string[] = []
const script = path.join(import.meta.dirname, "termux-v2-opentui-android.ts")
const upstream = `const LIB_NAME = "opentui";
const ROOT_SOURCE_FILE = "src/lib.zig";
const GHOSTTY_VT_VERSION = "0.1.0-dev+b988efcf";

pub fn build(b: *std.Build) void {
    const gpa_safe_stats = b.option(bool, "gpa-safe-stats", "Enable GPA safety checks for trustworthy allocator stats") orelse false;
    const macos_sdk_path = resolveMacOSSDKPath(b);
}

fn addTranslatedCImports(b: *std.Build, module: *std.Build.Module, optimize: std.builtin.OptimizeMode, target: std.Build.ResolvedTarget) void {
    const miniaudio_translate = b.addTranslateC(.{});
    miniaudio_translate.addIncludePath(b.path("src"));
    module.addImport("miniaudio", miniaudio_translate.createModule());

    const yoga_dep = b.dependency("yoga", .{});
    const yoga_translate = b.addTranslateC(.{
        .root_source_file = b.path("src/yoga-bridge.h"),
        .target = target,
        .optimize = optimize,
    });
    yoga_translate.addIncludePath(yoga_dep.path(""));
    module.addImport("yoga", yoga_translate.createModule());
    module.addImport("context_abi_c", header.createModule());
}

fn addNativeAudioDependencies(b: *std.Build, module: *std.Build.Module, target: std.Build.ResolvedTarget) void {
    switch (target.result.os.tag) {
        .linux => {
            module.linkSystemLibrary("dl", .{});
            module.linkSystemLibrary("pthread", .{});
            module.linkSystemLibrary("m", .{});
        },
        else => {},
    }
}
fn createLibraries() [2]*std.Build.Step.Compile {
    return .{ shared, static };
}
fn buildTarget() void {
    for (createLibraries(b, target, optimize, build_options, macos_sdk_path)) |lib| {
        const windows = target.result.os.tag == .windows;
        if (lib.isStaticLibrary() and (windows or target.result.os.tag == .linux)) {
            const run = b.addRunArtifact(bundleTool(b, windows));
        }
    }
}
`
const clipboard = `extern "c" fn pthread_mach_thread_np(thread: std.c.pthread_t) std.c.mach_port_t;
extern "c" fn pthread_tryjoin_np(thread: std.Thread.Handle, result: ?*?*anyopaque) c_int;
extern "c" fn pthread_peekjoin_np(thread: std.Thread.Handle, result: ?*?*anyopaque) c_int;

fn tryJoinThread(thread: std.Thread) bool {
    return switch (builtin.os.tag) {
        .linux => switch (pthread_tryjoin_np(thread.getHandle(), null)) {
            0 => true,
            @backingInt(std.posix.E.BUSY) => false,
            else => false,
        },
        else => false,
    };
}
`
const runtime = `var NATIVE_FILE_NAMES = {
  darwin: "libopentui.dylib"
};
async function resolveNativeLibraryPath() {
  if (process.platform === "darwin") {
    return "darwin";
  }
}
`

// Exercise the actual patched pointer expressions without dereferencing a
// synthetic address on CI hosts whose allocator never returns tagged pointers.
const pointerBridge = `const POINTER_NEGATIVE = "negative", POINTER_UNSAFE = "unsafe";
function toSafeNumberPointer(pointer) {
  if (pointer < 0n) throw new Error(POINTER_NEGATIVE);
  if (pointer > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(POINTER_UNSAFE);
  }
  return Number(pointer);
}
function toBunPointer2(pointer) {
  return typeof pointer === "bigint" ? Number(pointer) : pointer;
}
const pointerSize = 8, isBun2 = true;
let unpack;
unpack = (view, off) => view.getUint32(off, true) + view.getUint32(off + 4, true) * 4294967296;
const pointerUnpacker = unpack;
var foreignMemoryPointerUnpacker = pointerSize === 8 && isBun2 ? (view, off) => Number(view.getBigUint64(off, true)) : pointerUnpacker;
function primitiveGetterSource(target) {
  return \`view.getUint32(\${target}, true) + view.getUint32(\${target} + 4, true) * 0x100000000\`;
}
function markdownGetSource(context, bytes, toArrayBuffer) {
  const start = 0, to = 1;
  return toArrayBuffer(Number(bytes[0]), start, to - start);
}
const toPointer = toSafeNumberPointer;
`

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("OpenTUI Android build patch", () => {
  test("selects Zig from the native source manifest before the Android build", async () => {
    const root = await fixtureDirectory()
    const tool = path.join(root, "packages/cli/script/opentui-android.ts")
    const core = path.join(root, "packages/cli/node_modules/@opentui/core")
    const native = path.join(root, "source/packages/native")
    const output = path.join(root, "output")
    await Promise.all([path.dirname(tool), core, native].map((dir) => mkdir(dir, { recursive: true })))
    await copyFile(script, tool)
    await writeFile(path.join(core, "package.json"), JSON.stringify({ version: "0.9.13" }))

    for (const version of ["0.17.0", "0.17.1", "latest"]) {
      await writeFile(path.join(native, "build.zig.zon"), `.{\n    .minimum_zig_version = "${version}",\n}\n`)
      await writeFile(output, "")
      const result = Bun.spawnSync([process.execPath, tool, "--prepare"], {
        cwd: root,
        env: { ...process.env, OPENTUI_SOURCE_DIR: path.join(root, "source"), GITHUB_OUTPUT: output },
      })
      if (version === "latest") {
        expect(result.exitCode).not.toBe(0)
        expect(await readFile(output, "utf8")).toBe("")
      } else {
        expect(result.exitCode).toBe(0)
        expect(await readFile(output, "utf8")).toBe(`source_dir=${path.join(root, "source")}\nzig_version=${version}\n`)
      }
    }
  })

  test("adds Android translation compatibility once", async () => {
    const file = await fixture(upstream)
    const host = await fixture(clipboard)
    expect(await patch(file, host)).toEqual({ code: 0, stderr: "" })

    const first = await readFile(file, "utf8")
    expect(first.match(/defineCMacro\("_Nullable", ""\)/g)).toHaveLength(3)
    expect(first.match(/opencode-termux-android-v7-shared-only/g)).toHaveLength(1)
    expect(first).toContain(
      "if (target.result.abi == .android and lib.isStaticLibrary()) continue;\n        const windows",
    )
    expect(first).toContain("shared.setLibCFile(libc);")
    expect(first).toContain("static.setLibCFile(libc);")
    expect(first).toContain("if (target.result.abi == .android) {\n        // Zig translate-c rejects")
    expect(first).toContain("if (target.result.abi == .android) {\n        // Keep Android header translation")
    const firstHost = await readFile(host, "utf8")
    expect(firstHost).toContain("opencode-termux-android-pthread-join")
    expect(firstHost).toContain(".linux => switch (builtin.abi)")
    expect(firstHost).toContain("pthread_gettid_np(thread.getHandle())")

    expect(await patch(file, host)).toEqual({ code: 0, stderr: "" })
    expect(await readFile(file, "utf8")).toBe(first)
    expect(await readFile(host, "utf8")).toBe(firstHost)
  })

  test("rejects a stale cached patch", async () => {
    const file = await fixture("// android-lib-dir\n")
    const result = await patch(file)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("outdated Android patch")
  })

  test("adds Android runtime loading to the OpenTUI bundle", async () => {
    const directory = await fixtureDirectory()
    const file = path.join(directory, "chunk.js")
    await writeFile(file, runtime)
    const bridge = path.join(directory, "chunk-bun-ffi.js")
    await writeFile(bridge, pointerBridge)
    expect(await patchRuntime(directory)).toEqual({ code: 0, stderr: "" })
    const patched = await readFile(bridge, "utf8")
    const tagged = 0xb400000000012351n
    for (const input of [0n, 42n, BigInt(Number.MAX_SAFE_INTEGER), tagged, 0xffffffffffffffffn]) {
      const view = new DataView(new ArrayBuffer(8))
      view.setBigUint64(0, input, true)
      const results = runInNewContext(
        patched +
          `\n[toPointer(input), toBunPointer2(input), unpack(view, 0), foreignMemoryPointerUnpacker(view, 0),
        new Function("view", "return " + primitiveGetterSource("0"))(view), markdownGetSource(null, [input], p => p)]`,
        { process: { platform: "android", arch: "arm64" }, input, view },
      )
      const expected = input <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(input) : input
      expect(Array.from(results)).toEqual(Array(6).fill(expected))
    }
    for (const [platform, input] of [
      ["android", -1n],
      ["android", 1n << 64n],
      ["linux", tagged],
    ] as const) {
      expect(() =>
        runInNewContext(patched + "\ntoPointer(input)", { process: { platform, arch: "arm64" }, input }),
      ).toThrow()
    }

    const first = await readFile(file, "utf8")
    expect(first).toContain(`android: "libopentui.so"`)
    expect(first).toContain(`import("./android-arm64/index.bun.js")`)

    expect(await patchRuntime(directory)).toEqual({ code: 0, stderr: "" })
    expect(await readFile(file, "utf8")).toBe(first)
    expect(await readFile(bridge, "utf8")).toBe(patched)
  })
})

async function fixture(contents: string) {
  const directory = await fixtureDirectory()
  const file = path.join(directory, "build.zig")
  await writeFile(file, contents)
  return file
}

async function fixtureDirectory() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "opentui-android-patch-"))
  directories.push(directory)
  return directory
}

async function patch(file: string, host?: string) {
  const child = Bun.spawn([process.execPath, script, "--patch-only", file, ...(host ? [host] : [])], {
    cwd: path.dirname(file),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  return { code, stderr }
}

async function patchRuntime(directory: string) {
  const child = Bun.spawn([process.execPath, script, "--runtime-only", directory], {
    cwd: directory,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
  return { code, stderr }
}
