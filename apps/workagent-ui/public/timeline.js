import { el, truncate } from "./inspector-dom.js";

// ── 时间线

function goalCard({ objective, status, continuations, steps = [], reason, evidence, sources }) {
  const labels = { ACTIVE: "进行中", BLOCKED: "受阻", PAUSED: "已暂停", COMPLETE: "已达成", UNMET: "未达成" };
  const tone = status === "COMPLETE" ? "ok" : status === "ACTIVE" ? "" : "warn";
  return el("section", { class: "result-summary goal-card " + tone, "data-testid": "run-goal", "data-status": status }, [
    el("div", { class: "summary-heading" }, [
      el("strong", { text: "目标 · " + labels[status] + "（" + status + "） · 自动续跑 " + continuations + " 次" }),
    ]),
    el("div", { text: objective, dir: "auto" }),
    reason && el("div", { class: "summary-detail", text: "检查说明　" + reason }),
    evidence && el("div", { class: "summary-detail", text: "模型提供的证据　" + evidence }),
    sources?.length && el("ol", { "aria-label": "引用的工作回执" }, sources.map((row) => el("li", {
      text: "工作回执　" + row.map(({ ref, tool }) => ref + " " + tool).join("、"),
    }))),
    steps.length > 0 && el("ol", { "aria-label": "模型计划" }, steps.map((item) => el("li", {}, [
      el("span", { class: "mono muted", text: item.status }), "　", el("bdi", { text: item.step }),
    ]))),
  ]);
}

export function renderTimeline(view, d, { stream, expanded }) {
  if (d.goal) view.appendChild(goalCard(d.goal));
  if (stream) {
    view.appendChild(el("div", { class: "entry ASSISTANT_MESSAGE" }, [
      el("div", { class: "head" }, [el("span", { class: "tag", text: "正在输出" })]),
      el("div", { class: "body stream", text: stream }),
    ]));
  }
  for (const e of d.timeline) {
    view.appendChild(renderEntry(e, expanded));
  }
  if (d.timeline.length === 0) {
    view.appendChild(el("p", { class: "muted", text: "（还没有可投影的内容）" }));
  }
}

