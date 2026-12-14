import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createWorkflowService, workflowTools } from "./workflows.mjs";
import { generationRetryPolicy, withGenerationRetry } from "./retry-policy.mjs";
import { timeoutSeconds } from "./timeout-policy.mjs";
import { SEEDREAM_TRANSPORTS, isSeedreamProvider, seedreamModelCapability } from "./seedream-models.mjs";

const SERVER_NAME = "Fmage";
const SERVER_VERSION = "0.1.0";
const TOOL_GENERATE = "generate_image";
const TOOL_EDIT = "edit_image";
const TOOL_GENERATE_BATCH = "generate_image_batch";
const TOOL_EDIT_BATCH = "edit_image_batch";
const TOOL_TRACE_PLAN = "trace_image_job_plan";
const TOOL_PROBE = "probe_image_generation";
const TOOL_STATUS = "get_provider_status";
const TOOL_TASK_STATUS = "get_image_task_status";
const TOOL_REGRESS = "regress_image";
const TOOL_GENERATE_SVG = "generate_svg";
const TOOL_GENERATE_GIF = "generate_gif";
const TOOL_DECOMPOSE = "decompose_image";
const BASE_INITIALIZE_INSTRUCTIONS =
  "For Fmage 工作流 or configured workflow requests, use fmage-workflow and workflow_image; the following generation prompt rules apply only to ordinary generation/edit entries. " +
  "Select the image skill before interpreting the request or inspecting attachments. Use fmage by default; " +
  "use fmage-direct only when the user explicitly invokes Fmage 直传生图 for this request. " +
  "Quoted command text and earlier invocations do not select an entry. Read only the selected skill and its own references, never both image policies. " +
  "Follow that skill's complete prompt policy, then call the matching base image tool immediately. " +
  "Set prompt_mode to expand for fmage or direct for fmage-direct. This records the entry already selected, not a later prompt-processing step. " +
  "The selection is request-local; polling follows the submitted task without changing its mode. " +
  "Do not create a separate plan, preparation pass, trace/status preflight, or repeated rewrite. " +
  "Use fmage-svg with generate_svg, or fmage-gif with generate_gif, only when the user explicitly invokes Fmage SVG or Fmage GIF for this request; never call those tools otherwise. " +
  "For explicitly requested Fmage SD分层, use fmage-seedream-layers with decompose_image instead of ordinary generation or editing.";
const MAX_EMBEDDED_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_CHILD_OUTPUT_BYTES = 2 * 1024 * 1024;
const HELPER_TIMEOUT_GRACE_SECONDS = 60;
const BATCH_FOREGROUND_WAIT_SECONDS = 40;
const taskStateWrites = new Map();
const PENDING_POLL_FAST_WINDOW_SECONDS = 120;
const PENDING_POLL_FAST_INTERVAL_SECONDS = 5;
const PENDING_POLL_SLOW_INTERVAL_SECONDS = 10;
const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The host that launches this server names its data directory; there is no
// default. FMAGE_CONFIG still points at one exact file for a manual override.
const DATA_HOME = nonEmptyString(process.env.FMAGE_DATA_HOME);
const EXPLICIT_CONFIG_PATH = nonEmptyString(process.env.FMAGE_CONFIG);
const CONFIG_SOURCE = EXPLICIT_CONFIG_PATH ? "FMAGE_CONFIG" : "FMAGE_DATA_HOME";
const CONFIG_PATH = EXPLICIT_CONFIG_PATH || (DATA_HOME ? join(DATA_HOME, "providers.json") : null);
if (!CONFIG_PATH) {
  process.stderr.write(
    "Fmage: FMAGE_DATA_HOME is not set; the launching host must name its data directory.\n",
  );
  process.exit(1);
}
// When running inside a Fmage-managed immutable runtime directory, hold a PID
// lease so concurrent upgrades never remove this directory while a chat is open.
const RUNTIME_RELEASE_MARKER = join(PLUGIN_ROOT, ".fmage-runtime-release.json");
const RUNTIME_LEASE_TOKEN = `${process.pid}-${randomBytes(4).toString("hex")}`;
let runtimeLeasePath = null;
let runtimeLeaseTimer = null;
function acquireRuntimeLease() {
  try {
    if (!existsSync(RUNTIME_RELEASE_MARKER)) return;
    const leasesDir = join(PLUGIN_ROOT, ".leases");
    mkdirSync(leasesDir, { recursive: true });
    runtimeLeasePath = join(leasesDir, `${RUNTIME_LEASE_TOKEN}.json`);
    const startedAt = new Date().toISOString();
    const writeLease = () => {
      if (!runtimeLeasePath) return;
      try {
        writeFileSync(
          runtimeLeasePath,
          JSON.stringify({
            pid: process.pid,
            startedAt,
            heartbeatAt: new Date().toISOString(),
            pluginRoot: PLUGIN_ROOT,
          }) + "\n",
          "utf8",
        );
      } catch {
        // Best-effort heartbeat; avoid crashing an active chat if lease dir is read-only.
      }
    };
    writeLease();
    runtimeLeaseTimer = setInterval(writeLease, 60_000);
    runtimeLeaseTimer.unref();
  } catch {
    runtimeLeasePath = null;
  }
}
function releaseRuntimeLeaseSync() {
  if (runtimeLeaseTimer) {
    clearInterval(runtimeLeaseTimer);
    runtimeLeaseTimer = null;
  }
  if (!runtimeLeasePath) return;
  try {
    unlinkSync(runtimeLeasePath);
  } catch {
    // Already removed or read-only.
  }
  runtimeLeasePath = null;
}
acquireRuntimeLease();

// Track active paid/long-running jobs so DeepSeek hot-reload avoids unloading mid-request.
const ACTIVE_JOBS_PATH = DATA_HOME ? join(DATA_HOME, ".fmage-active-jobs.json") : null;
let activeJobCount = 0;
function syncActiveJobsMarkerSync() {
  if (!ACTIVE_JOBS_PATH) return;
  try {
    if (activeJobCount <= 0) {
      try {
        const existing = JSON.parse(readFileSync(ACTIVE_JOBS_PATH, "utf8"));
        if (existing?.pid === process.pid) unlinkSync(ACTIVE_JOBS_PATH);
      } catch {
        // Missing or owned by another process.
      }
      return;
    }
    mkdirSync(dirname(ACTIVE_JOBS_PATH), { recursive: true });
    writeFileSync(
      ACTIVE_JOBS_PATH,
      JSON.stringify({
        pid: process.pid,
        activeCount: activeJobCount,
        updatedAt: new Date().toISOString(),
      }) + "\n",
      "utf8",
    );
  } catch {
    // Non-fatal marker failure.
  }
}
function cleanupRuntimeMarkersSync() {
  activeJobCount = 0;
  syncActiveJobsMarkerSync();
  releaseRuntimeLeaseSync();
}
process.on("exit", cleanupRuntimeMarkersSync);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    cleanupRuntimeMarkersSync();
    process.exit(0);
  });
}
// Only a host that ships the Fmage sidebar sets this. Elsewhere there is no
// markup argument, and sidebar layers and originals are never read.
const SIDEBAR_ENABLED = process.env.FMAGE_SIDEBAR === "1";
// Only the Codex registration names this: its session log is the one place
// that keeps the marked preview from Codex's own markup tool.
const CODEX_SESSIONS = nonEmptyString(process.env.FMAGE_CODEX_SESSIONS);
const CODEX_MARKS_SCRIPT = join(PLUGIN_ROOT, "scripts", "codex_marks.py");
const TRANSPORT_OPENAI_IMAGES = "openai-images";
// Layers saved by the sidebar; the MCP server picks the newest unused one up by
// itself so no path ever has to enter the conversation. The location contract
// is shared with adapters/deepseek/annotation-api.mjs: <cache_dir>/annotations
// when the user set a cache directory, else <os temp>/fmage/annotations. Both
// are read, because a save falls back to temp when cache_dir is unwritable.
const ANNOTATION_DIR_NAME = "annotations";
// Unused layers wait a day, like adapters/deepseek/annotation-api.mjs.
const ANNOTATION_TTL_MS = 24 * 60 * 60 * 1000;
const ANNOTATION_USED_RETENTION_MS = 24 * 60 * 60 * 1000;
const ANNOTATION_ID_PATTERN = /^[a-z0-9]{8,40}$/;
// Ordinary marks can use a luma grid to recognize a resized or re-encoded
// copy. A hard mask must never be selected by this heuristic.
const ANNOTATION_FINGERPRINT_SCRIPT = join(PLUGIN_ROOT, "scripts", "image_fingerprint.py");
// Mean absolute luma difference per cell. A host-resized copy measures under
// 1 and the browser's grid matches PIL's within 0.5; distinct photos measure 20+.
const ANNOTATION_FINGERPRINT_TOLERANCE = 3;
const ANNOTATION_ASPECT_TOLERANCE = 0.02;
// Originals the Desktop composer uploaded (adapters/deepseek/originals-api.mjs),
// at <cache_dir>/originals or <os temp>/fmage/originals like the layers. The
// conversation hands tools a normalized copy of each attachment (at most
// 2048x2048, re-encoded); an edit recognizes that copy and sends the original.
const ORIGINAL_DIR_NAME = "originals";
const ORIGINAL_RESTORE_SCRIPT = join(PLUGIN_ROOT, "scripts", "original_restore.py");
// Only files in the host's attachment store are copies worth replacing.
const HOST_ATTACHMENT_PATTERN = /[\\/]attachments[\\/]v1[\\/]objects[\\/][0-9a-f]{2}[\\/][0-9a-f]{64}$/i;
const ORIGINAL_SHA256_PATTERN = /^[a-f0-9]{64}$/;
// An upload still arriving when the edit starts is waited for this long.
const ORIGINAL_UPLOAD_WAIT_MS = 5000;
const ORIGINAL_STALE_UPLOAD_MS = 10 * 60 * 1000;
// The markup channel takes a first image of at most 16777216 pixels, and the
// Images API at most 50 MiB per input; a larger original is scaled to fit.
const ORIGINAL_MAX_PIXELS = 16_777_216;
const ORIGINAL_MAX_BYTES = 50 * 1024 * 1024;
const workflowService = createWorkflowService(CONFIG_PATH);
const TRANSPORT_GEMINI_GENERATE_CONTENT = "gemini-generate-content";
const TRANSPORT_MIDJOURNEY = "midjourney";
const MIDJOURNEY_CONTRACT = JSON.parse(
  readFileSync(join(PLUGIN_ROOT, "config", "midjourney-v8.2-contract.json"), "utf8"),
);
const BANANA_MODEL_CAPABILITY_SPEC = JSON.parse(
  readFileSync(join(PLUGIN_ROOT, "config", "banana-model-capabilities.json"), "utf8"),
);
// Share family boundaries with the Python transports; never rewrite the wire model ID.
const GPT_IMAGE_MODEL_PATTERNS = Object.fromEntries(
  Object.entries(JSON.parse(
    readFileSync(join(PLUGIN_ROOT, "config", "gpt-image-model-families.json"), "utf8"),
  )).map(([family, pattern]) => [family, new RegExp(pattern, "i")]),
);
// Families documented to accept quality xhigh and max; keep in sync with the Python transport.
const GPT_IMAGE_EXTENDED_QUALITY_FAMILIES = ["gpt-image-2.5", "gpt-image-2.6"];
// Families whose edits accept a separate transparent annotation layer; the API
// guide covers GPT Image 2.5 and 2.6, which is wider than the 2.6-only formats.
const GPT_IMAGE_MARKUP_FAMILIES = ["gpt-image-2.5", "gpt-image-2.6"];
const ASYNC_DEFAULT_RESPONSE_FORMAT = "url";

// Seedream generation uses OpenAI-compatible image endpoints with its own
// model capabilities; the retired Ark transports are not public choices.
const TRANSPORT_SEEDREAM = "seedream";
const OPENAI_COMPATIBLE_IMAGE_TRANSPORTS = new Set([TRANSPORT_OPENAI_IMAGES, TRANSPORT_SEEDREAM]);
const isOpenAiCompatibleImageProvider = (provider) =>
  OPENAI_COMPATIBLE_IMAGE_TRANSPORTS.has(provider?.transport);

const TRANSPORTS = {
  [TRANSPORT_SEEDREAM]: join(PLUGIN_ROOT, "scripts", "seedream_images_transport.py"),
  [TRANSPORT_MIDJOURNEY]: join(PLUGIN_ROOT, "scripts", "midjourney_transport.py"),
  [TRANSPORT_OPENAI_IMAGES]: join(PLUGIN_ROOT, "scripts", "openai_images_transport.py"),
  [TRANSPORT_GEMINI_GENERATE_CONTENT]: join(
    PLUGIN_ROOT,
    "scripts",
    "gemini_generate_content_transport.py",
  ),
};
const EDIT_ARGUMENT_MAPPINGS = {
  [TRANSPORT_MIDJOURNEY]: { primaryImageIndex: "--primary-image-index" },
  [TRANSPORT_OPENAI_IMAGES]: { primaryImageIndex: "--primary-image-index" },
  [TRANSPORT_SEEDREAM]: { primaryImageIndex: "--primary-image-index" },
  [TRANSPORT_GEMINI_GENERATE_CONTENT]: { primaryImageIndex: "--primary-image-index" },
};
const ASYNC_TRANSPORT_SCRIPT = join(PLUGIN_ROOT, "scripts", "openai_images_async_transport.py");
const SEEDREAM_ASYNC_SCRIPT = join(PLUGIN_ROOT, "scripts", "seedream_images_async_transport.py");
const REGRESSION_SCRIPT = join(
  PLUGIN_ROOT,
  "skills",
  "fmage-image-regression",
  "scripts",
  "degrade_image.py",
);

const JsonRpcError = {
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}


function stripJsonBom(value) {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function configBaseDir() {
  return dirname(CONFIG_PATH);
}

function readConfigForPaths() {
  try {
    return JSON.parse(stripJsonBom(readFileSync(CONFIG_PATH, "utf8")));
  } catch {
    return null;
  }
}

function resolveConfigDirectory(value, fallback) {
  const directory = nonEmptyString(value);
  return directory ? resolve(configBaseDir(), directory) : fallback;
}

function outputDirectoryOverride(args) {
  return args.output_dir_user_requested === true ? nonEmptyString(args.output_dir) : null;
}

function configuredGlobalCacheRoot() {
  const config = readConfigForPaths();
  return resolveConfigDirectory(config?.cache_dir, join(configBaseDir(), "cache"));
}

function configuredGlobalOutputRoot() {
  const config = readConfigForPaths();
  return resolveConfigDirectory(config?.output_dir, null);
}

function providerSetting(provider, key) {
  return nonEmptyString(provider?.raw?.[key]) || nonEmptyString(provider?.config?.[key]);
}

function finalOutputRoot(args, provider) {
  return resolveConfigDirectory(
    outputDirectoryOverride(args) || providerSetting(provider, "output_dir"),
    configuredGlobalOutputRoot() || join(configBaseDir(), "outputs", provider.name),
  );
}

function transportOutputRoot(args, provider) {
  return resolveConfigDirectory(
    nonEmptyString(args._transport_output_dir) || providerSetting(provider, "cache_dir"),
    join(configuredGlobalCacheRoot(), provider.name),
  );
}

function normalizeDisplayPath(value) {
  const path = nonEmptyString(value);
  return path ? path.replaceAll("\\", "/") : null;
}

function markdownPath(value) {
  const path = normalizeDisplayPath(value);
  if (!path) return null;
  // Keep the Windows drive colon recognizable to hosts that distinguish local
  // paths from external URLs, while escaping characters that break Markdown.
  return encodeURI(path).replaceAll("#", "%23").replaceAll("?", "%3F");
}

function imageFileLinks(paths) {
  return paths
    .map((path, index) => {
      const destination = markdownPath(path);
      return destination ? `[打开生成图片${paths.length > 1 ? ` ${index + 1}` : ""}](${destination})` : null;
    })
    .filter(Boolean);
}

function imageMimeType(value) {
  const path = nonEmptyString(value)?.toLowerCase();
  if (!path) return null;
  if (path.endsWith(".png")) return "image/png";
  if (path.endsWith(".jpg") || path.endsWith(".jpeg")) return "image/jpeg";
  if (path.endsWith(".webp")) return "image/webp";
  // GIF embeds natively. SVG is delivered by path/link only: MCP image content
  // supports raster media, and hosts that render SVG do so from the link.
  if (path.endsWith(".gif")) return "image/gif";
  return null;
}

function appendOption(argv, flag, value) {
  if (value === undefined || value === null || value === "") return;
  argv.push(flag, String(value));
}

function appendFlag(argv, flag, enabled) {
  if (enabled) argv.push(flag);
}

function timestampForPath(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function compactFailureMessage(error) {
  if (error?.stage === "submission_uncertain") return "submission connection lost; remote generation state unknown";
  const message = errorMessage(error).replace(/\s+/g, " ").trim();
  const http = message.match(/\bHTTP\s+(\d{3})\b/i);
  if (http) return `HTTP ${http[1]}`;
  if (/timed out/i.test(message)) return "timeout";
  if (/Network error/i.test(message)) return "network_error";
  return message.length > 160 ? `${message.slice(0, 157)}...` : message;
}

function transportFailureFields(error) {
  return Object.fromEntries(
    [
      "provider", "provider_transport", "provider_model",
      "stage", "remote_task_id", "remote_status", "checkpoint", "recovery_id",
      "generation_resubmitted", "download_error",
    ]
      .filter((key) => error?.[key] !== undefined)
      .map((key) => [key, error[key]]),
  );
}

// A failed request must name the provider that actually received it. The agent
// otherwise repeats the provider from the previous success, which makes a
// composer-pill switch look like it was ignored.
function attachProviderFailureContext(error, provider) {
  if (!provider || !error || typeof error !== "object") return error;
  for (const [key, value] of Object.entries({
    provider: provider.name,
    provider_transport: provider.transport,
    provider_model: provider.model,
  })) {
    if (value !== undefined && error[key] === undefined) error[key] = value;
  }
  const prefix = `Provider "${provider.name}"${provider.model ? ` (${provider.model})` : ""}`;
  if (!errorMessage(error).startsWith(prefix)) {
    error.message = `${prefix}: ${errorMessage(error)}`;
  }
  return error;
}

function jsonTrace(value) {
  if (value === undefined) return null;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function numberedBlock(values) {
  return values.map((value, index) => `[${index + 1}]\n${value}`).join("\n\n");
}

function normalizedStringArray(value) {
  return Array.isArray(value)
    ? value.map((item) => nonEmptyString(item)).filter(Boolean)
    : [];
}

function planTraceText(trace) {
  const lines = ["Fmage preflight trace."];
  const promptMode = nonEmptyString(trace.prompt_mode);
  if (promptMode) lines.push(`Prompt mode: ${promptMode}`);
  const targetTool = nonEmptyString(trace.image_tool);
  if (targetTool) lines.push(`Target image tool: ${targetTool}`);

  const plan = jsonTrace(trace.image_job_plan);
  if (plan) lines.push(`ImageJobPlan:\n${plan}`);

  const argsPreview = jsonTrace(trace.call_arguments_preview);
  if (argsPreview) lines.push(`Image tool arguments preview:\n${argsPreview}`);

  const prompts = normalizedStringArray(trace.prompts);
  if (prompts.length) {
    lines.push(`Prompts to submit:\n${numberedBlock(prompts)}`);
  }

  const inputImages = normalizedStringArray(trace.input_images);
  if (inputImages.length) {
    lines.push(`Input images:\n${inputImages.join("\n")}`);
  }

  const notes = normalizedStringArray(trace.notes);
  if (notes.length) {
    lines.push(`Notes:\n${notes.join("\n")}`);
  }

  return lines.join("\n\n");
}

function isoNow() {
  return new Date().toISOString();
}

function taskStoreRoot() {
  return join(configuredGlobalCacheRoot(), "tasks");
}

function createTaskId(command) {
  return `task_${timestampForPath()}_${command}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
}

function validTaskId(value) {
  return /^[A-Za-z0-9_.-]+$/.test(value);
}

function taskStatePath(taskId) {
  if (!validTaskId(taskId)) {
    throw new Error("Invalid task_id.");
  }
  return join(taskStoreRoot(), taskId, "state.json");
}

async function writeTaskState(task) {
  const statePath = taskStatePath(task.task_id);
  // Capture each snapshot now, serialize writes, and publish atomically so a
  // status reader never observes a truncated or older concurrent snapshot.
  const snapshot = JSON.stringify(orderImageRecordFields(task), null, 2);
  const previous = taskStateWrites.get(task.task_id) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    await mkdir(dirname(statePath), { recursive: true });
    const temporary = `${statePath}.${process.pid}.tmp`;
    await writeFile(temporary, snapshot, "utf8");
    await rename(temporary, statePath);
  });
  taskStateWrites.set(task.task_id, pending);
  try {
    await pending;
  } finally {
    if (taskStateWrites.get(task.task_id) === pending) taskStateWrites.delete(task.task_id);
  }
}

async function readTaskState(taskId) {
  return readTaskStateWithOptions(taskId, {});
}

async function readTaskStateWithOptions(taskId, options = {}) {
  const normalizedTaskId = nonEmptyString(taskId);
  if (!normalizedTaskId) throw new Error("task_id is required.");
  const statePath = taskStatePath(normalizedTaskId);
  const waitSeconds = options.waitSeconds ?? 0;
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > BATCH_FOREGROUND_WAIT_SECONDS) {
    throw new Error(`wait_seconds must be an integer from 0 to ${BATCH_FOREGROUND_WAIT_SECONDS}.`);
  }
  const deadline = Date.now() + waitSeconds * 1000;
  let task;
  do {
    task = JSON.parse(stripJsonBom(await readFile(statePath, "utf8")));
    if (!isActiveImageTask(task) || Date.now() >= deadline) break;
    await new Promise((done) => setTimeout(done, Math.min(1000, deadline - Date.now())));
  } while (true);
  return normalizeTaskForResponse({ ...task, state_path: statePath }, options);
}

function isActiveImageTask(task) {
  return ["submitted", "running"].includes(task.status) ||
    // Older versions labeled unfinished batches partial at the foreground boundary.
    (task.status === "partial" && !task.completed_at);
}

function normalizeTaskForResponse(task, options = {}) {
  task = normalizeSubmittedPromptFields(task);
  const active = isActiveImageTask(task);
  const continuation = {
    terminal: !active,
    running_count: active
      ? Math.max(0, task.requested_count - task.completed_count - task.pending_count - task.failed_count)
      : 0,
    ...(active ? {
      status: task.status === "submitted" ? "submitted" : "running",
      message: "This batch is already submitted and is still running. Do not resubmit the batch or replace it with single-image calls; that creates new billable requests. Follow next_action to wait for this same task.",
      next_action: {
        tool: TOOL_TASK_STATUS,
        arguments: { task_id: task.task_id, wait_seconds: BATCH_FOREGROUND_WAIT_SECONDS },
      },
    } : {}),
  };
  const images = Array.isArray(task.images) ? task.images : [];
  const displayImages = images.map(normalizeDisplayPath).filter(Boolean);
  const manifests = Array.isArray(task.manifests) ? task.manifests : [];
  const displayManifests = manifests.map(normalizeDisplayPath).filter(Boolean);
  const displayManifest = normalizeDisplayPath(task.manifest);
  const displayStatePath = normalizeDisplayPath(task.state_path ?? taskStatePath(task.task_id));

  if (!options.verbose) {
    const includeProviderMetadata = Boolean(options.includeProviderMetadata);
    const compact = {
      task_id: task.task_id,
      status: task.status,
      ...continuation,
      provider: task.provider,
      provider_model: task.provider_model,
      prompt_mode: task.prompt_mode,
      prompt_submitted: task.prompt_submitted,
      prompts_submitted: task.prompts_submitted,
      requested_count: task.requested_count,
      completed_count: task.completed_count,
      pending_count: task.pending_count,
      failed_count: task.failed_count,
      partial_count: task.partial_count,
      grid_images: task.grid_images,
      requested_size: task.requested_size,
      images,
      display_images: displayImages,
      image_metadata: compactImageMetadata(task.image_metadata),
      warnings: shouldExposeWarnings(task) ? normalizedStringArray(task.warnings) : undefined,
      manifests: manifests.length ? manifests : undefined,
      display_manifests: displayManifests.length ? displayManifests : undefined,
      manifest: task.manifest,
      display_manifest: displayManifest,
      error: task.error,
      prompt_provenance: includeProviderMetadata ? task.prompt_provenance : undefined,
      prompt_provenances: includeProviderMetadata ? task.prompt_provenances : undefined,
      provider_response_metadata: includeProviderMetadata
        ? task.provider_response_metadata
        : undefined,
      provider_response_metadata_items: includeProviderMetadata
        ? task.provider_response_metadata_items
        : undefined,
    };
    Object.keys(compact).forEach((key) => {
      if (compact[key] === undefined) delete compact[key];
    });
    return compact;
  }

  const normalized = {
    ...task,
    ...continuation,
    display_images: displayImages,
    display_manifests: displayManifests,
    display_manifest: displayManifest,
    display_state_path: displayStatePath,
  };
  delete normalized.task_dir;
  return normalized;
}

function compactImageMetadata(metadata) {
  if (!Array.isArray(metadata)) return undefined;
  const compact = metadata
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const next = {};
      if (typeof item.width === "number") next.width = item.width;
      if (typeof item.height === "number") next.height = item.height;
      if (typeof item.aspect_ratio === "number") next.aspect_ratio = item.aspect_ratio;
      return Object.keys(next).length ? next : null;
    })
    .filter(Boolean);
  return compact.length ? compact : undefined;
}

function shouldExposeWarnings(result, { verbose = false } = {}) {
  const warnings = normalizedStringArray(result?.warnings);
  if (!warnings.length) return false;
  if (verbose) return true;

  // A completed image can still have an actionable requested-vs-returned
  // dimension mismatch. Keep that warning visible to the caller.
  if (warnings.some((warning) => /requested\s+\d+x\d+|dimensions|size/i.test(warning))) {
    return true;
  }
  if (warnings.some((warning) => /responseFormat\.image\.mimeType|IMAGE_PNG is unavailable|hard mask/i.test(warning))) {
    return true;
  }
  if (warnings.some((warning) => /^Midjourney expected \d+ single images/u.test(warning))) return true;

  const images = Array.isArray(result?.images) ? result.images : [];
  const failedCount = Number(result?.failed_count ?? 0);
  const pendingCount = Number(result?.pending_count ?? 0);
  const status = nonEmptyString(result?.status);
  return (
    images.length === 0 ||
    failedCount > 0 ||
    pendingCount > 0 ||
    ["failed", "partial", "pending", "pending_expired"].includes(status)
  );
}

function isPendingResult(result) {
  return Boolean(result && typeof result === "object" && result.pending);
}

function batchStatusFromCounts(completedCount, pendingCount, failedCount, partialCount = 0) {
  if (failedCount === 0 && pendingCount === 0) return partialCount > 0 ? "partial" : "completed";
  if (completedCount > 0) return "partial";
  if (pendingCount > 0) return failedCount > 0 ? "partial" : "pending";
  return "failed";
}

function isExecutablePathSync(candidate) {
  try {
    const info = statSync(candidate);
    if (!info.isFile()) return false;
    if (process.platform === "win32") return true;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableOnPathSync(command, envPath = process.env.PATH || "") {
  if (!command) return null;
  const hasSeparator = command.includes("/") || command.includes("\\") || isAbsolute(command);
  if (hasSeparator) {
    return isExecutablePathSync(command) ? command : null;
  }
  const pathEntries = String(envPath).split(delimiter).filter(Boolean);
  const extensions =
    process.platform === "win32"
      ? (extname(command)
          ? [""]
          : (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean))
      : [""];
  for (const directory of pathEntries) {
    for (const extension of extensions) {
      const candidate = join(directory, `${command}${extension}`);
      if (isExecutablePathSync(candidate)) return candidate;
    }
  }
  return null;
}

let cachedAutoPythonCommand = null;
function pythonCommand() {
  const explicit = nonEmptyString(process.env.FMAGE_PYTHON) || nonEmptyString(process.env.PYTHON);
  if (explicit) return explicit;
  if (cachedAutoPythonCommand && resolveExecutableOnPathSync(cachedAutoPythonCommand)) {
    return cachedAutoPythonCommand;
  }
  const candidates =
    process.platform === "win32"
      ? ["python", "python3"]
      : [
          "python3",
          "/opt/homebrew/bin/python3",
          "/usr/local/bin/python3",
          "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
          "/usr/bin/python3",
          "python",
        ];
  for (const candidate of candidates) {
    const resolved = resolveExecutableOnPathSync(candidate);
    if (resolved) {
      cachedAutoPythonCommand = resolved;
      return resolved;
    }
  }
  return process.platform === "win32" ? "python" : "python3";
}

async function readProviderConfig() {
  let config;
  try {
    config = JSON.parse(stripJsonBom(await readFile(CONFIG_PATH, "utf8")));
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      try {
        await mkdir(dirname(CONFIG_PATH), { recursive: true });
        const starterConfig = await readFile(
          join(PLUGIN_ROOT, "config", "providers.example.json"),
          "utf8",
        );
        await writeFile(CONFIG_PATH, starterConfig, { encoding: "utf8", flag: "wx" });
      } catch (setupError) {
        if (!setupError || typeof setupError !== "object" || setupError.code !== "EEXIST") {
          throw new Error(
            `Fmage could not create its starter configuration at ${normalizeDisplayPath(CONFIG_PATH)}. ` +
              `Details: ${setupError instanceof Error ? setupError.message : String(setupError)}`,
          );
        }
      }
      throw new Error(
        `Fmage needs one-time setup. A starter configuration was created at ` +
          `${normalizeDisplayPath(CONFIG_PATH)}. Open that file, paste each API key into the ` +
          `"api_key" field of its corresponding provider, set "active_providers" to include the providers you want to use, ` +
          `save the file, and retry. Do not paste API keys into chat.`,
      );
    }
    throw new Error(
      `Fmage provider configuration could not be read at ${CONFIG_PATH}. ` +
        `Create it from ${join(PLUGIN_ROOT, "config", "providers.example.json")}. ` +
        `Details: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!config || typeof config !== "object" || !config.providers || typeof config.providers !== "object") {
    throw new Error(`Invalid Fmage configuration at ${CONFIG_PATH}: missing providers object.`);
  }
  return config;
}

function configuredActiveProviders(config) {
  if (Array.isArray(config?.active_providers)) {
    return config.active_providers.map(nonEmptyString).filter(Boolean);
  }
  if (config && Object.prototype.hasOwnProperty.call(config, "active_providers")) {
    throw new Error(`Invalid Fmage configuration at ${CONFIG_PATH}: active_providers must be an array.`);
  }
  if (Array.isArray(config?.active_provider)) {
    return config.active_provider.map(nonEmptyString).filter(Boolean);
  }
  return [nonEmptyString(config?.active_provider)].filter(Boolean);
}

function normalizeProviderLookup(value) {
  return nonEmptyString(value)?.toLowerCase().replace(/[\s_.]+/g, "-").replace(/-+/g, "-") ?? null;
}

function activeProviderMatchesRequest(providerName, requestedProvider) {
  const name = normalizeProviderLookup(providerName);
  const requested = normalizeProviderLookup(requestedProvider);
  if (!name || !requested) return false;
  return (
    name === requested ||
    name.startsWith(`${requested}-`) ||
    name.endsWith(`-${requested}`) ||
    name.includes(`-${requested}-`)
  );
}

function resolveProviderName(config, requestedProvider) {
  const requested = nonEmptyString(requestedProvider);
  const activeProviders = configuredActiveProviders(config);
  if (!requested) {
    // An explicit default wins only while it stays active; otherwise the first
    // active entry remains the implicit default.
    const configuredDefault = nonEmptyString(config?.default_provider);
    const defaultProvider = configuredDefault && activeProviders.includes(configuredDefault)
      ? configuredDefault
      : activeProviders[0];
    if (!defaultProvider) {
      throw new Error(`No active_providers are configured in ${CONFIG_PATH}.`);
    }
    return defaultProvider;
  }

  if (Object.prototype.hasOwnProperty.call(config.providers, requested)) {
    if (activeProviders.includes(requested)) {
      return requested;
    }
    throw new Error(
      `Provider "${requested}" is configured but is not listed in active_providers at ${CONFIG_PATH}. ` +
        `Add it to active_providers and retry.`,
    );
  }

  const matches = Array.from(
    new Set(activeProviders.filter((providerName) => activeProviderMatchesRequest(providerName, requested))),
  );
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    throw new Error(
      `Provider shorthand "${requested}" is ambiguous among active_providers: ` +
        `${matches.join(", ")}. Use the full provider name.`,
    );
  }

  const availableProviders = Object.keys(config.providers || {});
  const activeSummary = activeProviders.length ? activeProviders.join(", ") : "(none)";
  const availableSummary = availableProviders.length ? availableProviders.join(", ") : "(none)";
  throw new Error(
    `Provider "${requested}" does not exist in active config ${normalizeDisplayPath(CONFIG_PATH)} ` +
      `(source: ${CONFIG_SOURCE}) and did not match any active_providers entry. ` +
      `Enabled providers: ${activeSummary}; configured providers: ${availableSummary}. ` +
      `If you edited an exported copy of providers.json, apply it to the active local config path above.`,
  );
}

function defaultActiveProviderName(config) {
  const activeProviders = configuredActiveProviders(config);
  const configuredDefault = nonEmptyString(config?.default_provider);
  return configuredDefault && activeProviders.includes(configuredDefault)
    ? configuredDefault
    : activeProviders[0] ?? null;
}

function providerModelEntries(providerName, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Provider "${providerName}" does not exist in ${CONFIG_PATH}.`);
  }
  if (raw.models === undefined) {
    return [{ model: nonEmptyString(raw.model), transport: nonEmptyString(raw.transport), enabled: true, raw }];
  }
  if (!Array.isArray(raw.models) || raw.models.length === 0) {
    throw new Error(`Provider "${providerName}" models must be a non-empty array in ${CONFIG_PATH}.`);
  }
  const seen = new Set();
  const entries = [];
  for (let index = 0; index < raw.models.length; index += 1) {
    const item = raw.models[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Provider "${providerName}" models[${index}] must be an object in ${CONFIG_PATH}.`);
    }
    const model = nonEmptyString(item.model);
    if (!model) {
      throw new Error(`Provider "${providerName}" models[${index}] must define model in ${CONFIG_PATH}.`);
    }
    if (seen.has(model)) {
      throw new Error(`Provider "${providerName}" defines duplicate model "${model}" in ${CONFIG_PATH}.`);
    }
    seen.add(model);
    if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
      throw new Error(`Provider "${providerName}" model "${model}" enabled must be a boolean.`);
    }
    const enabled = item.enabled !== false;
    const effectiveRaw = { ...raw, ...item };
    // In multi-model mode, per-model protocol flags must not inherit a sibling's top-level value.
    if (!Object.prototype.hasOwnProperty.call(item, "stream")) delete effectiveRaw.stream;
    if (!Object.prototype.hasOwnProperty.call(item, "async_mode")) delete effectiveRaw.async_mode;
    if (!Object.prototype.hasOwnProperty.call(item, "transport")) delete effectiveRaw.transport;
    if (!Object.prototype.hasOwnProperty.call(item, "base_url") || !nonEmptyString(item.base_url)) {
      effectiveRaw.base_url = raw.base_url;
    }
    entries.push({
      model,
      transport: nonEmptyString(item.transport),
      enabled,
      raw: effectiveRaw,
    });
  }
  return entries;
}

