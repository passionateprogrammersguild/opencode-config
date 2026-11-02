// OpenCode TUI plugin: push-to-talk dictation with local whisper.cpp.
//
// - Start/stop recording with one key (default: alt+v) or /voice
// - Records with ffmpeg's AVFoundation input (macOS); SoX `rec` as fallback
// - Transcribes locally with whisper-cli (whisper.cpp) — no cloud calls
// - Puts the transcript on the clipboard: press ctrl+v to paste into the
//   composer (review-before-send alt+shift+v submits straight to the session)
// - /voice-mic lists and selects the audio input device (persisted)
//
// Configure (optional) in cli.json:
//   "plugins": [{ "package": "<absolute-path-to-this-dir>", "options": {...} }]
// Options: bind, bindSubmit, model (absolute .bin path), language, inputDevice
import { spawn, spawnSync } from "child_process"
import { existsSync, mkdirSync, statSync, unlinkSync } from "fs"
import { homedir, tmpdir } from "os"
import { join } from "path"
import { Plugin } from "@opencode/plugin/tui"

const MODEL_URL_BASE = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/"
const MODEL_DIR = join(homedir(), ".cache", "opencode-voice")
const DEFAULT_MODEL = join(MODEL_DIR, "ggml-tiny.en.bin")
const PREVIEW_LENGTH = 60
const MIN_WAV_BYTES = 1024
const KILL_TIMEOUT_MS = 3000
const DEVICE_LIST_TIMEOUT_MS = 10_000
const TRANSCRIBE_TIMEOUT_MS = 120_000
const MODEL_DOWNLOAD_TIMEOUT_MS = 900_000
const MIN_MODEL_BYTES = 50_000_000

// Whisper hallucination artifacts for near-silence input (subtitle training data)
const HALLUCINATIONS = [
  "thanks for watching",
  "thank you for watching",
  "please subscribe",
  "subscribe to my channel",
  "amara.org",
  "subtitles by",
  "please like and subscribe",
]

// AVFoundation loopback/virtual devices that should never be auto-selected
const LOOPBACK_HINTS = [
  "microsoft teams audio",
  "loopback",
  "aggregate",
  "blackhole",
  "soundflower",
]

const DEVICE_LINE_PATTERN = /\[(\d+)\]\s+(.+?)\s+\[uid:/

interface AudioDevice {
  index: number
  name: string
}

interface Settings {
  deviceIndex: number
  deviceName: string
}

interface CommandSpec {
  command: string
  args: string[]
}

function spec(command: string, ...args: string[]): CommandSpec {
  return { command, args }
}

type State = "idle" | "recording" | "busy"

// ---------------------------------------------------------------------------
// Child-process helpers
// ---------------------------------------------------------------------------

function spawnTracked(command: CommandSpec, timeoutMs: number, options: { stdio?: any } = {}): Promise<any> {
  return new Promise((resolve) => {
    const child = spawn(command.command, command.args, { stdio: "ignore", ...options } as any)
    handleExit(child, timeoutMs, () => resolve(child))
  })
}

function handleExit(child: any, timeoutMs: number, onDone: () => void): void {
  let settled = false
  const finish = () => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    onDone()
  }
  const timer = setTimeout(() => {
    child.kill("SIGKILL")
    finish()
  }, timeoutMs)
  child.on("exit", finish)
  child.on("error", finish)
}

function runQuiet(command: CommandSpec, timeoutMs = MODEL_DOWNLOAD_TIMEOUT_MS): Promise<number> {
  return new Promise((resolve) => {
    let exitCode = -1
    const child = spawn(command.command, command.args, { stdio: "ignore" } as any)
    child.on("exit", (code: number | null) => (exitCode = code ?? -1))
    handleExit(child, timeoutMs, () => resolve(exitCode))
  })
}

function readOut(command: CommandSpec, timeoutMs: number): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    let text = ""
    const child = spawn(command.command, command.args, { stdio: ["ignore", "pipe", "ignore"] } as any)
    child.stdout!.setEncoding("utf8")
    child.stdout!.on("data", (chunk: string) => (text += chunk))
    const code = () => child.exitCode ?? -1
    handleExit(child, timeoutMs, () => resolve({ code: code(), text }))
  })
}

