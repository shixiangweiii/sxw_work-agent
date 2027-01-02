/**
 * verify:resource —— 通用 ResourceRef / 原样物化验收。
 *
 * 这里刻意只使用合成文本与字节，不含任何业务场景规则。每条判据都能通过
 * 删除对应存储、脱敏、来源或 hash 闸门单独翻红。
 */

import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  ModelContent,
  RedactionPort,
  ResourceStorePort,
  RunEvent,
  ToolSnapshot,
  ToolExecutionContext,
} from "@workagent/harness-runtime";
import {
  DeclarativeEffectResolver,
  CollectingTraceSink,
  ToolRegistry,
  asId,
  executeBatch,
  renderToolResultForModel,
} from "@workagent/harness-runtime";
import { RandomIdGenerator, approveExcept, strictFakeProfile } from "@workagent/testkit";
import {
  CommonArtifactChecker,
  CommonToolHandler,
  CommonVerifier,
  executeFetchUrl,
  executeMaterializeResource,
  executeReadResource,
  materializeResourceSnapshot,
  readFileSnapshot,
  readResourceSnapshot,
} from "@workagent/tools-common";
import {
  SqliteArtifactStore,
  SqliteResourceStore,
  openDb,
} from "@workagent/store-sqlite";
import { runSyntheticResourceArchiveCase } from "../../../../eval/suite/resource-archive-case.js";
import { compose } from "../compose.js";
import {
  ScriptedModelPort,
  banner,
  fact,
  makeUsage,
  runVerify,
  section,
  tempWorkspace,
  verdict,
} from "./harness.js";

const identityRedaction: RedactionPort = {
  redact: (raw) => ({
    ok: true,
    text: raw.replaceAll("SECRET_TEXT_SENTINEL", "[REDACTED:test]"),
    report: { fieldsRedacted: [], bytesRedacted: 0 },
  }),
};

