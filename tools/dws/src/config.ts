/**
 * 【场景工具】办公、编码和聊天任务共用的钉钉待办连接。装配只读取命令契约与本地账号目录。
 */
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { DwsError, dwsEnvironment, invoke, object, parseObject } from "./process.js";

export const OPEN = "todo +get-my-tasks";
export const DUE = "todo +due-today";
export const CREATE = "todo +remind";
export const GET = "todo +get";
export const CONFIG_FILENAME = "dws.json";

export interface DwsBinding {
  binary: string;
  profile: string;
  mode: "read" | "read-write";
  version: string;
  cliVersion: string;
  identity: string;
  environment: NodeJS.ProcessEnv;
  assertBinary(): void;
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function stamp(binary: string): string {
  const s = statSync(binary, { bigint: true });
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}

// 只核对本适配器使用的字段。描述、示例及 JSON 对象键序不参与判定。
function checkLeaf(path: string, schema: Record<string, unknown>): unknown {
  const write = path === CREATE;
  const requiredParams = write ? { task: true, at: false } : path === GET ? { "task-id": true } : {};
  const params = schema.parameters;
  const result = schema.result;
  if (
    schema.cli_path !== path ||
    schema.availability !== "available" ||
    schema.effect !== (write ? "write" : "read") ||
    schema.confirmation !== (write ? "user_required" : "not_required") ||
    (write
      ? !["unknown", "non_idempotent"].includes(String(schema.idempotency))
      : schema.idempotency !== "idempotent") ||
    !object(params) ||
    !object(result) ||
    !Array.isArray(result.outcomes) ||
    !result.outcomes.includes("success") ||
    !object(result.data_schema) ||
    result.data_schema.type !== "object"
  ) {
    throw new Error("DWS 子命令契约不匹配：" + path);
  }
  if (path === OPEN) {
    if (!object(params.all) || params.all.type !== "boolean" || !object(params.status) ||
      params.status.type !== "string" || !Array.isArray(params.status.enum) || !params.status.enum.includes("false"))
      throw new Error("DWS 不支持完整查询未完成待办");
  }
  for (const [key, required] of Object.entries(requiredParams)) {
    const p = params[key];
    if (!object(p) || p.type !== "string" || (p.required === true) !== required)
      throw new Error("DWS 参数契约不匹配：" + path + " " + key);
  }
  for (const [key, p] of Object.entries(params)) {
    if (object(p) && p.required === true && !Object.hasOwn(requiredParams, key))
      throw new Error("DWS 增加了必填参数：" + key);
  }
  const fields = write
    ? { taskId: "string", subject: "string", verified: "boolean" }
    : path === OPEN ? { todos: "array", count: "integer" }
    : path === DUE
      ? { count: "integer", tasks: "array" }
      : {};
  const shape = result.data_schema;
  for (const [key, type] of Object.entries(fields)) {
    const field = object(shape.properties) ? shape.properties[key] : undefined;
    if (!object(field) || field.type !== type || !Array.isArray(shape.required) || !shape.required.includes(key)) {
      throw new Error("DWS 回执契约不匹配：" + path + " " + key);
    }
  }
  return JSON.stringify(
    [
      path,
      schema.effect,
      schema.risk,
      schema.confirmation,
      schema.idempotency,
      params,
      schema.constraints,
      result,
    ],
    (_key, value: unknown) => {
      if (!object(value)) return value;
      return Object.fromEntries(
        Object.keys(value)
          .filter((k) => k !== "description" && k !== "examples")
          .sort()
          .map((k) => [k, value[k]]),
      );
    },
  );
}

export async function loadDwsBinding(path: string, explicit: boolean): Promise<DwsBinding | undefined> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    if (!explicit && (e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("无法读取 DWS 配置：" + path);
  }
  const config = parseObject(raw);
  if (
    !config ||
    Object.keys(config).some((k) => !["binaryPath", "profile", "mode"].includes(k)) ||
    typeof config.binaryPath !== "string" ||
    !isAbsolute(config.binaryPath) ||
    typeof config.profile !== "string" ||
    !/^[^:\s,\p{Cc}\p{Cf}\p{Cs}]+:[^:\s,\p{Cc}\p{Cf}\p{Cs}]+$/u.test(config.profile) ||
    (config.mode !== "read" && config.mode !== "read-write")
  ) {
    throw new Error("DWS 配置需要绝对路径 binaryPath、精确的 corpId:userId profile 和 read 或 read-write 模式");
  }
  const binary = realpathSync(config.binaryPath);
  const initialStamp = stamp(binary);
  const environment = dwsEnvironment();
  const probe = async (args: string[]) => {
    const r = await invoke(binary, [...args, "--format", "json"], environment, AbortSignal.timeout(30_000));
    const json = parseObject(r.stdout);
    if (r.code !== 0 || !json) throw new Error("DWS 启动探测失败：" + args.join(" "));
    return json;
  };
  const build = await probe(["version"]);
  if (typeof build.version !== "string" || typeof build.commit !== "string") throw new Error("DWS 版本回执不完整");
  const accounts = await probe(["profile", "list"]);
  if (
    !Array.isArray(accounts.profiles) ||
    !accounts.profiles.some(
      (p: unknown) =>
        object(p) && p.profile === config.profile && p.corpId + ":" + String(p.userId) === config.profile,
    )
  ) {
    throw new Error("本机 DWS 账号目录中找不到配置的精确 profile，请在宿主机核对登录账号");
  }
  const paths = config.mode === "read" ? [DUE, OPEN] : [DUE, OPEN, CREATE, GET];
  const schemas = await Promise.all(
    paths.map(async (leaf) => checkLeaf(leaf, await probe(["schema", "--cli-path", leaf, "--compact"]))),
  );
  const checksum = createHash("sha256");
  for await (const chunk of createReadStream(binary)) checksum.update(chunk);
  const identity = hash(config.profile);
  const version =
    "dws-2-" +
    hash(
      JSON.stringify([
        identity,
        config.mode,
        binary,
        checksum.digest("hex"),
        build.version,
        build.commit,
        schemas,
      ]),
    );
  const assertBinary = () => {
    if (realpathSync(config.binaryPath as string) !== binary || stamp(binary) !== initialStamp)
      throw new DwsError("DWS 二进制已变更，请重启并新建任务");
  };
  assertBinary();
  return {
    binary,
    profile: config.profile,
    mode: config.mode,
    version,
    cliVersion: build.version,
    identity,
    environment,
    assertBinary,
  };
}