function matchEnabledModel(entries, requestedModel) {
  const exact = entries.find((entry) => entry.model === requestedModel);
  if (exact) return exact;
  const lowered = requestedModel.toLowerCase();
  const ciMatches = entries.filter((entry) => entry.model && entry.model.toLowerCase() === lowered);
  return ciMatches.length === 1 ? ciMatches[0] : null;
}

function resolveDefaultModelEntry(config, providerName, entries) {
  const enabled = entries.filter((entry) => entry.enabled);
  if (!enabled.length) {
    throw new Error(`Provider "${providerName}" has no enabled models in ${CONFIG_PATH}.`);
  }
  const defaultProvider = defaultActiveProviderName(config);
  const configuredDefaultModel = nonEmptyString(config?.default_model);
  if (providerName === defaultProvider && configuredDefaultModel) {
    const matched = matchEnabledModel(enabled, configuredDefaultModel);
    if (matched) return matched;
  }
  return enabled[0];
}

function resolveProviderAndEntry(config, requestedProvider, requestedModel) {
  let reqProvider = nonEmptyString(requestedProvider);
  let reqModel = nonEmptyString(requestedModel);
  const activeProviders = configuredActiveProviders(config);

  // Support compact "provider/model" selector when it is not an exact provider name.
  if (
    reqProvider &&
    !reqModel &&
    !Object.prototype.hasOwnProperty.call(config.providers || {}, reqProvider) &&
    reqProvider.includes("/")
  ) {
    const slash = reqProvider.indexOf("/");
    const head = nonEmptyString(reqProvider.slice(0, slash));
    const tail = nonEmptyString(reqProvider.slice(slash + 1));
    if (head && tail) {
      let headName = null;
      if (Object.prototype.hasOwnProperty.call(config.providers || {}, head) && activeProviders.includes(head)) {
        headName = head;
      } else {
        const matches = Array.from(
          new Set(activeProviders.filter((name) => activeProviderMatchesRequest(name, head))),
        );
        if (matches.length === 1) headName = matches[0];
      }
      if (headName) {
        reqProvider = headName;
        reqModel = tail;
      }
    }
  }

  if (!reqProvider && reqModel) {
    const defaultProvider = defaultActiveProviderName(config);
    if (defaultProvider && config.providers?.[defaultProvider]) {
      const defaultEntries = providerModelEntries(defaultProvider, config.providers[defaultProvider]);
      const matched = matchEnabledModel(defaultEntries.filter((e) => e.enabled), reqModel);
      if (matched) {
        return { providerName: defaultProvider, raw: config.providers[defaultProvider], entries: defaultEntries, entry: matched };
      }
    }
    const candidates = [];
    for (const name of activeProviders) {
      const raw = config.providers?.[name];
      if (!raw || typeof raw !== "object") continue;
      const entries = providerModelEntries(name, raw);
      const matched = matchEnabledModel(entries.filter((e) => e.enabled), reqModel);
      if (matched) candidates.push({ providerName: name, raw, entries, entry: matched });
    }
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      throw new Error(
        `Model "${reqModel}" is enabled on multiple active providers: ` +
          `${candidates.map((c) => `${c.providerName}/${c.entry.model}`).join(", ")}. Specify provider explicitly.`,
      );
    }
    throw new Error(
      `Model "${reqModel}" is not enabled on any active provider in ${normalizeDisplayPath(CONFIG_PATH)}.`,
    );
  }

  const providerName = resolveProviderName(config, reqProvider);
  const raw = config.providers[providerName];
  const entries = providerModelEntries(providerName, raw);
  const enabled = entries.filter((entry) => entry.enabled);
  if (!enabled.length) {
    throw new Error(`Provider "${providerName}" has no enabled models in ${CONFIG_PATH}.`);
  }
  if (reqModel) {
    const matched = matchEnabledModel(enabled, reqModel);
    if (!matched) {
      throw new Error(
        `Model "${reqModel}" is not enabled on provider "${providerName}" in ${CONFIG_PATH}. ` +
          `Enabled models: ${enabled.map((e) => e.model).join(", ")}.`,
      );
    }
    return { providerName, raw, entries, entry: matched };
  }
  return { providerName, raw, entries, entry: resolveDefaultModelEntry(config, providerName, entries) };
}

async function resolveProvider(requestedProvider, requireKey = true, requestedModel = null) {
  const config = await readProviderConfig();
  const { providerName, raw: providerRaw, entries, entry } = resolveProviderAndEntry(
    config,
    requestedProvider,
    requestedModel,
  );
  const raw = entry.raw;

  const removedPromptFields = ["compatibility", "compatibility_profile", "prompt_profile", "prompt_policy"];
  const configuredRemovedPromptFields = removedPromptFields.filter((field) =>
    Object.prototype.hasOwnProperty.call(raw, field),
  );
  if (configuredRemovedPromptFields.length) {
    throw new Error(
      `Provider "${providerName}" uses removed prompt-preparation fields: ` +
        `${configuredRemovedPromptFields.join(", ")}. Remove them from ${CONFIG_PATH}.`,
    );
  }
  const configuredTransport = nonEmptyString(raw.transport);
  const transport = configuredTransport;
  if (raw.transport_profile !== undefined) throw new Error("Legacy transport_profile must be migrated before use.");
  let asyncMode = raw.async_mode === true;
  if (raw.async_mode !== undefined && typeof raw.async_mode !== "boolean") throw new Error("async_mode must be a boolean.");
  const streamMode = raw.stream === true;
  if (raw.stream !== undefined && typeof raw.stream !== "boolean") throw new Error("stream must be a boolean.");
  const authScheme = nonEmptyString(raw.auth_scheme) || "x-goog-api-key";
  if (!["bearer", "x-goog-api-key"].includes(authScheme)) throw new Error("Unsupported auth_scheme.");
  timeoutSeconds(raw.timeout);
  const baseUrl = nonEmptyString(raw.base_url);
  const model = nonEmptyString(raw.model);
  const apiKeyEnv = nonEmptyString(raw.api_key_env);
  const apiKey = nonEmptyString(raw.api_key) || (apiKeyEnv ? nonEmptyString(process.env[apiKeyEnv]) : null);
  if (!transport || !TRANSPORTS[transport]) {
    throw new Error(
      `Provider "${providerName}" has unsupported transport "${configuredTransport ?? ""}". ` +
        `Use one of: ${Object.keys(TRANSPORTS).join(", ")}.`,
    );
  }
  if (!baseUrl || !model) {
    throw new Error(`Provider "${providerName}" must define base_url and model in ${CONFIG_PATH}.`);
  }
  if (SEEDREAM_TRANSPORTS.includes(transport)) {
    seedreamModelCapability({ transport, model, raw });
    asyncMode = false;
  }
  let midjourney = null;
  if (transport === TRANSPORT_MIDJOURNEY) {
    midjourney = MIDJOURNEY_CONTRACT;
    asyncMode = true;
    if (streamMode) {
      throw new Error(`Provider "${providerName}" uses midjourney, which is asynchronous and does not support stream.`);
    }
  }
  if (asyncMode && streamMode) {
    throw new Error(`Provider "${providerName}" cannot enable both async_mode and stream.`);
  }
  const responseFormat = nonEmptyString(raw.response_format);
  if (responseFormat && !["url", "b64_json"].includes(responseFormat)) throw new Error("Unsupported response_format.");
  if (requireKey && !apiKey) {
    throw new Error(
      `Provider "${providerName}" has no API key. Open ${normalizeDisplayPath(CONFIG_PATH)}, ` +
        `paste the key into providers.${providerName}.api_key, save the file, and retry` +
        (apiKeyEnv ? `; alternatively define environment variable ${apiKeyEnv}` : "") +
        `. Do not paste API keys into chat.`,
    );
  }

  return {
    name: providerName,
    transport,
    asyncMode,
    stream: streamMode,
    authScheme,
    baseUrl,
    model,
    apiKey,
    apiKeyConfigured: Boolean(apiKey),
    apiKeySource: nonEmptyString(raw.api_key) ? "external_config" : apiKey ? `environment:${apiKeyEnv}` : "missing",
    midjourney,
    config,
    raw,
    providerRaw,
    models: entries,
  };
}

function helperTimeoutMilliseconds(value) {
  const seconds = timeoutSeconds(value);
  return seconds === null ? null : (seconds + HELPER_TIMEOUT_GRACE_SECONDS) * 1000;
}

function appendBoundedOutput(current, chunk, streamName, child) {
  if (Buffer.byteLength(current, "utf8") + Buffer.byteLength(chunk, "utf8") > MAX_CHILD_OUTPUT_BYTES) {
    const error = new Error(`Fmage helper ${streamName} exceeded ${MAX_CHILD_OUTPUT_BYTES} bytes.`);
    child.kill();
    throw error;
  }
  return current + chunk;
}

function makeRuntimeError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.fatal_runtime = true;
  return error;
}

function diagnoseProcessLaunch(command, argv, childEnv, fallbackError = null) {
  let cwdStat = null;
  try {
    cwdStat = statSync(PLUGIN_ROOT);
  } catch {
    cwdStat = null;
  }
  if (!cwdStat || !cwdStat.isDirectory()) {
    return makeRuntimeError(
      "FMAGE_PLUGIN_DIR_MISSING",
      `当前聊天使用的旧版 Fmage 插件目录已被清理或移动 (${normalizeDisplayPath(PLUGIN_ROOT)})。` +
        `请开启新聊天以加载新版插件，或重新运行 Fmage 本地运行时刷新。` +
        (fallbackError ? ` [底层错误: ${errorMessage(fallbackError)}]` : ""),
    );
  }

  const scriptArg = Array.isArray(argv) && typeof argv[0] === "string" ? argv[0] : "";
  if (scriptArg && (scriptArg.endsWith(".py") || scriptArg.endsWith(".mjs"))) {
    let scriptStat = null;
    try {
      scriptStat = statSync(scriptArg);
    } catch {
      scriptStat = null;
    }
    if (!scriptStat || !scriptStat.isFile()) {
      return makeRuntimeError(
        "FMAGE_SCRIPT_MISSING",
        `Fmage 运行脚本不存在 (${normalizeDisplayPath(scriptArg)})，当前插件目录可能已被清理或不完整。` +
          `请开启新聊天以加载新版插件，或重新安装。` +
          (fallbackError ? ` [底层错误: ${errorMessage(fallbackError)}]` : ""),
      );
    }
  }

  const resolvedExe = resolveExecutableOnPathSync(command, childEnv?.PATH ?? process.env.PATH ?? "");
  if (!resolvedExe) {
    return makeRuntimeError(
      "FMAGE_PYTHON_UNAVAILABLE",
      `未找到可执行的 Python 解释器 ("${command}")。` +
        `请检查 FMAGE_PYTHON 配置、确保当前机器已安装 Python 3，或重新运行安装自检。` +
        (fallbackError ? ` [底层错误: ${errorMessage(fallbackError)}]` : ""),
    );
  }

  if (fallbackError) {
    if (fallbackError.code === "EACCES" || fallbackError.code === "EPERM") {
      return makeRuntimeError(
        "FMAGE_PYTHON_NOT_EXECUTABLE",
        `Python 解释器没有执行权限 ("${command}")：${errorMessage(fallbackError)}`,
      );
    }
    return fallbackError;
  }
  return null;
}