async function main(): Promise<void> {
  banner(
    "ResourceRef 通用验收",
    "文本与二进制是否可恢复、可原样物化，同时不会把不透明字节送入模型可见轨道？",
  );
  const ws = tempWorkspace();
  const db = openDb({ path: ":memory:" });
  const resources = new SqliteResourceStore(db);
  const artifacts = new SqliteArtifactStore(db);
  try {
    section("A. 字节往返与内容去重");
    const text = "第一行 αβγ\n第二行 😀\n";
    const t1 = await resources.put({
      kind: "text",
      mediaType: "text/plain; charset=utf-8",
      label: "utf8 fixture",
      content: text,
      redactionDisposition: "TEXT_REDACTED",
    });
    const t2 = await resources.put({
      kind: "text",
      mediaType: "text/plain; charset=utf-8",
      label: "same bytes, another production",
      content: text,
      redactionDisposition: "TEXT_REDACTED",
    });
    const page = await resources.getTextPage(t1.ref);
    const rawText = await resources.readForMaterialization(t1.ref);
    const replace = db.prepare("UPDATE resource_blobs SET content = ? WHERE content_hash = ?");
    replace.run(Buffer.from(text.replace("第二", "第三")), t1.contentHash);
    const rejected = await resources.getTextPage(t1.ref, { startLine: 2 }).then(
      () => false, (err) => String(err).includes("RESOURCE_INTEGRITY_MISMATCH"),
    );
    replace.run(Buffer.from(text), t1.contentHash);
    // A0 去掉分页版本中的 revision，单连接等长修改会错误命中上页缓存。
    verdict(rejected && (await resources.getTextPage(t1.ref))?.content === text,
      "A0 资源分页会识别同连接等长修改，恢复正确字节后可重新读取");
    const arbitrary = new Uint8Array([0, 255, 1, 2, 128, 10, 13, 42]);
    const binary = await resources.put({
      kind: "binary",
      mediaType: "application/octet-stream",
      label: "arbitrary bytes",
      content: arbitrary,
      redactionDisposition: "OPAQUE_BINARY_NOT_TEXT_SCANNED",
    });
    const rawBinary = await resources.readForMaterialization(binary.ref);
    const sameHashDifferentRef = t1.contentHash === t2.contentHash && t1.ref !== t2.ref;
    const textRoundTrip =
      page?.content === text &&
      Buffer.from(rawText?.content ?? []).equals(Buffer.from(text, "utf8"));
    const binaryRoundTrip = Buffer.from(rawBinary?.content ?? []).equals(Buffer.from(arbitrary));
    fact("相同文本 hash / refs", `${t1.contentHash === t2.contentHash} / ${t1.ref} ≠ ${t2.ref}`);
    fact("UTF-8 往返", textRoundTrip);
    fact("任意二进制往返", binaryRoundTrip);
    verdict(
      sameHashDifferentRef && textRoundTrip && binaryRoundTrip,
      "相同字节只共享内容身份、每次产生独立 ref；UTF-8 与任意字节均逐字节往返",
    );

    section("B. 原样物化、hash 与 Artifact 来源");
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d,
    ]);
    const pngRef = await resources.put({
      kind: "binary",
      mediaType: "image/png",
      label: "png fixture",
      suggestedFilename: "pixel.png",
      content: png,
      redactionDisposition: "OPAQUE_BINARY_NOT_TEXT_SCANNED",
    });
    const events = await runMaterializeBatch(
      ws.root,
      resources,
      artifacts,
      pngRef.ref,
      "assets/pixel.png",
    );
    const records = await artifacts.listByRun(asId("run_resource_verify"));
    const record = records[0];
    const exact = Buffer.from(readFileSync(join(ws.root, "assets/pixel.png"))).equals(Buffer.from(png));
    const atomic = readdirSync(join(ws.root, "assets")).every((name) => !name.includes(".workagent-"));
    const provenance =
      record?.role === "DELIVERABLE" &&
      record.sourceResourceRef === pngRef.ref &&
      events.some(
        (event) =>
          event.type === "ArtifactRegistered" &&
          event.payload.sourceResourceRef === pngRef.ref,
      );
    const magicChecked = events.some(
      (event) =>
        event.type === "ArtifactVerified" &&
        event.payload.ok &&
        event.payload.checksRun.includes("binary-magic"),
    );
    fact("磁盘字节逐字节一致", exact);
    fact("原子临时文件已清理", atomic);
    fact("Artifact role / source", `${record?.role} / ${record?.sourceResourceRef}`);
    fact("二进制魔数检查", magicChecked);
    verdict(
      exact && atomic && provenance && magicChecked,
      "materialize_resource 原子写入并独立校验，Artifact 来源贯穿存储与事件，二进制继续执行魔数检查",
    );

    section("B2. 复用既有 Artifact 不得追溯性改写其创建来源");
    const sameText = "same bytes, different registration path\n";
    writeFileSync(join(ws.root, "assets/existing.txt"), sameText, "utf8");
    const preexisting = await artifacts.register({
      runId: asId("run_resource_verify"),
      logicalId: "assets/existing.txt",
      role: "DELIVERABLE",
      kind: "text",
      path: "assets/existing.txt",
      content: sameText,
    });
    const sameRef = await resources.put({
      kind: "text",
      mediaType: "text/plain; charset=utf-8",
      label: "same bytes resource",
      content: sameText,
      redactionDisposition: "TEXT_REDACTED",
    });
    const reusedEvents = await runMaterializeBatch(
      ws.root,
      resources,
      artifacts,
      sameRef.ref,
      // 去掉登记入口的路径归一化，物化相同文件时将另建登记。
      "./assets/existing.txt",
    );
    const afterReuse = await artifacts.get(preexisting.artifactId);
    const currentRegistrationHasSource = reusedEvents.some(
      (event) =>
        event.type === "ArtifactRegistered" &&
        event.payload.artifactId === preexisting.artifactId &&
        event.payload.sourceResourceRef === sameRef.ref,
    );
    fact("既有内容版本的创建来源", afterReuse?.sourceResourceRef ?? "未记录（正确）");
    fact("本次登记动作的来源事件", currentRegistrationHasSource);
    verdict(
      afterReuse?.sourceResourceRef === undefined && currentRegistrationHasSource,
      "相同内容复用旧 Artifact 时不改写其创建 provenance；本次 materialize 来源仍由登记事件如实记录",
    );

    section("C. 失败必须显式且不越界");
    const ctx = context(ws.root);
    const missing = await executeMaterializeResource(
      { ref: "res_missing", path: "missing.bin", artifact_role: "INTERMEDIATE" },
      ctx,
      resources,
    );
    const escaped = await executeMaterializeResource(
      { ref: pngRef.ref, path: resolve(ws.root, "../escape.bin"), artifact_role: "INTERMEDIATE" },
      ctx,
      resources,
    );
    const badRole = await executeMaterializeResource(
      { ref: pngRef.ref, path: "bad.bin", artifact_role: "FINAL" },
      ctx,
      resources,
    );
    db.prepare("UPDATE resource_blobs SET content = ? WHERE content_hash = ?")
      .run(Buffer.from([1, 2, 3]), binary.contentHash);
    const tampered = await executeMaterializeResource(
      { ref: binary.ref, path: "tampered.bin", artifact_role: "INTERMEDIATE" },
      ctx,
      resources,
    );
    let oversizedError = "";
    try {
      await resources.put({
        kind: "binary",
        mediaType: "application/octet-stream",
        label: "oversized fixture",
        content: new Uint8Array(8 * 1024 * 1024 + 1),
        redactionDisposition: "OPAQUE_BINARY_NOT_TEXT_SCANNED",
      });
    } catch (err) {
      oversizedError = String((err as Error).message);
    }
    const codes = [missing, escaped, badRole, tampered].map((out) => out.error?.code);
    fact("四类失败码", codes.join(" / "));
    fact("8 MiB 上限", oversizedError.includes("RESOURCE_TOO_LARGE") ? "显式拒绝" : "未拒绝");
    verdict(
      codes.join("|") ===
        "TOOL_RESOURCE_NOT_FOUND|TOOL_PATH_ESCAPE|TOOL_ARTIFACT_ROLE_INVALID|TOOL_RESOURCE_HASH_MISMATCH" &&
        oversizedError.includes("RESOURCE_TOO_LARGE"),
      "缺失 ref、workspace 越界、非法角色、存储字节篡改与 Resource 超限均具名失败",
    );
    const throwingStore = {
      put: async () => {
        throw new Error("INJECTED_STORE_FAILURE");
      },
      getMetadata: async () => {
        throw new Error("INJECTED_STORE_FAILURE");
      },
      getTextPage: async () => {
        throw new Error("INJECTED_STORE_FAILURE");
      },
      readForMaterialization: async () => {
        throw new Error("INJECTED_STORE_FAILURE");
      },
      readImageForModel: async () => {
        throw new Error("INJECTED_STORE_FAILURE");
      },
      discardUncommitted: async () => {},
    };
    const materializeStoreFailure = await executeMaterializeResource(
      { ref: pngRef.ref, path: "store-failure.bin", artifact_role: "INTERMEDIATE" },
      ctx,
      throwingStore,
    );
    const readStoreFailure = await executeReadResource(
      { ref: pngRef.ref },
      ctx,
      throwingStore,
    );
    verdict(
      materializeStoreFailure.error?.code === "TOOL_RESOURCE_STORE_READ_FAILED" &&
        materializeStoreFailure.sideEffectState === "NO_EFFECT" &&
        readStoreFailure.error?.code === "TOOL_RESOURCE_STORE_READ_FAILED" &&
        readStoreFailure.sideEffectState === "NO_EFFECT",
      "ResourceStore 在读取阶段抛错时具名失败并如实记录 NO_EFFECT，不再落入 TOOL_THREW/UNKNOWN",
    );

    section("D. 二进制哨兵不进入模型可见结构");
    const opaque = Buffer.from("OPAQUE_BINARY_SENTINEL::never-inline", "utf8");
    const producedBatch = await runProducedResourceBatch(ws.root, opaque);
    const visible = producedBatch.visible;
    const hidden =
      !visible.includes(opaque.toString("utf8")) &&
      !visible.includes(opaque.toString("base64")) &&
      visible.includes("OPAQUE_BINARY_NOT_TEXT_SCANNED") &&
      producedBatch.binaryExact &&
      producedBatch.textContent === "[REDACTED:test]";
    fact("Transcript / Trace / Model Audit 合并长度", visible.length);
    verdict(
      hidden,
      "二进制正文与 base64 均不进入引用或事件，只留下 OPAQUE_BINARY_NOT_TEXT_SCANNED 元数据",
    );

    section("E. 同批累计 inline 上限按调用顺序生效");
    const aggregate = await runAggregateBatch(ws.root, resources);
    const externalized = aggregate.events.filter(
      (event) => event.type === "ToolResultExternalized",
    );
    const statuses = aggregate.results.map((result) => {
      if (result.type !== "tool_result") return "INVALID";
      try {
        return (JSON.parse(result.content) as { status?: string }).status ?? "INLINE";
      } catch {
        return "INLINE";
      }
    });
    fact("三条单项估算", "约 4400 / 4400 / 4400 tokens（均低于 8000）");
    fact("按顺序结果形态", statuses.join(" → "));
    fact("外置事件", externalized.map((event) => event.type).join(", ") || "（无）");
    verdict(
      statuses.join("|") === "INLINE|INLINE|EXTERNALIZED" && externalized.length === 1,
      "多个单项低于 8k 的结果在累计超过 12k 时外置，且只外置按顺序越线的结果",
    );

    const savedBatch: ModelContent[] = [];
    const pageLimits: number[] = [];
    const medium = "b".repeat(15_000);
    const varied = await runAggregateBatch(ws.root, resources, {
      markers: ["a".repeat(30_000), medium, "c"], length: 1, savedBatch, pageLimits,
    });
    const decisions = resultBudgets(varied.events);
    fact("混合批分页额度 / 外置原因", [pageLimits, decisions.map((d) => d.reason)]);
    // V-05 移除 saveStep 的实际可见量校正。第二项将按 2000 tokens 分页且提前外置。
    verdict(decisions[0]?.externalized === true && pageLimits[1] === Math.floor((12_000 - decisions[0].visibleTokens) / 2) &&
      savedBatch[1]?.type === "tool_result" && savedBatch[1].content === medium &&
      visibleTexts(varied.results)[1] === medium && decisions[1]?.reason === "INLINE" &&
      decisions.every((d) => !d.externalized || d.reason !== "INLINE"),
      "V-05 超大、适中和小结果同批时，逐项结算、分页提示与最终内联决定一致");

    section("E2. 接近上下文硬限时，计入预览与引用后的完整回执仍须收紧");
    const one = { contextHeadroomTokens: 795 - 250, markers: ["a"], length: 16_569 };
    const narrow = await runAggregateBatch(ws.root, resources, one);
    const last = narrow.results[0];
    const handle = last?.type === "tool_result" ? last.resourceRefs?.[0] : undefined;
    const restored = handle && await resources.readForMaterialization(handle.ref);
    const shown = visibleTexts(narrow.results)[0]!;
    fact("输入余量 / 本轮输出 / 可见回执估算", [795, 250, Math.ceil(shown.length / 2.5)]);
    fact("原文字符 / 恢复字节", [one.length, restored?.content.byteLength]);
    // 去掉 fitResultToHeadroom 的紧凑回执，原本外置后的长预览就会耗尽余量。
    verdict(!!handle && shown.includes(handle.ref) && Math.ceil(shown.length / 2.5) <= 68 &&
      Buffer.from(restored?.content ?? []).toString() === "a".repeat(one.length),
    "不足单条静态上限的回执在低余量下外置，短引用仍能逐字恢复原文");

    const crowded = await runAggregateBatch(ws.root, resources, { contextHeadroomTokens: 1_200, length: 300 });
    const costs = visibleTexts(crowded.results).map((text) => Math.ceil(text.length / 2.5));
    fact("同批三项原本各 120，收紧后", costs);
    // resultHeadroom 分母若固定为 2，三项共 360 token 会绕过 300 的整批上限。
    verdict(costs.length === 3 && costs.every((cost) => cost <= 100) &&
      crowded.events.filter((e) => e.type === "ToolResultExternalized").length === 3,
    "逐项都能容纳时仍为同批其他调用留出空间");

    const failedStore = await runAggregateBatch(ws.root, throwingStore, { ...one, contextHeadroomTokens: 0 });
    const failure = visibleTexts(failedStore.results)[0]!;
    const failedCalls = failedStore.events.filter((e) => e.type === "AttemptCompleted");
    fact("零余量持久化失败", failure.slice(0, 100));
    // 把 resultHeadroom 的 undefined 判断改为 !available 会把零余量当成不限。
    verdict(failedCalls.length === 1 && failedCalls[0]?.payload.status === "SUCCEEDED" &&
      failedStore.events.some((e) => e.type === "ResourcePersistenceFailed") &&
      failure.includes("未保存") && !failure.includes("resultRef") && failure.length <= 100,
    "零余量下外置失败明确说明缺失，不虚构引用、不改变工具执行事实或重跑");

    const multiline = ["首行", "转义\t😀\"".repeat(900), "", "尾行"].join("\n");
    const long = await resources.put({
      kind: "text", mediaType: "text/plain", label: "分页夹具",
      content: multiline, redactionDisposition: "TEXT_REDACTED",
    });
    const paged = await readAllResourcePages(long.ref, ws.root, resources, 320);
    fact("低余量分页次数 / 最长页面字符", [paged.pageCount, paged.longest]);
    // read_resource 若忽略传入额度，长行即使可分页也会再次被外置。
    verdict(paged.pageCount > 1 && paged.longest <= 800 && paged.lines.join("\n") === multiline,
      "低余量读取仍能按游标逐字恢复多行、转义字符及长单行，不产生外置套外置");

    section("E3. 从真实循环传递余量，同一长行能否按预算回到下一帧");
    const ample = await runPageAtUsage(ws.root, 10_000);
    const tight = await runPageAtUsage(ws.root, 99_205);
    fact("普通 / 临界页长", [ample.length, tight.length]);
    fact("临界回执预算事件", JSON.stringify(tight.budgets[0]));
    // 去掉 run-loop.ts 传给 executeRunBatch 的 contextHeadroomTokens，临界帧将无法请求模型。
    verdict(ample.complete && ample.length === 12_000 && ample.next === 12_000 &&
      tight.complete && tight.length > 0 && tight.next === tight.length &&
      tight.tokens <= Math.floor((100_000 - 99_205 - 250) / 8) && tight.externalized === 0,
    "正常读取仍用原始页长，临近硬限扣除模型输出后缩页，下一轮模型收到原始内容和续读游标");
    const measured = tight.budgets[0];
    // 注入 E4：run-batch 遗漏 modelOutputTokens 的透传。
    verdict(tight.budgets.length === 1 && measured?.turn === 1 && measured.actionId === tight.pageAction &&
      measured.toolName === "read_resource" && measured.remainingTokens === 795 && measured.modelOutputTokens === 250 &&
      measured.headroomTokens === 545 && measured.batchLimitTokens === 136 && measured.singleLimitTokens === 68 &&
      measured.originalTokens === tight.tokens && measured.visibleTokens === tight.tokens && measured.reason === "INLINE",
    "实际循环的预算事件关联到同轮动作，入帧余量、输出、可用空间和已渲染页长逐项相符");

    // 第一项占掉约 7,700，第二项仍按 12k 均分会拿到约 4,900 的页面，再次外置。
    writeFileSync(join(ws.root, "prior.txt"), ("p".repeat(3_800) + "\n").repeat(5));
    const mixed = await runPageAtUsage(ws.root, 10_000, true);
    const [before, after] = mixed.budgets;
    fact("同批首项 / 第二项可见量 / 新游标", [before?.visibleTokens, after?.visibleTokens, mixed.next]);
    // 注入 E5：把分页提示中的 previousCostBound 置零。
    verdict(mixed.complete && mixed.externalized === 0 && mixed.next === mixed.length && mixed.length > 0 &&
      mixed.length < ample.length && !!before && !!after && before.visibleTokens > 7_500 &&
      before.visibleTokens === after.batchUsedBeforeTokens && after.visibleTokens === mixed.tokens &&
      after.singleLimitTokens === 12_000 - before.visibleTokens &&
      before.visibleTokens + after.visibleTokens <= 12_000,
    "前序大回执已经占用批额度时，后序分页直接缩页并继续返回原始数据");

    const ordinary = resultBudgets(aggregate.events);
    const constrained = resultBudgets(narrow.events)[0];
    const failed = resultBudgets(failedStore.events)[0];
    fact("常规 / 临界 / 存储失败判定", [...ordinary.map((e) => e.reason), constrained?.reason, failed?.failure]);
    // 注入 E6：将外置前原始计数错误替换为 visibleTokens。
    verdict(ordinary.map((e) => e.reason).join() === "INLINE,INLINE,BATCH_LIMIT" &&
      ordinary[2]?.batchUsedBeforeTokens === 8_800 && ordinary[2]?.externalized &&
      constrained?.reason === "HEADROOM" && constrained.originalTokens === 6_628 &&
      constrained.visibleTokens === Math.ceil(shown.length / 2.5) && constrained.externalized && !constrained.indexed &&
      failed?.failure === "RESULT_WRITE" && !failed.externalized && failed.headroomTokens === 0 &&
      !/aaaaaa|res_|INJECTED_STORE_FAILURE/.test(JSON.stringify([ordinary, constrained, failed])),
    "每个回执区分单批、上下文余量与外置失败，事件不附带原文、引用或异常内容");

    section("F. ResourceRefs 元数据本身超限时形成可恢复索引");
    const saved: ModelContent[] = [];
    const many = await runManyResourcesBatch(ws.root, resources, undefined, saved);
    const manyResult = many.results[0];
    const indexedEvent = many.events.find(
      (event) => event.type === "ToolResourceRefsExternalized",
    );
    const visibleTokens =
      manyResult?.type === "tool_result"
        ? Math.ceil(
            renderToolResultForModel(
              manyResult.content,
              manyResult.resourceRefs,
            ).length / 2.5,
          )
        : Number.POSITIVE_INFINITY;
    const indexRef =
      indexedEvent?.type === "ToolResourceRefsExternalized"
        ? indexedEvent.payload.indexRef
        : "";
    // 走模型真正会走的那一跳（read_resource 工具），一页页读完。
    // 此前这里直接 `resources.getTextPage(ref)` 取第一页就 JSON.parse —— 它隐含
    // 「索引一页装得下」，而会被外置的索引按定义就装不下，于是这一段在 HEAD 上
    // 一直崩在 position 12000，`verify:all` 的 && 链也就从没跑到最后一条。
    const indexRead = indexRef
      ? await readAllResourcePages(indexRef, ws.root, resources)
      : undefined;
    const indexLines = indexRead?.lines ?? [];
    const receipt = saved[0];
    const index = receipt?.type === "tool_result" ? receipt.resourceRefs?.[0] : undefined;
    // T08 取消索引缓存的复用，逐项结算和批末就会生成两个不同的 ref。
    fact("逐项结算与最终索引是否相同", index?.ref === indexRef);
    verdict(index?.ref === indexRef && receipt?.type === "tool_result" && receipt.resourceRefs?.length === 1,
      "T08 大量附属引用在逐项结算中已打包，批末沿用同一索引");
    if (index) {
      const imported = resources.expandTextReferences([index]);
      using fork = openDb({ path: ":memory:" });
      const branch = new SqliteResourceStore(fork);
      branch.importTextReferences(resources, [...imported.values()]);
      const body = JSON.parse(indexLines.at(-1)!);
      const binary = JSON.parse(indexLines[1]!);
      // P05 忽略索引成员时，索引自身可读但其所指的工具正文丢失。
      verdict(imported.size === 2 && !!(await branch.getTextPage(body.ref))?.content.includes("OK") &&
        !await branch.getMetadata(binary.ref), "P05 分支包含索引底层文本，排除二进制附件");
    }
    let indexHeader: { type?: string; resourceCount?: number } | undefined;
    const recoveredLabels: string[] = [];
    let unparsableLines = 0;
    indexLines.forEach((line, index) => {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (index === 0) indexHeader = parsed as typeof indexHeader;
        else if (typeof parsed["label"] === "string") recoveredLabels.push(parsed["label"]);
        else unparsableLines += 1;
      } catch {
        unparsableLines += 1;
      }
    });
    const expectedLabels = Array.from({ length: 120 }, (_, index) =>
      `resource fixture ${index.toString().padStart(3, "0")}`,
    );
    // 夹具的 120 条之后还跟着一条「完整工具结果」—— approxTokens 把 refs 算在内，
    // 于是那 15 字节的 output 也被外置了。总数按索引头核对，夹具的 120 条按顺序逐条核对。
    const everyRefRecovered =
      recoveredLabels.length === indexHeader?.resourceCount &&
      expectedLabels.every((prefix, index) => recoveredLabels[index]?.startsWith(prefix));
    fact("索引前 ResourceRefs 数", indexedEvent?.type === "ToolResourceRefsExternalized" ? indexedEvent.payload.resourceCount : 0);
    fact("最终模型可见 token", visibleTokens);
    fact("read_resource 读了几页", indexRead?.pageCount ?? 0);
    fact("跨页切断的行", indexRead?.splitLines ?? "（未读到）");
    fact("按顺序读回的 ref 数", recoveredLabels.length);
    verdict(
      indexedEvent?.type === "ToolResourceRefsExternalized" &&
        (indexedEvent.payload.resourceCount ?? 0) >= 120 &&
        manyResult?.type === "tool_result" &&
        manyResult.resourceRefs?.length === 1 &&
        visibleTokens <= 8_000 &&
        indexHeader?.type === "RESOURCE_REFERENCE_INDEX" &&
        indexHeader.resourceCount === indexedEvent.payload.resourceCount &&
        unparsableLines === 0 &&
        everyRefRecovered,
      "大量附属 ResourceRefs 不再绕过单条 inline 上限：模型只收一个索引 ref，经 read_resource 逐页读回的条数与索引头一致，夹具的 120 条按顺序一条不少",
    );
    // 配对的另一半：上面那条只要「拼得回来」就绿，一整行 JSON 跨页切开也拼得回来。
    // 而模型不是拼接器 —— 一页里有半条 ref，那一页对它就是废的。
    verdict(
      (indexRead?.pageCount ?? 0) >= 2 && indexRead?.splitLines === 0,
      "索引超过一页时分页落在行边界上：每一页都由完整的条目组成，读一页用一页",
    );

    const tiny = await runManyResourcesBatch(ws.root, resources, 0);
    const tinyIndex = tiny.events.find((e) => e.type === "ToolResourceRefsExternalized")?.payload;
    const tinyBody = visibleTexts(tiny.results)[0]!;
    const tinyRead = tinyIndex && await readAllResourcePages(tinyIndex.indexRef, ws.root, resources);
    fact("零余量索引回执", tinyBody.slice(0, 100));
    // 去掉 renderToolResultForModel 中对 omitInlineMetadata 的过滤会重复附加整份元数据。
    verdict(!!tinyIndex && tinyBody.includes(tinyIndex.indexRef) && tinyBody.length <= 100 &&
      tinyRead?.lines.length === 122 && tiny.results[0]?.type === "tool_result" &&
      tiny.results[0].resourceRefs?.[0]?.ref === tinyIndex.indexRef,
    "极小回执保留索引入口，类型化引用及原文、附件仍可恢复");
    const indexedBudget = resultBudgets(tiny.events)[0];
    // 注入 F3：预算事件漏记 packed.indexReference。
    verdict(indexedBudget?.indexed === true && indexedBudget.externalized &&
      indexedBudget.reason === "SINGLE_LIMIT" && indexedBudget.visibleTokens === Math.ceil(tinyBody.length / 2.5),
    "同一项既外置正文又外置附件索引时，两种结果分别可观测，可见量只算最终短引用");

    section("G. fetch_url 流式上限与转换后 Resource 元数据");
    const html = await executeFetchUrl(
      { url: "https://8.8.8.8/page.html" },
      context(ws.root),
      async () =>
        new Response("<h1>标题</h1><p>正文</p>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    const converted = html.resources?.[0];
    let cancelled = false;
    let pulls = 0;
    const oversizedFetch = await executeFetchUrl(
      { url: "https://8.8.8.8/huge.bin" },
      context(ws.root),
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              controller.enqueue(new Uint8Array(4 * 1024 * 1024));
              // 正常实现会在第 3 块后 cancel；第 5 块 close 只是防止坏实现无限读。
              if (pulls >= 5) controller.close();
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { "content-type": "application/octet-stream" } },
        ),
    );
    const oversizedBody = JSON.parse(oversizedFetch.output) as {
      sizeBytesComplete?: boolean;
      content?: string;
    };
    fact("HTML Resource MIME / filename", `${converted?.mediaType} / ${converted?.suggestedFilename}`);
    fact("超限流是否 cancel", cancelled);
    verdict(
      html.ok &&
        converted?.kind === "text" &&
        converted.mediaType === "text/markdown; charset=utf-8" &&
        converted.suggestedFilename === "page.md" &&
        typeof converted.content === "string" &&
        converted.content.includes("# 标题") &&
        oversizedFetch.ok &&
        oversizedFetch.resources === undefined &&
        oversizedBody.sizeBytesComplete === false &&
        oversizedBody.content === "" &&
        cancelled,
      "HTML 转换后的 Resource 使用 Markdown MIME/文件名；未知长度响应越过 8 MiB 时立即 cancel 且不产生引用",
    );

    section("H. 强制 Compact 后从恢复索引找回正文与附件，交给独立 grader 核对");
    const archive = await runSyntheticResourceArchiveCase();
    for (const item of archive.checks) {
      fact(item.name, `${item.ok ? "通过" : "失败"} · ${item.detail}`);
    }
    verdict(
      archive.total === 11 && archive.hardPassed,
      `合成归档 ${archive.passed}/${archive.total}，恢复后只交付四份正文与两张图片，链接可解析且来源与字节一致`,
    );
  } finally {
    db.close();
    ws.cleanup();
  }
}

