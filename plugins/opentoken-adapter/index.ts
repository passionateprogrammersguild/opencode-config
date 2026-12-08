/// <reference path="./opentoken.d.ts" />
/**
 * OpenToken V1 Adapter
 *
 * Bridges the V1 `@mrgray17/opentoken` plugin to the OpenCode V2 plugin API so
 * its token-saving behavior keeps working under OpenCode 2.2.5.
 *
 * V1 plugins expose hooks of the form `(input, output) => Promise<void>` that
 * mutate `output` in place. V2 hooks receive a single typed event. This adapter
 * calls the V1 setup with the session directory, then rewires each V1 hook onto
 * the equivalent V2 domain:
 *
 * - `tool.execute.before` -> `ctx.tool.hook("execute.before", ...)`. Argument
 *   rewrites are applied back onto `event.input`; V1 block signals
 *   (`output.error` / `output.result`) are translated into `Tool.Error` throws.
 * - `tool.execute.after` -> `ctx.tool.hook("execute.after", ...)`. The compressed
 *   tool output is written back onto `event.result.output`.
 * - `experimental.chat.system.transform`, `experimental.chat.messages.transform`
 *   and `chat.params` -> `ctx.session.hook("context", ...)`.
 * - `experimental.session.compacting` -> `ctx.session.hook("compaction", ...)`.
 * - `session.idle` -> `ctx.session.hook("experimental.idle", ...)`.
 *
 * V1 hooks with no V2 equivalent (`session.created`, `session.deleted`,
 * `experimental.text.complete`) are intentionally not bridged. The V1 plugin
 * also captures a single session id at setup, so its stats and dedup state are
 * process-wide rather than per OpenCode session.
 */
import { Plugin } from "@opencode/plugin";
import { Error as ToolError } from "@opencode/plugin/promise/tool";
import type { Info as ToolInfo } from "@opencode/plugin/promise/tool";
import type { Registration } from "@opencode/plugin/promise/registration";
import type { SessionContext } from "@opencode/plugin/promise/session";
import * as V1PluginModule from "@mrgray17/opentoken";

/** Shape of a tool definition exposed by a V1 plugin (`tool({...})` helper). */
type V1Tool = {
  description?: string;
  execute?: (
    args: Record<string, unknown>,
    context: Record<string, unknown>,
  ) => Promise<{ output?: unknown }>;
};

/** The hooks object a V1 plugin setup returns, keyed by V1 hook name. */
type V1Hooks = {
  tool?: Record<string, V1Tool>;
  [name: string]: unknown;
};

/** A V1 hook mutating its `output` in place. */
type V1Hook = (input: any, output: any) => Promise<void> | void;

