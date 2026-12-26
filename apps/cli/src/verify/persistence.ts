/**
 * verify:persistence —— 阶段 2 批 1 的验收。
 *
 * 验证：**跨进程 resume 是不是真的成立？**
 *
 * 阶段 1 的 `verify:resume` 在**同一个进程内**丢弃 LoopState 后重建，那验的是
 * 「消息级恢复的语义对不对」。这条脚本换了一个问题：进程真的没了之后，
 * 盘上剩下的东西够不够把 Run 接上。
 *
 * 挂了意味着：「关掉终端明天再开能接上」不成立 ——
 * 而那是跨进程恢复这项能力的直接目标。
 *
 * ── F 段的来历 ────────────────────────────────────────────────────────
 *
 * F 段把崩溃时盘上最后一条 RUN_FACTS 的 `startedAt`
 * 推到 12 小时前，再让另一个进程 resume。这样不用真等一夜，
 * 也能从终态区分「累计 active」与「当前时间 − startedAt」两种实现。
 */

import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  asId,
  findOrphanResults,
  findUnpairedToolUses,
  freezeProfile,
  readRunFacts,
  type ContextMessage,
  type RunId,
  type TranscriptEntry,
} from "@workagent/harness-runtime";
import { SqliteRunStore, SqliteTranscriptStore, openDb, withFileMutex } from "@workagent/store-sqlite";
import { runSegment } from "@workagent/testkit";
import { banner, fact, runVerify, section, verdict } from "./harness.js";

const WORKER = resolve(fileURLToPath(new URL(".", import.meta.url)), "workers/run-segment.ts");

/**
 * 五轮脚本，模拟一次完整的崩溃—恢复叙事：
 *
 *   轮 0  list_dir
 *   轮 1  写 a.txt        ← 段 1 在这里被 SIGKILL（写还没发生）
 *   ── 恢复：观察到 a.txt 不存在，把这个事实回灌给模型 ──
 *   轮 2  重写 a.txt      ← 真 Agent 看到「没写成」就会补写，脚本照做
 *   轮 3  写 b.txt
 *   轮 4  收尾
 *
 * 恢复段从轮 2 接着跑（scriptOffset）。**不能从轮 0 重放** ——
 * 那会把已经配过对的 c1 再发一次，模型看到的就是一份失真的世界。
 */
const SCRIPT = [
  { toolCalls: [{ toolCallId: "c1", name: "list_dir", input: { path: "." } }], text: "先看看目录" },
  {
    toolCalls: [{ toolCallId: "c2", name: "write_file", input: { path: "a.txt", content: "第一份" } }],
    text: "写第一份",
  },
  {
    toolCalls: [{ toolCallId: "c3", name: "write_file", input: { path: "a.txt", content: "第一份" } }],
    text: "观察说上次没写成，补写一次",
  },
  {
    toolCalls: [{ toolCallId: "c4", name: "write_file", input: { path: "b.txt", content: "第二份" } }],
    text: "写第二份",
  },
  { toolCalls: [], text: "两份都写好了，任务完成。" },
];

const WALL_LIMIT_MS = 10 * 60_000;