/** 只替换模型的前缀计数与回复，真正读取 SQLite 里的长行。下一帧按实际协议正文计增量。 */
async function runPageAtUsage(workspaceRoot: string, used: number, precedingFile = false) {
  const trace = new CollectingTraceSink();
  const input = { ref: "" };
  const toolBodies = (body: unknown) => {
    type Request = { messages: Array<{ content: Array<{ type: string; tool_use_id?: string; content?: string }> }> };
    return (body as Request | undefined)?.messages.flatMap((m) => m.content)
      .filter((block) => block.type === "tool_result") ?? [];
  };
  const model = new ScriptedModelPort([
    { reasoning: "夹具", toolCalls: [
      ...(precedingFile ? [{ toolCallId: "prior", name: "read_file", input: { path: "prior.txt" } }] : []),
      { toolCallId: "page", name: "read_resource", input },
    ] },
    { text: "已收到部分数据", toolCalls: [] },
  ], (body) => {
    const results = toolBodies(body);
    return used + (results.length ? 250 : 0) +
      results.reduce((sum, r) => sum + Math.ceil((r.content?.length ?? 0) / 2.5), 0);
  }, 0, makeUsage(used, 250));
  const c = compose({
    workspaceRoot, dbPath: ":memory:", approvalDecider: approveExcept([]), trace,
    profileOverride: strictFakeProfile(), modelPortOverride: model, tools: [readResourceSnapshot, readFileSnapshot],
  });
  try {
    input.ref = (await c.ports.resources.put({
      kind: "text", mediaType: "text/plain", label: "大回执",
      content: "a".repeat(16_569), redactionDisposition: "TEXT_REDACTED",
    })).ref;
    for await (const _ of c.runtime.start(c.makeRunSpec("读取一页并结束"))) { /* 驱动运行 */ }
    const text = toolBodies(model.requestBodies[1]).find((block) => block.tool_use_id === "page")?.content;
    const page = JSON.parse(text ?? "{}") as { content?: string; nextLineOffset?: number };
    return {
      complete: model.turnsConsumed === 2 && trace.byType("LoopTerminated")[0]?.payload.outcome?.kind === "SUCCESS",
      length: page.content?.length ?? 0, next: page.nextLineOffset,
      tokens: Math.ceil((text?.length ?? 0) / 2.5), externalized: trace.byType("ToolResultExternalized").length,
      budgets: resultBudgets(trace.events),
      pageAction: trace.byType("AttemptStarted").find((e) => e.payload.toolName === "read_resource")?.payload.actionId,
    };
  } finally { c.db.close(); }
}

