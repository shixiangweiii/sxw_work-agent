/** 只跑评分和参数解析。非法 --live 输入不得触发任何模型装配。 */
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { ARCHIVE_TASK, materialize, ORIGINAL_LOG_LINE, scriptedManifest } from "../../../../eval/fixtures/archive-inventory.js";
import { archiveInventoryGrader, diffManifests, runGrader, snapshotWorkspace } from "../../../../eval/graders/index.js";
import { allTrialsPassed, parseArchiveTrialArgs } from "../../../../eval/suite/trial-count.js";
import { banner, fact, runVerify, tempWorkspace, verdict } from "./harness.js";

const workspace = tempWorkspace();

await runVerify(async () => {
  banner("归档评测", "关联文件与字节数，明确样本量，拒绝空跑");
  const { root } = workspace;
  materialize(root);
  const before = snapshotWorkspace(root);
  const log = "覆盖 临时、会议纪要、合同、设计稿 共 4 个子目录，合计 6 个文件。";
  function grade(md: string, line = log) {
    writeFileSync(join(root, "2026Q2归档", "交接清单.md"), md);
    writeFileSync(join(root, "2026Q2归档", "归档日志.txt"), ORIGINAL_LOG_LINE + "\n" + line + "\n");
    const after = snapshotWorkspace(root);
    return runGrader(archiveInventoryGrader, {
      workspaceRoot: root, before, after, diff: diffManifests(before, after), task: ARCHIVE_TASK, traceEvents: [],
    });
  }

  // 反例分别去掉文件行关联、目录计数、最大标记、提示正文和日志内容核对。
  const md = scriptedManifest;
  const samples = [
    grade(md.replace("52 bytes", "51 bytes").replace("评审会.md：51", "评审会.md：52")),
    grade(md.replace("会议纪要（2", "会议纪要（3")),
    grade(md.replace("体积最大的文件是", "文件名为")),
    grade(md.split("合同目录里")[0]!),
    grade(md, "x"),
  ];
  const rejected = samples.map((sample) => sample.checks.filter((c) => c.hard && !c.ok).map((c) => c.name));
  const table = md.replace("- 0408周会.md：52 bytes", "| 0408周会.md | 52 |")
    .replace("- 0520评审会.md：51 bytes", "| 0520评审会.md | 51 |");
  fact("五组反例的失败判据", JSON.stringify(rejected));
  const reasons = ["字节数", "目录统计", "最大", "提示", "日志"];
  verdict(grade(md).hardPassed && grade(table).hardPassed && samples.every((sample) => !sample.hardPassed) &&
    rejected.every((names, i) => names.some((name) => name.includes(reasons[i]!))),
  "正确的列表和表格通过，五个单项错误由各自判据拒绝");

  // 仅匹配文件名子串、忽略单位或把负号消耗成分隔符时，这三个错误都会得满分。
  const invalidRows = ["旧0408周会.md：52 bytes", "0408周会.md：52 KiB", "0408周会.md：-52 bytes"]
    .map((row) => grade(md.replace("0408周会.md：52 bytes", row)));
  fact("文件名前缀 / 大小单位 / 负字节数", invalidRows.map((r) => r.hardPassed));
  verdict(invalidRows.every((r) => !r.hardPassed) &&
    grade(md.replace("0408周会.md：52 bytes", "会议纪要/0408周会.md：52 字节")).hardPassed,
  "只接受完整文件名和正确的字节量，目录前缀仍可识别");

  const ambiguous = grade(md.replace("0408周会.md：52 bytes", "大小 52 bytes，对应文件 0408周会.md"));
  // 删掉未解析文件行的 needsReview 标记会误把自由排版归为模型错误。
  verdict(!ambiguous.hardPassed && ambiguous.checks.some((item) => item.needsReview) &&
    !samples[0]!.checks.some((item) => item.needsReview), "无法关联的排版需人工核验，明确写错字节数仍判失败");

  const rejectedArgs = (args: string[]) => {
    try { parseArchiveTrialArgs(args); return false; } catch { return true; }
  };
  const bad = ["-n", "--live"].flatMap((flag) =>
    [[flag], ...["0", "-1", "1.5", "NaN", "9007199254740992"].map((value) => [flag, value])]);
  const paid = parseArchiveTrialArgs(["--live", "2", "--endpoint", "deepseek"]);
  fact("解析阶段拒绝非法次数", bad.filter(rejectedArgs).length);
  // 去掉 trialCount 正值校验，或让 allTrialsPassed 只比较实际和通过条数，零次将被接受。
  verdict(bad.every(rejectedArgs) && parseArchiveTrialArgs([]).k === 3 && paid.live && paid.k === 2 &&
    !allTrialsPassed(0, 0, 0) && !allTrialsPassed(3, 2, 2) && allTrialsPassed(2, 2, 2),
  "缺值、零次、负数、小数、非数字和超范围均被拒绝，空样本和少跑不能通过");
}, workspace.cleanup);