function runProcess(command, argv, extraEnv = {}, options = {}) {
  const childEnv = { ...process.env, ...extraEnv };
  const preflightError = diagnoseProcessLaunch(command, argv, childEnv);
  if (preflightError) {
    return Promise.reject(preflightError);
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, argv, {
      cwd: PLUGIN_ROOT,
      env: childEnv,
      windowsHide: true,
      shell: false,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let pendingError = null;
    const timeoutMs = helperTimeoutMilliseconds(options.timeoutSeconds);
    const timeout = timeoutMs === null ? null : setTimeout(() => {
      pendingError = new Error(`Fmage helper timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
      child.kill();
    }, timeoutMs);
    const rejectOnce = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      rejectPromise(error);
    };
    const resolveOnce = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolvePromise(value);
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      try {
        stdout = appendBoundedOutput(stdout, chunk, "stdout", child);
      } catch (error) {
        pendingError = error;
      }
    });
    child.stderr.on("data", (chunk) => {
      try {
        stderr = appendBoundedOutput(stderr, chunk, "stderr", child);
      } catch (error) {
        pendingError = error;
      }
    });
    child.on("error", (error) => {
      rejectOnce(diagnoseProcessLaunch(command, argv, childEnv, error) ?? error);
    });
    child.on("close", (code) => {
      if (pendingError) {
        rejectOnce(pendingError);
        return;
      }
      if (code !== 0) {
        const error = new Error(stderr.trim() || stdout.trim() || `Fmage helper exited with code ${code}.`);
        try {
          const failure = JSON.parse(stdout);
          if (failure.failure_type === "fmage_transport_failure") {
            error.message = failure.error;
            Object.assign(error, transportFailureFields(failure));
            if (failure.timing && typeof failure.timing === "object") error.timing = failure.timing;
          }
        } catch {
          // Other helpers still report plain stderr on failure.
        }
        rejectOnce(error);
        return;
      }
      try {
        resolveOnce(JSON.parse(stdout));
      } catch {
        rejectOnce(new Error(`Fmage helper returned invalid JSON: ${stdout.slice(0, 1000)}`));
      }
    });
  });
}

// Regression writes into the same output folder as image generation. This
// server resolves that folder once so the helper never reads the configuration.
function regressionOutputRoot() {
  const config = readConfigForPaths();
  const active = Array.isArray(config?.active_providers)
    ? config.active_providers.map(nonEmptyString).filter(Boolean)
    : [];
  const name = active[0];
  const raw = name && config?.providers ? config.providers[name] : null;
  return raw && typeof raw === "object"
    ? finalOutputRoot({}, { name, raw })
    : join(configBaseDir(), "outputs", "regression");
}

async function runImageRegression(args) {
  const image = nonEmptyString(args.image);
  if (!image) throw new Error("regress_image requires a local image path.");
  const result = await runProcess(
    pythonCommand(),
    [REGRESSION_SCRIPT, "--input", image, "--output-dir", regressionOutputRoot()],
    { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    {},
  );
  const output = normalizeDisplayPath(result.output);
  return {
    ...result,
    output,
    display_images: output ? [output] : [],
  };
}

function regressionResultText(result) {
  const output = nonEmptyString(result.output);
  const original = Array.isArray(result.original_size) ? result.original_size : [];
  const finalSize = Array.isArray(result.output_size) ? result.output_size : [];
  const lines = ["处理完成。"];
  if (output) {
    const destination = markdownPath(output) || output;
    lines.push(`- 输出：[${output.split("/").pop()}](${destination})`);
  }
  if (finalSize.length === 2) {
    const originalText = original.length === 2 ? `（原图 ${original[0]} × ${original[1]}）` : "";
    lines.push(`- 尺寸：${finalSize[0]} × ${finalSize[1]}${originalText}`);
  }
  return lines.join("\n\n");
}

function commonArguments(args, promptFile, provider) {
  const outputDir = transportOutputRoot(args, provider);
  const argv = ["--prompt-file", promptFile];

  appendOption(argv, "--base-url", provider.baseUrl);
  appendOption(argv, "--model", provider.model);
  appendOption(argv, "--api-key-env", "FMAGE_ACTIVE_API_KEY");
  if (isSeedreamProvider(provider)) {
    appendOption(argv, "--transport", provider.transport);
    appendOption(argv, "--size", args.size);
    appendOption(argv, "--aspect", args.aspect);
    appendFlag(argv, "--aspect-user-requested", args.aspect_user_requested);
    appendOption(argv, "--resolution", args.resolution);
    appendOption(argv, "--output-format", args.output_format ?? "png");
    appendOption(argv, "--response-format", args.response_format ?? provider.raw.response_format);
    appendOption(argv, "--background", args.background ?? "opaque");
    appendOption(argv, "--max-images", args.max_images);
    appendFlag(argv, "--text-recognition", args.text_recognition);
    appendOption(argv, "--output-dir", outputDir);
    appendOption(argv, "--timeout", timeoutSeconds(args.timeout, provider.raw.timeout));
    appendFlag(argv, "--dry-run", args.dry_run);
    return argv;
  }
  if (provider.transport === TRANSPORT_MIDJOURNEY) {
    appendOption(argv, "--output-dir", outputDir);
    appendOption(argv, "--timeout", timeoutSeconds(args.timeout, provider.raw.timeout));
    appendFlag(argv, "--dry-run", args.dry_run);
    return argv;
  }
  appendOption(argv, "--size", args.size);
  appendOption(argv, "--aspect", args.aspect);
  if (provider.transport === TRANSPORT_SEEDREAM) {
    appendFlag(argv, "--aspect-user-requested", args.aspect_user_requested);
  }
  appendOption(argv, "--resolution", args.resolution);
  if (provider.transport !== TRANSPORT_SEEDREAM) {
    appendOption(argv, "--quality", args.quality ?? defaultQualityForProvider(provider));
  }
  appendOption(argv, "--output-dir", outputDir);
  appendOption(argv, "--timeout", timeoutSeconds(args.timeout, provider.raw.timeout));

  if (isOpenAiCompatibleImageProvider(provider)) {
    if (provider.transport === TRANSPORT_OPENAI_IMAGES) {
      appendOption(argv, "--moderation", args.moderation ?? "low");
      appendOption(argv, "--output-compression", args.output_compression);
      appendSpecialFormatArguments(argv, args, provider);
    }
    appendOption(argv, "--background", args.background ?? (provider.transport === TRANSPORT_SEEDREAM ? "opaque" : "auto"));
    appendOption(argv, "--output-format", args.output_format ?? "png");
  } else if (provider.transport === TRANSPORT_GEMINI_GENERATE_CONTENT) {
    appendOption(argv, "--generation-config-format", provider.raw.generation_config_format);
    appendOption(argv, "--output-format", args.output_format ?? "png");
    appendOption(argv, "--thinking-level", args.thinking_level);
    appendOption(argv, "--background", args.background);
    appendFlag(argv, "--google-search", googleSearchForProvider(provider));
    appendOption(
      argv,
      "--auth-scheme",
      provider.authScheme,
    );
  }

  appendOption(argv, "--pending-total-timeout", args._pending_total_timeout
    ? timeoutSeconds(args._pending_total_timeout, args.timeout, provider.raw.timeout)
    : args._pending_total_timeout);
  appendOption(argv, "--pending-fast-window", args._pending_fast_window);
  appendOption(argv, "--pending-fast-interval", args._pending_fast_interval);
  appendOption(argv, "--pending-slow-interval", args._pending_slow_interval);

  appendFlag(argv, "--stream", provider.stream);
  appendFlag(argv, "--dry-run", args.dry_run);
  return argv;
}

function asyncTransportScript(provider) {
  return provider.transport === TRANSPORT_SEEDREAM ? SEEDREAM_ASYNC_SCRIPT : ASYNC_TRANSPORT_SCRIPT;
}

function providerTransportScript(provider) {
  return provider.asyncMode && isOpenAiCompatibleImageProvider(provider)
    ? asyncTransportScript(provider) : TRANSPORTS[provider.transport];
}

function appendEditArguments(argv, args, provider) {
  const mapping = EDIT_ARGUMENT_MAPPINGS[provider.transport];
  if (isOpenAiCompatibleImageProvider(provider)) {
    const imageField = nonEmptyString(provider.raw.image_field);
    if (imageField && !["auto", "image", "image[]"].includes(imageField)) {
      throw new Error('Provider image_field must be "auto", "image", or "image[]".');
    }
    appendOption(argv, "--image-field", imageField);
  }
  if (Number.isInteger(args.primary_image_index)) {
    if (!mapping?.primaryImageIndex) {
      throw new Error(`Transport "${provider.transport}" does not support primary_image_index.`);
    }
    appendOption(argv, mapping.primaryImageIndex, args.primary_image_index);
  }
  // Absent markup/mask appends nothing: the transport sees no flag and writes no
  // extra part, so a plain or flattened edit never carries a stray layer.
  appendOption(argv, "--markup", args.markup);
  appendOption(argv, "--mask", args.mask);
  // The layer saved in flatten mode is painted onto the first image here, so
  // the user still sends only the picture they attached.
  appendOption(argv, "--flatten-markup", args._flatten_markup);
}

function asyncImageArguments(args, promptFile, provider) {
  const outputDir = transportOutputRoot(args, provider);
  const argv = ["--prompt-file", promptFile];

  appendOption(argv, "--base-url", provider.baseUrl);
  appendOption(argv, "--model", provider.model);
  appendOption(argv, "--api-key-env", "FMAGE_ACTIVE_API_KEY");
  appendOption(argv, "--size", args.size);
  appendOption(argv, "--aspect", args.aspect);
  if (provider.transport === TRANSPORT_SEEDREAM) {
    appendFlag(argv, "--aspect-user-requested", args.aspect_user_requested);
  }
  appendOption(argv, "--resolution", args.resolution);
  if (provider.transport === TRANSPORT_OPENAI_IMAGES) {
    appendOption(argv, "--quality", args.quality ?? defaultQualityForProvider(provider));
    appendOption(argv, "--moderation", args.moderation ?? "low");
    appendOption(argv, "--output-compression", args.output_compression);
    appendSpecialFormatArguments(argv, args, provider);
  }
  appendOption(argv, "--background", args.background ?? (provider.transport === TRANSPORT_SEEDREAM ? "opaque" : "auto"));
  appendOption(argv, "--output-format", args.output_format ?? "png");
  if (!usesGptImageControls(provider)) {
    appendOption(
      argv,
      "--response-format",
      nonEmptyString(args.response_format) ||
        provider.raw.response_format ||
        ASYNC_DEFAULT_RESPONSE_FORMAT,
    );
  }
  appendOption(argv, "--output-dir", outputDir);
  appendOption(argv, "--timeout", timeoutSeconds(args.timeout, provider.raw.timeout));
  appendOption(argv, "--pending-total-timeout", timeoutSeconds(args.timeout, provider.raw.timeout, args._pending_total_timeout));
  appendFlag(argv, "--dry-run", args.dry_run);
  return argv;
}

const COMPLEXITY_LEVELS = ["low", "medium", "high"];
const SPECIAL_OUTPUT_FORMATS = ["svg", "gif"];
const SPECIAL_FORMAT_TOOL_NAMES = { svg: TOOL_GENERATE_SVG, gif: TOOL_GENERATE_GIF };
const SPECIAL_FORMAT_QUALITIES = ["low", "medium", "high", "xhigh", "max"];
const GIF_DEFAULT_FRAME_COUNT = 16;
const GIF_DEFAULT_FRAME_DURATION_MS = 80;
const GIF_SECONDS_FPS = 12;
const GIF_MIN_FRAMES = 2;
const GIF_MAX_FRAMES = 16;
const GIF_MIN_FRAME_DURATION_MS = 20;
const GIF_MAX_FRAME_DURATION_MS = 2000;

function gifFrameCount(args) {
  const hasCount = args.frame_count !== undefined && args.frame_count !== null;
  const hasSeconds = args.duration_seconds !== undefined && args.duration_seconds !== null;
  if (hasCount && hasSeconds) {
    throw new Error("Pass either frame_count or duration_seconds, not both.");
  }
  if (hasSeconds) {
    const seconds = Number(args.duration_seconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new Error("duration_seconds must be a positive number.");
    }
    const frames = Math.round(seconds * GIF_SECONDS_FPS);
    if (frames > GIF_MAX_FRAMES) {
      throw new Error(
        `duration_seconds=${seconds} converts to ${frames} frames at ${GIF_SECONDS_FPS} fps, ` +
          `above the ${GIF_MAX_FRAMES}-frame GIF limit. Use at most ${(GIF_MAX_FRAMES / GIF_SECONDS_FPS).toFixed(1)} seconds or pass frame_count.`,
      );
    }
    if (frames < GIF_MIN_FRAMES) {
      throw new Error(
        `duration_seconds=${seconds} converts to ${frames} frame(s) at ${GIF_SECONDS_FPS} fps, ` +
          `below the ${GIF_MIN_FRAMES}-frame GIF minimum.`,
      );
    }
    return frames;
  }
  if (!hasCount) return GIF_DEFAULT_FRAME_COUNT;
  const count = Number(args.frame_count);
  if (!Number.isInteger(count) || count < GIF_MIN_FRAMES || count > GIF_MAX_FRAMES) {
    throw new Error(`frame_count must be an integer from ${GIF_MIN_FRAMES} to ${GIF_MAX_FRAMES}.`);
  }
  return count;
}

function gifFrameDuration(args) {
  if (args.frame_duration_ms === undefined || args.frame_duration_ms === null) return GIF_DEFAULT_FRAME_DURATION_MS;
  const duration = Number(args.frame_duration_ms);
  if (!Number.isInteger(duration) || duration < GIF_MIN_FRAME_DURATION_MS || duration > GIF_MAX_FRAME_DURATION_MS) {
    throw new Error(
      `frame_duration_ms must be an integer from ${GIF_MIN_FRAME_DURATION_MS} to ${GIF_MAX_FRAME_DURATION_MS}.`,
    );
  }
  // The API rounds frame durations to 10 ms; send the value it will apply.
  return Math.round(duration / 10) * 10;
}

/**
 * Run the explicit-only generate_svg / generate_gif entries (gpt-image-2.6, n=1).
 * SVG always uses the generations endpoint. GIF switches to the edits endpoint,
 * like edit_image, when reference images or use_latest are supplied.
 */
async function runSpecialFormatCommand(format, rawArgs = {}) {
  const prompt = nonEmptyString(rawArgs.prompt);
  if (!prompt) throw new Error("The prompt argument must contain one complete prompt.");
  const images = format === "gif" ? imageInputPaths(rawArgs.images) : [];
  const useLatest = format === "gif" && rawArgs.use_latest === true;
  const command = images.length || useLatest ? "edit" : "generate";
  const quality = nonEmptyString(rawArgs.quality);
  if (quality && !SPECIAL_FORMAT_QUALITIES.includes(quality)) {
    throw new Error(`quality must be one of: ${SPECIAL_FORMAT_QUALITIES.join(", ")}.`);
  }
  const provider = await resolveProvider(rawArgs.provider, !rawArgs.dry_run, rawArgs.model);
  if (!isImage26Provider(provider)) {
    throw new Error(
      `${SPECIAL_FORMAT_TOOL_NAMES[format]} requires an openai-images provider with a gpt-image-2.6 series model; ` +
        `provider "${provider.name}" uses model "${provider.model}" (transport "${provider.transport}").`,
    );
  }
  const args = enforceQualityPolicy({
    prompt,
    provider: provider.name,
    model: provider.model,
    ...(quality ? { quality } : {}),
    ...(rawArgs.quality_user_requested === true ? { quality_user_requested: true } : {}),
    ...(rawArgs.timeout !== undefined ? { timeout: rawArgs.timeout } : {}),
    ...(rawArgs.dry_run ? { dry_run: true } : {}),
    ...(rawArgs.verbose ? { verbose: true } : {}),
    output_format: format,
    output_format_user_requested: true,
    _special_output_tool: format,
  });
  if (format === "gif") {
    args.frame_count = gifFrameCount(rawArgs);
    args.frame_duration_ms = gifFrameDuration(rawArgs);
    if (images.length) args.images = images;
    if (useLatest) args.use_latest = true;
  }
  return runSingleImageCommand(command, args, provider);
}

/**
 * Global providers.json `complexity` switch: false (default, never sent) or
 * low/medium/high. It is never taken from tool arguments.
 */
function imageComplexitySetting(config) {
  const value = config?.complexity;
  if (value === undefined || value === false) return false;
  if (!COMPLEXITY_LEVELS.includes(value)) {
    throw new Error('complexity must be false, "low", "medium", or "high".');
  }
  return value;
}

function isGptImageProvider(provider) {
  return provider?.transport === TRANSPORT_OPENAI_IMAGES &&
    GPT_IMAGE_MODEL_PATTERNS["gpt-image"].test(nonEmptyString(provider?.model) || "");
}

function usesGptImageControls(provider) {
  return isGptImageProvider(provider);
}

function isImage26Provider(provider) {
  return provider?.transport === TRANSPORT_OPENAI_IMAGES &&
    GPT_IMAGE_MODEL_PATTERNS["gpt-image-2.6"].test(nonEmptyString(provider?.model) || "");
}

/** The configured complexity, sent only to gpt-image-2.6 series models. */
function complexityForProvider(provider) {
  const level = imageComplexitySetting(provider?.config);
  return level && isImage26Provider(provider) ? level : null;
}

/**
 * Global providers.json `google_search` switch: false (default) or true.
 * Applies only to Nano Banana series models on gemini-generate-content; never
 * taken from tool arguments.
 */
function googleSearchSetting(config) {
  const value = config?.google_search;
  if (value === undefined || value === false) return false;
  if (value !== true) {
    throw new Error("google_search must be a boolean.");
  }
  return true;
}

function googleSearchForProvider(provider) {
  if (!googleSearchSetting(provider?.config)) return false;
  if (provider?.transport !== TRANSPORT_GEMINI_GENERATE_CONTENT) return false;
  const capability = bananaModelCapability(provider);
  return Array.isArray(capability?.google_search_types) && capability.google_search_types.length > 0;
}

function isHardMaskCapableProvider(provider) {
  return provider?.transport === TRANSPORT_GEMINI_GENERATE_CONTENT &&
    Boolean(bananaModelCapability(provider)?.supports_hard_mask);
}

function appendSpecialFormatArguments(argv, args, provider) {
  appendOption(argv, "--complexity", complexityForProvider(provider));
  if (args.output_format === "gif") {
    appendOption(argv, "--frame-count", args.frame_count);
    appendOption(argv, "--frame-duration-ms", args.frame_duration_ms);
  }
}

function defaultQualityForProvider(provider) {
  return usesGptImageControls(provider) ? "high" : "medium";
}

const RESOLUTION_TOKEN_PATTERN = String.raw`(?:\b\d+(?:\.\d+)?\s*k\b|\b\d{3,5}\s*[x×]\s*\d{3,5}\b)`;
const RESOLUTION_VISUAL_QUALIFIER_PATTERN =
  String.raw`(?:超高(?:清晰度|分辨率)|超高清|高分辨率|画质|画面品质|图像质量|视觉效果|细节|质感|级画质|ultra[-\s]?high(?:[-\s]?definition)?(?:[-\s]?resolution)?|high[-\s]?resolution|high[-\s]?quality|visual quality)`;

function promptUsesResolutionAsVisualQuality(prompt) {
  const text = nonEmptyString(prompt);
  if (!text) return false;
  const tokenBeforeQualifier = new RegExp(
    `${RESOLUTION_TOKEN_PATTERN}\\s*${RESOLUTION_VISUAL_QUALIFIER_PATTERN}`,
    "iu",
  );
  const qualifierBeforeToken = new RegExp(
    `${RESOLUTION_VISUAL_QUALIFIER_PATTERN}\\s*${RESOLUTION_TOKEN_PATTERN}`,
    "iu",
  );
  return tokenBeforeQualifier.test(text) || qualifierBeforeToken.test(text);
}

function promptResolutionTokens(prompt) {
  const text = nonEmptyString(prompt);
  const tiers = new Set();
  const sizes = new Set();
  if (!text) return { tiers, sizes };
  for (const match of text.matchAll(new RegExp(RESOLUTION_TOKEN_PATTERN, "giu"))) {
    const token = match[0].replace(/\s+/g, "").toLowerCase();
    if (token.includes("x") || token.includes("×")) {
      const [width, height] = token.split(/[x×]/);
      sizes.add(`${Number(width)}x${Number(height)}`);
    } else {
      tiers.add(`${Number(token.slice(0, -1))}k`);
    }
  }
  return { tiers, sizes };
}

function promptMentionsRequestedResolution(prompt, resolution, size) {
  const { tiers, sizes } = promptResolutionTokens(prompt);
  const tier = nonEmptyString(resolution)?.match(/^(\d+(?:\.\d+)?)\s*k$/i);
  if (tier && tiers.has(`${Number(tier[1])}k`)) return true;
  const dimensions = nonEmptyString(size)?.match(/^(\d{2,5})\s*[x×]\s*(\d{2,5})$/i);
  if (dimensions && sizes.has(`${Number(dimensions[1])}x${Number(dimensions[2])}`)) return true;
  return false;
}

function promptHasExplicitResolutionDeliveryRequest(prompt) {
  const text = nonEmptyString(prompt);
  if (!text) return false;
  const deliveryPrefix = String.raw`(?:输出(?:尺寸)?|生成(?:尺寸)?|导出(?:尺寸)?|交付(?:尺寸)?|保存(?:尺寸)?|画布(?:尺寸)?|尺寸|像素|长边|短边)`;
  const explicitResolutionPrefix = String.raw`分辨率\s*(?:为|设为|设置为|是|到|:|=)`;
  const deliverySuffix = String.raw`(?:输出|导出|交付|output|export|deliver|render)`;
  const englishDeliveryPrefix = String.raw`(?:output(?:\s+size)?|export(?:\s+size)?|delivery(?:\s+size)?|render(?:\s+size)?|canvas(?:\s+size)?|size|pixels?)`;
  const englishResolutionPrefix = String.raw`resolution\s*(?:is|set\s+to|at|:|=)`;
  return new RegExp(
    `(?:${deliveryPrefix}\s*(?:为|设为|设置为|是|到|:|=)?|${explicitResolutionPrefix})\s*${RESOLUTION_TOKEN_PATTERN}`,
    "iu",
  ).test(text) || new RegExp(
    `(?:${englishDeliveryPrefix}\s*(?:is|to|at|set\s+to|:|=)?|${englishResolutionPrefix})\s*${RESOLUTION_TOKEN_PATTERN}`,
    "iu",
  ).test(text) || new RegExp(
    `${RESOLUTION_TOKEN_PATTERN}\s*${deliverySuffix}`,
    "iu",
  ).test(text);
}

function promptHasHighQualityResolutionSemantic(prompt) {
  const text = nonEmptyString(prompt);
  if (!text) return false;
  return /(?:高质量|高品质|超高清|高分辨率|极致清晰|ultra[-\s]?high(?:[-\s]?definition)?(?:[-\s]?resolution)?|high[-\s]?quality|high[-\s]?resolution)/iu.test(text);
}

function inferResolutionFromPrompt(args = {}) {
  if (nonEmptyString(args.resolution) || nonEmptyString(args.size)) return args;
  if (
    promptUsesResolutionAsVisualQuality(args.prompt) &&
    !promptHasExplicitResolutionDeliveryRequest(args.prompt)
  ) {
    return args;
  }
  if (!promptHasHighQualityResolutionSemantic(args.prompt)) return args;
  return {
    ...args,
    resolution: "4k",
    _resolution_inferred_from_prompt: "high_quality_resolution_semantic",
  };
}

function visualResolutionPolicyWarning(args = {}, { keepMatchingExplicitResolution = false } = {}) {
  if (args.resolution_user_requested !== true) return null;
  const resolution = nonEmptyString(args.resolution);
  const size = nonEmptyString(args.size);
  if (!resolution && !size) return null;
  const prompt = nonEmptyString(args.prompt);
  if (!prompt || !promptUsesResolutionAsVisualQuality(prompt)) return null;
  if (promptHasExplicitResolutionDeliveryRequest(prompt)) return null;
  if (
    keepMatchingExplicitResolution &&
    promptMentionsRequestedResolution(prompt, resolution, size)
  ) {
    return null;
  }

  const ignored = [
    resolution ? `resolution="${resolution}"` : null,
    size ? `size="${size}"` : null,
  ].filter(Boolean).join(" and ");
  return (
    `Ignored ${ignored} because the prompt uses resolution wording as visual-quality language ` +
    "rather than an explicit output-size request. Keep phrases such as `8K超高分辨率` in the prompt; " +
    "pass an explicit delivery resolution or exact WIDTHxHEIGHT size when a parameter override is intended."
  );
}

function enforceQualityPolicy(args = {}) {
  const requestedQuality = nonEmptyString(args.quality);
  if (
    !requestedQuality ||
    requestedQuality === "high" ||
    requestedQuality === "medium" ||
    args.quality_user_requested === true
  ) {
    return args;
  }
  return {
    ...args,
    quality: "high",
    _quality_policy_warning:
      `Ignored quality="${requestedQuality}" because quality_user_requested was not true; using high.`,
  };
}

function enforceOutputFormatPolicy(args = {}) {
  const requestedFormat = nonEmptyString(args.output_format)?.toLowerCase();
  if (!requestedFormat || requestedFormat === "png" || args.output_format_user_requested === true) {
    return args;
  }
  return {
    ...args,
    output_format: "png",
    _output_format_policy_warning:
      `Ignored output_format="${requestedFormat}" because output_format_user_requested was not true; using png.`,
  };
}

function enforceOutputCompressionPolicy(args = {}) {
  if (args.output_compression == null || args.output_compression_user_requested === true) {
    return args;
  }
  const result = { ...args };
  delete result.output_compression;
  result._output_compression_policy_warning =
    `Ignored output_compression="${args.output_compression}" because output_compression_user_requested was not true; ` +
    "leaving compression unset without changing output format or generation quality.";
  return result;
}

function enforceResolutionPolicy(args = {}, options = {}) {
  const requestedResolution = nonEmptyString(args.resolution);
  const requestedSize = nonEmptyString(args.size);
  const visualWarning = visualResolutionPolicyWarning(args, options);
  if (visualWarning) {
    const result = { ...args };
    delete result.resolution;
    delete result.size;
    result._resolution_policy_warning = visualWarning;
    return result;
  }
  if ((!requestedResolution && !requestedSize) || args.resolution_user_requested === true) {
    return args;
  }
  const ignored = [
    requestedResolution ? `resolution="${requestedResolution}"` : null,
    requestedSize ? `size="${requestedSize}"` : null,
  ].filter(Boolean).join(" and ");
  const result = { ...args };
  delete result.resolution;
  delete result.size;
  result._resolution_policy_warning =
    `Ignored ${ignored} because resolution_user_requested was not true; using the model default.`;
  return result;
}

function enforceDeliveryPolicy(args = {}, provider = null) {
  if (provider?.transport === TRANSPORT_MIDJOURNEY) return args;
  if (isSeedreamProvider(provider) || provider?.transport === TRANSPORT_SEEDREAM) {
    return enforceResolutionPolicy(enforceOutputCompressionPolicy(enforceOutputFormatPolicy(
      provider?.transport === TRANSPORT_SEEDREAM ? args : enforceQualityPolicy(args),
    )));
  }
  return inferResolutionFromPrompt(
    enforceResolutionPolicy(
      enforceOutputCompressionPolicy(enforceOutputFormatPolicy(enforceQualityPolicy(args))),
      // Nano Banana exposes native resolution tiers. When an explicit tier is repeated in the
      // expanded prompt as visual-quality wording ("8K超高分辨率"), keep the explicit tier
      // instead of dropping it and letting quality inference choose another canvas.
      { keepMatchingExplicitResolution: Boolean(provider && bananaModelCapability(provider)) },
    ),
  );
}

function bananaModelCapability(provider) {
  const bindings = BANANA_MODEL_CAPABILITY_SPEC.aliases;
  if (!bindings) return null;
  const wireModel = nonEmptyString(provider.model)?.toLowerCase();
  if (!bindings || !wireModel) return null;
  const binding = Object.entries(bindings).find(
    ([candidate]) => candidate.toLowerCase() === wireModel,
  );
  if (!binding) return null;
  const [configuredModel, canonicalModel] = binding;
  const capability = BANANA_MODEL_CAPABILITY_SPEC.models?.[canonicalModel];
  if (!capability) {
    throw new Error(
      `Nano Banana model capability "${canonicalModel}" for "${configuredModel}" is missing.`,
    );
  }
  return { canonicalModel, ...capability };
}

function sidebarCacheDirectories(name) {
  const fallback = join(tmpdir(), "fmage", name);
  const configured = nonEmptyString(readConfigForPaths()?.cache_dir);
  const preferred = configured ? join(resolve(configBaseDir(), configured), name) : null;
  return preferred && resolve(preferred) !== resolve(fallback) ? [preferred, fallback] : [fallback];
}

function annotationDirectories() {
  return sidebarCacheDirectories(ANNOTATION_DIR_NAME);
}

/** Unused layers inside their TTL, newest first; expired entries are removed on the way. */
function waitingAnnotations() {
  const now = Date.now();
  const waiting = [];
  for (const root of annotationDirectories()) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !ANNOTATION_ID_PATTERN.test(entry.name)) continue;
      const directory = join(root, entry.name);
      let meta;
      try {
        meta = JSON.parse(readFileSync(join(directory, "meta.json"), "utf8"));
      } catch {
        continue;
      }
      const consumedAt = Date.parse(meta.consumedAt);
      const createdAt = Date.parse(meta.createdAt);
      // Same retention as the sidebar's save: a day, used or not.
      const stale = Number.isFinite(consumedAt)
        ? now - consumedAt > ANNOTATION_USED_RETENTION_MS
        : !Number.isFinite(createdAt) || now - createdAt > ANNOTATION_TTL_MS;
      if (stale) {
        if (Number.isFinite(consumedAt) || Number.isFinite(createdAt)) {
          try { rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ }
        }
        continue;
      }
      if (meta.consumedAt) continue;
      waiting.push({ directory, createdAt, layer: join(directory, "layer.png"), meta });
    }
  }
  return waiting.sort((left, right) => right.createdAt - left.createdAt);
}

function localImageFile(value) {
  const path = nonEmptyString(value);
  if (!path || /^[a-z][a-z0-9+.-]*:\/\//i.test(path) || path.startsWith("data:")) return null;
  try {
    return statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

async function imageFingerprint(path) {
  try {
    const result = await runProcess(pythonCommand(), [ANNOTATION_FINGERPRINT_SCRIPT, path], {
      PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8",
    }, { timeoutSeconds: 60 });
    return Array.isArray(result?.grid) && result.width > 0 && result.height > 0 ? result : null;
  } catch {
    return null;
  }
}

function sameCanvasShape(meta, image) {
  const width = Number(meta.width);
  const height = Number(meta.height);
  if (!(width > 0 && height > 0)) return false;
  return Math.abs(Math.log((width / height) / (image.width / image.height))) <= ANNOTATION_ASPECT_TOLERANCE;
}

function fingerprintDistance(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length || !left.length) {
    return Infinity;
  }
  let total = 0;
  for (let index = 0; index < left.length; index += 1) total += Math.abs(Number(left[index]) - Number(right[index]));
  return total / left.length;
}

/** Check the actual first input BEFORE any similarity-based original swap. */
async function pendingHardMask(firstImage, waiting) {
  const masks = waiting.filter(({ meta }) => meta.mode === "mask" && ORIGINAL_SHA256_PATTERN.test(meta.sha256));
  const path = masks.length && localImageFile(firstImage);
  if (!path) return null;
  const sha256 = createHash("sha256").update(await readFile(path)).digest("hex");
  const hostCopy = HOST_ATTACHMENT_PATTERN.test(resolve(path));
  const matches = masks.filter(({ meta }) => meta.sha256 === sha256 || (hostCopy && meta.attachmentSha256 === sha256));
  if (!matches.length) return null;
  const { directory, layer, meta } = matches[0];
  if (matches.some(entry => entry.meta.sha256 !== meta.sha256)) {
    throw new Error("Multiple originals match this attachment. Re-upload Image 1 and save its hard mask again.");
  }
  return { mode: "mask", directory, layer, sha256: meta.sha256, maskSha256: meta.maskSha256,
    restore: meta.sha256 !== sha256 };
}

/** Ordinary marks retain their legacy resized-copy and shape fallback. */
async function pendingAnnotation(firstImage, entries) {
  const waiting = entries.filter(entry => entry.meta.mode !== "mask");
  const path = waiting.length ? localImageFile(firstImage) : null;
  if (!path) return null;
  const toMatch = entry => ({ directory: entry.directory, createdAt: entry.createdAt, layer: entry.layer, mode: entry.meta.mode });
  let sha256 = null;
  try {
    sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch { /* unreadable: the transport reports it */ }
  const exact = sha256 ? waiting.find(entry => entry.meta.sha256 === sha256) : undefined;
  if (exact) return toMatch(exact);
  const comparable = waiting.filter(entry => Array.isArray(entry.meta.fingerprint) || !entry.meta.sha256);
  const image = comparable.length ? await imageFingerprint(path) : null;
  if (image) {
    for (const entry of comparable) {
      if (!sameCanvasShape(entry.meta, image)) continue;
      const bound = Array.isArray(entry.meta.fingerprint);
      if (!bound || fingerprintDistance(entry.meta.fingerprint, image.grid) <= ANNOTATION_FINGERPRINT_TOLERANCE) {
        return toMatch(entry);
      }
    }
  }
  return null;
}

/**
 * The layer Codex's own markup tool left for this edit call, recovered once per
 * call: every job of a batch comes from one user message and shares the layer.
 * Refuses the edit when marks exist but cannot go with it, so the provider is
 * never asked to guess; a call the log never shows runs as a plain edit.
 *
 * @param {{images: string[], prompt: string}[]} jobs
 * @returns {Promise<{annotation: object|null, warning: string|null}>}
 */
async function codexAnnotation(jobs, provider, tempDir) {
  const plain = { annotation: null, warning: null };
  if (!jobs.some((job) => job.images.length)) return plain;
  const requestPath = join(tempDir, "codex-marks.json");
  const layer = join(tempDir, "codex-markup.png");
  await writeFile(requestPath, JSON.stringify({ jobs }), "utf8");
  const unconfirmed = {
    annotation: null,
    warning: "Could not check the Codex session for image marks; the edit ran without any.",
  };
  let result;
  try {
    result = await runProcess(
      pythonCommand(),
      [CODEX_MARKS_SCRIPT, "--sessions", CODEX_SESSIONS, "--request", requestPath, "--output", layer],
      { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
      { timeoutSeconds: 60 },
    );
  } catch (error) {
    if (error?.fatal_runtime) throw error;
    return unconfirmed;
  }
  if (result?.status === "applied") {
    const capable = provider.transport === TRANSPORT_OPENAI_IMAGES && isMarkupCapableModel(provider.model);
    return { annotation: { layer, image: result.image, mode: capable ? "markup" : "flatten" }, warning: null };
  }
  if (result?.status === "not_first") {
    throw new Error(
      `The Codex marks are on Image ${result.image_index}, but only Image 1 can carry marks. ` +
        "Put the marked image first and send again.",
    );
  }
  if (result?.status === "failed") {
    throw new Error(`The Codex marks could not be prepared: ${result.error}`);
  }
  return result?.status === "none" ? plain : unconfirmed;
}

/** Retire a layer once a request actually used it; a failed call leaves it. */
async function consumeAnnotation(annotation) {
  if (!annotation?.directory) return;
  try {
    const path = join(annotation.directory, "meta.json");
    const meta = JSON.parse(await readFile(path, "utf8"));
    meta.consumedAt = new Date().toISOString();
    await writeFile(path, JSON.stringify(meta, null, 2) + "\n", "utf8");
  } catch { /* best effort: the TTL still retires it */ }
}

/** Stored originals: sha-named folders holding a meta file for that sha. */
function storedOriginals() {
  const found = [];
  for (const root of sidebarCacheDirectories(ORIGINAL_DIR_NAME)) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !ORIGINAL_SHA256_PATTERN.test(entry.name)) continue;
      const directory = join(root, entry.name);
      try {
        const meta = JSON.parse(readFileSync(join(directory, "meta.json"), "utf8"));
        if (meta?.sha256 === entry.name) found.push({ directory, meta });
      } catch { /* not an original, or being rewritten */ }
    }
  }
  return found;
}

function originalUploadInProgress(meta, now = Date.now()) {
  if (meta?.status !== "uploading") return false;
  const startedAt = Date.parse(meta.startedAt);
  return Number.isFinite(startedAt) && now - startedAt <= ORIGINAL_STALE_UPLOAD_MS;
}

/** Originals that could be the picture behind a copy with this grid and size. */
function plausibleOriginals(entries, copy) {
  return entries.filter(({ meta }) => {
    const width = Number(meta.width);
    const height = Number(meta.height);
    return width * height >= copy.width * copy.height
      && sameCanvasShape(meta, copy)
      && fingerprintDistance(meta.fingerprint, copy.grid) <= ANNOTATION_FINGERPRINT_TOLERANCE
      && (meta.status === "ready" || originalUploadInProgress(meta));
  });
}

/** Record that an edit sent this original, which protects it from eviction for an hour. */
async function touchOriginal(directory) {
  const path = join(directory, "meta.json");
  try {
    const meta = JSON.parse(await readFile(path, "utf8"));
    meta.usedAt = new Date().toISOString();
    const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, JSON.stringify(meta, null, 2) + "\n", "utf8");
    await rename(temporary, path);
  } catch { /* best effort */ }
}

/**
 * Swap each host-normalized copy among the edit's local inputs for the
 * original the composer uploaded, written into `tempDir`. Anything that is not
 * a recognized copy stays as it is. Ordinary edits can keep the copy on
 * failure; a verified hard mask cannot fall back to a different canvas.
 *
 * @returns {Promise<{images: string[], restored: object[]}>}
 */
async function restoreOriginalInputs(images, tempDir, { hardMask, explicitMask } = {}) {
  const restored = [];
  const output = [...images];
  let entries = null;
  let deadline = null;
  for (let index = 0; index < output.length; index += 1) {
    // A mask belongs to one coordinate system. Never substitute a visually
    // similar file, even if it passes the ordinary block comparison. For a
    // normalized attachment use the exact upload, before lossy conversions or
    // pixel limits. The transport verifies its digest again on the same read.
    if (index === 0 && (hardMask || explicitMask)) {
      if (hardMask?.restore) {
        entries ??= storedOriginals();
        const original = entries.find(({ meta }) => meta.sha256 === hardMask.sha256 && meta.status === "ready");
        if (!original || !nonEmptyString(original.meta.file)) {
          throw new Error("The hard mask's original is unavailable. Re-upload Image 1 and save the mask again.");
        }
        const { directory, meta } = original;
        const copy = await imageFingerprint(output[0]);
        output[0] = join(directory, meta.file);
        await touchOriginal(directory);
        restored.push({ image: 1, width: meta.width, height: meta.height, bytes: meta.bytes,
          original_width: meta.width, original_height: meta.height, original_bytes: meta.bytes,
          copy_width: copy?.width, copy_height: copy?.height, copy_bytes: statSync(images[0]).size,
          notes: ["hard_mask_exact_attachment"] });
      }
      continue;
    }
    try {
      const path = localImageFile(output[index]);
      if (!path || !HOST_ATTACHMENT_PATTERN.test(resolve(path))) continue;
      entries ??= storedOriginals();
      if (!entries.length) break;
      // The attachment store names objects by content. Do not replace a
      // byte-identical upload with a different but visually close candidate.
      if (entries.some(({ meta }) => meta.sha256 === basename(path))) continue;
      const copy = await imageFingerprint(path);
      if (!copy) continue;
      let plausible = plausibleOriginals(entries, copy);
      if (!plausible.length) continue;
      // The composer starts the upload when the picture appears; a send right
      // after a large drop can arrive first. One shared wait for the whole edit.
      deadline ??= Date.now() + ORIGINAL_UPLOAD_WAIT_MS;
      while (plausible.some(({ meta }) => meta.status !== "ready") && Date.now() < deadline) {
        await new Promise((resolveWait) => setTimeout(resolveWait, 200));
        entries = storedOriginals();
        plausible = plausibleOriginals(entries, copy);
      }
      const candidates = plausible
        .filter(({ meta }) => meta.status === "ready" && nonEmptyString(meta.file))
        .map(({ directory, meta }) => ({
          path: join(directory, meta.file),
          sha256: meta.sha256,
          width: meta.width,
          height: meta.height,
          fingerprint: meta.fingerprint,
          directory,
        }));
      if (!candidates.length) continue;
      const listFile = join(tempDir, `originals-${index + 1}.json`);
      await writeFile(listFile, JSON.stringify(candidates), "utf8");
      const result = await runProcess(pythonCommand(), [
        ORIGINAL_RESTORE_SCRIPT,
        "--copy", path,
        "--candidates", listFile,
        "--out-dir", join(tempDir, "originals", String(index + 1)),
        "--max-pixels", String(ORIGINAL_MAX_PIXELS),
        "--max-bytes", String(ORIGINAL_MAX_BYTES),
      ], { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" }, { timeoutSeconds: 120 });
      if (!result?.matched || !localImageFile(result.path)) continue;
      output[index] = result.path;
      const used = candidates.find((candidate) => candidate.sha256 === result.sha256);
      if (used) await touchOriginal(used.directory);
      restored.push({
        image: index + 1,
        width: result.width,
        height: result.height,
        bytes: result.bytes,
        original_width: result.original_width,
        original_height: result.original_height,
        original_bytes: result.original_bytes,
        copy_width: result.copy_width,
        copy_height: result.copy_height,
        copy_bytes: result.copy_bytes,
        ...(normalizedStringArray(result.notes).length ? { notes: normalizedStringArray(result.notes) } : {}),
      });
    } catch { /* keep the copy */ }
  }
  return { images: output, restored };
}

function enforceMarkupPolicy(args = {}, provider) {
  const markup = nonEmptyString(args.markup);
  if (!markup) return;
  if (provider.transport !== TRANSPORT_OPENAI_IMAGES) {
    throw new Error(
      `The markup annotation layer is supported only on the openai-images transport; provider "${provider.name}" ` +
        `uses "${provider.transport}". Remove markup or switch providers.`,
    );
  }
  const supported = isMarkupCapableModel(provider.model);
  if (!supported) {
    throw new Error(
      `The markup annotation layer requires a ${GPT_IMAGE_MARKUP_FAMILIES.join(" or ")} series model; ` +
        `provider "${provider.name}" uses "${provider.model}". Switch models, or send the annotations ` +
        "flattened into the image itself.",
    );
  }
  const outputFormat = nonEmptyString(args.output_format)?.toLowerCase();
  if (outputFormat === "gif" || outputFormat === "svg") {
    throw new Error(`The markup annotation layer cannot be combined with output_format "${outputFormat}".`);
  }
  if (Number.isInteger(args.primary_image_index) && args.primary_image_index !== 0) {
    throw new Error(
      `The markup annotation layer applies only to the first input image, but primary_image_index is ` +
        `${args.primary_image_index}. Move the annotated image to the first position, or flatten the ` +
        "annotations into that image instead.",
    );
  }
}

function isMarkupCapableModel(model) {
  const value = nonEmptyString(model) || "";
  return GPT_IMAGE_MARKUP_FAMILIES.some((family) => GPT_IMAGE_MODEL_PATTERNS[family].test(value));
}

function enforceMaskPolicy(args = {}, provider) {
  const mask = nonEmptyString(args.mask);
  if (!mask) return;
  if (nonEmptyString(args.markup)) {
    throw new Error("mask and markup are mutually exclusive.");
  }
  if (provider.transport !== TRANSPORT_GEMINI_GENERATE_CONTENT) {
    throw new Error(
      `Hard mask editing (mask) is supported only on the gemini-generate-content transport; provider "${provider.name}" ` +
        `uses "${provider.transport}". Remove mask or switch providers.`,
    );
  }
  if (!bananaModelCapability(provider)?.supports_hard_mask) {
    throw new Error(
      `Hard mask editing (mask) requires Nano Banana 3 (gemini-nano-banana-3); provider "${provider.name}" ` +
        `uses "${provider.model}". Switch to a model that supports hard masks.`,
    );
  }
  if (Number.isInteger(args.primary_image_index) && args.primary_image_index !== 0) {
    throw new Error(
      `Hard mask editing (mask) applies only to the first input image, but primary_image_index is ` +
        `${args.primary_image_index}. Move the masked image to the first position and use primary_image_index 0.`,
    );
  }
}

function appendPolicyWarning(existing, addition) {
  return existing ? `${existing} ${addition}` : addition;
}

function enforceModelCapabilityPolicy(args = {}, provider) {
  const outputFormat = nonEmptyString(args.output_format)?.toLowerCase();
  if (SPECIAL_OUTPUT_FORMATS.includes(outputFormat) && args._special_output_tool !== outputFormat) {
    throw new Error(
      `output_format "${outputFormat}" is available only through the ${SPECIAL_FORMAT_TOOL_NAMES[outputFormat]} tool.`,
    );
  }
  enforceMarkupPolicy(args, provider);
  enforceMaskPolicy(args, provider);
  if (provider.transport === TRANSPORT_SEEDREAM) {
    if (outputFormat && !["png", "jpeg"].includes(outputFormat)) {
      throw new Error("Seedream supports PNG or JPEG output only.");
    }
    if (args.max_images !== undefined || args.text_recognition !== undefined) {
      throw new Error("Seedream layer decomposition controls are not available on the image-generation transport.");
    }
    const result = { ...args };
    const ignored = ["quality", "moderation", "thinking_level", "output_compression"]
      .filter(name => args[name] !== undefined && args[name] !== null && args[name] !== "auto");
    for (const name of ignored) delete result[name];
    const warnings = [];
    if (ignored.length) warnings.push(`Ignored unsupported Seedream parameter(s): ${ignored.join(", " )}; none were sent.`);
    if (args.background === "transparent" && outputFormat === "jpeg") {
      result.output_format = "png";
      warnings.push('Mapped output_format="jpeg" to "png" because transparency requires PNG.');
    }
    if (warnings.length) result._model_capability_policy_warning = warnings.join(" " );
    return result;
  }
  if (isSeedreamProvider(provider)) {
    const capability = seedreamModelCapability(provider);
    const unsupported = ["quality", "moderation", "thinking_level", "output_compression"]
      .filter(name => args[name] !== undefined && args[name] !== null && args[name] !== "auto");
    if (unsupported.length) throw new Error("Seedream has no equivalent controls for: " + unsupported.join(", ") + ".");
    if (outputFormat && !["png", "jpeg"].includes(outputFormat)) throw new Error("Seedream supports PNG or JPEG output only.");
    if (args.max_images !== undefined && (!Number.isInteger(args.max_images) || args.max_images < 2 || args.max_images > 100 || capability.text_recognition === false)) {
      throw new Error("max_images requires decomposition, a model supporting layer controls, and an integer from 2 to 100.");
    }
    if (args.text_recognition !== undefined && (typeof args.text_recognition !== "boolean" || (args.text_recognition && capability.text_recognition === false))) {
      throw new Error("text_recognition requires decomposition and platform support for Seedream 5.5.");
    }
    const background = args.background === "transparent" ? "transparent"
      : args.background === "auto" ? "auto" : "opaque";
    if (background === "transparent" && outputFormat === "jpeg") {
      return { ...args, background, output_format: "png",
        _model_capability_policy_warning: 'Mapped output_format="jpeg" to "png" because Seedream transparency requires PNG.' };
    }
    return { ...args, background };
  }
  if (provider.transport === TRANSPORT_MIDJOURNEY) {
    // MJ flags belong only to the opaque prompt. Never infer pixel tiers or JSON controls.
    const result = { ...args };
    if (nonEmptyString(args.aspect)) {
      if (!/(?:^|\s)--ar(?:\s|=)/u.test(args.prompt || "")) {
        if (args.aspect_user_requested === true) {
          throw new Error("Midjourney aspect belongs in prompt (for example --ar 16:9), not a structured aspect field.");
        }
        result._model_capability_policy_warning =
          `Ignored aspect="${args.aspect}" because aspect_user_requested was not true; Midjourney conveys aspect through --ar in prompt.`;
      }
      delete result.aspect; // Explicit --ar always wins, and non-user-requested framing defaults are ignored.
    }
    const controls = ["size", "resolution", "quality", "thinking_level", "moderation", "background", "response_format", "output_compression"];
    const unsupported = controls.filter((name) => args[name] !== undefined && args[name] !== null && args[name] !== "auto");
    if (args.output_format !== undefined && (args.output_format !== "png" || args.output_format_user_requested)) unsupported.push("output_format");
    if (unsupported.length) {
      throw new Error("Midjourney uses native output dimensions and prompt-only generation controls; unsupported structured fields: " + unsupported.join(", ") + ". Preserve MJ flags in prompt; do not convert resolution or quality tiers.");
    }
    return result;
  }
  const quality = nonEmptyString(args.quality);
  const supportsExtendedQuality =
    provider.transport === TRANSPORT_OPENAI_IMAGES &&
    GPT_IMAGE_EXTENDED_QUALITY_FAMILIES.some((family) =>
      GPT_IMAGE_MODEL_PATTERNS[family].test(nonEmptyString(provider.model) || ""),
    );
  if (["xhigh", "max"].includes(quality) && !supportsExtendedQuality) {
    const result = { ...args, quality: "high" };
    result._model_capability_policy_warning = appendPolicyWarning(
      args._model_capability_policy_warning,
      `Mapped quality="${quality}" to "high" for provider "${provider.name}" ` +
        `model "${provider.model}" (transport "${provider.transport}") because extended quality ` +
        "tiers are not confirmed for the selected model and transport.",
    );
    args = result;
  }

  const capability = bananaModelCapability(provider);
  const hasBananaContract = provider.transport === TRANSPORT_GEMINI_GENERATE_CONTENT;
  if (hasBananaContract && capability?.supports_output_mime_type && outputFormat) {
    const supportedFormats = Array.isArray(capability.output_formats) && capability.output_formats.length
      ? capability.output_formats.map((value) => String(value).toLowerCase())
      : ["png", "jpeg"];
    if (!supportedFormats.includes(outputFormat)) {
      throw new Error(
        `Model "${provider.model}" on gemini-generate-content supports only ${supportedFormats.map((v) => v.toUpperCase()).join(" and ")} output formats; ` +
          `output_format="${outputFormat}" is not supported.`,
      );
    }
  }
  if (capability && args.background !== undefined && args.background !== null) {
    if (capability.supports_background) {
      if (args.background === "transparent" && outputFormat === "jpeg") {
        args = {
          ...args,
          output_format: "png",
          _model_capability_policy_warning: appendPolicyWarning(
            args._model_capability_policy_warning,
            'Mapped output_format="jpeg" to "png" because Nano Banana 3 transparency requires PNG.',
          ),
        };
      }
    } else {
      const result = { ...args };
      delete result.background;
      args = result;
    }
  }

  const thinkingLevel = nonEmptyString(args.thinking_level)?.toLowerCase();
  if (!thinkingLevel) return args;

  if (hasBananaContract && !capability) {
    return args;
  }
  const supported = Array.isArray(capability?.thinking_levels)
    ? capability.thinking_levels.map((value) => String(value).toLowerCase())
    : [];
  if (supported.includes(thinkingLevel)) return args;

  const modelLabel = `provider "${provider.name}" model "${provider.model}"`;
  if (args.thinking_level_user_requested === true) {
    const supportedText = supported.length
      ? ` Supported values: ${supported.join(", ")}.`
      : " This model does not support thinking_level.";
    throw new Error(
      `The explicitly requested thinking_level "${thinkingLevel}" is not supported by ${modelLabel}.` +
        supportedText,
    );
  }

  const result = { ...args };
  delete result.thinking_level;
  result._model_capability_policy_warning = appendPolicyWarning(
    args._model_capability_policy_warning,
    `Ignored thinking_level="${thinkingLevel}" because ${modelLabel} does not support it and ` +
      "thinking_level_user_requested was not true.",
  );
  return result;
}

function textPartsFromRequestContent(content) {
  if (typeof content === "string") {
    return [nonEmptyString(content)].filter(Boolean);
  }
  if (Array.isArray(content)) {
    return content.flatMap(textPartsFromRequestContent);
  }
  if (!content || typeof content !== "object") {
    return [];
  }

  const directText = nonEmptyString(content.text) || nonEmptyString(content.input_text);
  const nestedText = content.content ? textPartsFromRequestContent(content.content) : [];
  return [...(directText ? [directText] : []), ...nestedText];
}

function promptFromMessages(messages) {
  if (!Array.isArray(messages)) return null;
  const prompt = messages
    .flatMap((message) => textPartsFromRequestContent(message?.content))
    .map(nonEmptyString)
    .filter(Boolean)
    .join("\n\n");
  return nonEmptyString(prompt);
}

function promptFromInstances(instances) {
  if (!Array.isArray(instances)) return null;
  const prompt = instances
    .map((instance) => nonEmptyString(instance?.prompt))
    .filter(Boolean)
    .join("\n\n");
  return nonEmptyString(prompt);
}

function promptFromContents(contents) {
  if (!Array.isArray(contents)) return null;
  const prompt = contents
    .flatMap((content) => textPartsFromRequestContent(content?.parts))
    .map(nonEmptyString)
    .filter(Boolean)
    .join("\n\n");
  return nonEmptyString(prompt);
}

function requestPrompt(request) {
  return (
    nonEmptyString(request?.prompt) ||
    promptFromMessages(request?.messages) ||
    promptFromInstances(request?.instances) ||
    promptFromContents(request?.contents)
  );
}

function sanitizeRequest(request) {
  if (!request || typeof request !== "object") return undefined;
  const background = request.background;
  const outputFormat =
    request.output_format ?? (background === "transparent" ? "png" : request.output_format);
  return {
    model: request.model,
    prompt: requestPrompt(request),
    size: request.size,
    aspect: request.aspect,
    aspect_ratio: request.aspect_ratio,
    resolution: request.resolution,
    image_size: request.image_size,
    thinking_level: request.thinking_level,
    n: request.n,
    image_urls: request.image_urls,
    quality: request.quality,
    moderation: request.moderation,
    background,
    output_format: outputFormat,
    output_compression: request.output_compression,
    complexity: request.complexity,
    watermark: request.watermark,
    optimize_prompt_options: request.optimize_prompt_options,
    layer_decomposition: request.layer_decomposition,
    layer_decomposition_options: request.layer_decomposition_options,
    frame_count: request.frame_count,
    frame_duration_ms: request.frame_duration_ms,
    output_mime_type: request.output_mime_type,
    response_format: request.response_format,
    stream: request.stream,
    parameters: request.parameters,
    image_config: request.image_config,
    generation_config: request.generationConfig,
    tools: request.tools,
  };
}

function sanitizeRequestCompact(request) {
  if (!request || typeof request !== "object") return undefined;
  const compact = { ...sanitizeRequest(request) };
  delete compact.prompt;
  if (Array.isArray(request.jobs)) {
    compact.jobs = request.jobs.map((job) => {
      const compactJob = { ...sanitizeRequest(job) };
      delete compactJob.prompt;
      return compactJob;
    });
  }
  return compact;
}

function normalizePromptProvenance(value = {}, fallbacks = {}) {
  const submitted =
    nonEmptyString(value?.submitted) ||
    nonEmptyString(fallbacks.submitted);
  const source =
    nonEmptyString(value?.source) ||
    nonEmptyString(fallbacks.source);
  const providerCandidates = [
    nonEmptyString(value?.provider_revised),
    ...normalizedStringArray(value?.provider_revised_prompts),
    nonEmptyString(fallbacks.providerRevised),
    ...normalizedStringArray(fallbacks.providerRevisedPrompts),
  ].filter(Boolean);
  const uniqueProviderPrompts = [...new Set(providerCandidates)];
  const rewrittenPrompts = uniqueProviderPrompts.filter((prompt) => prompt !== submitted);
  const storedStatus = nonEmptyString(value?.provider_prompt_status);
  const providerPromptStatus = storedStatus || (
    uniqueProviderPrompts.length === 0
      ? "not_returned"
      : rewrittenPrompts.length
        ? "rewritten"
        : "echoed"
  );
  const provenance = {
    submitted,
    changed: Boolean((source && source !== submitted) || providerPromptStatus === "rewritten"),
    provider_prompt_status: providerPromptStatus,
  };
  if (source && source !== submitted) provenance.source = source;
  if (rewrittenPrompts.length) {
    provenance.provider_revised = rewrittenPrompts[0];
    if (rewrittenPrompts.length > 1) {
      provenance.provider_revised_prompts = rewrittenPrompts;
    }
  }
  Object.keys(provenance).forEach((key) => {
    if (provenance[key] === undefined || provenance[key] === null) delete provenance[key];
  });
  return provenance;
}

function legacyProviderResponseMetadata(responseMetadata) {
  if (!responseMetadata || typeof responseMetadata !== "object") return undefined;
  const metadata = { ...responseMetadata };
  delete metadata.revised_prompt;
  delete metadata.data_revised_prompts;
  Object.keys(metadata).forEach((key) => {
    if (metadata[key] === undefined || metadata[key] === null) delete metadata[key];
  });
  return Object.keys(metadata).length ? metadata : undefined;
}

function normalizeSubmittedPromptFields(result) {
  const normalized = { ...result };
  for (const field of ["prompt_submitted", "prompts_submitted", "prompt_source"]) {
    const legacyField = `revised_${field}`;
    if (normalized[field] == null && normalized[legacyField] != null) {
      normalized[field] = normalized[legacyField];
    }
    delete normalized[legacyField];
  }
  return normalized;
}

function orderImageRecordFields(record) {
  const ordered = {};
  // Reassigning existing properties does not move them ahead of transport fields.
  for (const field of ["provider", "provider_transport", "provider_model", "prompt_mode"]) {
    if (Object.hasOwn(record, field)) ordered[field] = record[field];
  }
  return { ...ordered, ...record };
}

function compactImageResultForResponse(result, args = {}) {
  result = orderImageRecordFields(normalizeSubmittedPromptFields(result));
  if (args.verbose || result?.dry_run) return result;
  const includeProviderMetadata = Boolean(args.include_provider_metadata);
  const compact = { ...result };
  delete compact.prompt_submitted;
  delete compact.prompts_submitted;
  delete compact.prompt_source;
  delete compact.revised_prompt_submitted;
  delete compact.revised_prompts_submitted;
  delete compact.provider_revised_prompt;
  delete compact.provider_revised_prompts;
  delete compact.provider_transport;
  delete compact.provider_base_url;
  delete compact.output_dir;
  delete compact.cache_dir;
  delete compact.batch_manifest;
  delete compact.child_manifests;
  delete compact.job_statuses;
  delete compact.notes;
  delete compact.timing;
  delete compact.timings;
  delete compact.request;
  if (!includeProviderMetadata) {
    delete compact.prompt_provenance;
    delete compact.prompt_provenances;
    delete compact.provider_response_metadata;
    delete compact.provider_response_metadata_items;
  }
  compact.image_metadata = compactImageMetadata(compact.image_metadata);
  compact.warnings = shouldExposeWarnings(compact) ? normalizedStringArray(compact.warnings) : undefined;
  Object.keys(compact).forEach((key) => {
    if (compact[key] === undefined) delete compact[key];
  });
  return compact;
}

async function enrichResult(result, revisedPrompt, provider) {
  const displayImages = Array.isArray(result?.images)
    ? result.images.map(normalizeDisplayPath).filter(Boolean)
    : [];
  const enriched = {
    ...result,
    display_images: displayImages,
    display_manifests: Array.isArray(result?.manifests)
      ? result.manifests.map(normalizeDisplayPath).filter(Boolean)
      : [],
    display_manifest: normalizeDisplayPath(result?.manifest),
    request: sanitizeRequest(result.request),
    provider: provider.name,
    provider_transport: provider.transport,
    ...(provider.asyncMode ? { async_mode: true } : {}),
    ...(provider.stream ? { stream: true } : {}),
    provider_base_url: provider.baseUrl,
    provider_model: provider.model,
    prompt_submitted: revisedPrompt,
    prompt_provenance: normalizePromptProvenance({}, {
      submitted: revisedPrompt,
    }),
  };

  const manifestPath = nonEmptyString(result?.manifest);
  if (manifestPath) {
    try {
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      enriched.request = sanitizeRequest(manifest.request);
      const legacyProviderRevisedPrompt =
        manifest.response_metadata?.revised_prompt ??
        manifest.response_metadata?.data_revised_prompts?.[0] ??
        null;
      enriched.prompt_provenance = normalizePromptProvenance(manifest.prompt_provenance, {
        submitted: revisedPrompt,
        providerRevised: legacyProviderRevisedPrompt,
      });
      enriched.provider_revised_prompt = enriched.prompt_provenance.provider_revised ?? null;
      enriched.provider_revised_prompts = enriched.prompt_provenance.provider_revised_prompts;
      enriched.provider_response_metadata =
        manifest.provider_response_metadata ??
        legacyProviderResponseMetadata(manifest.response_metadata);
      if (!Array.isArray(enriched.image_metadata) && Array.isArray(manifest.image_metadata)) {
        enriched.image_metadata = manifest.image_metadata;
      }
      if (!Array.isArray(enriched.warnings) && Array.isArray(manifest.warnings)) {
        enriched.warnings = manifest.warnings;
      }
      if (!enriched.requested_size && manifest.requested_size) {
        enriched.requested_size = manifest.requested_size;
      }
    } catch {
      // Generated images remain usable if optional manifest enrichment fails.
    }
  }
  if (provider.transport === TRANSPORT_MIDJOURNEY && typeof result.request?.prompt === "string") {
    enriched.request.prompt = result.request.prompt;
    enriched.prompt_provenance.submitted = result.request.prompt;
  }
  return enriched;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function realpathIfExists(path) {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function isPathInside(childPath, parentPath) {
  const relation = relative(parentPath, childPath);
  return relation === "" || (!!relation && !relation.startsWith("..") && !isAbsolute(relation));
}

async function removeEmptyAncestors(startDir, boundaryDir) {
  const boundary = await realpathIfExists(boundaryDir);
  let current = await realpathIfExists(startDir);
  while (current !== boundary && isPathInside(current, boundary)) {
    let removed = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await rmdir(current);
        removed = true;
        break;
      } catch (error) {
        if (!['EBUSY', 'ENOTEMPTY', 'EPERM'].includes(error?.code) || attempt === 2) {
          break;
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 25 * (attempt + 1)));
      }
    }
    if (!removed) {
      try {
        const entries = await readdir(current);
        if (entries.length === 0) {
          await rm(current, { recursive: true, force: true });
          removed = true;
        }
      } catch {
        // Leave non-empty or externally locked directories untouched.
      }
    }
    if (!removed) {
      return;
    }
    current = dirname(current);
  }
}

async function validateLatestImagePaths(images, allowedRoots) {
  const roots = [];
  for (const root of allowedRoots) {
    const normalizedRoot = nonEmptyString(root);
    if (normalizedRoot) roots.push(await realpathIfExists(normalizedRoot));
  }
  if (!roots.length) return images;

  const validated = [];
  for (const image of images) {
    const imagePath = nonEmptyString(image);
    if (!imagePath) continue;
    const resolvedImage = await realpath(imagePath);
    if (!roots.some((root) => isPathInside(resolvedImage, root))) {
      throw new Error(
        `latest.json references an image outside the configured Fmage output/cache directories: ` +
          `${normalizeDisplayPath(imagePath)}`,
      );
    }
    validated.push(resolvedImage);
  }
  return validated;
}

async function moveFile(source, destination) {
  if (resolve(source) === resolve(destination)) return;
  try {
    await rename(source, destination);
  } catch (error) {
    if (!error || typeof error !== "object" || error.code !== "EXDEV") {
      throw error;
    }
    await copyFile(source, destination);
    await rm(source, { force: true });
  }
}

async function uniqueFlatOutputPath(outputDir, timestamp, sequence, extension) {
  const padded = String(sequence).padStart(3, "0");
  let suffix = "";
  let attempt = 0;
  while (true) {
    const candidate = join(outputDir, `${timestamp}-${padded}${suffix}${extension}`);
    if (!(await pathExists(candidate))) return candidate;
    attempt += 1;
    suffix = `-${attempt}`;
  }
}

async function updateImageManifest(result) {
  const manifestPath = nonEmptyString(result.manifest);
  if (!manifestPath) return;
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.images = result.images;
    manifest.image_metadata = result.image_metadata;
    if (Array.isArray(result.layers)) manifest.layers = result.layers;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  } catch {
    // The output image paths remain authoritative even if manifest refresh fails.
  }
}

async function writeImageManifestSidecars(cacheDir, result) {
  if (!Array.isArray(result.images) || !result.images.length) return [];
  await mkdir(cacheDir, { recursive: true });

  let baseManifest = {};
  const sourceManifest = nonEmptyString(result.manifest);
  if (sourceManifest) {
    try {
      baseManifest = JSON.parse(await readFile(sourceManifest, "utf8"));
    } catch {
      baseManifest = {};
    }
  }

  const sidecars = [];
  for (const [index, image] of result.images.entries()) {
    const imagePath = nonEmptyString(image);
    if (!imagePath) continue;
    const imageName = basename(imagePath, extname(imagePath));
    const sidecarPath = join(cacheDir, `${imageName}.json`);
    const imageMetadata = Array.isArray(result.image_metadata) ? result.image_metadata[index] : undefined;
    const manifest = {
      ...baseManifest,
      command: result.command ?? baseManifest.command,
      provider: result.provider ?? baseManifest.provider,
      provider_transport: result.provider_transport ?? baseManifest.provider_transport,
      provider_model: result.provider_model ?? baseManifest.provider_model,
      prompt_mode: result.prompt_mode ?? baseManifest.prompt_mode,
      request: sanitizeRequestCompact(result.request ?? baseManifest.request),
      requested_size: result.requested_size ?? baseManifest.requested_size,
      prompt_provenance:
        result.prompt_provenance ??
        baseManifest.prompt_provenance ??
        normalizePromptProvenance({}, {
          source:
            result.prompt_source ??
            baseManifest.prompt_source ??
            baseManifest.revised_prompt_source,
          submitted:
            result.prompt_submitted ??
            baseManifest.prompt_submitted ??
            baseManifest.revised_prompt_submitted,
          providerRevised: result.provider_revised_prompt ?? baseManifest.provider_revised_prompt,
        }),
      provider_response_metadata:
        result.provider_response_metadata ??
        baseManifest.provider_response_metadata ??
        legacyProviderResponseMetadata(baseManifest.response_metadata),
      images: [imagePath],
      image_metadata: imageMetadata ? [imageMetadata] : [],
      warnings: Array.isArray(result.warnings) ? result.warnings : baseManifest.warnings,
      notes: Array.isArray(result.notes) ? result.notes : baseManifest.notes,
      timing: result.timing ?? baseManifest.timing,
      // What the edit sent in place of the conversation's copies, and which
      // sidebar marks went with it.
      ...(Array.isArray(result.original_restored) ? { original_restored: result.original_restored } : {}),
      ...(result.annotation_applied ? { annotation_applied: result.annotation_applied } : {}),
      ...(result.annotation_waiting_not_matched ? { annotation_waiting_not_matched: true } : {}),
    };
    delete manifest.response_metadata;
    delete manifest.prompt_submitted;
    delete manifest.prompts_submitted;
    delete manifest.prompt_source;
    delete manifest.revised_prompt_submitted;
    delete manifest.revised_prompts_submitted;
    delete manifest.provider_revised_prompt;
    delete manifest.revised_prompt_source;
    await writeFile(sidecarPath, JSON.stringify(orderImageRecordFields(manifest), null, 2), "utf8");
    sidecars.push(sidecarPath);
  }
  return sidecars;
}

function latestRequestSummary(result) {
  const summary = { ...(sanitizeRequestCompact(result?.request) ?? {}) };
  delete summary.prompt;
  delete summary.model;
  return summary;
}

async function writeLatestState(root, result) {
  if (!Array.isArray(result.images) || !result.images.length) return;
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "latest.json"),
    JSON.stringify(
      {
        schema_version: 1,
        source_provider: result.provider,
        provider_transport: result.provider_transport,
        provider_model: result.provider_model,
        manifest: result.manifest,
        manifests: result.manifests,
        images: result.images,
        request_summary: latestRequestSummary(result),
        updated_at: nonEmptyString(result.updated_at) || isoNow(),
      },
      null,
      2,
    ),
    "utf8",
  );
}

async function writeGlobalLatestState(result) {
  return writeLatestState(configuredGlobalCacheRoot(), result);
}

async function removeProviderLatestState(root) {
  const providerRoot = nonEmptyString(root);
  if (!providerRoot || resolve(providerRoot) === resolve(configuredGlobalCacheRoot())) return;
  await rm(join(providerRoot, "latest.json"), { force: true });
}

async function publishResultImages(result, args, provider) {
  if (args.dry_run || !Array.isArray(result.images) || !result.images.length) return result;

  const outputDir = finalOutputRoot(args, provider);
  const cacheDir = transportOutputRoot({}, provider);
  const requestCacheDir = transportOutputRoot(args, provider);
  const cleanupBoundary = nonEmptyString(args._transport_output_dir)
    ? dirname(requestCacheDir)
    : requestCacheDir;
  const timestamp = nonEmptyString(args.output_timestamp) || timestampForPath();
  const firstSequence = positiveInteger(args.output_sequence, 1);
  const publishedImages = [];
  const publishedPaths = new Map();
  const cleanupDirectories = new Set();

  await mkdir(outputDir, { recursive: true });

  for (const [index, image] of result.images.entries()) {
    const source = nonEmptyString(image);
    if (!source) continue;
    const extension = extname(source) || `.${nonEmptyString(args.output_format) || "png"}`;
    const resolvedSource = resolve(source);
    const destination =
      dirname(resolvedSource) === resolve(outputDir)
        ? resolvedSource
        : await uniqueFlatOutputPath(outputDir, timestamp, firstSequence + index, extension);
    cleanupDirectories.add(dirname(resolvedSource));
    await moveFile(source, destination);
    publishedImages.push(destination);
    publishedPaths.set(resolve(source), destination);
  }

  result.images = publishedImages;
  result.display_images = publishedImages.map(normalizeDisplayPath).filter(Boolean);
  result.output_dir = outputDir;
  result.cache_dir = cacheDir;
  if (Array.isArray(result.layers)) {
    result.layers = result.layers.map(layer => ({ ...layer,
      ...(layer.path && publishedPaths.has(resolve(layer.path)) ? { path: publishedPaths.get(resolve(layer.path)) } : {}) }));
  }
  const originalManifest = nonEmptyString(result.manifest);

  if (Array.isArray(result.image_metadata)) {
    result.image_metadata = result.image_metadata.map((item, index) =>
      item && typeof item === "object" && publishedImages[index]
        ? { ...item, path: publishedImages[index] }
        : item,
    );
  }

  await updateImageManifest(result);
  const sidecarManifests = await writeImageManifestSidecars(cacheDir, result);
  if (sidecarManifests.length) {
    result.manifests = sidecarManifests;
    result.display_manifests = sidecarManifests.map(normalizeDisplayPath).filter(Boolean);
    result.manifest = sidecarManifests[0];
    result.display_manifest = normalizeDisplayPath(sidecarManifests[0]);
    if (originalManifest && !sidecarManifests.some((item) => resolve(item) === resolve(originalManifest))) {
      await rm(originalManifest, { force: true });
      await removeEmptyAncestors(dirname(originalManifest), cleanupBoundary);
    }
  }
  // SVG/GIF results are not edit inputs and never replace latest.json.
  const specialOutput = result.command === "decompose" || Boolean(args._special_output_tool) ||
    publishedImages.some((image) => SPECIAL_OUTPUT_FORMATS.includes(extname(image).slice(1).toLowerCase()));
  if (!specialOutput) {
    await writeGlobalLatestState(result);
    await removeProviderLatestState(cacheDir);
  }
  for (const directory of Array.from(cleanupDirectories).sort((left, right) => right.length - left.length)) {
    await removeEmptyAncestors(directory, cleanupBoundary);
  }
  return result;
}

function requestedImageCount(args) {
  const count = Number(args.n ?? 1);
  if (!Number.isInteger(count) || count < 1 || count > 10) {
    throw new Error("The n argument must be an integer between 1 and 10.");
  }
  return count;
}

function batchReturnWhen(args) {
  const value = nonEmptyString(args.return_when) || "completed";
  if (!["submitted", "completed"].includes(value)) {
    throw new Error('return_when must be "submitted" or "completed".');
  }
  return value;
}

function batchJobs(args, provider = null) {
  const jobs = Array.isArray(args.jobs) ? args.jobs : [];
  if (!jobs.length) throw new Error("jobs must contain at least one image job.");
  if (jobs.length > 10) throw new Error("jobs may contain at most 10 image jobs.");
  return jobs.map((job, index) => {
    if (!job || typeof job !== "object" || Array.isArray(job)) {
      throw new Error(`jobs[${index}] must be an object.`);
    }
    const prompt = nonEmptyString(job.prompt);
    if (!prompt) {
      throw new Error(`jobs[${index}].prompt must contain one complete image prompt.`);
    }
    return { ...job, prompt: provider?.transport === TRANSPORT_MIDJOURNEY ? job.prompt : prompt };
  });
}

function jobArgsFromBatchArgs(args, job) {
  const merged = { ...args, ...job };
  // Consent for a batch default does not authorize a different per-job override.
  for (const field of ["aspect", "output_format", "output_compression"]) {
    const consent = `${field}_user_requested`;
    if (Object.hasOwn(job, field) && job[field] !== args[field] && !Object.hasOwn(job, consent)) {
      merged[consent] = false;
    }
  }
  delete merged.jobs;
  delete merged.return_when;
  delete merged.embed_images;
  delete merged.verbose;
  delete merged.include_provider_metadata;
  delete merged.n;
  return merged;
}

function configuredImageRoots(config) {
  const roots = [configuredGlobalCacheRoot()];
  if (!config?.providers || typeof config.providers !== "object") return roots;
  for (const [name, raw] of Object.entries(config.providers)) {
    if (!raw || typeof raw !== "object") continue;
    const provider = { name, raw, config };
    roots.push(finalOutputRoot({}, provider), transportOutputRoot({}, provider));
  }
  return Array.from(new Set(roots.map((root) => resolve(root))));
}

async function loadLatestImages(config) {
  const root = configuredGlobalCacheRoot();
  const latestPath = join(root, "latest.json");
  let latest;
  try {
    latest = JSON.parse(stripJsonBom(await readFile(latestPath, "utf8")));
  } catch (error) {
    throw new Error(`No global Fmage latest state found at ${normalizeDisplayPath(latestPath)}: ${errorMessage(error)}`);
  }

  const images = Array.isArray(latest?.images)
    ? latest.images.map(nonEmptyString).filter(Boolean)
    : [];
  if (!images.length) {
    throw new Error(`latest.json exists but contains no image paths: ${normalizeDisplayPath(latestPath)}`);
  }
  return validateLatestImagePaths(images, configuredImageRoots(config));
}

async function mapAllSettled(count, mapper, onSettle = null) {
  const results = new Array(count);
  await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      try {
        results[index] = {
          status: "fulfilled",
          value: await mapper(index),
        };
      } catch (error) {
        results[index] = {
          status: "rejected",
          reason: error,
        };
      }
      if (onSettle) {
        await onSettle(index, results[index], results);
      }
    }),
  );
  return results;
}

function timeoutResult(ms, value) {
  let timer = null;
  const promise = new Promise((resolveTimeout) => {
    timer = setTimeout(() => {
      timer = null;
      resolveTimeout(value);
    }, ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function updateTaskProgressFromSettled(task, settledResults) {
  const fulfilled = settledResults.filter((item) => item?.status === "fulfilled").map((item) => item.value);
  const completed = fulfilled.filter((result) => !isPendingResult(result));
  const pending = fulfilled.filter(isPendingResult);
  const failed = settledResults.filter((item) => item?.status === "rejected");
  task.completed_count = completed.length;
  task.partial_count = completed.filter((result) => result.status === "partial").length;
  task.grid_images = completed.map((result) => result.grid_image_path).filter(Boolean);
  task.pending_count = pending.length;
  task.running_count = task.requested_count - completed.length - pending.length - failed.length;
  task.failed_count = failed.length;
  task.images = completed.flatMap((result) => (Array.isArray(result.images) ? result.images : []));
  task.image_metadata = completed.flatMap((result) =>
    Array.isArray(result.image_metadata) ? result.image_metadata : [],
  );
  task.child_manifests = completed
    .map((result) => nonEmptyString(result.manifest))
    .filter(Boolean);
  task.manifests = completed
    .flatMap((result) =>
      Array.isArray(result.manifests)
        ? result.manifests
        : [nonEmptyString(result.manifest)].filter(Boolean),
    )
    .filter(Boolean);
  task.manifest = task.manifests[0];
  task.warnings = [
    ...completed.flatMap((result) => (Array.isArray(result.warnings) ? result.warnings : [])),
    ...settledResults
      .map((item, index) => (item?.status === "rejected" ? `Subrequest ${index + 1} failed: ${compactFailureMessage(item.reason)}` : null))
      .filter(Boolean),
  ];
  task.job_statuses = settledResults
    .map((item, index) => {
      if (!item) return null;
      if (item.status === "fulfilled") {
        if (isPendingResult(item.value)) {
          return {
            job_index: index + 1,
            status: item.value.pending_expired ? "pending_expired" : "pending",
            remote_task_id: item.value.remote_task_id,
            remote_status: item.value.remote_status,
            timing: item.value.timing,
          };
        }
        return {
          job_index: index + 1,
          status: "completed",
          images: Array.isArray(item.value.images) ? item.value.images : [],
          image_metadata: Array.isArray(item.value.image_metadata) ? item.value.image_metadata : [],
          manifest: item.value.manifest,
          timeout_seconds: item.value.timeout_seconds,
          timing: item.value.timing,
          ...(item.value.annotation_applied ? { annotation_applied: item.value.annotation_applied } : {}),
        };
      }
      return {
        job_index: index + 1,
        status: "failed",
        error: compactFailureMessage(item.reason),
        ...transportFailureFields(item.reason),
        timing: item.reason?.timing,
      };
    })
    .filter(Boolean);
}

async function writeBatchManifest(root, batchRoot, result) {
  const createdAt = new Date().toISOString();
  const manifestPath = join(batchRoot, "manifest.json");
  const manifest = {
    command: result.command,
    status: result.status,
    created_at: createdAt,
    provider: result.provider,
    provider_transport: result.provider_transport,
    provider_model: result.provider_model,
    prompt_mode: result.prompt_mode,
    requested_count: result.requested_count,
    completed_count: result.completed_count,
    pending_count: result.pending_count,
    failed_count: result.failed_count,
    orchestration_count: result.orchestration_count,
    request: sanitizeRequestCompact(result.request),
    requested_size: result.requested_size,
    prompt_submitted: result.prompt_submitted,
    prompts_submitted: result.prompts_submitted,
    prompt_provenance: result.prompt_provenance,
    prompt_provenances: result.prompt_provenances,
    provider_response_metadata: result.provider_response_metadata,
    provider_response_metadata_items: result.provider_response_metadata_items,
    images: result.images,
    image_metadata: result.image_metadata,
    manifests: result.manifests,
    child_manifests: result.child_manifests,
    timings: result.timings,
    job_statuses: result.job_statuses,
    notes: result.notes,
    warnings: result.warnings,
  };
  await writeFile(manifestPath, JSON.stringify(orderImageRecordFields(manifest), null, 2), "utf8");
  await writeGlobalLatestState({ ...result, manifest: manifestPath, updated_at: createdAt });
  await removeProviderLatestState(root);
  return manifestPath;
}

async function combineBatchResults({
  command,
  args,
  prompt,
  jobs,
  provider,
  count,
  root,
  batchRoot,
  settledResults,
}) {
  const fulfilled = settledResults
    .filter((item) => item?.status === "fulfilled")
    .map((item) => item.value);
  const successes = fulfilled.filter((result) => !isPendingResult(result));
  const pending = fulfilled.filter(isPendingResult);
  const failures = settledResults
    .map((item, index) => (item?.status === "rejected" ? { index, reason: item.reason } : null))
    .filter(Boolean);

  if (!successes.length && !pending.length) {
    const failureText = failures
      .map((failure) => `request_${failure.index + 1}: ${compactFailureMessage(failure.reason)}`)
      .join("; ");
    throw new Error(`All ${count} image subrequests failed. ${failureText}`);
  }

  const images = successes.flatMap((result) => (Array.isArray(result.images) ? result.images : []));
  const imageMetadata = successes.flatMap((result) =>
    Array.isArray(result.image_metadata) ? result.image_metadata : [],
  );
  const childManifests = successes
    .map((result) => nonEmptyString(result.manifest))
    .filter(Boolean);
  const notes = [
    `batch_fanout_${count}_provider_requests`,
    ...successes.flatMap((result) => (Array.isArray(result.notes) ? result.notes : [])),
  ];
  const warnings = [
    ...successes.flatMap((result) => (Array.isArray(result.warnings) ? result.warnings : [])),
    ...failures.map((failure) => `Subrequest ${failure.index + 1} failed: ${compactFailureMessage(failure.reason)}`),
  ];
  const request = Array.isArray(jobs)
    ? {
        model: provider.model,
        jobs: jobs.map((job, index) =>
          sanitizeRequest({
            model: provider.model,
            prompt: job.prompt,
            size: job.size,
            aspect: job.aspect,
            resolution: job.resolution,
            image_size: job.image_size,
            quality: job.quality,
            moderation: job.moderation,
            background: job.background,
            output_format: job.output_format,
            output_compression: job.output_compression,
            output_mime_type: job.output_mime_type,
            response_format: job.response_format,
            parameters: job.parameters,
            image_config: job.image_config,
          }),
        ),
      }
    : { ...(successes[0]?.request ?? {}) };
  const jobStatuses = settledResults
    .map((item, index) => {
      if (!item) return null;
      if (item.status === "fulfilled") {
        if (isPendingResult(item.value)) {
          return {
            job_index: index + 1,
            status: item.value.pending_expired ? "pending_expired" : "pending",
            remote_task_id: item.value.remote_task_id,
            remote_status: item.value.remote_status,
            timing: item.value.timing,
          };
        }
        return {
          job_index: index + 1,
          status: "completed",
          images: Array.isArray(item.value.images) ? item.value.images : [],
          image_metadata: Array.isArray(item.value.image_metadata) ? item.value.image_metadata : [],
          manifest: item.value.manifest,
          timeout_seconds: item.value.timeout_seconds,
          timing: item.value.timing,
          ...(item.value.annotation_applied ? { annotation_applied: item.value.annotation_applied } : {}),
        };
      }
      return {
        job_index: index + 1,
        status: "failed",
        error: compactFailureMessage(item.reason),
        ...transportFailureFields(item.reason),
        timing: item.reason?.timing,
      };
    })
    .filter(Boolean);
  const promptProvenances = settledResults.map((item, index) => {
    const jobPrompt = jobs?.[index]?.prompt ?? prompt;
    const childResult = item?.status === "fulfilled" ? item.value : null;
    return normalizePromptProvenance(childResult?.prompt_provenance, {
      submitted: jobPrompt,
      providerRevised: childResult?.provider_revised_prompt,
      providerRevisedPrompts: childResult?.provider_revised_prompts,
    });
  });
  const providerResponseMetadataItems = settledResults
    .map((item, index) => {
      const metadata = item?.status === "fulfilled" ? item.value?.provider_response_metadata : null;
      return metadata && typeof metadata === "object"
        ? { job_index: index + 1, metadata }
        : null;
    })
    .filter(Boolean);

  const result = {
    command,
    dry_run: Boolean(args.dry_run),
    images,
    image_metadata: imageMetadata,
    requested_size: successes[0]?.requested_size ?? pending[0]?.requested_size,
    notes,
    warnings,
    child_manifests: childManifests,
    manifests: childManifests,
    requested_count: count,
    completed_count: successes.length,
    partial_count: successes.filter((result) => result.status === "partial").length,
    grid_images: successes.map((result) => result.grid_image_path).filter(Boolean),
    pending_count: pending.length,
    failed_count: failures.length,
    orchestration_count: count,
    request,
    provider: provider.name,
    provider_transport: provider.transport,
    ...(provider.asyncMode ? { async_mode: true } : {}),
    ...(provider.stream ? { stream: true } : {}),
    provider_base_url: provider.baseUrl,
    provider_model: provider.model,
    prompt_submitted: prompt,
    prompt_mode: args.prompt_mode,
    prompts_submitted: Array.isArray(jobs) ? jobs.map((job) => job.prompt) : undefined,
    provider_revised_prompts: successes
      .map((item) => item.provider_revised_prompt)
      .filter((value) => value !== null && value !== undefined),
    job_statuses: jobStatuses,
    timings: {
      provider_request_started_at: jobStatuses
        .map((item) => item.timing?.provider_request_started_at ?? item.timing?.mcp_request_started_at)
        .filter(Boolean)
        .sort()[0],
      provider_response_completed_at: jobStatuses
        .map((item) => item.timing?.provider_response_completed_at ?? item.timing?.mcp_request_finished_at)
        .filter(Boolean)
        .sort()
        .at(-1),
    },
    provider_revised_prompt: successes
      .map((item) => item.provider_revised_prompt)
      .find((value) => value !== null && value !== undefined) ?? null,
    prompt_provenance: promptProvenances.length === 1 ? promptProvenances[0] : undefined,
    prompt_provenances: promptProvenances.length > 1 ? promptProvenances : undefined,
    provider_response_metadata:
      providerResponseMetadataItems.length === 1
        ? providerResponseMetadataItems[0].metadata
        : undefined,
    provider_response_metadata_items:
      providerResponseMetadataItems.length > 1
        ? providerResponseMetadataItems
        : undefined,
  };

  if (!args.dry_run) {
    result.manifest = childManifests[0];
    result.display_manifest = normalizeDisplayPath(result.manifest);
    result.display_manifests = childManifests.map(normalizeDisplayPath).filter(Boolean);
    await writeGlobalLatestState(result);
    await removeProviderLatestState(root);
  }
  result.display_images = images.map(normalizeDisplayPath).filter(Boolean);
  return result;
}

function imageEntryArguments(args) {
  const mode = args.prompt_mode === undefined ? "expand" : args.prompt_mode;
  if (mode !== "expand" && mode !== "direct") {
    throw new Error('prompt_mode must be "expand" or "direct".');
  }
  if (Array.isArray(args.jobs) && args.jobs.some((job) => job?.prompt_mode !== undefined)) {
    throw new Error("Set prompt_mode only at the batch level; jobs cannot select another image entry.");
  }
  // Standard tools never produce SVG/GIF, even without format consent (which would
  // otherwise silently fall back to png). Only the dedicated tools set the marker.
  for (const entry of [args, ...(Array.isArray(args.jobs) ? args.jobs : [])]) {
    const format = nonEmptyString(entry?.output_format)?.toLowerCase();
    if (SPECIAL_OUTPUT_FORMATS.includes(format) && entry?._special_output_tool !== format) {
      throw new Error(
        `output_format "${format}" is available only through the ${SPECIAL_FORMAT_TOOL_NAMES[format]} tool.`,
      );
    }
  }
  return { ...args, prompt_mode: mode };
}

/** The special-format marker is internal; callers can never supply it. */
function withoutInternalMarkers(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args ?? {};
  }
  const { _special_output_tool: _ignored, ...rest } = args;
  if (Array.isArray(rest.jobs)) {
    rest.jobs = rest.jobs.map((job) => {
      if (!job || typeof job !== "object") return job;
      const { _special_output_tool: _jobIgnored, ...jobRest } = job;
      return jobRest;
    });
  }
  return rest;
}

async function runImageCommand(command, args) {
  args = imageEntryArguments(args);
  const provider = await resolveProvider(args.provider, !args.dry_run, args.model);
  args = enforceDeliveryPolicy(args, provider);
  const count = requestedImageCount(args);
  if (count > 1) {
    return submitBatchImageTask(command, { ...args, provider: provider.name, model: provider.model }, count);
  }
  return runSingleImageCommand(command, args, provider);
}

async function runDecompositionCommand(args) {
  const provider = await resolveProvider(args.provider, !args.dry_run, args.model);
  if (!isSeedreamProvider(provider)) throw new Error("decompose_image requires a Seedream provider.");
  const images = imageInputPaths(args.images);
  if (images.length !== 1) throw new Error("Seedream decomposition requires exactly one reference image.");
  if (args.output_format && args.output_format !== "png") throw new Error("Seedream layers use PNG to preserve alpha.");
  if (args.markup || args.mask || args.use_latest || args.background !== undefined || args.aspect !== undefined) {
    throw new Error("Decomposition accepts one original image, not markup, mask, use_latest, background or aspect overrides.");
  }
  const request = enforceDeliveryPolicy({ ...args, images, output_format: "png",
    prompt: nonEmptyString(args.prompt) || "",
    prompt_mode: "direct" }, provider);
  return runSingleImageCommand("decompose", request, provider);
}

async function runBatchImageCommand(command, args) {
  // One markup/mask layer binds to one first image, so a batch cannot carry it.
  if (
    nonEmptyString(args.markup) ||
    (Array.isArray(args.jobs) && args.jobs.some((job) => nonEmptyString(job?.markup)))
  ) {
    throw new Error(
      "markup is supported only by edit_image; submit each annotated edit as its own call.",
    );
  }
  if (
    nonEmptyString(args.mask) ||
    (Array.isArray(args.jobs) && args.jobs.some((job) => nonEmptyString(job?.mask)))
  ) {
    throw new Error(
      "mask is supported only by edit_image; submit each masked edit as its own call.",
    );
  }
  args = imageEntryArguments(args);
  const provider = await resolveProvider(args.provider, !args.dry_run, args.model);
  return submitBatchJobs(
    command,
    { ...args, provider: provider.name, model: provider.model },
    batchJobs(args, provider),
  );
}

async function submitBatchImageTask(command, args, count) {
  const prompt = args.prompt;
  if (!nonEmptyString(prompt)) throw new Error("The prompt argument must contain one complete image prompt.");
  const jobs = Array.from({ length: count }, () => ({ prompt }));
  return submitBatchJobs(command, { ...args, jobs, return_when: args.return_when ?? "submitted" }, jobs, prompt);
}

async function submitBatchJobs(command, args, jobs, legacyPrompt = null) {
  const returnWhen = args.dry_run ? "completed" : batchReturnWhen(args);
  const provider = await resolveProvider(args.provider, !args.dry_run, args.model);
  const root = transportOutputRoot(args, provider);
  const outputDir = finalOutputRoot(args, provider);
  const taskId = createTaskId(`${command}_batch`);
  const batchRoot = join(root, taskId);
  const jobWantsLatest = (job) => Boolean({ ...args, ...job }.use_latest);
  const needsLatestImages = command === "edit" && jobs.some(jobWantsLatest);
  const latestImages = needsLatestImages ? await loadLatestImages(provider.config) : [];
  const normalizedJobs = jobs.map((job) => {
    let jobArgs = enforceDeliveryPolicy(jobArgsFromBatchArgs(args, job), provider);
    jobArgs = enforceModelCapabilityPolicy(jobArgs, provider);
    if (command === "edit" && latestImages.length && jobArgs.use_latest) {
      const images = Array.isArray(jobArgs.images) ? jobArgs.images : [];
      jobArgs.images = [...images, ...latestImages];
      jobArgs.use_latest = false;
    }
    if (command === "edit" && provider.midjourney) {
      const images = imageInputPaths(jobArgs.images);
      if (!images.length || images.length > provider.midjourney.max_reference_images) {
        throw new Error("Midjourney reference generation requires 1 to " + provider.midjourney.max_reference_images + " images; select the intended image(s) before submitting the batch.");
      }
    }
    return jobArgs;
  });
  // All jobs belong to one message. A completed sibling must not consume
  // the selection out from under a later job on the same first image.
  const sidebarLayers = command === "edit" && SIDEBAR_ENABLED ? waitingAnnotations() : null;
  // Resolved here, while the Codex call is still unanswered; a refusal stops
  // the whole batch before any job reaches a provider.
  let jobMarks = null;
  let marksDir = null;
  if (command === "edit" && CODEX_SESSIONS && !SIDEBAR_ENABLED) {
    marksDir = await mkdtemp(join(tmpdir(), "fmage-"));
    const marks = await codexAnnotation(
      normalizedJobs.map((job) => ({ images: imageInputPaths(job.images), prompt: job.prompt })),
      provider,
      marksDir,
    ).catch(async (error) => {
      await rm(marksDir, { recursive: true, force: true });
      throw error;
    });
    jobMarks = normalizedJobs.map((job) =>
      marks.annotation && imageInputPaths(job.images)[0] !== marks.annotation.image
        ? { annotation: null, warning: null }
        : marks,
    );
  }
  if (!args.dry_run) {
    await mkdir(batchRoot, { recursive: true });
  }
  const submittedDate = new Date();
  const submittedAt = submittedDate.toISOString();
  const outputTimestamp = timestampForPath(submittedDate);
  const taskRequest = {
    model: provider.model,
    jobs: normalizedJobs.map((job) =>
      sanitizeRequest({
        model: provider.model,
        prompt: job.prompt,
        size: job.size,
        aspect: job.aspect,
        resolution: job.resolution,
        image_size: job.image_size,
        quality: job.quality,
        moderation: job.moderation,
        background: job.background,
        output_format: job.output_format,
        output_compression: job.output_compression,
        output_mime_type: job.output_mime_type,
        response_format: job.response_format,
        parameters: job.parameters,
        image_config: job.image_config,
      }),
    ),
  };

  if (needsLatestImages) {
    taskRequest.use_latest_resolved_count = latestImages.length;
  }

  const task = {
    task_id: taskId,
    status: args.dry_run ? "completed" : "submitted",
    command: `${command}_batch`,
    submitted_at: submittedAt,
    updated_at: submittedAt,
    provider: provider.name,
    provider_transport: provider.transport,
    ...(provider.asyncMode ? { async_mode: true } : {}),
    ...(provider.stream ? { stream: true } : {}),
    provider_base_url: provider.baseUrl,
    provider_model: provider.model,
    requested_count: normalizedJobs.length,
    completed_count: 0,
    pending_count: 0,
    running_count: normalizedJobs.length,
    failed_count: 0,
    images: [],
    image_metadata: [],
    child_manifests: [],
    warnings: [],
    notes: [`batch_submitted_${normalizedJobs.length}_provider_requests`],
    prompt_submitted: legacyPrompt,
    prompt_mode: args.prompt_mode,
    prompts_submitted: normalizedJobs.map((job) => job.prompt),
    output_dir: outputDir,
    cache_dir: batchRoot,
    task_dir: dirname(taskStatePath(taskId)),
    request: taskRequest,
    orchestration_count: normalizedJobs.length,
    return_when: returnWhen,
    timings: {
      task_submitted_at: submittedAt,
    },
  };
  await writeTaskState(task);

  const execute = async () => {
    task.status = "running";
    task.started_at = isoNow();
    task.updated_at = task.started_at;
    task.timings.task_started_at = task.started_at;
    await writeTaskState(task);

    const settledResults = await mapAllSettled(
      normalizedJobs.length,
      async (index) => {
        const requestOutputDir = join(batchRoot, `request_${String(index + 1).padStart(2, "0")}`);
        const jobStartedAt = isoNow();
        try {
          const result = await runSingleImageCommand(command, {
            ...normalizedJobs[index],
            ...(jobMarks ? { _codex_marks: jobMarks[index] } : {}),
            _transport_output_dir: requestOutputDir,
            _pending_fast_window: PENDING_POLL_FAST_WINDOW_SECONDS,
            _pending_fast_interval: PENDING_POLL_FAST_INTERVAL_SECONDS,
            _pending_slow_interval: PENDING_POLL_SLOW_INTERVAL_SECONDS,
            output_timestamp: outputTimestamp,
            output_sequence: index + 1,
          }, provider, sidebarLayers);
          const jobFinishedAt = isoNow();
          result.job_index = index + 1;
          result.timing = {
            ...result.timing,
            mcp_request_started_at: jobStartedAt,
            mcp_request_finished_at: jobFinishedAt,
          };
          return result;
        } catch (error) {
          if (error && typeof error === "object") {
            error.timing = {
              ...error.timing,
              mcp_request_started_at: jobStartedAt,
              mcp_request_finished_at: isoNow(),
            };
          }
          throw error;
        }
      },
      async (_index, _settled, currentResults) => {
        updateTaskProgressFromSettled(task, currentResults);
        task.updated_at = isoNow();
        await writeTaskState(task);
      },
    );

    try {
      const combined = await combineBatchResults({
        command: `${command}_batch`,
        args,
        prompt: legacyPrompt,
        jobs: normalizedJobs,
        provider,
        count: normalizedJobs.length,
        root,
        batchRoot,
        settledResults,
      });
      const completedAt = isoNow();
      Object.assign(task, combined, {
        task_id: taskId,
        status: batchStatusFromCounts(combined.completed_count, combined.pending_count, combined.failed_count, combined.partial_count),
        requested_count: normalizedJobs.length,
        completed_at: completedAt,
        updated_at: completedAt,
        timings: {
          ...task.timings,
          ...combined.timings,
          task_completed_at: completedAt,
        },
      });
    } catch (error) {
      const completedAt = isoNow();
      Object.assign(task, {
        status: "failed",
        error: errorMessage(error),
        completed_at: completedAt,
        updated_at: completedAt,
        timings: {
          ...task.timings,
          task_completed_at: completedAt,
        },
      });
    }
    await writeTaskState(task);
    return task;
  };
  // The layer outlives the tool's return: jobs may still run in the background.
  const executeAndClean = async () => {
    try {
      return await execute();
    } finally {
      if (marksDir) await rm(marksDir, { recursive: true, force: true });
    }
  };

  if (returnWhen === "completed") {
    const executePromise = executeAndClean().catch(async (error) => {
      const completedAt = isoNow();
      Object.assign(task, {
        status: "failed",
        error: errorMessage(error),
        completed_at: completedAt,
        updated_at: completedAt,
        timings: {
          ...task.timings,
          task_completed_at: completedAt,
        },
      });
      await writeTaskState(task);
      return task;
    });
    const foregroundTimeout = timeoutResult(BATCH_FOREGROUND_WAIT_SECONDS * 1000, false);
    const finished = await Promise.race([
      executePromise.then(() => true),
      foregroundTimeout.promise,
    ]);
    foregroundTimeout.cancel();
    if (!finished) {
      // The wait window expiring does not finish or fail any image job.
      return normalizeTaskForResponse(task, {
        verbose: Boolean(args.verbose || args.dry_run),
        includeProviderMetadata: Boolean(args.include_provider_metadata),
      });
    }
    return normalizeTaskForResponse(task, {
      verbose: Boolean(args.verbose || args.dry_run),
      includeProviderMetadata: Boolean(args.include_provider_metadata),
    });
  }

  executeAndClean().catch(async (error) => {
    const completedAt = isoNow();
    Object.assign(task, {
      status: "failed",
      error: errorMessage(error),
      completed_at: completedAt,
      updated_at: completedAt,
      timings: {
        ...task.timings,
        task_completed_at: completedAt,
      },
    });
    await writeTaskState(task);
  });

  return normalizeTaskForResponse(task, {
    verbose: Boolean(args.verbose),
    includeProviderMetadata: Boolean(args.include_provider_metadata),
  });
}

async function runSingleImageCommand(command, args, resolvedProvider = null, sidebarLayers = null) {
  args = imageEntryArguments(args);
  if (command !== "decompose" && !nonEmptyString(args.prompt)) throw new Error("The prompt argument must contain one complete image prompt.");

  const singleStartedAt = isoNow();
  const provider = resolvedProvider ?? (await resolveProvider(args.provider, !args.dry_run, args.model));
  if (command !== "decompose" && (args.max_images !== undefined || args.text_recognition !== undefined)) {
    throw new Error("Layer controls are available only through decompose_image.");
  }
  const prompt = provider.transport === TRANSPORT_MIDJOURNEY ? args.prompt : nonEmptyString(args.prompt) ?? "";
  const tempDir = await mkdtemp(join(tmpdir(), "fmage-"));
  try {
    const sidebarEdit = SIDEBAR_ENABLED && command === "edit";
    const waiting = sidebarEdit && !nonEmptyString(args.markup) && !nonEmptyString(args.mask)
      ? sidebarLayers ?? waitingAnnotations() : [];
    const hardMask = waiting.length ? await pendingHardMask(imageInputPaths(args.images)[0], waiting) : null;
    let originalsRestored = [];
    if (sidebarEdit && (
      isOpenAiCompatibleImageProvider(provider)
      || isSeedreamProvider(provider)
      || isHardMaskCapableProvider(provider)
    )) {
      const restoredInputs = await restoreOriginalInputs(imageInputPaths(args.images), tempDir, {
        hardMask, explicitMask: nonEmptyString(args.mask),
      });
      if (restoredInputs.restored.length) {
        args = { ...args, images: restoredInputs.images };
        originalsRestored = restoredInputs.restored;
      }
    }
    // A layer the sidebar saved attaches itself here, so the user never has to
    // name it. An explicit `markup` or `mask` argument still wins.
    let annotation = null;
    let annotationWaiting = false;
    let annotationWarning = null;
    if (command === "edit" && !nonEmptyString(args.markup) && !nonEmptyString(args.mask)) {
      if (SIDEBAR_ENABLED) {
        annotationWaiting = waiting.length > 0;
        annotation = hardMask ?? await pendingAnnotation(imageInputPaths(args.images)[0], waiting);
      } else if (CODEX_SESSIONS) {
        ({ annotation, warning: annotationWarning } = args._codex_marks
          ?? await codexAnnotation([{ images: imageInputPaths(args.images), prompt: args.prompt }], provider, tempDir));
      }
      if (annotation !== null) {
        if (annotation.mode === "flatten") {
          args = { ...args, _flatten_markup: annotation.layer };
        } else if (annotation.mode === "mask") {
          if (isHardMaskCapableProvider(provider)) {
            args = { ...args, mask: annotation.layer };
          } else {
            throw new Error(
              `An annotation mask is waiting, but provider "${provider.name}" uses "${provider.model}" on ` +
                `"${provider.transport}", which cannot take a hard mask. Switch to a gemini-generate-content ` +
                "provider on gemini-nano-banana-3 (/v1beta, image-config).",
            );
          }
        } else if (provider.transport === TRANSPORT_OPENAI_IMAGES && isMarkupCapableModel(provider.model)) {
          args = { ...args, markup: annotation.layer };
        } else {
          throw new Error(
            `An annotation layer is waiting, but provider "${provider.name}" uses "${provider.model}" on ` +
              `"${provider.transport}", which cannot take one. Switch to an openai-images provider on a ` +
              "gpt-image-2.5/2.6 model, or re-save the annotation as \"flatten\".",
          );
        }
      }
    }
    args = enforceModelCapabilityPolicy(args, provider);
    args = {
      ...args,
      output_timestamp: nonEmptyString(args.output_timestamp) || timestampForPath(),
      output_sequence: positiveInteger(args.output_sequence, 1),
    };
    const submittedPrompt = prompt;
    const retryPolicy = generationRetryPolicy(provider.config);
    const scriptPath = providerTransportScript(provider);
    const promptFile = join(tempDir, "prompt.txt");
    await writeFile(promptFile, submittedPrompt, "utf8");

    try {
      const transportArguments =
        provider.asyncMode && isOpenAiCompatibleImageProvider(provider)
          ? asyncImageArguments(args, promptFile, provider)
          : commonArguments(args, promptFile, provider);
      const argv = [scriptPath, command, ...transportArguments];
      if (command === "edit" || command === "decompose") {
        const images = imageInputPaths(args.images);
        if (args.use_latest) {
          images.push(...(await loadLatestImages(provider.config)));
        }
        for (const image of images) {
          const imagePath = nonEmptyString(image);
          if (imagePath) appendOption(argv, "--image", imagePath);
        }
        if (command === "edit") appendEditArguments(argv, args, provider);
        if (images.length === 0) {
          throw new Error("Editing requires at least one image path/URL or use_latest=true.");
        }
      }

      const helperTimeoutSeconds = timeoutSeconds(args.timeout, provider.raw.timeout, args._pending_total_timeout);
      const helperEnvironment = {
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        ...(provider.apiKey ? { FMAGE_ACTIVE_API_KEY: provider.apiKey } : {}),
        ...(hardMask ? { FMAGE_MASK_BASE_SHA256: hardMask.sha256, FMAGE_MASK_SHA256: hardMask.maskSha256 || "" } : {}),
      };
      if (!args.dry_run) {
        Object.assign(helperEnvironment, {
          FMAGE_DIRECT_OUTPUT_DIR: finalOutputRoot(args, provider),
          FMAGE_OUTPUT_TIMESTAMP: args.output_timestamp,
          FMAGE_OUTPUT_SEQUENCE: String(args.output_sequence),
        });
      }
      const { result, attempts } = await withGenerationRetry(
        () => runProcess(
          pythonCommand(),
          argv,
          helperEnvironment,
          { timeoutSeconds: helperTimeoutSeconds },
        ),
        { retries: (isSeedreamProvider(provider) || provider.transport === TRANSPORT_SEEDREAM) ? 0 : retryPolicy.retries },
      );
      const enriched = await enrichResult(result, submittedPrompt, provider);
      enriched.timeout_seconds = timeoutSeconds(args.timeout, provider.raw.timeout);
      enriched.prompt_mode = args.prompt_mode;
      if (attempts > 1) {
        enriched.generation_attempts = attempts;
        enriched.warnings = [
          ...normalizedStringArray(enriched.warnings),
          `Provider request was retried ${attempts - 1} time(s) as a fresh request before succeeding.`,
        ];
      }
      if (retryPolicy.enabled && !isSeedreamProvider(provider) && provider.transport !== TRANSPORT_SEEDREAM) {
        enriched.generation_retry = {
          enabled: true,
          retries: retryPolicy.retries,
        };
      }
      if (args._quality_policy_warning) {
        enriched.warnings = [
          ...normalizedStringArray(enriched.warnings),
          args._quality_policy_warning,
        ];
      }
      if (args._output_format_policy_warning) {
        enriched.warnings = [
          ...normalizedStringArray(enriched.warnings),
          args._output_format_policy_warning,
        ];
      }
      if (args._output_compression_policy_warning) {
        enriched.warnings = [
          ...normalizedStringArray(enriched.warnings),
          args._output_compression_policy_warning,
        ];
      }
      if (args._resolution_policy_warning) {
        enriched.warnings = [
          ...normalizedStringArray(enriched.warnings),
          args._resolution_policy_warning,
        ];
      }
      if (args._model_capability_policy_warning) {
        enriched.warnings = [
          ...normalizedStringArray(enriched.warnings),
          args._model_capability_policy_warning,
        ];
      }
      if (annotationWarning) {
        enriched.warnings = [...normalizedStringArray(enriched.warnings), annotationWarning];
      }
      enriched.timing = {
        ...enriched.timing,
        mcp_single_started_at: singleStartedAt,
        mcp_single_finished_at: isoNow(),
      };
      if (annotation !== null) {
        enriched.annotation_applied = annotation.mode;
        // A dry run only reports the wiring; the layer stays available.
        if (!args.dry_run) await consumeAnnotation(annotation);
      }
      // A layer was waiting but belongs to another picture: status only, so a
      // user who expected the marks can see why they were not sent.
      if (annotation === null && annotationWaiting) {
        enriched.annotation_waiting_not_matched = true;
        if (waiting.some(({ meta }) => meta.mode === "mask")) {
          enriched.warnings = [...normalizedStringArray(enriched.warnings),
            "No hard mask applied: the waiting mask did not match Image 1 exactly. To mask this image, save its selection again."];
        }
      }
      if (originalsRestored.length) enriched.original_restored = originalsRestored;
      return publishResultImages(enriched, args, provider);
    } catch (error) {
      throw attachProviderFailureContext(error, provider);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function recoverRemoteImageTask(args) {
  if (args.task_id || !nonEmptyString(args.provider) || !nonEmptyString(args.remote_task_id)) {
    throw new Error("Remote result retrieval requires provider and the full remote_task_id, without task_id.");
  }
  const provider = await resolveProvider(args.provider, !args.dry_run, args.model);
  if (isSeedreamProvider(provider)) {
    const argv = [providerTransportScript(provider), "recover"];
    appendOption(argv, "--remote-task-id", args.remote_task_id);
    appendOption(argv, "--transport", provider.transport);
    appendOption(argv, "--base-url", provider.baseUrl);
    appendOption(argv, "--model", provider.model);
    appendOption(argv, "--api-key-env", "FMAGE_ACTIVE_API_KEY");
    appendOption(argv, "--output-dir", transportOutputRoot(args, provider));
    appendOption(argv, "--timeout", timeoutSeconds(args.timeout, provider.raw.timeout));
    appendFlag(argv, "--dry-run", args.dry_run);
    const result = await runProcess(pythonCommand(), argv, {
      PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8",
      ...(!args.dry_run ? { FMAGE_ACTIVE_API_KEY: provider.apiKey,
        FMAGE_DIRECT_OUTPUT_DIR: finalOutputRoot(args, provider),
        FMAGE_OUTPUT_TIMESTAMP: timestampForPath(), FMAGE_OUTPUT_SEQUENCE: "1" } : {}),
    }, { timeoutSeconds: timeoutSeconds(args.timeout, provider.raw.timeout) });
    const enriched = await enrichResult(result, result.request?.prompt ?? "", provider);
    enriched.provider_model = result.model ?? provider.model;
    return publishResultImages(enriched, args, provider);
  }
  if (provider.transport === TRANSPORT_MIDJOURNEY) {
    const argv = [TRANSPORTS[TRANSPORT_MIDJOURNEY], "recover"];
    appendOption(argv, "--remote-task-id", args.remote_task_id);
    appendOption(argv, "--base-url", provider.baseUrl);
    appendOption(argv, "--model", provider.model);
    appendOption(argv, "--api-key-env", "FMAGE_ACTIVE_API_KEY");
    appendOption(argv, "--output-dir", transportOutputRoot({}, provider));
    appendOption(argv, "--timeout", timeoutSeconds(args.timeout, provider.raw.timeout));
    appendFlag(argv, "--dry-run", args.dry_run);
    const result = await runProcess(pythonCommand(), argv, {
      PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8",
      ...(!args.dry_run ? {
        FMAGE_ACTIVE_API_KEY: provider.apiKey,
        FMAGE_DIRECT_OUTPUT_DIR: finalOutputRoot(args, provider),
        FMAGE_OUTPUT_TIMESTAMP: timestampForPath(), FMAGE_OUTPUT_SEQUENCE: "1",
      } : {}),
    }, { timeoutSeconds: timeoutSeconds(args.timeout, provider.raw.timeout) });
    const enriched = await enrichResult(result, result.request?.prompt ?? "", provider);
    enriched.provider_model = result.model ?? provider.model;
    return publishResultImages(enriched, args, provider);
  }
  if (!isOpenAiCompatibleImageProvider(provider)) {
    throw new Error("Remote result retrieval requires the openai-images transport.");
  }
  const timeout = timeoutSeconds(args.timeout, provider.raw.timeout, args._pending_total_timeout);
  const argv = [asyncTransportScript(provider), "recover"];
  appendOption(argv, "--remote-task-id", args.remote_task_id);
  appendOption(argv, "--base-url", provider.baseUrl);
  appendOption(argv, "--model", provider.model);
  appendOption(argv, "--api-key-env", "FMAGE_ACTIVE_API_KEY");
  appendOption(argv, "--response-format", "b64_json");
  appendOption(argv, "--output-dir", transportOutputRoot(args, provider));
  appendOption(argv, "--timeout", timeout);
  appendOption(argv, "--pending-total-timeout", timeout);
  appendFlag(argv, "--dry-run", args.dry_run);
  const result = await runProcess(pythonCommand(), argv, {
    PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8",
    ...(!args.dry_run ? {
      FMAGE_ACTIVE_API_KEY: provider.apiKey,
      FMAGE_DIRECT_OUTPUT_DIR: finalOutputRoot(args, provider),
      FMAGE_OUTPUT_TIMESTAMP: timestampForPath(), FMAGE_OUTPUT_SEQUENCE: "1",
    } : {}),
  }, { timeoutSeconds: timeout });
  const enriched = await enrichResult(result, "", provider);
  enriched.timeout_seconds = timeout;
  enriched.provider_model = enriched.provider_response_metadata?.model ?? null;
  return publishResultImages(enriched, args, provider);
}

function promptProperty() {
  return {
    type: "string",
    description:
      "Final prompt from the already-selected image skill. Follow that skill's complete policy before this call; do not perform another preparation pass at the tool boundary. The server submits this text without host-model rewriting. Do not include analysis or a planning preamble.",
  };
}

function promptModeProperty() {
  return {
    type: "string",
    enum: ["expand", "direct"],
    default: "expand",
    description: "Record the entry already selected before image interpretation: expand for default fmage, direct only for explicit fmage-direct invocation. This is not a persistent setting or permission to rewrite. Set once for the entire batch.",
  };
}

function imageInputPaths(value) {
  if (value === undefined || value === null) return [];
  const values = typeof value === "string" ? [value] : value;
  if (!Array.isArray(values)) {
    throw new Error("images must be a path/URL string or an array of path/URL strings.");
  }
  const images = values.map((image) => nonEmptyString(image));
  if (images.some((image) => !image)) {
    throw new Error("images must contain only non-empty path/URL strings.");
  }
  return images;
}

function specialFormatProperties(format) {
  const properties = {
    prompt: {
      type: "string",
      minLength: 1,
      description:
        format === "gif"
          ? "One complete prompt describing the subject, the motion, and the desired loop."
          : "One complete prompt for a static vector graphic such as an icon, logo, or illustration.",
    },
    provider: {
      type: "string",
      description: "Active provider name, unique shorthand, or provider/model selector with a gpt-image-2.6 series model; omit for default.",
    },
    model: {
      type: "string",
      description: "Optional enabled model ID configured on the selected or default provider; omit for the active default model.",
    },
    quality: {
      type: "string",
      enum: SPECIAL_FORMAT_QUALITIES,
      description:
        format === "svg"
          ? "Quality of the internal reference image the SVG is traced from. Defaults to high; low requires quality_user_requested=true."
          : "Generation quality. Defaults to high; low requires quality_user_requested=true.",
    },
    quality_user_requested: {
      type: "boolean",
      description: "True only when the user explicitly requested the quality tier.",
    },
  };
  if (format === "gif") {
    Object.assign(properties, {
      frame_count: {
        type: "integer",
        minimum: GIF_MIN_FRAMES,
        maximum: GIF_MAX_FRAMES,
        description: `Number of frames (${GIF_MIN_FRAMES}-${GIF_MAX_FRAMES}). Defaults to ${GIF_DEFAULT_FRAME_COUNT}. Do not combine with duration_seconds.`,
      },
      duration_seconds: {
        type: "number",
        exclusiveMinimum: 0,
        description:
          `Requested animation length in seconds; converted at ${GIF_SECONDS_FPS} frames per second. ` +
          `A result above ${GIF_MAX_FRAMES} or below ${GIF_MIN_FRAMES} frames is rejected before any provider call.`,
      },
      frame_duration_ms: {
        type: "integer",
        minimum: GIF_MIN_FRAME_DURATION_MS,
        maximum: GIF_MAX_FRAME_DURATION_MS,
        description: `Milliseconds per frame (${GIF_MIN_FRAME_DURATION_MS}-${GIF_MAX_FRAME_DURATION_MS}, rounded to 10). Defaults to ${GIF_DEFAULT_FRAME_DURATION_MS}.`,
      },
      images: {
        type: "array",
        items: { type: "string" },
        description: "Reference image paths or URLs. When present, the GIF is made on the image edits endpoint.",
      },
      use_latest: {
        type: "boolean",
        description: "Use the latest still image output as the reference; also selects the edits endpoint.",
      },
    });
  }
  Object.assign(properties, {
    timeout: {
      type: "integer",
      minimum: 1,
      description: "Optional timeout in seconds; omitted uses the runtime default.",
    },
    dry_run: {
      type: "boolean",
      description: "Validate and show the request without a provider call.",
    },
    verbose: {
      type: "boolean",
      description: "Return full prompts/request details.",
    },
  });
  return properties;
}

function specialFormatToolDefinition(format) {
  const gif = format === "gif";
  return {
    name: SPECIAL_FORMAT_TOOL_NAMES[format],
    title: gif ? "Generate GIF with Fmage" : "Generate SVG with Fmage",
    description: gif
      ? "Explicit Fmage GIF entry only: generate one animated GIF with a gpt-image-2.6 model, optionally from reference images. Frame size is always auto."
      : "Explicit Fmage SVG entry only: generate one static SVG vector graphic with a gpt-image-2.6 model.",
    inputSchema: {
      type: "object",
      properties: specialFormatProperties(format),
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  };
}

function commonProperties(editing = false) {
  const properties = {
    prompt: promptProperty(),
    prompt_mode: promptModeProperty(),
    provider: {
      type: "string",
      description: "Active provider name, unique shorthand, or provider/model selector; omit for default.",
    },
    model: {
      type: "string",
      description: "Optional enabled model ID configured on the selected or default provider; omit for the active default model.",
    },
    size: {
      type: "string",
      description:
        "Exact WIDTHxHEIGHT size. Pass only when the user explicitly selected it, and also set resolution_user_requested=true. Omit for Midjourney; it returns native pixel dimensions.",
    },
    aspect: {
      type: "string",
      description:
        "Aspect ratio, such as 1:1, 3:4, or 16:9. Set aspect_user_requested=true only when the user explicitly requested a ratio. Seedream resolves tier + aspect to exact WIDTHxHEIGHT pixels from the official size table (clamping out-of-range ratios to 1:16..16:1). For Midjourney keep the ratio in prompt (such as --ar 16:9) and omit this field.",
    },
    aspect_user_requested: {
      type: "boolean",
      description:
        "True only when the user explicitly requested an aspect ratio. Omit or leave false for model-chosen framing; prompt-only transports (Midjourney) ignore non-user-requested aspect, while Seedream prefers an explicit prompt ratio over a conflicting fallback aspect.",
    },
    resolution: {
      type: "string",
      description:
        "Explicit delivery tier, such as 512px, 1k, 1.5k, 2k, 3k, 4k, or 8k. Keep visual wording such as 8K超高分辨率 or 8K画质 in prompt; do not map it here. Set resolution_user_requested=true for this field. Banana models validate supported tiers (Nano Banana 3 supports 1K/2K/4K/8K). Seedream defaults to 2K and resolves 1K/1.5K/2K (mapping unsupported tiers into 1K..2K) plus aspect to exact WIDTHxHEIGHT pixels from the official size table; explicit pixel size wins. Midjourney has no resolution tiers; omit this field.",
    },
    resolution_user_requested: {
      type: "boolean",
      description:
        "True only for an explicit delivery tier, exact WIDTHxHEIGHT size, or preset requiring an override; not for visual wording such as 8K超高分辨率.",
    },
    thinking_level: {
      type: "string",
      enum: ["minimal", "medium", "high"],
      description:
        "Nano Banana 2, 2.1, and 3 only. Omit unless explicitly requested; never copy session reasoning.",
    },
    thinking_level_user_requested: {
      type: "boolean",
      description: "True only for an explicit user request.",
    },
    quality: {
      type: "string",
      enum: ["low", "medium", "high", "xhigh", "max", "auto"],
      description:
        "Delivery tier. xhigh and max are native to gpt-image-2.5 and gpt-image-2.6 series models using openai-images. This shared enum is not a capability list for every provider: when the selected transport does not expose an extended tier, the server maps xhigh/max to high, keeps the provider and model unchanged, and records the mapping in warnings. Otherwise supported values are low, medium, high, and auto. Always pass an explicitly requested tier for supported families. Midjourney is excluded: keep MJ quality flags in prompt and omit this field.",
    },
    quality_user_requested: {
      type: "boolean",
      description:
        "True when the user explicitly requested a tier that differs from the selected model default.",
    },
    moderation: {
      type: "string",
      enum: ["low", "auto"],
      description: "Optional moderation level.",
    },
    background: {
      type: "string",
      enum: ["auto", "opaque", "transparent"],
      description:
        "Map explicit transparent/no-background/cutout requests to transparent (and opaque-background requests to opaque). Supported natively on GPT Image, Nano Banana 3 (gemini-generate-content v1beta and openai-images), and Seedream; JPEG is mapped to PNG when transparency requires PNG.",
    },
    output_format: {
      type: "string",
      enum: ["png", "jpeg", "webp"],
      description: "Defaults to PNG. Omit unless the user explicitly requests a format; non-PNG requires output_format_user_requested=true. Never infer a format change from generation quality. Omit for Midjourney; retain the backend output format.",
    },
    output_format_user_requested: {
      type: "boolean",
      description: "True only when PNG/JPEG/WebP was explicitly requested by the user.",
    },
    output_compression: {
      type: "integer",
      minimum: 0,
      maximum: 100,
      description: "JPEG/WebP compression from 0 to 100, only when explicitly requested with output_compression_user_requested=true. Otherwise omit; never infer from generation quality (including max), resolution, or a format request alone. Invalid with PNG; never switch formats to accommodate compression.",
    },
    output_compression_user_requested: {
      type: "boolean",
      description: "True only when the user explicitly requested this compression setting, independently of format or generation quality. Otherwise omit both compression fields.",
    },
    response_format: {
      type: "string",
      enum: ["url", "b64_json"],
      description: "Response carrier, separate from output_format encoding. Seedream Ark supports url/b64_json; Seedream-compatible third parties must support the same synchronous response contract as Ark. GPT Image always returns b64_json; omit for GPT Image and Midjourney.",
    },
    output_dir: {
      type: "string",
      description: "Save folder explicitly requested by the user. Ignored unless output_dir_user_requested is true; never derive it from the current workspace or input image path.",
    },
    output_dir_user_requested: {
      type: "boolean",
      description: "True only when the user explicitly requested this save folder. Otherwise omit both fields to use the configured output_dir.",
    },
    timeout: {
      type: "integer",
      minimum: 1,
      description: "Optional timeout in seconds; omitted uses the runtime default.",
    },
    dry_run: {
      type: "boolean",
      description: "Validate without a provider call.",
    },
    verbose: {
      type: "boolean",
      description: "Return full prompts/request details.",
    },
    include_provider_metadata: {
      type: "boolean",
      description:
        "Return sanitized provider response metadata and prompt provenance without enabling all verbose fields.",
    },
    embed_images: {
      type: "string",
      enum: ["auto", "never"],
      description: "Embed image bytes when auto; default is never.",
    },
  };
  return properties;
}

// Per-job copies of these fields keep only type/enum/range; the same-named
// top-level field carries the full rule. Consent and thinking_level keep theirs.
const COMPACT_JOB_FIELDS = [
  "size", "aspect", "resolution", "quality", "moderation", "background",
  "output_format", "output_compression", "response_format",
];

function batchJobsDescription(editing) {
  return "Independent one-image jobs. Each job inherits omitted top-level fields; a field set in a job replaces " +
    "the top-level value" + (editing ? " (job images replace shared images, not append)" : "") + ". A per-job output_format or " +
    "output_compression that differs from the top level needs its own *_user_requested. " +
    "Job fields follow the rules described on the same-named top-level fields.";
}

function jobProperties(editing = false) {
  const properties = { ...commonProperties(editing) };
  for (const field of COMPACT_JOB_FIELDS) {
    const { description: _description, ...constraints } = properties[field];
    properties[field] = constraints;
  }
  delete properties.prompt_mode;
  delete properties.provider;
  delete properties.output_dir;
  delete properties.output_dir_user_requested;
  delete properties.timeout;
  delete properties.dry_run;
  delete properties.verbose;
  delete properties.include_provider_metadata;
  delete properties.embed_images;
  if (editing) {
    properties.images = {
      type: "array",
      items: { type: "string" },
      description: "Input image paths or URLs.",
    };
    properties.primary_image_index = { type: "integer", minimum: 0, description: "Zero-based index of the image being edited." };
    properties.use_latest = {
      type: "boolean",
      description: "Use the latest output when no input image is supplied.",
    };
  }
  return properties;
}

function batchProperties(editing = false) {
  const properties = { ...commonProperties(editing) };
  delete properties.prompt;
  if (editing) {
    properties.images = {
      anyOf: [
        { type: "string", minLength: 1 },
        { type: "array", items: { type: "string", minLength: 1 } },
      ],
      description: "Reference images shared by every edit job unless overridden per job.",
    };
    properties.use_latest = {
      type: "boolean",
      description: "Use the latest output in every job that does not set its own use_latest.",
    };
  }
  properties.jobs = {
    type: "array",
    minItems: 1,
    maxItems: 10,
    description: batchJobsDescription(editing),
    items: {
      type: "object",
      properties: jobProperties(editing),
      required: ["prompt"],
      additionalProperties: false,
    },
  };
  properties.return_when = {
    type: "string",
    enum: ["submitted", "completed"],
    description: "completed (default) waits up to 40 seconds, then returns the same running task_id if unfinished. submitted returns immediately. Continue only with get_image_task_status(task_id, wait_seconds: 40); calling this image tool again submits new billable requests. timeout controls provider requests, not this wait window.",
  };
  properties.verbose = {
    type: "boolean",
    description: "Return full task state.",
  };
  properties.include_provider_metadata = {
    type: "boolean",
    description: "Return sanitized provider response metadata and prompt provenance.",
  };
  return properties;
}

function toolDefinitions() {
  const standardImageToolNames = [TOOL_GENERATE, TOOL_GENERATE_BATCH, TOOL_EDIT, TOOL_EDIT_BATCH];
  const imageToolNames = [...standardImageToolNames];
  const tools = [
    {
      name: TOOL_REGRESS,
      title: "Fmage 图片退步",
      description:
        "Immediately apply the fixed local Fmage image-regression pipeline to one local image. " +
        "No provider request, prompt, shell command, preview, or preflight is needed.",
      inputSchema: {
        type: "object",
        properties: {
          image: {
            type: "string",
            minLength: 1,
            description: "Absolute path of the local input image.",
          },
        },
        required: ["image"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    {
      name: TOOL_TRACE_PLAN,
      title: "Trace Fmage Image Plan",
      description: "Optional read-only trace for troubleshooting; no provider call.",
      inputSchema: {
        type: "object",
        properties: {
          image_job_plan: {
            type: "object",
            description: "Image orchestration plan.",
            additionalProperties: true,
          },
          image_tool: {
            type: "string",
            enum: imageToolNames,
            description: "Planned image tool.",
          },
          call_arguments_preview: {
            type: "object",
            description: "Non-secret preview of image tool arguments.",
            additionalProperties: true,
          },
          prompts: {
            type: "array",
            items: { type: "string" },
            description: "Prompt text in request order.",
          },
          prompt_mode: promptModeProperty(),
          input_images: {
            type: "array",
            items: { type: "string" },
            description: "Input image paths or URLs.",
          },
          notes: {
            type: "array",
            items: { type: "string" },
            description: "Optional non-secret notes.",
          },
        },
        required: ["image_job_plan", "image_tool", "prompts"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    {
      name: TOOL_PROBE,
      title: "Probe Fmage Image Generation",
      description:
        "Run one image-generation request with a compact probe record containing the prompt, resolved provider/model, delivery parameters, and result summary.",
      inputSchema: {
        type: "object",
        properties: commonProperties(false),
        required: ["prompt"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: TOOL_GENERATE,
      title: "Generate Image with Fmage",
      description: "Generate one image from a complete prompt.",
      inputSchema: {
        type: "object",
        properties: commonProperties(false),
        required: ["prompt"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    specialFormatToolDefinition("svg"),
    specialFormatToolDefinition("gif"),
    {
      name: TOOL_DECOMPOSE,
      title: "Decompose Seedream Image into Layers",
      description: "Explicit Fmage SD分层 only. Submit one original image once; return the base image, transparent PNG layers and positioning metadata. Use fmage-seedream-layers. Never resubmit to wait.",
      inputSchema: {
        type: "object",
        properties: {
          ...Object.fromEntries(Object.entries(commonProperties()).filter(([key]) => [
            "prompt", "provider", "size", "resolution", "resolution_user_requested", "output_dir",
            "output_dir_user_requested", "timeout", "dry_run", "verbose", "include_provider_metadata", "embed_images",
          ].includes(key))),
          images: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 1 },
          max_images: { type: "integer", minimum: 2, maximum: 100, description: "Seedream 5.5 only: maximum images including the base. Default 30. Pro has a fixed maximum of 17." },
          text_recognition: { type: "boolean", description: "Seedream 5.5 only: request optional OCR metadata; presence is not guaranteed." },
        },
        required: ["images"], additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    {
      name: TOOL_GENERATE_BATCH,
      title: "Generate Image Batch with Fmage",
      description: "Submit multiple independent image jobs once. A running result is already submitted: follow next_action with get_image_task_status, never repeat this call or replace it with single-image calls to wait.",
      inputSchema: {
        type: "object",
        properties: batchProperties(false),
        required: ["jobs"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: TOOL_EDIT,
      title: "Edit Image with Fmage",
      description: "Edit input images with one complete prompt.",
      inputSchema: {
        type: "object",
        properties: {
          ...commonProperties(true),
          images: {
            type: "array",
            items: { type: "string" },
            description: "Input image paths or URLs.",
          },
          use_latest: {
            type: "boolean",
            description: "Use the latest output when no input image is supplied.",
          },
          mask: {
            type: "string",
            description:
              "Optional local path to a lossless binary PNG hard mask (white >127 edit, black <=127 preserve) " +
              "for Nano Banana 3 on gemini-generate-content (/v1beta, image-config). Applies only to the first input " +
              "image (primary_image_index 0) and must match its EXIF-oriented dimensions. Leave unset for a saved " +
              "sidebar mask; it attaches only to an exact match. The model handles masking; its output is saved unchanged.",
          },
          ...(SIDEBAR_ENABLED
            ? {
                markup: {
                  type: "string",
                  description:
                    "Leave unset: marks saved from the Fmage sidebar are attached automatically and never appear " +
                    "in the attachment itself. Pass a path only for a transparent PNG layer from elsewhere, drawn " +
                    "over the first input image. Requires an openai-images provider on a gpt-image-2.5 or 2.6 " +
                    "model, primary_image_index 0, the same canvas as that image, and no gif/svg output.",
                },
              }
            : {}),
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: TOOL_EDIT_BATCH,
      title: "Edit Image Batch with Fmage",
      description: "Submit multiple independent image edits once. A running result is already submitted: follow next_action with get_image_task_status, never repeat this call or replace it with single-image calls to wait.",
      inputSchema: {
        type: "object",
        properties: batchProperties(true),
        required: ["jobs"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    {
      name: TOOL_TASK_STATUS,
      title: "Get Fmage Image Task Status",
      description: "Wait for an already submitted local batch (default: up to 40 seconds), or retrieve an existing remote image task. Never submits generation. If terminal is false, use the returned next_action again, with only one waiter active.",
      inputSchema: {
        type: "object",
        properties: {
          task_id: {
            type: "string",
            description: "Local Fmage task id. Omit when retrieving a remote task.",
          },
          wait_seconds: {
            type: "integer", minimum: 0, maximum: BATCH_FOREGROUND_WAIT_SECONDS,
            default: BATCH_FOREGROUND_WAIT_SECONDS,
            description: "Local task wait window; 0 reads immediately, 40 waits up to 40 seconds. Does not change provider timeout or submit generation. Only for task_id.",
          },
          remote_task_id: {
            type: "string",
            description: "Full existing remote image task ID; requires provider. Retrieves only that task's result.",
          },
          provider: {
            type: "string",
            description: "Explicit provider owning remote_task_id; required for remote retrieval.",
          },
          model: {
            type: "string",
            description: "Optional enabled model ID on provider when retrieving remote_task_id from a multi-model provider.",
          },
          timeout: {
            type: "integer", minimum: 1,
            description: "Optional remote retrieval timeout in seconds.",
          },
          dry_run: {
            type: "boolean",
            description: "Validate remote retrieval routing without a provider request.",
          },
          verbose: {
            type: "boolean",
            description: "Return full task state.",
          },
          include_provider_metadata: {
            type: "boolean",
            description: "Return sanitized provider response metadata and prompt provenance.",
          },
          embed_images: {
            type: "string",
            enum: ["auto", "never"],
            description: "Embed image bytes only when set to auto; default is never.",
          },
        },
        oneOf: [{ required: ["task_id"] }, { required: ["remote_task_id", "provider"] }],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    {
      name: TOOL_STATUS,
      title: "Get Fmage Provider Status",
      description: "Show the active provider and non-secret configuration.",
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            description: "Active provider full name, unique shorthand, or provider/model selector; omit for default.",
          },
          model: {
            type: "string",
            description: "Optional enabled model ID on the selected or default provider; omit for default.",
          },
        },
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
  ];

  // Hidden diagnostics stay callable by name; only their per-session schemas are dropped.
  return [
    ...tools.filter((tool) => tool.name !== TOOL_TRACE_PLAN && tool.name !== TOOL_PROBE),
    ...workflowTools,
  ];
}

function resultText(result, options = {}) {
  const verbose = Boolean(options.verbose);
  const includeProviderMetadata = Boolean(options.includeProviderMetadata || verbose);
  const images = Array.isArray(result.images) ? result.images : [];
  const displayImages =
    Array.isArray(result.display_images) && result.display_images.length
      ? result.display_images
      : images.map(normalizeDisplayPath).filter(Boolean);
  const request = result.request ?? {};
  const isTask = Boolean(result.task_id);
  const lines = [
    isTask
      ? `Fmage task ${result.status}.`
      : result.dry_run
        ? "Fmage dry-run request prepared."
        : "Fmage request completed.",
  ];
  if (result.provider || result.provider_model) {
    const modelSuffix = result.provider_model ? ` (${result.provider_model})` : "";
    lines.push(`Provider: ${result.provider ?? "unknown"}${modelSuffix}`);
  }
  if (isTask) {
    lines.push(`Task id: ${result.task_id}`);
    if (result.message) lines.push(result.message);
    if (result.next_action) {
      lines.push(`Next action: ${result.next_action.tool}(${JSON.stringify(result.next_action.arguments)}). Keep exactly one waiter active.`);
    }
    const runningCount = result.running_count ? `, ${result.running_count} running` : "";
    const pendingCount = result.pending_count ? `, ${result.pending_count} pending` : "";
    lines.push(
      `Progress: ${result.completed_count ?? 0}/${result.requested_count ?? "?"} completed${runningCount}${pendingCount}, ${result.failed_count ?? 0} failed`,
    );
  }
  // Facts about what was sent, never instructions: the agent cannot see the
  // sidebar marks, so this is its only evidence that they went with Image 1.
  if (result.annotation_applied === "markup") {
    lines.push("Annotation: the markup layer was sent with Image 1 as the markup field.");
  } else if (result.annotation_applied === "mask") {
    lines.push(`Annotation: the binary hard mask ${result.dry_run ? "is ready" : "was sent"} with Image 1 as BASE_IMAGE + MASK.`);
  } else if (result.annotation_applied === "flatten") {
    lines.push(
      "Annotation: the marks were composited into the copy of Image 1 sent to the provider; the attachment itself is unchanged.",
    );
  }
  for (const item of Array.isArray(result.original_restored) ? result.original_restored : []) {
    lines.push(
      `Original: Image ${item.image} uses the attached file at ${item.width}x${item.height}; ` +
        `the conversation's copy is ${item.copy_width}x${item.copy_height}.`,
    );
  }
  const submittedPrompt = result.prompt_submitted ?? result.revised_prompt_submitted;
  if (submittedPrompt) {
    lines.push(`Prompt submitted:\n${submittedPrompt}`);
  }
  const submittedPrompts = normalizedStringArray(
    result.prompts_submitted ?? result.revised_prompts_submitted,
  );
  if (submittedPrompts.length) {
    lines.push(`Prompts submitted:\n${numberedBlock(submittedPrompts)}`);
  }
  if (request.size || result.requested_size) {
    lines.push(`Request size: ${request.size ?? result.requested_size}`);
  }
  const imageSizeLines = Array.isArray(result.image_metadata)
    ? result.image_metadata
        .map((item, index) => {
          if (
            !item ||
            typeof item !== "object" ||
            typeof item.width !== "number" ||
            typeof item.height !== "number"
          ) {
            return null;
          }
          return `image_${index + 1}: ${item.width}x${item.height}`;
        })
        .filter(Boolean)
    : [];
  if (imageSizeLines.length) {
    lines.push(`Actual image size${imageSizeLines.length === 1 ? "" : "s"}:\n${imageSizeLines.join("\n")}`);
  }
  if (shouldExposeWarnings(result, { verbose })) {
    lines.push(`Warnings:\n${normalizedStringArray(result.warnings).join("\n")}`);
  }
  if (verbose && Array.isArray(result.notes) && result.notes.length) {
    lines.push(`Notes:\n${result.notes.join("\n")}`);
  }
  const timings = result.timings ?? result.timing;
  if (verbose && timings && typeof timings === "object") {
    const timingLines = [
      "task_submitted_at",
      "task_started_at",
      "task_completed_at",
      "provider_request_started_at",
      "provider_response_completed_at",
      "download_completed_at",
      "manifest_written_at",
    ]
      .map((key) => (timings[key] ? `${key}: ${timings[key]}` : null))
      .filter(Boolean);
    if (timingLines.length) {
      lines.push(`Timings:\n${timingLines.join("\n")}`);
    }
  }
  if (displayImages.length) {
    lines.push(
      `${result.dry_run ? "Input images" : "Saved images"}:\n${displayImages.join("\n")}`,
    );
    if (!result.dry_run) {
      const links = imageFileLinks(displayImages);
      if (links.length) lines.push(links.join("\n"));
    }
  }
  const displayManifests =
    Array.isArray(result.display_manifests) && result.display_manifests.length
      ? result.display_manifests
      : [];
  if (displayManifests.length) {
    lines.push(`Manifest${displayManifests.length === 1 ? "" : "s"}:\n${displayManifests.join("\n")}`);
  } else if (result.display_manifest || result.manifest) {
    lines.push(`Manifest: ${result.display_manifest ?? normalizeDisplayPath(result.manifest)}`);
  }
  if (result.display_state_path) {
    lines.push(`Task state: ${result.display_state_path}`);
  }
  if (includeProviderMetadata) {
    const provenance = normalizePromptProvenance(result.prompt_provenance, {
      submitted: submittedPrompt,
      providerRevised: result.provider_revised_prompt,
      providerRevisedPrompts: result.provider_revised_prompts,
    });
    if (provenance.provider_prompt_status) {
      lines.push(`Provider prompt status: ${provenance.provider_prompt_status}`);
    }
    if (provenance.provider_revised) {
      lines.push(`Provider revised prompt:\n${provenance.provider_revised}`);
    }
    const promptProvenances = Array.isArray(result.prompt_provenances)
      ? result.prompt_provenances
      : [];
    if (promptProvenances.length) {
      const statuses = promptProvenances.map((item, index) => {
        const normalized = normalizePromptProvenance(item);
        return `job_${index + 1}: ${normalized.provider_prompt_status ?? "not_returned"}`;
      });
      lines.push(`Provider prompt statuses:\n${statuses.join("\n")}`);
    }
    if (result.provider_response_metadata && typeof result.provider_response_metadata === "object") {
      lines.push(
        `Provider response metadata:\n${JSON.stringify(result.provider_response_metadata, null, 2)}`,
      );
    }
    if (
      Array.isArray(result.provider_response_metadata_items) &&
      result.provider_response_metadata_items.length
    ) {
      lines.push(
        `Provider response metadata by job:\n${JSON.stringify(result.provider_response_metadata_items, null, 2)}`,
      );
    }
  }
  return lines.join("\n\n");
}

function shouldEmbedImages(value, defaultValue = false) {
  const mode = nonEmptyString(value);
  if (mode === "never") return false;
  if (mode === "auto") return true;
  return defaultValue;
}

async function imageContent(result, options = {}) {
  const content = [{ type: "text", text: resultText(result, options) }];
  if (!options.embedImages || result.dry_run || !Array.isArray(result.images)) return content;

  for (const value of result.images) {
    const imagePath = nonEmptyString(value);
    const mimeType = imageMimeType(imagePath);
    if (!imagePath || !mimeType || /^https?:\/\//i.test(imagePath)) continue;

    try {
      const image = await readFile(imagePath);
      if (image.byteLength <= MAX_EMBEDDED_IMAGE_BYTES) {
        content.push({
          type: "image",
          data: image.toString("base64"),
          mimeType,
        });
      }
    } catch {
      // The normalized display path remains available when native embedding is unavailable.
    }
  }

  return content;
}

async function providerStatus(requestedProvider, requestedModel) {
  const provider = await resolveProvider(requestedProvider, false, requestedModel);
  const activeProviders = configuredActiveProviders(provider.config);
  const retry = generationRetryPolicy(provider.config);
  const defaultProvider = defaultActiveProviderName(provider.config);
  let defaultModel = null;
  if (defaultProvider && provider.config.providers?.[defaultProvider]) {
    try {
      const defaultEntries = providerModelEntries(defaultProvider, provider.config.providers[defaultProvider]);
      defaultModel = resolveDefaultModelEntry(provider.config, defaultProvider, defaultEntries).model;
    } catch {
      defaultModel = null;
    }
  }
  const hasMultipleModels = Array.isArray(provider.providerRaw?.models) || provider.models.length > 1;
  const status = {
    config_path: CONFIG_PATH,
    config_source: CONFIG_SOURCE,
    plugin_root: PLUGIN_ROOT,
    python_command: pythonCommand(),
    node_executable: process.execPath,
    active_provider: provider.config.active_provider,
    active_providers: activeProviders,
    default_provider: defaultProvider,
    ...(defaultModel ? { default_model: defaultModel } : {}),
    selected_provider: provider.name,
    transport: provider.transport,
    ...(provider.asyncMode ? { async_mode: true } : {}),
    ...(provider.stream ? { stream: true } : {}),
    base_url: provider.baseUrl,
    model: provider.model,
    ...(hasMultipleModels
      ? {
          models: provider.models.map((item) => ({
            model: item.model,
            transport: item.transport,
            enabled: item.enabled,
            ...(item.raw.stream === true ? { stream: true } : {}),
            ...(item.raw.async_mode === true || item.transport === TRANSPORT_MIDJOURNEY ? { async_mode: true } : {}),
          })),
        }
      : {}),
    api_key_configured: provider.apiKeyConfigured,
    api_key_source: provider.apiKeySource,
    available_providers: Object.keys(provider.config.providers),
    generation_retry: {
      enabled: !(isSeedreamProvider(provider) || provider.transport === TRANSPORT_SEEDREAM) && retry.enabled,
      retries: (isSeedreamProvider(provider) || provider.transport === TRANSPORT_SEEDREAM) ? 0 : retry.retries,
    },
    complexity: { setting: imageComplexitySetting(provider.config), applied: complexityForProvider(provider) },
    google_search: { setting: googleSearchSetting(provider.config), applied: googleSearchForProvider(provider) },
    output_dir: finalOutputRoot({}, provider),
    cache_dir: transportOutputRoot({}, provider),
    task_dir: taskStoreRoot(),
    timeout_seconds: timeoutSeconds(provider.raw.timeout),
    ...(isOpenAiCompatibleImageProvider(provider)
      ? {
          ...(!usesGptImageControls(provider)
            ? {
                response_format:
                  provider.raw.response_format ??
                  (provider.asyncMode ? ASYNC_DEFAULT_RESPONSE_FORMAT : null),
              }
            : {}),
          async_mode: provider.asyncMode,
        }
      : {}),
    ...(provider.asyncMode ? { remote_async: { status_path: provider.midjourney ? "/v1/tasks/{task_id}" : "/images/tasks/{task_id}" } } : {}),
    ...(isSeedreamProvider(provider) ? { seedream: { ...seedreamModelCapability(provider),
      defaults: { resolution: "2K", output_format: "png", watermark: false, background: "opaque", prompt_optimization: "standard" },
      transparent_background: seedreamModelCapability(provider).canonicalModel === "seedream-5.5" ? "text-or-image" : "single-alpha-reference-platform-validated",
      response_carriers: ["url", "b64_json"],
      reference_inputs: "data_uri",
      api_root: provider.transport === "seedream-ark" ? "/api/v3" : "/v1",
      async_mode: false } } : {}),
    ...(provider.midjourney ? { midjourney: { ...provider.midjourney, prompt_only_controls: true, native_dimensions: true } } : {}),
  };
  return status;
}

async function withActiveJob(toolName, args, task) {
  const isWorkTool =
    !args?.dry_run &&
    [
      TOOL_GENERATE,
      TOOL_EDIT,
      TOOL_GENERATE_BATCH,
      TOOL_EDIT_BATCH,
      TOOL_GENERATE_SVG,
      TOOL_GENERATE_GIF,
      TOOL_DECOMPOSE,
      TOOL_REGRESS,
      "workflow_image",
    ].includes(toolName) &&
    !(toolName === "workflow_image" && ["list", "set_default"].includes(args?.operation));
  if (!isWorkTool) return task();
  activeJobCount += 1;
  syncActiveJobsMarkerSync();
  try {
    return await task();
  } finally {
    activeJobCount = Math.max(0, activeJobCount - 1);
    syncActiveJobsMarkerSync();
  }
}

async function handleToolCall(id, params) {
  params = { ...(params ?? {}), arguments: withoutInternalMarkers(params?.arguments) };
  return withActiveJob(params?.name, params?.arguments, () => dispatchToolCall(id, params));
}

async function dispatchToolCall(id, params) {
  if (params?.name === 'workflow_image') {
    const result = await workflowService(params.arguments ?? {});
    sendResult(id, {content:[{type:'text',text:JSON.stringify(result)}],structuredContent:result});
    return;
  }
  if (params?.name === TOOL_REGRESS) {
    const result = await runImageRegression(params.arguments ?? {});
    sendResult(id, {
      content: [{ type: "text", text: regressionResultText(result) }],
      structuredContent: result,
    });
    return;
  }

  if (params?.name === TOOL_TRACE_PLAN) {
    const args = imageEntryArguments(params.arguments ?? {});
    const { revised_prompts, reference_images, ...current } = args;
    const trace = {
      trace_type: "image_job_plan",
      created_at: isoNow(),
      ...current,
      prompts: current.prompts ?? revised_prompts,
      input_images: current.input_images ?? reference_images,
    };
    sendResult(id, {
      content: [{ type: "text", text: planTraceText(trace) }],
      structuredContent: trace,
    });
    return;
  }

  if (params?.name === TOOL_PROBE) {
    const request = params.arguments ?? {};
    const result = await runImageCommand("generate", request);
    const responseResult = compactImageResultForResponse(result, request);
    const provider = await resolveProvider(request.provider, false, request.model);
    const probe = {
      probe_type: TOOL_PROBE,
      created_at: isoNow(),
      prompt: request.prompt,
      provider: provider.name,
      model: provider.model,
      transport: provider.transport,
      resolution: request.resolution ?? null,
      quality: request.quality ?? null,
      output_format: request.output_format ?? "png",
      succeeded: !responseResult.error,
      image_count: Array.isArray(responseResult.images) ? responseResult.images.length : 0,
    };
    const probedResult = { ...responseResult, probe };
    sendResult(id, {
      content: await imageContent(probedResult, {
        embedImages: shouldEmbedImages(request.embed_images, false),
        verbose: Boolean(request.verbose),
        includeProviderMetadata: Boolean(request.include_provider_metadata),
      }),
      structuredContent: probedResult,
    });
    return;
  }

  if (params?.name === TOOL_GENERATE_SVG || params?.name === TOOL_GENERATE_GIF) {
    const format = params.name === TOOL_GENERATE_SVG ? "svg" : "gif";
    const result = await runSpecialFormatCommand(format, params.arguments ?? {});
    const responseResult = compactImageResultForResponse(result, params.arguments ?? {});
    sendResult(id, {
      content: await imageContent(responseResult, { embedImages: false, verbose: Boolean(params.arguments?.verbose) }),
      structuredContent: responseResult,
    });
    return;
  }

  if (params?.name === TOOL_DECOMPOSE) {
    const result = await runDecompositionCommand(params.arguments ?? {});
    const responseResult = compactImageResultForResponse(result, params.arguments ?? {});
    sendResult(id, {
      content: await imageContent(responseResult, { embedImages: false, verbose: Boolean(params.arguments?.verbose) }),
      structuredContent: responseResult,
    });
    return;
  }

  if (params?.name === TOOL_GENERATE) {
    const result = await runImageCommand("generate", params.arguments ?? {});
    const responseResult = compactImageResultForResponse(result, params.arguments ?? {});
    sendResult(id, {
      content: await imageContent(responseResult, {
        embedImages: shouldEmbedImages(params.arguments?.embed_images, false),
        verbose: Boolean(params.arguments?.verbose),
        includeProviderMetadata: Boolean(params.arguments?.include_provider_metadata),
      }),
      structuredContent: responseResult,
    });
    return;
  }

  if (params?.name === TOOL_GENERATE_BATCH) {
    const result = await runBatchImageCommand("generate", params.arguments ?? {});
    const responseResult = compactImageResultForResponse(result, params.arguments ?? {});
    sendResult(id, {
      content: await imageContent(responseResult, {
        embedImages: shouldEmbedImages(params.arguments?.embed_images, false),
        verbose: Boolean(params.arguments?.verbose),
        includeProviderMetadata: Boolean(params.arguments?.include_provider_metadata),
      }),
      structuredContent: responseResult,
    });
    return;
  }

  if (params?.name === TOOL_EDIT) {
    const result = await runImageCommand("edit", params.arguments ?? {});
    const responseResult = compactImageResultForResponse(result, params.arguments ?? {});
    sendResult(id, {
      content: await imageContent(responseResult, {
        embedImages: shouldEmbedImages(params.arguments?.embed_images, false),
        verbose: Boolean(params.arguments?.verbose),
        includeProviderMetadata: Boolean(params.arguments?.include_provider_metadata),
      }),
      structuredContent: responseResult,
    });
    return;
  }

  if (params?.name === TOOL_EDIT_BATCH) {
    const result = await runBatchImageCommand("edit", params.arguments ?? {});
    const responseResult = compactImageResultForResponse(result, params.arguments ?? {});
    sendResult(id, {
      content: await imageContent(responseResult, {
        embedImages: shouldEmbedImages(params.arguments?.embed_images, false),
        verbose: Boolean(params.arguments?.verbose),
        includeProviderMetadata: Boolean(params.arguments?.include_provider_metadata),
      }),
      structuredContent: responseResult,
    });
    return;
  }

  if (params?.name === TOOL_TASK_STATUS) {
    const args = params.arguments ?? {};
    if (args.remote_task_id && args.wait_seconds !== undefined) {
      throw new Error("wait_seconds is only supported with a local task_id.");
    }
    const result = args.remote_task_id
      ? await recoverRemoteImageTask(args)
      : await readTaskStateWithOptions(args.task_id, {
          waitSeconds: args.wait_seconds ?? BATCH_FOREGROUND_WAIT_SECONDS,
          verbose: Boolean(args.verbose),
          includeProviderMetadata: Boolean(args.include_provider_metadata),
        });
    const responseResult = orderImageRecordFields(result);
    sendResult(id, {
      content: await imageContent(responseResult, {
        embedImages: shouldEmbedImages(params.arguments?.embed_images, false),
        verbose: Boolean(params.arguments?.verbose),
        includeProviderMetadata: Boolean(params.arguments?.include_provider_metadata),
      }),
      structuredContent: responseResult,
    });
    return;
  }

  if (params?.name === TOOL_STATUS) {
    const status = await providerStatus(params.arguments?.provider, params.arguments?.model);
    sendResult(id, {
      content: [
        {
          type: "text",
          text:
            `Active providers: ${status.active_providers.join(", ")}\n` +
            `Default provider: ${status.default_provider ?? ""}\n` +
            `Selected provider: ${status.selected_provider}\n` +
            `Model: ${status.model}\n` +
            `Base URL: ${status.base_url}\n` +
            `API key configured: ${status.api_key_configured}\n` +
            `Complexity: ${status.complexity.setting} (applied: ${status.complexity.applied ?? "not sent"})\n` +
            `Google Search: ${status.google_search.setting} (applied: ${status.google_search.applied ? "enabled" : "not sent"})\n` +
            `Config: ${status.config_path} (${status.config_source})\n` +
            `Runtime: ${status.plugin_root}`,
        },
      ],
      structuredContent: status,
    });
    return;
  }

  sendError(id, JsonRpcError.INVALID_PARAMS, `Unknown tool: ${params?.name ?? ""}`);
}

async function handleRequest(message) {
  const { id, method, params } = message;

  if (method === "initialize") {
    sendResult(id, {
      protocolVersion: params?.protocolVersion ?? "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
      instructions: BASE_INITIALIZE_INSTRUCTIONS,
    });
    return;
  }

  if (method === "ping") {
    sendResult(id, {});
    return;
  }

  if (method === "tools/list") {
    sendResult(id, { tools: toolDefinitions() });
    return;
  }

  if (method === "tools/call") {
    try {
      await handleToolCall(id, params);
    } catch (error) {
      const context = transportFailureFields(error);
      if (context.stage && context.checkpoint) {
        const failure = { status: "failed", error: errorMessage(error), ...context };
        sendResult(id, {
          isError: true,
          content: [{ type: "text", text: JSON.stringify(failure) }],
          structuredContent: failure,
        });
        return;
      }
      sendError(
        id,
        JsonRpcError.INTERNAL_ERROR,
        error instanceof Error ? error.message : String(error),
      );
    }
    return;
  }

  if (id !== undefined) {
    sendError(id, JsonRpcError.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

const lines = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

lines.on("line", (line) => {
  if (!line.trim()) return;

  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }

  handleRequest(message).catch((error) => {
    if (message.id !== undefined) {
      sendError(
        message.id,
        JsonRpcError.INTERNAL_ERROR,
        error instanceof Error ? error.message : String(error),
      );
    }
  });
});