function verifyLockFailures(tmp: string) {
  const path = join(tmp, "busy.db");
  using left = openDb({ path });
  using right = openDb({ path });
  left.exec("BEGIN; SELECT * FROM runs");
  right.exec("INSERT INTO sequence_counters VALUES ('right', 1)");
  let conflict: unknown;
  try { left.exec("INSERT INTO sequence_counters VALUES ('left', 1)"); }
  catch (error) { conflict = error; }
  finally { left.exec("ROLLBACK"); }
  // 先取得真实 WAL 快照冲突，再在 journal_mode 切换处只重放一次该错误。
  const proto = Object.getPrototypeOf(left) as typeof left;
  const exec = proto.exec;
  let attempts = 0;
  try {
    proto.exec = function (sql) {
      if (sql === "PRAGMA journal_mode = WAL" && ++attempts === 1) throw conflict;
      return exec.call(this, sql);
    };
    openDb({ path }).close();
  } catch { /* 重试次数才是判据 */ }
  finally { proto.exec = exec; }
  const code = (conflict as { errcode?: number })?.errcode;
  fact("实际快照冲突码 / 切 WAL 尝试次数", [code, attempts]);
  // R2-06 移除 sqliteCode 中的低八位掩码，扩展忙码不会再触发重试。
  verdict(code === 517 && attempts === 2, "R2-06 SQLite 扩展忙码按主码触发 WAL 重试");

  const mutex = join(tmp, "registry.mutex");
  writeFileSync(mutex, "损坏的锁");
  let restored = false;
  let waited = 0;
  try {
    withFileMutex(mutex, () => {
      restored = true;
      const started = performance.now();
      try { withFileMutex(mutex, () => { restored = false; }); }
      catch { waited = performance.now() - started; }
    });
  } catch { /* 损坏锁未能接手 */ }
  const prior = readdirSync(tmp).find((n) => n.startsWith("registry.mutex.invalid-"));
  fact("锁修复 / 第二持有者等待毫秒", [restored, Math.round(waited)]);
  // R2-20 去掉 acquireMutex 的 busy_timeout 设置，第二次竞争会立即失败。
  verdict(restored && waited >= 300 && !!prior && readFileSync(join(tmp, prior), "utf8") === "损坏的锁",
    "R2-20 仅隔离损坏的专用锁文件，短时忙锁等待后仍然保持互斥");

  const shared = openDb({ path }) as ReturnType<typeof openDb> & {
    hold(token: string): void; release(token: string): void;
  };
  const release = shared.release.bind(shared);
  const released: string[] = [];
  shared.hold("first");
  shared.hold("second");
  shared.release = (token) => {
    release(token);
    released.push(token);
    if (token === "first") throw new Error("模拟首锁关闭失败");
  };
  let surfaced = false;
  try { shared.close(); } catch (error) { surfaced = String(error).includes("模拟首锁关闭失败"); }
  // R2-20 移除 close 对单个 release 的异常隔离，第二个锁将得不到释放。
  verdict(surfaced && released.join() === "first,second", "R2-20 一把锁关闭失败仍释放其他执行段，并报告原错");
}