/** Synthetic V1 `output` for `tool.execute.before`. */
type V1ToolOutput = {
  args?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

/** Synthetic V1 `output` for `tool.execute.after`. */
type V1AfterOutput = {
  title?: string;
  output?: unknown;
  metadata?: unknown;
};

/** Synthetic V1 `output` for session-level hooks. */
type V1SessionOutput = {
  system?: string[];
  messages?: unknown[];
  maxOutputTokens?: number;
};

/** Registers a present V1 hook on its V2 domain. */
type HookRegistrar = (ctx: Plugin.Context, hook: V1Hook) => Promise<Registration>;

/** One transformation applied to a V2 context event, in V1 order. */
type ContextStep = (event: SessionContext) => Promise<void>;

const V1_TOOL_INPUT = { type: "object", properties: {} } as const;

/** Look up a V1 hook by name, ignoring non-function entries. */
function getHook(hooks: V1Hooks, name: string): V1Hook | undefined {
  const hook = hooks[name];
  return typeof hook === "function" ? (hook as V1Hook) : undefined;
}

/**
 * Boot the V1 plugin with the session directory and return its hooks.
 *
 * Throws when the package does not expose a setup function, so the outer
 * entrypoint can degrade to a no-op.
 */
async function loadV1Hooks(directory: string): Promise<V1Hooks | undefined> {
  const module = V1PluginModule as any;
  const setupV1 = module.default ?? module.OpenTokenPlugin;

  if (typeof setupV1 !== "function") {
    throw new Error("Invalid V1 plugin structure - cannot find plugin setup function");
  }

  return (await setupV1({ directory })) as V1Hooks | undefined;
}

/** Convert a V1 tool definition into the V2 tool shape. */
function toToolInfo(
  name: string,
  definition: V1Tool,
  execute: NonNullable<V1Tool["execute"]>,
): ToolInfo {
  return {
    name,
    description: definition.description ?? "",
    input: V1_TOOL_INPUT as any,
    execute: async (_input, toolContext) => {
      const result = await execute({}, {
        sessionID: toolContext.sessionID,
        agent: toolContext.agent,
        messageID: toolContext.messageID,
        id: toolContext.id,
      });
      return { output: result?.output ?? "" };
    },
  };
}

/** Re-register every V1 tool on the V2 tool editor, if the plugin has any. */
async function registerTools(
  ctx: Plugin.Context,
  hooks: V1Hooks,
): Promise<Registration | undefined> {
  const v1Tools = hooks.tool;
  if (!v1Tools || Object.keys(v1Tools).length === 0) return undefined;

  return ctx.tool.transform((editor) => {
    for (const [name, definition] of Object.entries(v1Tools)) {
      const execute = definition.execute;
      if (typeof execute !== "function") continue;
      editor.add(toToolInfo(name, definition, execute));
    }
  });
}

/**
 * Bridge `tool.execute.before`: apply argument rewrites back onto the event and
 * translate V1 block signals into a thrown `Tool.Error`.
 */
async function registerToolBefore(
  ctx: Plugin.Context,
  hook: V1Hook,
): Promise<Registration> {
  return ctx.tool.hook("execute.before", async (event) => {
    const output: V1ToolOutput = { args: event.input as Record<string, unknown> };
    await hook(event, output);

    // V1 signals a block by setting `error` and/or `result`. V2 blocks a
    // call by throwing Tool.Error, so translate either into one.
    const blocked = output.error ?? output.result;
    if (blocked !== undefined) {
      throw new ToolError({ message: String(blocked) });
    }

    // V1 mutates `output.args` (e.g. shell-command rewrites).
    event.input = output.args;
  });
}

/** Bridge `tool.execute.after`: write the compressed output back onto the result. */
async function registerToolAfter(
  ctx: Plugin.Context,
  hook: V1Hook,
): Promise<Registration> {
  return ctx.tool.hook("execute.after", async (event) => {
    if (event.status !== "completed") return;

    const result = event.result as { output?: unknown; metadata?: unknown };
    const output: V1AfterOutput = {
      title: "",
      output: result.output,
      metadata: result.metadata,
    };

    // V1 reads `input.args`, which V2 carries as `input`.
    await hook({ ...event, args: event.input }, output);

    result.output = output.output;
  });
}

/** Apply `chat.params` to the generation options. */
async function applyParamsHook(event: SessionContext, hook: V1Hook): Promise<void> {
  const params: V1SessionOutput = {};
  await hook(event, params);
  if (params.maxOutputTokens !== undefined) {
    event.options.maxTokens = params.maxOutputTokens;
  }
}

/**
 * Returns the plain-text content of the most recent user message, used as the
 * `message.content` V1 `experimental.chat.system.transform` expects.
 */
function lastUserText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as
      | { role?: unknown; content?: unknown }
      | undefined;
    if (message?.role !== "user") continue;

    const content = Array.isArray(message.content) ? message.content : [];
    return content
      .filter((part: any) => part?.type === "text")
      .map((part: any) => String(part.text ?? ""))
      .join("\n");
  }
  return "";
}

/** Append `experimental.chat.system.transform` output to the system parts. */
async function applySystemHook(event: SessionContext, hook: V1Hook): Promise<void> {
  const system: string[] = [];
  await hook({ message: { content: lastUserText(event.messages) } }, { system });
  for (const text of system) {
    event.system.push({ type: "text", text });
  }
}

