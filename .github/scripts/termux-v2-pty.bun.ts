// Copied into packages/core/src/pty for the Android build. Bun's built-in
// terminal uses the device's PTY support without loading bun-pty's Linux ELF.
import { EventEmitter } from "node:events"
import type { Exit, Opts, Proc } from "./pty.js"

export type { Disp, Exit, Opts, Proc } from "./pty.js"

export function spawn(file: string, args: string[], opts: Opts): Proc {
  const events = new EventEmitter<{ data: [string]; exit: [Exit] }>()
  const decoder = new TextDecoder()
  const output = Promise.withResolvers<void>()
  const child = Bun.spawn([file, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    terminal: {
      name: opts.name,
      cols: opts.cols,
      rows: opts.rows,
      data(_, bytes) {
        const text = decoder.decode(bytes, { stream: true })
        if (text) events.emit("data", text)
      },
      exit() {
        // Bun reports stream EOF here, not the shell's exit status.
        output.resolve()
      },
    },
  })
  const terminal = child.terminal!
  void child.exited.then(async (exitCode) => {
    // Drain pending output, even if the child exited first. A descendant
    // keeping the slave open must not retain this session indefinitely.
    await Promise.race([output.promise, Bun.sleep(250)])
    terminal.close()
    const tail = decoder.decode()
    if (tail) events.emit("data", tail)
    events.emit("exit", { exitCode, signal: child.signalCode ?? undefined })
    events.removeAllListeners()
  })
  return {
    pid: child.pid,
    onData(listener) {
      events.on("data", listener)
      return { dispose: () => events.off("data", listener) }
    },
    onExit(listener) {
      events.on("exit", listener)
      return { dispose: () => events.off("exit", listener) }
    },
    write(data) {
      if (!terminal.closed) terminal.write(data)
    },
    resize(cols, rows) {
      if (!terminal.closed) terminal.resize(cols, rows)
    },
    kill(signal) {
      // Interactive shells can ignore SIGTERM. Hang up the PTY on teardown.
      if (child.killed) return
      child.kill((signal ?? "SIGHUP") as NodeJS.Signals)
      if (!signal) terminal.close()
    },
  }
}