async function main(): Promise<void> {
  banner(
    "verify:persistence —— 跨进程恢复（阶段 2 批 1）",
    "进程真的没了之后，只凭 SQLite 能不能把同一个 Run 接上并跑到终态？",
  );

  const tmp = mkdtempSync(join(tmpdir(), "workagent-persist-"));
  const dbPath = join(tmp, "runs.db");
  const workspace = join(tmp, "ws");
  const tracePath = join(tmp, "run.jsonl");
  try {
    verifyLockFailures(tmp);
    using scratch = openDb({ path: ":memory:" });
    const ids = new SqliteTranscriptStore(scratch);
    const stream = asId<RunId>("stream-counter");
    let last = 0;
    const changes = () => Number(scratch.prepare("SELECT total_changes() AS n").get()!.n);
    const initial = changes();
    for (let i = 0; i < 1000; i++) last = await ids.nextSequence(stream, last, true);
    const writes = changes() - initial;
    const message = await ids.append({ runId: stream, kind: "RUN_META", createdAt: 0 });
    const next = await ids.nextSequence(stream, message, true);
    const resumedSequence = await new SqliteTranscriptStore(scratch).nextSequence(stream);
    fact("千条增量 / 计数器写入 / 插入记录 / 继续 / 重启", [last, writes, message, next, resumedSequence]);
    // F01 预留步长改回 1，写入数变为 1000。
    verdict(last === 1000 && writes === 16 && message === 1001 && next === 1002 && resumedSequence > next,
      "F01 每 64 条增量预留一次，正常交错不跳号，丢失进程内游标也不重号");
    // ─────────────────────────────────────────────────────────── A
    section("A. 两个进程接力跑完同一个 Run");
    console.log(
      "   段 1：子进程跑到第 2 个工具执行时给自己发 SIGKILL —— 不可捕获，\n" +
        "         没有 finally、没有 flush，settle-batch 的 finalize() 一行都跑不到。\n" +
        "   段 2：另一个子进程只拿 runId 和库路径，把它接着跑完。\n",
    );

    const seg1 = runSegment({
      workerPath: WORKER,
      dbPath,
      workspace,
      tracePath,
      mode: "start",
      script: SCRIPT,
      killAt: "AttemptStarted#2",
    });

    fact("段 1 被 SIGKILL", seg1.killed ? "是" : `否（exit=${seg1.exitCode}）`);
    if (!seg1.killed) {
      // kill 没触发就等于这条脚本什么都没验 —— 段 1 跑完了，段 2 只会撞终态闸门。
      // 让它当场炸，不要让「事件名写错」表现成「恢复失败」。
      verdict(false, "段 1 没有被 kill —— --kill-at 的事件类型没匹配上，本次验收无效");
      return;
    }
    fact("段 1 死在", seg1.killedAt ? `${seg1.killedAt.at} @seq ${seg1.killedAt.sequence}` : "—");
    fact("段 1 runId", seg1.runId || `（拿不到）${seg1.error ?? ""}`);
    if (!seg1.runId) {
      verdict(false, `段 1 没跑起来：${seg1.error ?? "未知"}`);
      return;
    }
    const runId = asId<RunId>(seg1.runId);

    const afterCrash = await readEntries(dbPath, runId);
    const unpairedAfterCrash = findUnpairedToolUses(messagesOf(afterCrash));
    fact("崩溃后 transcript 条目", afterCrash.length);
    fact("崩溃后未配对 tool_use", unpairedAfterCrash.length);
    console.log(
      "   ↑ 这个未配对项正是 §18.2 的窗口 A/B：盘上分不出「工具跑没跑」，\n" +
        "     所以下一段必须走三条分支之一，而不是想当然地重试。\n",
    );

    // 若主循环回退为 `now - startedAt`，下面的 resume 会在
    // 第一次迭代直接撞 active wall 硬限。
    const forcedStartedAt = Date.now() - 12 * 3600_000;
    rewriteLatestRunStartedAt(dbPath, runId, forcedStartedAt);

    // 模拟上段写入过程中中断，半条记录与下一段 header 必须各占一行。
    appendFileSync(tracePath, '{"kind":"event","payload":"半行');
    const seg2 = runSegment({
      workerPath: WORKER,
      dbPath,
      workspace,
      tracePath,
      mode: "resume",
      runId: String(runId),
      script: SCRIPT,
      // 段 1 消费了第 0、1 轮，恢复处置完未配对项之后从第 2 轮接着来。
      // 不传的话新进程会从第 0 轮重放，把 c1 这个已经配过对的 id 再发一次。
      scriptOffset: 2,
    });

    fact("段 2 terminal", seg2.terminal ?? `（无）${seg2.error ?? ""}`);
    fact("段 2 outcome", seg2.outcome ?? "（无）");

    // 终态标签之外还要看**外部世界**：崩溃前那次写没发生，恢复后补上了没有。
    const aTxt = join(workspace, "a.txt");
    const bTxt = join(workspace, "b.txt");
    fact("a.txt（崩溃点那次写）", existsSync(aTxt) ? `存在：${readFileSync(aTxt, "utf8")}` : "缺失");
    fact("b.txt（恢复后那次写）", existsSync(bTxt) ? `存在：${readFileSync(bTxt, "utf8")}` : "缺失");

    const aOk =
      seg1.killed &&
      unpairedAfterCrash.length > 0 &&
      (seg2.terminal === "COMPLETED" || seg2.terminal === "COMPLETED_WITH_LIMITS") &&
      existsSync(aTxt) &&
      existsSync(bTxt);
    verdict(
      aOk,
      aOk
        ? "两个进程接力把 Run 跑到终态，且两份产物都在磁盘上 —— 崩溃点那次写由恢复观察发现「没发生」并被补上"
        : `跨进程恢复没走通（killed=${seg1.killed} unpaired=${unpairedAfterCrash.length} terminal=${seg2.terminal} a=${existsSync(aTxt)} b=${existsSync(bTxt)}）`,
    );

    if (seg2.outcome === "COMPLETED_WITH_LIMITS") {
      console.log(
        "\n   \x1b[33m记一笔（本批不修，属决 6 的范围）\x1b[0m：两份产物都正确落盘了，\n" +
          "   outcome 却是 COMPLETED_WITH_LIMITS。原因是恢复时那次「观察到 a.txt 不存在」\n" +
          "   被当成一条**失败的 required Verification** 记进了事实表，而结算只查事实表\n" +
          "   （§10.4【定】），于是模型随后补写成功也翻不了案。\n" +
          "   这正是决 6 要拆的那个混用：「执行后验证失败」与「崩溃后观察到没发生」\n" +
          "   是两件事，现在共用一条记录。修在批 3 的 S11。",
      );
    }

    // ─────────────────────────────────────────────────────────── B
    section("B. D-2：两条序列跨进程仍然是一条");
    const entries = await readEntries(dbPath, runId);
    const seqs = entries.map((e) => e.sequence);
    const traceSeqs = readTraceEventSeqs(tracePath);
    const union = [...seqs, ...traceSeqs].sort((a, b) => a - b);
    const dup = union.filter((v, i) => i > 0 && v === union[i - 1]);
    const contiguous = union.every((v, i) => i === 0 || v === union[i - 1]! + 1);

    fact("transcript 条目号", `${seqs.length} 个：${summarize(seqs)}`);
    fact("事件号（两段合计）", `${traceSeqs.length} 个：${summarize(traceSeqs)}`);
    fact("并集范围", union.length ? `1..${union[union.length - 1]}` : "—");
    fact("重号", dup.length);
    fact("并集连续", contiguous ? "是" : "否");
    const bOk = dup.length === 0 && contiguous && traceSeqs.length > 0 && union[0] === 1;
    verdict(
      bOk,
      bOk
        ? "跨进程之后两条轨道仍是同一条单调序列：零重号、并集连续 —— 崩溃没有让计数器回退去重发已用掉的号"
        : "序列在跨进程处断了（重号或不连续）",
    );

    // ─────────────────────────────────────────────────────────── C
    section("C. 不变量 8：没有无 result 的 tool_use");
    const msgs = messagesOf(entries);
    const unpaired = findUnpairedToolUses(msgs);
    const orphans = findOrphanResults(msgs);
    fact("最终未配对 tool_use", unpaired.length);
    fact("最终 orphan result", orphans.length);
    const cOk = unpaired.length === 0 && orphans.length === 0;
    verdict(
      cOk,
      cOk
        ? "恢复过程补齐了崩溃点留下的未配对 tool_use，最终 transcript 配对完好"
        : `配对被破坏（未配对 ${unpaired.length} / orphan ${orphans.length}）`,
    );

    // ─────────────────────────────────────────────────────────── D
    /**
     * ══════════════════════════════════════════════════════════════════
     * 【定】这一段**换了被测对象**（2026-08-31 current-only 清理）。
     *
     * 它原本测的是「transcript 逐行 `schemaVersion` 不兼容时逐条降级」——
     * 而那套前向兼容挡的是一种**不可能存在的数据**：全仓只有一个生产者、
     * 只写常量 1，判据自己得手工插一条 999 才能触发。判据在为一个
     * 不存在的场景维护证据。
     *
     * 现在测的是取代它的那条规则：**没有 migration，schema 不符就 fail-fast
     * 并提示删库**。造一个缺列的库，`openDb()` 必须抛，且错误里要说清怎么办。
     *
     * 为什么这条有判别力：换成 `CREATE TABLE IF NOT EXISTS` 静默跳过之后
     * 它会翻红 —— 而那正是这条闸门最容易被顺手写成的样子（旧表还在，
     * 建表整个跳过，直到某个 SELECT 报 no such column）。
     * ══════════════════════════════════════════════════════════════════
     */
    section("D. 没有 migration：库形状不符必须 fail-fast，并说清楚怎么办");
    /**
     * 【定】用 `openDb` 建好当前 schema 再改坏，**不 import `node:sqlite`**。
     * 直接 `new DatabaseSync()` 会踩边界 5（只允许 packages/store-sqlite 命中），
     * 而那条边界是对的：判据脚本绕过 Port 去直连数据库，测的就不再是
     * 生产代码走的那条路。第一次写这段时它当场翻红。
     */
    const openStale = (name: string, damage: (db: ReturnType<typeof openDb>) => void): string => {
      const path = join(tmp, name);
      const seed = openDb({ path });
      damage(seed);
      seed.close();
      try {
        openDb({ path }).close();
        return "";
      } catch (err) {
        return (err as Error).message;
      }
    };

    // ① 缺列 ＋ 缺索引 —— 一个旧版本留下的库就长这样。
    const missingErr = openStale("stale-missing.db", (db) => {
      db.exec("DROP INDEX idx_runs_updated");
      db.exec("ALTER TABLE runs DROP COLUMN updated_at");
    });
    /**
     * ② **多余的旧表**。
     *
     * 【定】这一条不能省。断言若只遍历「期望的表」，一张上一版留下的
     * `schema_migrations` 永远不会被看见 —— 而它恰恰是「这个库来自另一个
     * 版本」最直接的证据。少了这条判据，一个只比列的实现也能全绿。
     */
    const extraErr = openStale("stale-extra.db", (db) => {
      db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY)");
    });

    fact("缺列 ＋ 缺索引的旧库", missingErr ? "抛错" : "静默放行 ← 危险");
    fact("  报出缺列", /runs：缺 updated_at/.test(missingErr) ? "是" : "否");
    fact("  报出缺索引", /索引：缺 idx_runs_updated/.test(missingErr) ? "是" : "否");
    fact("多出 schema_migrations 的旧库", extraErr ? "抛错" : "静默放行 ← 危险");
    fact("  点名多出的表", /表集合：多出 schema_migrations/.test(extraErr) ? "是" : "否");
    fact("两条都给出删库命令", missingErr.includes("rm ") && extraErr.includes("rm ") ? "是" : "否");

    const dOk =
      /runs：缺 updated_at/.test(missingErr) &&
      /索引：缺 idx_runs_updated/.test(missingErr) &&
      /表集合：多出 schema_migrations/.test(extraErr) &&
      missingErr.includes("rm ") &&
      extraErr.includes("rm ");
    verdict(
      dOk,
      dOk
        ? "缺列 / 缺索引 / 多余旧表三种形态都在**动库之前**被挡下，" +
            "各自点名到具体对象 ＋ 给出删库命令 —— 而不是靠 `IF NOT EXISTS` 先把缺的补上再检查"
        : `旧库没有被完整挡住：\n  缺列库 → ${missingErr.slice(0, 120) || "（没抛）"}` +
            `\n  多表库 → ${extraErr.slice(0, 120) || "（没抛）"}`,
    );

    /**
     * ── D2：坏 payload 必须抛，不许退化成「这些事实从未存在」──────────────
     *
     * 【定】它与 D 是同一条纪律的两面：D 说「库的形状不对就别开」，
     * 这里说「行的内容读不出来就别装作读到了」。
     *
     * 被静默吞掉的可能是 RUN_META（预算、验证事实、恢复项、序号下界一起归零）
     * 或 ACTION_FACT（执行前指纹消失 → §18.2 换一条分支走）——
     * 而两者都不会报错，只会让 resume 相信那些事实从未发生过。
     */
    const badPath = join(tmp, "bad-payload.db");
    const badDb = openDb({ path: badPath });
    badDb.exec(
      `INSERT INTO transcript_entries (run_id, sequence, kind, payload_json, created_at)
       VALUES ('run_bad', 1, 'RUN_META', '{ 这不是 JSON', 0)`,
    );
    let badErr = "";
    try {
      await new SqliteTranscriptStore(badDb).readAll(asId<RunId>("run_bad"));
    } catch (err) {
      badErr = (err as Error).message;
    }
    badDb.close();

    fact("读一条 payload 损坏的 RUN_META", badErr ? "抛错" : "静默返回空 payload ← 危险");
    fact("错误里点名 run / sequence / kind", /run_bad/.test(badErr) && /sequence=1/.test(badErr) && /RUN_META/.test(badErr) ? "是" : "否");
    const d2Ok = /run_bad/.test(badErr) && /sequence=1/.test(badErr) && /RUN_META/.test(badErr);
    verdict(
      d2Ok,
      d2Ok
        ? "坏行当场抛错并点名 run/sequence/kind —— 而不是退化成一条空 payload 的条目，" +
            "让 resume 把预算、恢复项与执行前指纹当成「从未存在」"
        : `坏 payload 被静默吞掉，或错误里说不出是哪一条：${badErr.slice(0, 140) || "（没抛）"}`,
    );

    // ─────────────────────────────────────────────────────────── E
    section("E. M-4：RunSpec 能原样读回 ＋ 深冻结逐层生效");
    const db2 = openDb({ path: dbPath });
    const runs = new SqliteRunStore(db2);
    const spec = await runs.getRunSpec(runId);
    const listed = await runs.list();
    db2.close();

    const layers = probeFrozenLayers();
    fact("RunSpec 读回", spec ? "成功" : "失败");
    fact("toolSnapshots 数", spec?.agentSpec.toolSnapshots.length ?? 0);
    fact("agentSpec.timezone", spec?.agentSpec.timezone ?? "—");
    fact("--list-runs 可见", `${listed.length} 个 Run，状态 ${listed[0]?.status ?? "—"}`);
    fact("深冻结逐层写入被拒", `${layers.frozen}/${layers.total}`);
    console.log(
      "   ↑ 浅冻结（阶段 1 的写法）在第 2 层就会静默放过写入。\n" +
        "     RunSpec 落库之后这条不能再含糊：盘上那份是快照，内存那份若还能改，\n" +
        "     §18.3 的「声明是否仍与冻结版一致」就变成了自己跟自己比。\n",
    );
    const eOk =
      !!spec &&
      (spec.agentSpec.toolSnapshots.length ?? 0) > 0 &&
      layers.frozen === layers.total &&
      listed.length === 1;
    verdict(
      eOk,
      eOk
        ? "冻结的 RunSpec 原样读回（含 toolSnapshots —— 三条恢复分支的判定依据），深冻结每一层都拒写"
        : `M-4 未达成：spec=${!!spec} 冻结 ${layers.frozen}/${layers.total} runs=${listed.length}`,
    );

    // ─────────────────────────────────────────────────────────── F
    section("F. 跨天 resume 不得因关机时间撞预算墙（R-2，批 2 已转绿）");
    const facts = readRunFacts(entries);
    const startedAt = facts?.budgetUsage.startedAt ?? 0;
    const active = facts?.budgetUsage.activeWallClockMs ?? 0;
    const elapsedSinceStart = Date.now() - startedAt;
    fact("RUN_META.startedAt", new Date(startedAt).toISOString());
    fact("累计 activeWallClockMs", `${active} ms`);
    fact("墙上时间差", `${Math.round(elapsedSinceStart / 1000)} s`);
    fact("maxActiveWallClockMs", `${WALL_LIMIT_MS} ms`);
    const fOk =
      startedAt === forcedStartedAt &&
      elapsedSinceStart > WALL_LIMIT_MS &&
      active <= WALL_LIMIT_MS &&
      (seg2.terminal === "COMPLETED" || seg2.terminal === "COMPLETED_WITH_LIMITS");
    verdict(
      fOk,
      fOk
        ? "盘上 startedAt 被推到 12 小时前后仍能 resume 到完成，预算只扣累计 active"
        : `跨天 resume 语义失败：startedAt保留=${startedAt === forcedStartedAt} ` +
          `elapsed=${elapsedSinceStart} active=${active} terminal=${seg2.terminal ?? "无"}`,
    );

    // ─────────────────────────────────────────────────────────── G
    section("G. N-1：跨进程的 Trace 是一个文件，段号连续");
    const segs = readTraceSegments(tracePath);
    fact("trace 文件", existsSync(tracePath) ? "1 个" : "缺失");
    fact("header 段号", segs.headers.join(", ") || "（无）");
    fact("footer 段号", segs.footers.join(", ") || "（无）");
    console.log(
      "   ↑ 修之前文件按**进程启动时间**命名，一个 Run 跨三个进程就是三份互不\n" +
        "     相干的 JSONL。而「Trace 是可审计的唯一 artifact」这个说法，\n" +
        "     在文件分裂之后自己就不成立了 —— 那正是本批用它否掉九张事实表的理由。\n",
    );
    // G：删掉 prepareNextSegment 补换行的回调，第二个段头会与半行合并，无法独立读取。
    const gOk = segs.headers.length === 2 && segs.headers[0] === 0 && segs.headers[1] === 1;
    verdict(
      gOk,
      gOk
        ? "两个进程的事件写进了同一个文件，段号 0、1 连续 —— 一个 Run 一份可审计轨迹"
        : `Trace 没有正确续写（headers=${JSON.stringify(segs.headers)}）`,
    );

  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ══════════════════════════════════════════════════════════════ 读取工具

async function readEntries(dbPath: string, runId: RunId): Promise<TranscriptEntry[]> {
  const db = openDb({ path: dbPath });
  const out = await new SqliteTranscriptStore(db).readAll(runId);
  db.close();
  return out;
}

function messagesOf(entries: TranscriptEntry[]): ContextMessage[] {
  return entries.filter((e) => e.kind === "MESSAGE" && e.message).map((e) => e.message!);
}

function summarize(ns: number[]): string {
  if (ns.length === 0) return "—";
  if (ns.length <= 12) return ns.join(",");
  return `${ns.slice(0, 6).join(",")} … ${ns.slice(-3).join(",")}`;
}

function readTraceLines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      /* 坏行忽略：JSONL 对 kill 安全的代价就是可能有半行 */
    }
  }
  return out;
}