function resultBudgets(events: readonly RunEvent[]) {
  return events.flatMap((e) => e.type === "ToolResultBudgetEvaluated" ? [e.payload] : []);
}

/**
 * 像模型那样用 read_resource 一页页读完一个文本 Resource，把行拼回来。
 * 续读用工具自己给的 nextStartLine / nextLineOffset —— 判据不替它算游标，
 * 否则测的是这里的算术，不是工具的分页契约。
 */
async function readAllResourcePages(
  ref: string,
  workspaceRoot: string,
  resources: SqliteResourceStore,
  inlineResultLimitTokens?: number,
): Promise<{ lines: string[]; pageCount: number; splitLines: number; longest: number }> {
  const lines: string[] = [];
  let pageCount = 0;
  let longest = 0;
  let splitLines = 0;
  let startLine = 1;
  let lineOffset = 0;
  for (let guard = 0; guard < 1_000; guard += 1) {
    const outcome = await executeReadResource(
      { ref, start_line: startLine, line_offset: lineOffset },
      { ...context(workspaceRoot), inlineResultLimitTokens },
      resources,
    );
    longest = Math.max(longest, outcome.output.length);
    if (!outcome.ok) throw new Error(`read_resource 失败：${outcome.error?.safeMessage}`);
    const page = JSON.parse(outcome.output) as {
      content: string;
      lineOffset: number;
      truncated: boolean;
      nextStartLine?: number;
      nextLineOffset?: number;
    };
    pageCount += 1;
    const pieces = page.content.split("\n");
    if (page.lineOffset > 0 && lines.length > 0) {
      // 这一页接着上一页没读完的那一行
      splitLines += 1;
      lines[lines.length - 1] += pieces.shift() ?? "";
    }
    lines.push(...pieces);
    if (!page.truncated) return { lines, pageCount, splitLines, longest };
    startLine = page.nextStartLine ?? startLine;
    lineOffset = page.nextLineOffset ?? 0;
  }
  throw new Error("read_resource 分页一千页仍未结束");
}