function renderEntry(e, expanded) {
  const head = el("div", { class: "head" }, [
    // 【定】序号必须露出来。它是两条轨道的共同游标（D-2），
    // 也是任何一条界面内容「从哪来的」的唯一凭据。
    el("span", { class: "seq", text: "#" + e.source.sequence }),
    el("span", { class: "tag", text: e.source.track === "TRANSCRIPT" ? "transcript" : "event" }),
    e.turn !== undefined ? el("span", { class: "tag", text: "T" + e.turn }) : null,
  ]);
  const box = el("div", { class: "entry " + e.kind + (e.severity ? " " + e.severity : "") }, [head]);

  if (e.kind === "USER_MESSAGE") {
    head.appendChild(
      el("span", {
        class: "tag",
        text: e.origin === "TASK" ? "任务" : e.origin === "INTERJECTION" ? "插话" : "系统提示",
      }),
    );
    box.appendChild(el("div", { class: "body", text: e.text }));
  } else if (e.kind === "ASSISTANT_MESSAGE") {
    head.appendChild(el("span", { class: "tag", text: "模型" }));
    if (e.reasoningChars > 0) {
      // D-3：推理块被回传、被计费，却不出现在 count_tokens 里。
      // 不显示原文（那是草稿），但长度必须可见 —— 否则那笔账继续隐形。
      head.appendChild(el("span", { class: "chip", text: "推理 " + e.reasoningChars + " 字" }));
    }
    box.appendChild(el("div", { class: "body", text: e.text }));
  } else if (e.kind === "TOOL_ACTIVITY") {
    renderToolActivity(box, head, e, expanded);
  } else if (e.kind === "APPROVAL") {
    head.appendChild(el("span", { class: "tag", text: "审批" }));
    head.appendChild(el("span", { class: "mono muted", text: e.actionId }));
    head.appendChild(
      e.approved === undefined
        ? el("span", { class: "chip warn", text: "等待中" })
        : el("span", { class: "chip " + (e.approved ? "ok" : "bad"), text: e.approved ? "已批准" : "已拒绝" }),
    );
    /**
     * 【定】**谁**做的这个决定（ADR-0012）。
     *
     * 少了它，一条 AUTO 档跑完的 Run 与一条被你逐步审视过的 Run 在这条
     * 时间线上完全一样 —— 而白盒界面的全部意义就是不让这种事发生。
     *
     * 【定】`UNDECLARED` 要如实显示成「未声明」，不许美化成「已批准」。
     * 那是 decider 没说，不是有人说过。
     */
    if (e.decidedBy !== undefined) {
      head.appendChild(
        el("span", {
          class: "chip " + (e.decidedBy === "HUMAN" ? "ok" : "warn"),
          text:
            e.decidedBy === "HUMAN"
              ? "你本人"
              : e.decidedBy === "AUTO"
                ? "自动（AUTO 档 / 不再问）"
                : e.decidedBy === "AUTO_GRANT"
                  ? "自动（默认档位放行）"
                  : "来源未声明",
        }),
      );
    }
    box.appendChild(el("div", { class: "body", text: e.effect + "｜" + e.reason }));
    if (e.decisionReason) box.appendChild(el("div", { class: "kv", text: e.decisionReason }));
  } else if (e.kind === "INTERACTION") {
    head.appendChild(el("span", { class: "tag", text: "人工接管" }));
    head.appendChild(el("span", { class: "toolname", text: e.toolName }));
    head.appendChild(el("span", { class: "mono muted", text: e.actionId }));
    if (e.answered !== undefined) {
      // 【定】措辞跟着 §20.3 走：`answered` 说的是「人应答了没有」，
      // **不是**「任务成功了没有」。写成「已完成」会把这条纪律教反。
      head.appendChild(
        el("span", {
          class: "chip " + (e.answered ? "ok" : "bad"),
          text: e.answered ? "人已应答（系统仍会重新核实）" : "没有人应答",
        }),
      );
    }
    box.appendChild(el("div", { class: "body", text: e.detail }));
  } else if (e.kind === "ARTIFACT") {
    head.appendChild(el("span", { class: "tag", text: "产物" }));
    head.appendChild(el("span", { class: "toolname", text: e.logicalId + " v" + e.version }));
    head.appendChild(el("span", { class: "chip", text: e.role }));
    head.appendChild(el("span", { class: "chip", text: e.artifactKind }));
    if (e.verified) {
      head.appendChild(
        el("span", {
          class: "chip " + (e.verified.ok ? "ok" : "bad"),
          // 【定】`checksRun` 为空 ≠ 通过。这里必须说出来，
          // 否则「我们验过了」会被一个空集合背书。
          text: e.verified.checksRun.length === 0
            ? "没有适用的检查器"
            : (e.verified.ok ? "通过" : "未通过") + "：" + e.verified.checksRun.join(", "),
        }),
      );
      box.appendChild(el("div", { class: "kv", text: e.verified.detail }));
    } else {
      head.appendChild(el("span", { class: "chip", text: "还没验过" }));
    }
    if (e.sourceResourceRef) {
      box.appendChild(el("div", { class: "kv mono", text: "source " + e.sourceResourceRef }));
    }
  } else if (e.kind === "SYSTEM_NOTICE") {
    head.appendChild(el("span", { class: "tag", text: e.eventType }));
    box.appendChild(el("div", { class: "body", text: e.text }));
  }
  return box;
}