function readTraceEventSeqs(path: string): number[] {
  return readTraceLines(path)
    .filter((o) => o["kind"] === "event" && typeof o["sequence"] === "number")
    .map((o) => o["sequence"] as number);
}

function readTraceSegments(path: string): { headers: number[]; footers: number[] } {
  const lines = readTraceLines(path);
  return {
    headers: lines.filter((o) => o["kind"] === "header").map((o) => (o["segmentIndex"] as number) ?? -1),
    footers: lines.filter((o) => o["kind"] === "footer").map((o) => (o["segmentIndex"] as number) ?? -1),
  };
}

/**
 * 探测深冻结覆盖到几层。
 *
 * 不能拿读回来的 spec 试写 —— 那是反序列化产生的新对象，本来就没冻。
 * 这里现造一个同构的嵌套结构走一遍 `freezeProfile()`：浅冻结在第 2 层
 * 就会静默放过，深冻结每一层都拒。
 */
function probeFrozenLayers(): { frozen: number; total: number } {
  const sample = freezeProfile({
    id: "p",
    endpointId: "e",
    shape: "ANTHROPIC_MESSAGES",
    modelId: "m",
    protocol: { validatesToolResultPairing: false },
    context: { hardInputLimitTokens: 1 },
    tokens: { usageFieldMap: { input: "input_tokens" } },
    errors: { discriminators: [{ code: "X" }] },
    sourceEvidenceRefs: ["r1"],
  } as never) as unknown as Record<string, unknown>;

  const writes: Array<[string, () => void]> = [
    ["第 1 层标量", () => (sample["modelId"] = "changed")],
    ["第 2 层对象", () => ((sample["protocol"] as Record<string, unknown>)["validatesToolResultPairing"] = true)],
    [
      "第 3 层嵌套对象",
      () =>
        ((sample["tokens"] as Record<string, Record<string, unknown>>)["usageFieldMap"]!["input"] = "changed"),
    ],
    ["数组 push", () => ((sample["sourceEvidenceRefs"] as unknown[]).push("r2"))],
    [
      "数组内对象",
      () =>
        (((sample["errors"] as Record<string, Array<Record<string, unknown>>>)["discriminators"]![0] as Record<
          string,
          unknown
        >)["code"] = "changed"),
    ],
  ];

  let frozen = 0;
  for (const [, w] of writes) {
    try {
      w();
    } catch {
      frozen += 1; // ESM 是 strict mode，写冻结对象抛 TypeError
    }
  }
  return { frozen, total: writes.length };
}