async function runManyResourcesBatch(
  workspaceRoot: string,
  resources: SqliteResourceStore,
  contextHeadroomTokens?: number,
  saved?: ModelContent[],
): Promise<Awaited<ReturnType<typeof drainBatch>>> {
  const snapshot: ToolSnapshot = {
    toolId: asId("tool_many_resources_fixture"),
    version: "1.0.0",
    definition: {
      id: asId("tool_many_resources_fixture"),
      version: "1.0.0",
      name: "many_resources_fixture",
      description: "验收夹具：一次产生大量小 Resource。",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      effectResolution: {
        kind: "DECLARATIVE",
        rule: {
          pointer: "",
          effectType: "READ",
          scopeKind: "NONE",
          reversibility: "REVERSIBLE",
          operation: "fixture",
        },
      },
      redaction: { profile: "STANDARD" },
      idempotency: { isIdempotent: !saved, isReadOnly: true },
      timeoutPolicy: { timeoutMs: 10_000 },
      progressReporting: { mode: "NONE" },
      verification: { mode: "NONE", requiredForSuccess: false },
      recoveryObservation: { requiresPreFingerprint: false },
    },
  };
  return drainBatch(
    executeBatch(
      [{ toolCallId: "many_1", name: "many_resources_fixture", input: {} },
        ...(saved ? [{ toolCallId: "many_2", name: "many_resources_fixture", input: {} }] : [])],
      {
        runId: asId("run_many_resources"),
        contextHeadroomTokens,
        recordSettlement: async (_, outcome) => { saved?.push(...outcome.results); },
        invocationId: "inv_many_resources",
        registry: new ToolRegistry([snapshot]),
        tools: {
          execute: async () => ({
            ok: true,
            output: JSON.stringify({ status: "OK" }),
            sideEffectState: "NO_EFFECT" as const,
            resources: Array.from({ length: 120 }, (_, index) => ({
              kind: "binary" as const,
              label: `resource fixture ${index.toString().padStart(3, "0")} ${"x".repeat(180)}`,
              mediaType: "application/octet-stream",
              suggestedFilename: `part-${index.toString().padStart(3, "0")}.bin`,
              content: new Uint8Array([index % 256]),
            })),
          }),
        },
        effects: new DeclarativeEffectResolver(),
        redaction: identityRedaction,
        verification: {
          verify: async (action) => ({
            id: `ver_${action.id}`,
            actionId: action.id,
            mode: "NONE" as const,
            required: false,
            status: "SKIPPED" as const,
            detail: "夹具无需验证",
            at: Date.now(),
          }),
        },
        approvalDecider: approveExcept([]),
        approvalPolicy: { requiresApprovalFor: [], approvalTimeoutMs: 10_000 },
        timezone: "Asia/Shanghai",
        executionPrivilege: "SANDBOXED",
        readScope: "host",
        ids: new RandomIdGenerator(),
        now: () => Date.now(),
        signal: new AbortController().signal,
        workspaceRoot,
        resources,
        inlineResultLimitTokens: 8_000,
        inlineResultsPerBatchLimitTokens: 12_000,
      },
    ),
  );
}