function toolAvailable(tool: string): boolean {
  const res = spawnSync("which", [tool], { encoding: "utf8" })
  return res.status === 0 && (res.stdout ?? "").trim() !== ""
}

function parseDeviceLines(output: string): AudioDevice[] {
  const devices: AudioDevice[] = []
  for (const line of output.split("\n")) {
    const match = line.match(DEVICE_LINE_PATTERN)
    if (match) devices.push({ index: Number(match[1]), name: match[2].trim() })
  }
  return devices
}

/** List AVFoundation audio capture devices. */
function listAudioDevices(): Promise<AudioDevice[]> {
  return new Promise((resolve) => {
    let out = ""
    const child = spawn(
      "ffmpeg",
      ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""],
      { stdio: ["ignore", "pipe", "pipe"] } as any,
    )
    child.stdout!.on("data", (c: string) => (out += c))
    child.stderr!.on("data", (c: string) => (out += c))
    handleExit(child, DEVICE_LIST_TIMEOUT_MS, () => resolve(parseDeviceLines(out)))
  })
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

const CLIPBOARD_CANDIDATES: CommandSpec[] = [
  spec("pbcopy"),
  spec("wl-copy"),
  spec("xclip", "-selection", "clipboard"),
]

function findClipboard(): CommandSpec | null {
  return CLIPBOARD_CANDIDATES.find((spec) => toolAvailable(spec.command)) ?? null
}

async function copyToClipboard(text: string): Promise<boolean> {
  const spec = findClipboard()
  if (!spec) return false
  return new Promise((resolve) => {
    try {
      const proc = spawn(spec.command, spec.args, { stdio: ["pipe", "ignore", "ignore"] } as any)
      proc.stdin!.end(text)
      proc.stdin!.on("error", () => resolve(false))
      proc.on("exit", () => resolve(true))
    } catch {
      resolve(false)
    }
  })
}

// ---------------------------------------------------------------------------
// Transcript cleanup
// ---------------------------------------------------------------------------

function isHallucination(text: string): boolean {
  const lowered = text.toLowerCase()
  return HALLUCINATIONS.some((phrase) => {
    const target = phrase.replace(/[.!]+$/, "")
    return (
      lowered === target ||
      (lowered.startsWith(phrase) && lowered.length <= phrase.length + 5)
    )
  })
}

function normalizeWhitespace(raw: string): string {
  return raw
    .replace(/\r/g, "")
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .trim()
}

function cleanTranscript(raw: string): string {
  const text = normalizeWhitespace(raw).replace(/^[…,\s]+/, "").replace(/[…]+$/, "")
  return isHallucination(text) ? "" : text
}