/**
 * 将最新可恢复事实的起点推到过去，构造真实的跨天 resume 输入。
 */
function rewriteLatestRunStartedAt(dbPath: string, runId: RunId, startedAt: number): void {
  const db = openDb({ path: dbPath });
  try {
    const row = db.prepare(
      `SELECT sequence, payload_json FROM transcript_entries
         WHERE run_id = ? AND kind = 'RUN_META'
         ORDER BY sequence DESC LIMIT 1`,
    ).get(String(runId)) as { sequence: number; payload_json: string } | undefined;
    if (!row) throw new Error("崩溃后缺少 RUN_META，无法构造跨天 resume 夹具");

    const payload = JSON.parse(row.payload_json) as {
      meta?: { metaKind?: string; facts?: { budgetUsage?: { startedAt?: number } } };
    };
    const usage = payload.meta?.facts?.budgetUsage;
    if (payload.meta?.metaKind !== "RUN_FACTS" || !usage) {
      throw new Error("最新 RUN_META 不是可恢复事实");
    }
    usage.startedAt = startedAt;
    db.prepare(
      "UPDATE transcript_entries SET payload_json = ? WHERE run_id = ? AND sequence = ?",
    ).run(JSON.stringify(payload), String(runId), row.sequence);
  } finally {
    db.close();
  }
}

void runVerify(main);