async function runProducedResourceBatch(
  workspaceRoot: string,
  opaque: Uint8Array,
): Promise<{
  visible: string;
  binaryExact: boolean;
  textContent?: string;
}> {
  const snapshot: ToolSnapshot = {
    toolId: asId("tool_produced_resource_fixture"),
    version: "1.0.0",
    definition: {
      id: asId("tool_produced_resource_fixture"),
      version: "1.0.0",
      name: "produced_resource_fixture",
      description: "验收夹具：产生一个文本和一个二进制 Resource。",
      inputSchema: { type: "object", additionalProperties: false, properties: {} },
      effectResolution: {
        kind: "DECLARATIVE",
        rule: {
          pointer: "",
          effectType: "READ",
          scopeKind: "NONE",
          reversibility: "REVERSIBLE",
          operation: "fixture",
        },
      },
      redaction: { profile: "STANDARD" },
      idempotency: { isIdempotent: true, isReadOnly: true },
      timeoutPolicy: { timeoutMs: 10_000 },
      progressReporting: { mode: "NONE" },
      verification: { mode: "NONE", requiredForSuccess: false },
      recoveryObservation: { requiresPreFingerprint: false },
    },
  };
  const trace = new CollectingTraceSink();
  const auditDir = mkdtempSync(join(tmpdir(), "workagent-resource-audit-"));
  const model = new ScriptedModelPort([
    {
      text: "产生合成资源",
      toolCalls: [{ toolCallId: "produced_1", name: "produced_resource_fixture", input: {} }],
    },
    { text: "完成。", toolCalls: [] },
  ]);
  const composed = compose({
    workspaceRoot,
    dbPath: ":memory:",
    modelAuditDir: auditDir,
    trace,
    modelPortOverride: model,
    approvalDecider: approveExcept([]),
    tools: [snapshot],
    portOverrides: {
      redaction: identityRedaction,
      tools: {
        execute: async () => ({
          ok: true,
          output: JSON.stringify({ status: "OK" }),
          sideEffectState: "NO_EFFECT" as const,
          resources: [
            {
              kind: "text" as const,
              label: "secret text fixture",
              mediaType: "text/plain",
              content: "SECRET_TEXT_SENTINEL",
            },
            {
              kind: "binary" as const,
              label: "opaque binary fixture",
              mediaType: "application/octet-stream",
              content: opaque,
            },
          ],
        }),
      },
    },
  });
  try {
    const generator = composed.runtime.start(
      composed.makeRunSpec("验证 Resource 不进入模型可见持久化轨道"),
    );
    let runId = "";
    let item = await generator.next();
    while (!item.done) {
      if (!runId) runId = String(item.value.runId);
      item = await generator.next();
    }
    const entries = await composed.ports.transcript.readAll(runId as never);
    const binaryEvent = trace.events.find(
      (event) => event.type === "ResourceStored" && event.payload.kind === "binary",
    );
    const textEvent = trace.events.find(
      (event) => event.type === "ResourceStored" && event.payload.kind === "text",
    );
    const storedOpaque =
      binaryEvent?.type === "ResourceStored"
        ? await composed.ports.resources.readForMaterialization(binaryEvent.payload.ref)
        : undefined;
    const storedText =
      textEvent?.type === "ResourceStored"
        ? await composed.ports.resources.getTextPage(textEvent.payload.ref)
        : undefined;
    return {
      visible:
        JSON.stringify({ transcript: entries, trace: trace.events, requests: model.requestBodies }) +
        readTreeText(auditDir),
      binaryExact: Buffer.from(storedOpaque?.content ?? []).equals(Buffer.from(opaque)),
      ...(storedText ? { textContent: storedText.content } : {}),
    };
  } finally {
    composed.db.close();
    rmSync(auditDir, { recursive: true, force: true });
  }
}

