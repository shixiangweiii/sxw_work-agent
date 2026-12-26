/** 只对仍准备交付的最终版本做只读复核，避免旧版本或中间文件掩盖最终交付状态。 */
import type { RuntimePorts } from "../ports/index.js";
import type { RunId } from "../types/ids.js";
import type { ArtifactCheckFact } from "../types/run.js";

type DeliveryPorts = Pick<RuntimePorts, "artifacts" | "deliveryCheck"> & { clock: { now(): number } };

async function markWithdrawn(ports: Pick<RuntimePorts, "artifacts">, check: ArtifactCheckFact) {
  try {
    await ports.artifacts.markVerified(check.artifactId, false, check.detail);
  } catch { /* 登记表不可用时，仍按失效事实收尾。 */ }
}

/** 已经独占执行段，可以立即撤回。登记写入失败不能让旧版本重新获得交付资格。 */
export async function invalidateArtifact(
  ports: DeliveryPorts, checks: ArtifactCheckFact[], check: ArtifactCheckFact, detail: string, test: string,
) {
  const withdrawn = { ...check, ok: false, checksRun: [test], detail, at: ports.clock.now() };
  checks.push(withdrawn);
  await markWithdrawn(ports, withdrawn);
}

/** 认领前仅计算撤回项。取消、竞争失败或事务回滚时不能改写仍属于原检查点的登记。 */
export async function prepareDeliveryWithdrawals(
  runId: RunId, ports: DeliveryPorts, checks: readonly ArtifactCheckFact[],
): Promise<ArtifactCheckFact[]> {
  const withdrawals: ArtifactCheckFact[] = [];
  if (!ports.deliveryCheck) return withdrawals;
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
    const detail = "收尾复核无法确认文件与登记版本一致，可能已修改、不可读取或被替换为链接，已撤下这份交付。";
    withdrawals.push({ ...check, ok: false, checksRun: ["final-hash-matches-registration"], detail, at: ports.clock.now() });
  }
  return withdrawals;
}

export async function recheckDeliverables(runId: RunId, ports: DeliveryPorts, checks: ArtifactCheckFact[]) {
  for (const check of await prepareDeliveryWithdrawals(runId, ports, checks)) {
    checks.push(check);
    await markWithdrawn(ports, check);
  }
}