function renderToolActivity(box, head, e, expanded) {
  head.appendChild(el("span", { class: "toolname", text: e.toolName }));
  head.appendChild(el("span", { class: "mono muted", text: e.toolCallId }));
  if (e.effect) head.appendChild(el("span", { class: "chip", text: e.effect }));
  if (e.status) {
    head.appendChild(
      el("span", { class: "chip " + (e.status === "SUCCEEDED" ? "ok" : e.status === "YIELDED" ? "" : "bad"), text: e.status }),
    );
  }
  if (e.sideEffectState) head.appendChild(el("span", { class: "chip", text: "副作用 " + e.sideEffectState }));
  if (e.durationMs !== undefined) head.appendChild(el("span", { class: "chip", text: e.durationMs + "ms" }));
  if (e.approval) {
    head.appendChild(
      el("span", {
        class: "chip " + (e.approval.approved ? "ok" : e.approval.approved === false ? "bad" : "warn"),
        text: e.approval.approved === undefined ? "等审批" : e.approval.approved ? "已批准" : "被拒绝",
      }),
    );
  }
  if (e.externalized) {
    // 【定】外置必须显式说出来。transcript 上它长得像「工具只返回了这么点」，
    // 而实际有几百 KB 躺在 blob 里 —— 两者在界面上不能长一样。
    head.appendChild(
      el("span", {
        class: "chip warn",
        text: "已外置 " + e.externalized.ref + "（" + e.externalized.sizeBytes + " 字节 ≈ " +
          e.externalized.approxTokens + " token）",
      }),
    );
  }
  if (e.resumeBranch) {
    head.appendChild(
      el("span", {
        class: "chip warn",
        text: "恢复分支 " + e.resumeBranch.branch +
          (e.resumeBranch.hasPreFingerprint ? "（有执行前指纹）" : "（无执行前指纹）"),
      }),
    );
  }
  /**
   * 护栏 3：这次调用带了哪些风险事实、把数据发去了哪里。
   *
   * 【定】它必须显示。`policy.ts` 把「让外发在 Trace 上可审计」列为
   * 「越界读放行」的三条护栏之一，而在此之前 riskFacts / dataMovement
   * 从来没有离开过 Resolver 的返回值 —— 一条撑着已生效决定的依据，
   * 在盘上和界面上都查不到。
   */
  if (e.riskFacts && e.riskFacts.length) {
    box.appendChild(el("div", { class: "kv", text: "风险事实：" + e.riskFacts.join("、") }));
  }
  if (e.dataMovement) {
    box.appendChild(
      el("div", { class: "kv warn", text:
        "数据外发 → " + e.dataMovement.destination + "（" + e.dataMovement.scope + "）" }),
    );
  }
  if (e.rejected) {
    box.appendChild(el("div", { class: "body", text: "被拒绝（" + e.rejected.stage + "）：" + e.rejected.reason }));
  }
  if (e.verification) {
    box.appendChild(
      el("div", { class: "kv" }, [
        el("b", {
          text: "验证 " + e.verification.status + (e.verification.required ? "（必需）" : "（可选）"),
        }),
        " " + e.verification.detail,
      ]),
    );
  }
  for (const p of e.progress) box.appendChild(el("div", { class: "kv", text: "进展：" + p }));

  const open = expanded.has(e.id);
  const details = el("details", open ? { open: true } : {}, [
    el("summary", { text: "入参与结果" }),
  ]);
  details.addEventListener("toggle", () => {
    if (details.open) expanded.add(e.id);
    else expanded.delete(e.id);
  });
  details.appendChild(
    el("pre", { text: e.inputHidden ?? (e.input === undefined ? "（事件流里没有入参 —— 这条 Run 缺 transcript？）" : JSON.stringify(e.input, null, 2)) }),
  );
  if (e.result !== undefined) {
    details.appendChild(
      el("pre", { class: e.resultIsError ? "bad" : "", text: truncate(e.result, 8000) }),
    );
  }
  if (e.jobCloseout) {
    details.appendChild(el("p", { text: "段结束时收回 · 模型未收取 · " + e.jobCloseout.outcome }));
    details.appendChild(el("pre", { text: e.jobCloseout.preview }));
  }
  box.appendChild(details);
}
