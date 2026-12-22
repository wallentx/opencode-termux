import { expect, test } from "bun:test"
import os from "node:os"
import { spawn } from "./termux-v2-pty.bun"

const shell = Bun.which("sh")!
const terminal = { name: "xterm-256color" }

test("opens a real terminal, delivers input and resize, and reports the child exit code", async () => {
  const proc = spawn(
    shell,
    [
      "-c",
      'test -t 0 && test -t 1 && test -t 2 || exit 44; stty -echo; stty size; echo READY; read -r input; stty size; echo "$PTY_TEST/$input/$PWD"; exit 7',
    ],
    { ...terminal, cols: 80, rows: 24, cwd: os.tmpdir(), env: { ...process.env, PTY_TEST: "test" } },
  )
  const exited = Promise.withResolvers<number>()
  let output = ""
  let sent = false
  try {
    expect(proc.pid).toBeGreaterThan(0)
    proc.onExit((event) => exited.resolve(event.exitCode))
    proc.onData((data) => {
      output += data
      if (sent || !output.includes("READY")) return
      sent = true
      proc.resize(91, 29)
      proc.write("input\r")
    })
    expect(await exited.promise).toBe(7)
    expect(output).toContain("24 80")
    expect(output).toContain("29 91")
    expect(output).toContain(`test/input/${os.tmpdir()}`)
  } finally {
    proc.kill()
  }
})

test("keeps split UTF-8 output and the final bytes before exit", async () => {
  const proc = spawn(shell, ["-c", "printf '\\342'; sleep 0.05; printf '\\202\\254-tail'"], terminal)
  const exited = Promise.withResolvers<number>()
  const chunks: string[] = []
  proc.onData((data) => chunks.push(data))
  proc.onExit((event) => exited.resolve(event.exitCode))
  expect(await exited.promise).toBe(0)
  expect(chunks.join("")).toBe("€-tail")
})

test("hangs up the child on teardown and honors disposed listeners", async () => {
  const proc = spawn(shell, ["-c", "echo READY; exec sleep 5"], terminal)
  const exited = Promise.withResolvers<string | number | undefined>()
  const disposed: string[] = []
  proc.onData(() => disposed.push("data")).dispose()
  proc.onExit(() => disposed.push("exit")).dispose()
  proc.onData(() => proc.kill())
  proc.onExit((event) => exited.resolve(event.signal))
  expect(await exited.promise).toBe("SIGHUP")
  expect(disposed).toEqual([])
})
