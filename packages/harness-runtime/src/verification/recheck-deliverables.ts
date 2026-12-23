/** 只对仍准备交付的最终版本做只读复核，避免旧版本或中间文件掩盖最终交付状态。 */
import type { RuntimePorts } from "../ports/index.js";
import type { RunId } from "../types/ids.js";
import type { ArtifactCheckFact } from "../types/run.js";

export async function recheckDeliverables(
  runId: RunId,
  ports: Pick<RuntimePorts, "artifacts" | "deliveryCheck"> & { clock: { now(): number } },
  checks: ArtifactCheckFact[],
): Promise<void> {
  if (!ports.deliveryCheck) return;
  const latest = new Map(checks.map((check) => [check.logicalId, check]));
  for (const check of latest.values()) {
    if (!check.ok || check.role !== "DELIVERABLE") continue;
    try {
      const record = await ports.artifacts.get(check.artifactId);
      if (record && record.runId === runId && record.logicalId === check.logicalId && record.role === check.role &&
          (record.path === undefined || await ports.deliveryCheck(record))) continue;
    } catch {
      // 读取失败时没有有效证据可支持交付。不得让检查器异常使已完成的模型请求被重放。
    }
    // 已登记时的检查事实是历史证据。只追加失效记录，保留原版本及其时间，不回写旧事实。
    checks.push({
      ...check, ok: false, checksRun: ["final-hash-matches-registration"], at: ports.clock.now(),
      detail: "收尾复核无法确认文件与登记版本一致，可能已修改、不可读取或被替换为链接，已撤下这份交付。",
    });
  }
}