function readTreeText(root: string): string {
  if (!existsSync(root)) return "";
  let out = "";
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    out += entry.isDirectory() ? readTreeText(path) : readFileSync(path, "utf8");
  }
  return out;
}

function visibleTexts(results: Awaited<ReturnType<typeof drainBatch>>["results"]): string[] {
  return results.flatMap((r) => r.type === "tool_result" ? [renderToolResultForModel(r.content, r.resourceRefs)] : []);
}

async function runAggregateBatch(
  workspaceRoot: string,
  resources: ResourceStorePort,
  options: {
    contextHeadroomTokens?: number; markers?: string[]; length?: number;
    savedBatch?: ModelContent[]; pageLimits?: number[];
  } = {},
): Promise<{ events: RunEvent[]; results: Awaited<ReturnType<typeof drainBatch>>["results"] }> {
  const snapshot: ToolSnapshot = {
    toolId: asId("tool_resource_batch_fixture"),
    version: "1.0.0",
    definition: {
      id: asId("tool_resource_batch_fixture"),
      version: "1.0.0",
      name: "resource_batch_fixture",
      description: "验收夹具：返回指定序号的合成文本。",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { marker: { type: "string" } },
        required: ["marker"],
      },
      effectResolution: {
        kind: "DECLARATIVE",
        rule: {
          pointer: "/marker",
          effectType: "READ",
          scopeKind: "NONE",
          reversibility: "REVERSIBLE",
          operation: "fixture",
        },
      },
      redaction: { profile: "STANDARD" },
      idempotency: { isIdempotent: !options.savedBatch, isReadOnly: true },
      timeoutPolicy: { timeoutMs: 10_000 },
      progressReporting: { mode: "NONE" },
      verification: { mode: "NONE", requiredForSuccess: false },
      recoveryObservation: { requiresPreFingerprint: false },
    },
  };
  const generator = executeBatch(
    (options.markers ?? ["a", "b", "c"]).map((marker, index) => ({
      toolCallId: `aggregate_${index}`,
      name: "resource_batch_fixture",
      input: { marker },
    })),
    {
      runId: asId("run_resource_aggregate"),
      contextHeadroomTokens: options.contextHeadroomTokens,
      invocationId: "inv_resource_aggregate",
      registry: new ToolRegistry([snapshot]),
      recordSettlement: async (_, outcome) => { options.savedBatch?.push(...outcome.results); },
      tools: {
        execute: async (action, ctx) => {
          options.pageLimits?.push(ctx.inlineResultLimitTokens ?? Infinity);
          return {
            ok: true,
            output: String((action.normalizedInput as Record<string, unknown>)["marker"] ?? "x")
              .repeat(options.length ?? 11_000),
            sideEffectState: "NO_EFFECT" as const,
          };
        },
      },
      effects: new DeclarativeEffectResolver(),
      redaction: identityRedaction,
      verification: {
        verify: async (action) => ({
          id: `ver_${action.id}`,
          actionId: action.id,
          mode: "NONE" as const,
          required: false,
          status: "SKIPPED" as const,
          detail: "夹具无需验证",
          at: Date.now(),
        }),
      },
      approvalDecider: approveExcept([]),
      approvalPolicy: { requiresApprovalFor: [], approvalTimeoutMs: 10_000 },
      timezone: "Asia/Shanghai",
      executionPrivilege: "SANDBOXED",
      readScope: "host",
      ids: new RandomIdGenerator(),
      now: () => Date.now(),
      signal: new AbortController().signal,
      workspaceRoot,
      resources,
      inlineResultLimitTokens: 8_000,
      inlineResultsPerBatchLimitTokens: 12_000,
    },
  );
  return drainBatch(generator);
}