function preview(text: string): string {
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH)}…` : text
}

function lastLines(text: string, count: number): string {
  return text.trim().split("\n").slice(-count).join(" ")
}

// ---------------------------------------------------------------------------
// Model bootstrap
// ---------------------------------------------------------------------------

function approxModelMB(fileName: string): number | undefined {
  const match = fileName.match(/ggml-([a-z]+)(?:\.(\w+))?\.bin$/)
  if (!match) return undefined
  const sizes: Record<string, number> = { tiny: 77, base: 148, small: 488, medium: 1500, large: 3100 }
  return sizes[match[1]]
}

function ensureModelDir(): void {
  if (!existsSync(MODEL_DIR)) mkdirSync(MODEL_DIR, { recursive: true })
}

/** Download a ggml model into the cache dir. Returns the path or undefined on failure. */
async function downloadModel(
  fileName: string,
  onProgress: (msg: string) => void,
): Promise<string | undefined> {
  ensureModelDir()
  const dest = join(MODEL_DIR, fileName)
  onProgress(`Downloading ${fileName} (~${approxModelMB(fileName) ?? "?"} MB, one-time)…`)
  const url = `${MODEL_URL_BASE}${fileName}`
  const code = await runQuiet(spec("curl", "-fL", "--retry", "2", "-o", dest, url))
  if (code !== 0) {
    onProgress("Model download failed — check your internet connection")
    return undefined
  }
  if (!existsSync(dest) || statSync(dest).size < MIN_MODEL_BYTES) {
    onProgress("Model download looks incomplete — try again")
    return undefined
  }
  return dest
}

function existingModelPath(options: PluginOptions): string | undefined {
  if (options.model) return options.model
  return existsSync(DEFAULT_MODEL) ? DEFAULT_MODEL : undefined
}

// ---------------------------------------------------------------------------
// Plugin factory
// ---------------------------------------------------------------------------

interface PluginOptions {
  bind: string
  bindSubmit: string
  model?: string
  language: string
  inputDevice?: string | number
}

type RawOptions = Record<string, unknown>

function stringOption(raw: RawOptions, key: keyof PluginOptions, fallback: string): string {
  const value = raw[key]
  return typeof value === "string" && value.length > 0 ? value : fallback
}

function readPluginOptions(raw: RawOptions): PluginOptions {
  return {
    bind: stringOption(raw, "bind", "alt+v"),
    bindSubmit: stringOption(raw, "bindSubmit", "alt+shift+v"),
    model: stringOption(raw, "model", "") || undefined,
    language: stringOption(raw, "language", "auto"),
    inputDevice: raw.inputDevice as PluginOptions["inputDevice"],
  }
}

interface RecordingTarget {
  wavPath: string
  device: number | undefined
  useFfmpeg: boolean
}

function buildRecorder(target: RecordingTarget): CommandSpec {
  const { wavPath, device, useFfmpeg } = target
  if (!useFfmpeg) return spec("rec", "-q", "-c", "1", "-r", "16000", wavPath)
  return spec(
    "ffmpeg",
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "avfoundation", "-i", `:${device ?? 0}`,
    "-ac", "1", "-ar", "16000", wavPath,
  )
}

interface TranscriptionRequest {
  model: string
  wavPath: string
  language: string
}

function transcribeArgs({ model, wavPath, language }: TranscriptionRequest): string[] {
  return [
    "-m", model,
    "-f", wavPath,
    "-l", language,
    "-nt",
    "-otxt",
    "-of", wavPath.replace(/\.wav$/, ""),
  ]
}

function isPersistedSelection(settings: Settings | undefined): settings is Settings {
  return !!settings && typeof settings.deviceName === "string" && settings.deviceName.length > 0
}

function isLoopbackDevice(device: AudioDevice): boolean {
  const lowered = device.name.toLowerCase()
  return LOOPBACK_HINTS.some((hint) => lowered.includes(hint))
}

/** Resolve the avfoundation audio index to record from. */
type DevicePreference = string | number | undefined

async function resolveDevice(devices: AudioDevice[], preferred?: DevicePreference): Promise<number | undefined> {
  if (typeof preferred === "number") return preferred
  if (typeof preferred === "string") {
    const needle = preferred.toLowerCase()
    const match = devices.find((d) => d.name.toLowerCase().includes(needle))
    if (match) return match.index
  }
  const usable = devices.find((d) => !isLoopbackDevice(d))
  return (usable ?? devices[0])?.index
}


// ---------------------------------------------------------------------------
// Recording session (one instance per plugin mount)
// ---------------------------------------------------------------------------

interface SessionDeps {
  logger: Record<string, any>
  model: string
  language: string
  inputDevice?: string | number
  settings: () => Settings | undefined
  updateSettings: (patch: (draft: Settings) => void) => void
}

type Notify = (message: string, variant?: "info" | "success" | "error" | "warning", duration?: number) => void

class DictationSession {
  private readonly deps: SessionDeps
  private child: any = null
  private wav_: string | null = null
  private state: State = "idle"
  private recordError = ""
  private autoSubmit = false

  constructor(deps: SessionDeps) {
    this.deps = deps
  }

  get status(): State {
    return this.state
  }

  notify: Notify = (message, variant, duration) => this.deps.logger.toast.show({ title: "Voice", message, variant, duration })

  fail(message: string): void {
    this.notify(message, "error", 6000)
  }

  private makeWavPath(): string {
    return join(tmpdir(), `opencode-voice-${Date.now()}.wav`)
  }


  // --- recording -----------------------------------------------------------

  /** First missing required tool, or null when the environment is ready. */
  private missingTool(): string | null {
    if (!toolAvailable("ffmpeg") && !toolAvailable("rec")) return "ffmpeg (recommended) or sox"
    if (!toolAvailable("whisper-cli")) return "whisper-cli (whisper.cpp)"
    return null
  }

  private ensurePrerequisites(): boolean {
    const missing = this.missingTool()
    if (!missing) return true
    this.fail(`Missing ${missing}. See plugins/voice-dictation/README.md.`)
    return false
  }

  private recordExit(code: number | null): void {
    if (this.state !== "recording") return
    if (!code || this.recordError) return
    this.recordError = `recorder exited with code ${code}`
  }

  private startChild(spec: CommandSpec): void {
    const child = spawn(spec.command, spec.args, { stdio: ["pipe", "ignore", "pipe"] } as any)
    child.stderr?.setEncoding?.("utf8")
    child.stderr?.on?.("data", (chunk: string) => (this.recordError += chunk))
    child.on("exit", (code: number | null) => this.recordExit(code))
    this.child = child
  }

  async start(autoSubmit: boolean): Promise<void> {
    if (this.state !== "idle") return
    this.autoSubmit = autoSubmit
    if (!this.ensurePrerequisites()) return

    const useFfmpeg = toolAvailable("ffmpeg")
    let device: number | undefined
    if (useFfmpeg) device = await resolveDevice(await listAudioDevices(), this.deps.settings()?.deviceName ?? this.deps.inputDevice)

    this.wav_ = this.makeWavPath()
    this.recordError = ""
    try {
      this.startChild(buildRecorder({ wavPath: this.wav_, device, useFfmpeg }))
      this.state = "recording"
      this.notify("Recording… press again to stop", "info", 2000)
    } catch (e: any) {
      this.wav_ = null
      this.fail(`Could not start recording: ${e?.message ?? e}`)
    }
  }

  // --- stop / transcribe ---------------------------------------------------

  private stopChild(): Promise<void> {
    const child = this.child
    if (!child) return Promise.resolve()
    const exited = new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve()
      child.once("exit", () => resolve())
    })
    try {
      child.kill("SIGINT")
    } catch {}
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, KILL_TIMEOUT_MS))
    return Promise.race([exited.then(() => undefined), timeout]).then(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
    })
  }

  private wavIsUsable(): boolean {
    if (!this.wav_ || !existsSync(this.wav_)) return false
    return statSync(this.wav_).size >= MIN_WAV_BYTES
  }

  private cleanupWav(): void {
    if (this.wav_) {
      try {
        unlinkSync(this.wav_)
      } catch {}
    }
    this.wav_ = null
  }

  async stop(): Promise<void> {
    if (this.state !== "recording" || !this.child) {
      if (this.state === "recording") this.notify("Recording cancelled", "info", 4000)
      this.state = "idle"
      return
    }

    this.state = "busy"
    await this.stopChild()
    this.child = null

    try {
      if (!this.wavIsUsable()) {
        const detail = lastLines(this.recordError, 2)
        this.fail(detail ? `Recording failed: ${detail}` : "No audio captured — check microphone permissions")
        return
      }
      const text = await this.transcribe()
      if (!text) {
        this.fail("No speech detected — check the mic is unmuted and macOS mic permission")
        return
      }
      await this.deliver(text)
    } catch (e: any) {
      this.fail(`Voice failed: ${e?.message ?? e}`)
    } finally {
      this.cleanupWav()
      this.state = "idle"
    }
  }

  private async transcribe(): Promise<string> {
    const request: TranscriptionRequest = {
      model: this.deps.model,
      wavPath: this.wav_!,
      language: this.deps.language,
    }
    const { code, text } = await readOut(spec("whisper-cli", ...transcribeArgs(request)), TRANSCRIBE_TIMEOUT_MS)
    if (code !== 0 && !text.trim()) return ""
    return cleanTranscript(text)
  }

  private async deliver(text: string): Promise<void> {
    const copied = await copyToClipboard(text)
    if (!this.autoSubmit) {
      const suffix = copied ? " — press ctrl+v to paste" : ` (clipboard unavailable): ${preview(text)}`
      this.notify(`“${preview(text)}”${suffix}`, "success", 4000)
      return
    }
    this.submit(text)
    this.notify(`Sent: “${preview(text)}”`, "success", 3000)
  }

  private submit(text: string): void {
    const sessionID = this.deps.logger.sessionID
    if (!sessionID) {
      this.fail("No active session to submit to")
      return
    }
    this.deps.logger.session?.prompt?.({ sessionID, text })
  }

  cancel(): void {
    if (this.state === "idle") return
    try {
      this.child?.kill("SIGKILL")
    } catch {}
    this.child = null
    this.cleanupWav()
    this.state = "idle"
    this.notify("Recording cancelled", "info", 4000)
  }
}

// ---------------------------------------------------------------------------
// Microphone picker
// ---------------------------------------------------------------------------

function deviceOptions(devices: AudioDevice[], current?: string): any[] {
  return devices.map((d) => ({
    title: d.name,
    value: String(d.index),
    description: deviceDescription(d, current),
  }))
}

function deviceDescription(device: AudioDevice, current?: string): string {
  if (isLoopbackDevice(device)) return "loopback/virtual device"
  return device.name === current ? "current" : ""
}

async function pickMicrophone(session: DictationSession, deps: SessionDeps): Promise<void> {
  const devices = await listAudioDevices()
  if (!devices.length) {
    session.fail("No audio input devices found (check Bluetooth connection)")
    return
  }
  const current = deps.settings()?.deviceName
  const choice = await deps.logger.prompt?.({
    title: "Select microphone",
    options: deviceOptions(devices, current),
  })
  const chosen = devices.find((d) => String(d.index) === String(choice))
  if (!chosen) return
  deps.updateSettings((draft) => {
    draft.deviceIndex = chosen.index
    draft.deviceName = chosen.name
  })
  session.notify(`Microphone: ${chosen.name}`, "success", 4000)
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export default Plugin.define({
  id: "voice-dictation",

  async setup({ context, logger }: any) {
    const options = readPluginOptions((context?.options ?? {}) as RawOptions)
    const settings = context?.settings as { get: () => Settings | undefined; update: (fn: (draft: Settings) => void) => void } | undefined

    const deps: SessionDeps = {
      logger,
      model: existingModelPath(options) ?? DEFAULT_MODEL,
      language: options.language,
      inputDevice: options.inputDevice,
      settings: () => settings?.get(),
      updateSettings: (patch) => settings?.update(patch),
    }

    if (!existingModelPath(options)) {
      const model = await downloadModel(DEFAULT_MODEL.split("/").pop()!, (msg) => logger.toast.show({ title: "Voice", message: msg, duration: 5000 }))
      if (model) deps.model = model
    }

    const session = new DictationSession(deps)
    const toggle = (auto: boolean) => (session.status === "recording" ? session.stop() : session.start(auto))

    context.slash.register([
      { name: "voice", run: () => toggle(false) },
      { name: "voice-send", run: () => toggle(true) },
      { name: "voice-mic", run: () => pickMicrophone(session, deps) },
      { name: "voice-cancel", run: () => session.cancel() },
    ])

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        { id: "voice.toggle", title: "Voice: start/stop dictation", group: "Voice", key: options.bind, run: () => toggle(false) },
        { id: "voice.send", title: "Voice: dictate and submit", group: "Voice", key: options.bindSubmit, run: () => toggle(true) },
        { id: "voice.cancel", title: "Voice: cancel recording", group: "Voice", key: "escape", run: () => session.cancel() },
      ],
    }))
  },
})