/**
 * Run `experimental.chat.messages.transform` over the live messages.
 *
 * V1 expects `{ info: { role }, parts }`. Point `parts` at the live V2 content
 * array so V1's in-place splice updates the real messages.
 */
async function applyMessagesHook(event: SessionContext, hook: V1Hook): Promise<void> {
  const messages = event.messages.map((message: any) => ({
    info: { role: message.role },
    parts: message.content,
  }));
  await hook({}, { messages });
}

/** Collect the context transformations whose V1 hooks are present, in V1 order. */
function contextSteps(hooks: V1Hooks): ContextStep[] {
  const steps: ContextStep[] = [];

  const paramsHook = getHook(hooks, "chat.params");
  if (paramsHook) steps.push((event) => applyParamsHook(event, paramsHook));

  const systemHook = getHook(hooks, "experimental.chat.system.transform");
  if (systemHook) steps.push((event) => applySystemHook(event, systemHook));

  const messagesHook = getHook(hooks, "experimental.chat.messages.transform");
  if (messagesHook) steps.push((event) => applyMessagesHook(event, messagesHook));

  return steps;
}

/** Bridge all session-context hooks onto a single V2 `context` registration. */
async function registerContext(
  ctx: Plugin.Context,
  hooks: V1Hooks,
): Promise<Registration | undefined> {
  const steps = contextSteps(hooks);
  if (steps.length === 0) return undefined;

  return ctx.session.hook("context", async (event) => {
    for (const step of steps) {
      await step(event);
    }
  });
}

/** Bridge `experimental.session.compacting` onto V2 `compaction`. */
async function registerCompaction(
  ctx: Plugin.Context,
  hook: V1Hook,
): Promise<Registration> {
  return ctx.session.hook("compaction", async (event) => {
    await hook(event, {});
  });
}

/** Bridge `session.idle` onto V2 `experimental.idle`. */
async function registerIdle(
  ctx: Plugin.Context,
  hook: V1Hook,
): Promise<Registration> {
  return ctx.session.hook("experimental.idle", async (event) => {
    await hook(event, {});
  });
}

/** Register a V1 hook only when it is present. */
async function registerHook(
  ctx: Plugin.Context,
  hooks: V1Hooks,
  name: string,
  registrar: HookRegistrar,
): Promise<Registration | undefined> {
  const hook = getHook(hooks, name);
  return hook ? registrar(ctx, hook) : undefined;
}

/**
 * Register every bridge, preserving V1 order, and drop the absent ones.
 * `session.created` and `session.deleted` have no V2 equivalent.
 */
async function registerAll(
  ctx: Plugin.Context,
  hooks: V1Hooks,
): Promise<Registration[]> {
  const registrations = [
    await registerTools(ctx, hooks),
    await registerHook(ctx, hooks, "tool.execute.before", registerToolBefore),
    await registerHook(ctx, hooks, "tool.execute.after", registerToolAfter),
    await registerContext(ctx, hooks),
    await registerHook(ctx, hooks, "experimental.session.compacting", registerCompaction),
    await registerHook(ctx, hooks, "session.idle", registerIdle),
  ];

  return registrations.filter(
    (registration): registration is Registration => registration !== undefined,
  );
}

/**
 * Boots the V1 plugin and re-registers its hooks on the V2 domains. Returns a
 * cleanup function that disposes every registration when OpenCode unloads.
 */
async function setup(ctx: Plugin.Context) {
  const hooks = await loadV1Hooks(ctx.location.directory);
  if (!hooks) return;

  const registrations = await registerAll(ctx, hooks);

  return async () => {
    await Promise.allSettled(registrations.map((registration) => registration.dispose()));
  };
}

/**
 * The V2 plugin entrypoint. If the V1 adapter fails to initialize (e.g. the V1
 * package cannot be loaded), setup degrades to a no-op so OpenCode still starts.
 */
export default Plugin.define({
  id: "opentoken-adapter",
  async setup(ctx) {
    try {
      return await setup(ctx);
    } catch (error) {
      console.error("Failed to initialize V1 plugin adapter:", error);
      return () => Promise.resolve();
    }
  },
});