async function drainBatch(
  generator: ReturnType<typeof executeBatch>,
): Promise<{
  events: RunEvent[];
  results: Array<import("@workagent/harness-runtime").ModelContent>;
}> {
  const events: RunEvent[] = [];
  let item = await generator.next();
  while (!item.done) {
    events.push(item.value);
    item = await generator.next();
  }
  return { events, results: item.value.results };
}

async function runMaterializeBatch(
  workspaceRoot: string,
  resources: SqliteResourceStore,
  artifacts: SqliteArtifactStore,
  ref: string,
  path: string,
): Promise<RunEvent[]> {
  const generator = executeBatch(
    [
      {
        toolCallId: "materialize_1",
        name: "materialize_resource",
        input: { ref, path, artifact_role: "DELIVERABLE" },
      },
    ],
    {
      runId: asId("run_resource_verify"),
      invocationId: "inv_resource_verify",
      registry: new ToolRegistry([materializeResourceSnapshot]),
      tools: new CommonToolHandler({ resources }),
      effects: new DeclarativeEffectResolver(),
      redaction: identityRedaction,
      verification: new CommonVerifier(),
      approvalDecider: approveExcept([]),
      approvalPolicy: { requiresApprovalFor: ["WRITE"], approvalTimeoutMs: 10_000 },
      timezone: "Asia/Shanghai",
      executionPrivilege: "SANDBOXED",
      readScope: "host",
      ids: new RandomIdGenerator(),
      now: () => Date.now(),
      signal: new AbortController().signal,
      workspaceRoot,
      resources,
      artifacts,
      artifactChecks: new CommonArtifactChecker({ workspaceRoot }),
      inlineResultLimitTokens: 8_000,
      inlineResultsPerBatchLimitTokens: 12_000,
    },
  );
  return (await drainBatch(generator)).events;
}

function context(workspaceRoot: string): ToolExecutionContext {
  return {
    signal: new AbortController().signal,
    workspaceRoot,
    timezone: "Asia/Shanghai",
    executionPrivilege: "SANDBOXED",
    onProgress: () => {},
  };
}

await runVerify(main);
