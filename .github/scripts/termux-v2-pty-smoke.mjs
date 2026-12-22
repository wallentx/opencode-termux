import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

// The packaged Bun runs this probe; the child must start as the actual CLI.
const env = {
  ...process.env,
  OPENCODE_SERVER_PASSWORD: randomBytes(32).toString("hex"),
  OPENCODE_DISABLE_MODELS_FETCH: "1",
}
delete env.BUN_BE_BUN
delete env.OPENCODE_PASSWORD
const server = spawn(process.argv[2], ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
  env,
  stdio: ["pipe", "pipe", "ignore"],
})
const exited = once(server, "exit")
const output = createInterface({ input: server.stdout })
// Leave time to stop the child before the workflow's 45-second hard timeout.
const deadline = AbortSignal.timeout(35_000)
try {
  const ready = once(output, "line", { signal: AbortSignal.timeout(20_000) })
  const line = await Promise.race([
    ready,
    exited.then(() => {
      throw new Error("OpenCode exited before serving")
    }),
  ])
  const { url } = JSON.parse(line[0])
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
  const request = async (route, method = "GET", body) => {
    const response = await fetch(url + "/api/" + route, {
      method,
      redirect: "error",
      headers: {
        authorization: "Basic " + Buffer.from("opencode:" + env.OPENCODE_SERVER_PASSWORD).toString("base64"),
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([deadline, AbortSignal.timeout(12_000)]),
    })
    assert.ok(response.ok, `${method} /api/${route} returned HTTP ${response.status}`)
    if (response.status !== 204) return response.json()
  }

  const info = await request("info")
  assert.equal(info.pid, server.pid)
  assert.equal(info.capabilities?.persistentPty, true)
  const page = await fetch(url + "/", { redirect: "error", signal: deadline })
  assert.equal(page.status, 200, "Missing embedded web UI")
  assert.match(page.headers.get("content-type") ?? "", /^text\/html/)
  assert.ok((await page.text()).trim().length > 0, "Empty web UI")
  console.log("Embedded web UI served")
  const persistent = "experimental/persistent-pty"
  try {
    const terminal = await request("experimental/session/ses_termux_smoke/terminal", "POST", {
      command: (process.env.PREFIX || "/data/data/com.termux/files/usr") + "/bin/sh",
      args: ["-c", "test -t 0 && test -t 1 && echo TERMUX_PTY_OK; sleep 8"],
      cwd: process.cwd(),
      env: {},
      title: "Termux smoke",
    })
    assert.match(terminal.data.id, /^pty_persistent_[0-9]+$/)
    const route = persistent + "/" + terminal.data.id
    try {
      const limit = Date.now() + 5_000
      while (!(await request(route + "/snapshot")).data.text.includes("TERMUX_PTY_OK")) {
        assert.ok(Date.now() < limit, "Missing shell output on persistent PTY")
        await delay(100)
      }
      console.log("Persistent PTY shell output verified")
    } finally {
      await request(route, "DELETE")
    }
  } finally {
    await request(persistent + "/shutdown", "POST")
  }

  const direct = await request("pty", "POST", {})
  assert.match(direct.data.id, /^pty_/)
  try {
    assert.equal(direct.data.status, "running")
    assert.ok(direct.data.pid > 0)
    console.log("Direct PTY creation verified")
  } finally {
    await request("pty/" + encodeURIComponent(direct.data.id), "DELETE")
  }
} finally {
  output.close()
  server.stdin.end()
  const kill = setTimeout(() => server.kill("SIGKILL"), 3_000)
  await exited
  clearTimeout(kill)
}
