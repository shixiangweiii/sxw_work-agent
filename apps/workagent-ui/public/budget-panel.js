// 两个页面共用同一张检查点卡。页面负责鉴权、提交和重取，组件只预览增量，
// 可追加项与是否等待均由服务投影决定。原始输入和文件名只作为文本渲染。
(() => {
  const labels = {
    turns: "执行轮次", activeWallClockMs: "执行时间", totalWallClockMs: "总耗时",
    modelCalls: "模型调用", toolCalls: "工具调用", billedInputTokens: "计费输入 Token",
    outputTokens: "输出 Token", consecutiveFailures: "连续失败",
  };
  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function button(label, testId, click, styleName) {
    const el = node("button", styleName, label);
    el.type = "button";
    el.dataset.testid = testId;
    el.addEventListener("click", click);
    return el;
  }

  const fmt = (value, unit) => unit === "ms" ? (value / 1000).toLocaleString() + " 秒" : value.toLocaleString();
  const label = (id) => labels[id] || id;

  // 标识同一个待处理点。切视图或刷新不能把另一页的新模式默认为用户已经确认。
  // 这里记录用户看到的枚举，不改变服务档位。提交时服务仍校验 expectedApprovalMode。
  const modes = { CONFIRM: "逐次确认", DEFAULT: "默认审批", AUTO: "自动批准" };
  const privilege = (value) => value === "UNRESTRICTED" ? "无沙箱" : "沙箱内";
  class ResumeContext extends HTMLElement {
    configure(detail, service, enable) {
      const key = "atlas.resume." + detail.runId + "." +
        (detail.budget.checkpoint?.checkpointId ?? detail.recovery.checkpointId ?? detail.cursor);
      const mode = service.approvalModeId;
      const previous = sessionStorage.getItem(key);
      if (!previous) sessionStorage.setItem(key, mode);
      const mismatch = service.executionPrivilege !== detail.spec.executionPrivilege;
      const changed = previous && previous !== mode;
      this.dataset.testid = "resume-context";
      this.replaceChildren();
      const line = node("div", "rc-line");
      line.append(
        node("span", "", "续跑环境"),
        node("strong", mode === "AUTO" ? "rc-warning" : "", modes[mode] + "（" + mode + "）"),
        node("span", detail.spec.executionPrivilege === "UNRESTRICTED" ? "rc-danger" : "", privilege(detail.spec.executionPrivilege)),
      );
      this.append(line);
      if (mismatch) {
        this.append(node("p", "rc-danger", "当前服务为" + privilege(service.executionPrivilege) + "，与原执行权限不同。请使用原沙箱设置重新启动服务。"));
      }
      if (mode === "AUTO") {
        this.append(node("p", "rc-warning", "一般操作将自动放行，需要逐次确认的操作仍会询问。"));
      }
      if (changed && !mismatch) {
        const warning = node("div", "rc-warning rc-change");
        warning.setAttribute("role", "alert");
        warning.append(
          node("span", "", "审批方式已从「" + modes[previous] + "」切换为「" + modes[mode] + "」。请核对后再继续。"),
          button("确认使用" + modes[mode], "resume-mode-confirm", () => {
            sessionStorage.setItem(key, mode);
            this.configure(detail, service, enable);
          }),
        );
        this.append(warning);
      }
      enable(!changed && !mismatch);
    }
  }

  class BudgetCheckpoint extends HTMLElement {
    configure(detail, send, service) {
      this.send = send;
      this.service = service;
      const { checkpoint } = detail.budget;
      if (detail.status !== "BUDGET_REQUIRED" || !checkpoint) {
        this.replaceChildren();
        this.removeAttribute("data-testid");
        this.checkpointId = undefined;
        return;
      }
      this.detail = detail;
      this.dataset.testid = "budget-checkpoint";
      if (this.checkpointId !== checkpoint.checkpointId) {
        this.checkpointId = checkpoint.checkpointId;
        this.later = false;
        this.long = false;
        this.busy = false;
        this.guard = true;
        this.draft = {};
        this.error = "";
        this.signature = "";
      }
      // 轮询期间保留输入、焦点和展开状态。停机也计入总耗时，所以要更新最新读数。
      const signature = JSON.stringify([checkpoint.blocked, service.approvalModeId, service.executionPrivilege,
        detail.artifacts.map((a) => [a.artifactId, a.drift])]);
      if (this.signature !== signature) {
        this.signature = signature;
        this.paint();
      } else {
        this.update?.();
      }
    }

    async decide(decision) {
      if (this.busy || (decision !== "STOP" && !this.ready)) return;
      const checkpointId = this.checkpointId;
      const body = { checkpointId, decision };
      if (decision === "EXTEND") {
        const increments = this.update();
        if (!increments) return;
        body.increments = increments;
      }
      if (decision === "UNLIMITED") body.guardFailures = this.guard;
      this.busy = true;
      this.querySelector("fieldset").disabled = true;
      try {
        await this.send(body);
      } catch (err) {
        if (this.checkpointId !== checkpointId) return;
        this.error = err.message;
        this.busy = false;
        this.paint();
      }
    }

    paint() {
      this.update = undefined;
      const { budget, artifacts } = this.detail;
      const checkpoint = budget.checkpoint;
      const field = node("fieldset", "bp-field");
      field.disabled = this.busy;
      this.replaceChildren(field);
      const actions = node("div", "bp-actions");
      const toggleLater = () => { this.later = !this.later; this.paint(); };
      if (this.later) {
        actions.append(node("span", "", "已保存进度，等待追加预算"), button("继续处理", "budget-return", toggleLater));
        field.append(actions);
        return;
      }
      const head = node("div", "bp-head");
      head.append(node("strong", "", "预算已用尽，是否继续？"), button("稍后处理", "budget-later", toggleLater, "bp-link"));
      field.append(head, node("p", "bp-muted", "已于 " + new Date(checkpoint.createdAt).toLocaleString() +
        " 保存进度。追加仅影响本次执行，原有用量继续累计。"));

      if (artifacts.length) {
        const list = node("ul", "bp-files");
        for (const file of artifacts) {
          const status = file.drift === "CHANGED" ? "文件已更改，原验证不再适用" :
            file.drift === "UNAVAILABLE" ? "文件暂不可读" :
            file.verified === undefined ? "未验证" : file.verified ? "登记时验证通过" : "验证未通过";
          const row = node("li", file.drift || file.verified === false ? "bp-danger" : "");
          row.append(node("span", "", file.path || file.logicalId), node("span", "", status));
          list.append(row);
        }
        field.append(node("strong", "bp-caption", "已生成的产物"), list);
      }

      if (this.long) {
        field.append(node("p", "bp-warning", "转为长任务后不再限制轮次、时长、调用次数或 Token。可能产生较高费用，审批和执行权限保持不变。"));
        const guardLabel = node("label", "bp-guard");
        const guard = node("input");
        guard.type = "checkbox";
        guard.checked = this.guard;
        guard.dataset.testid = "checkpoint-guard";
        guard.addEventListener("change", () => { this.guard = guard.checked; });
        guardLabel.append(guard, "保留连续失败保护");
        field.append(guardLabel);
        actions.append(
          button("确认转为长任务", "budget-confirm-long", () => this.decide("UNLIMITED"), "bp-primary"),
          button("返回", "budget-back", () => { this.long = false; this.paint(); }),
        );
      } else {
        const blocked = checkpoint.blocked;
        const rows = [];
        const grid = node("div", "bp-grid");
        for (const title of ["已达上限", "已用 / 上限", "追加额度", "新上限"]) grid.append(node("span", "bp-col", title));
        for (const id of blocked) {
          const axis = this.detail.budgetAxes.find((a) => a.axis === id);
          const factor = axis.unit === "ms" ? 1000 : 1;
          const input = node("input");
          input.type = "number";
          input.min = input.step = String(1 / factor);
          input.dataset.testid = "increment-" + id;
          input.setAttribute("aria-label", "追加" + label(id) + (factor === 1 ? "" : "（秒）"));
          input.value = this.draft[id] ?? (id === "turns" ? String(budget.policy.defaultExtraTurns) : "");
          input.placeholder = factor === 1 ? "数量" : "秒";
          const usage = node("span");
          const result = node("span", "bp-total");
          grid.append(node("span", "", label(id)), usage, input, result);
          rows.push({ id, input, usage, result, factor });
          input.addEventListener("input", () => {
            this.draft[id] = input.value;
            this.update();
          });
        }
        field.append(grid);
        const turns = rows.find((r) => r.id === "turns");
        const quick = node("div", "bp-quick");
        if (turns) {
          for (const n of [5, 10, 20]) {
            quick.append(button("+" + n + " 轮", "extra-" + n, () => {
              turns.input.value = this.draft.turns = String(n);
              this.update();
            }));
          }
          field.append(quick);
        }
        if (blocked.includes("totalWallClockMs")) {
          field.append(node("p", "bp-muted", "总耗时包含等待时间，提交时会重新核对。请留出执行时间。"));
        }
        const hint = node("p", "bp-muted");
        const extend = button("追加并继续", "budget-extend", () => this.decide("EXTEND"), "bp-primary");
        field.append(hint);
        this.update = () => {
          const increments = {};
          for (const { id, usage, result, input, factor } of rows) {
            const { used, limit, unit } = this.detail.budgetAxes.find((a) => a.axis === id);
            usage.textContent = fmt(used, unit) + " / " + fmt(limit, unit);
            const value = Number(input.value);
            const extra = Math.round(value * factor);
            const valid = extra > 0 && extra / factor === value && Number.isSafeInteger(limit + extra);
            result.textContent = valid ? fmt(limit + extra, unit) : "—";
            if (valid && limit + extra > used) increments[id] = extra;
          }
          for (const item of quick.children) item.setAttribute("aria-pressed", String(item.dataset.testid === "extra-" + turns.input.value));
          const incomplete = Object.keys(increments).length !== blocked.length;
          extend.disabled = incomplete || !this.ready;
          hint.textContent = incomplete ? "请为每项填写正数，确保新上限超过已用量。" : "";
          return extend.disabled ? undefined : increments;
        };
        this.update();
        actions.append(extend);
        if (blocked.length === 1 && turns) {
          const summary = button("仅总结", "budget-summary", () => this.decide("SUMMARY"));
          summary.title = "追加一次无工具总结，仍会产生模型用量";
          actions.append(summary);
          field.append(node("p", "bp-muted", "选择「仅总结」将额外使用一轮模型调用，不运行工具。"));
        }
        actions.append(
          button("转为长任务", "budget-unlimited", () => { this.long = true; this.paint(); }),
          button("结束本次执行", "budget-stop", () => this.decide("STOP"), "bp-danger"),
        );
      }
      if (this.error) {
        const error = node("p", "bp-danger", this.error);
        error.setAttribute("role", "alert");
        field.append(error);
      }
      const context = document.createElement("atlas-resume-context");
      context.configure(this.detail, this.service, (ready) => {
        this.ready = ready;
        for (const control of actions.querySelectorAll("button")) {
          if (!["budget-stop", "budget-back"].includes(control.dataset.testid)) control.disabled = !ready;
        }
        this.update?.();
      });
      field.append(context, actions);
    }
  }

  class BudgetHistory extends HTMLElement {
    configure(detail) {
      this.dataset.testid = "budget-history";
      const decisions = detail.budget.decisions;
      const list = node("ol", "bp-history");
      for (const item of decisions) {
        const title = { EXTEND: "追加预算", UNLIMITED: "转为长任务", SUMMARY: "仅总结", STOP: "结束执行" }[item.decision];
        const amounts = Object.entries(item.increments ?? {}).map(([axis, n]) =>
          label(axis) + " +" + fmt(n, detail.budgetAxes.find((a) => a.axis === axis)?.unit));
        if (item.decision === "UNLIMITED") amounts.push(item.guardFailures === false ? "已关闭连续失败保护" : "保留连续失败保护");
        const row = node("li");
        row.append(node("strong", "", title + " · 修订 " + item.revision));
        if (amounts.length) row.append(node("span", "", amounts.join("、")));
        // 按审批时的快照比较，后续调整不会倒改早先记录。
        const limitText = (a) => a.limit === undefined ? "未设上限" : fmt(a.limit, a.unit);
        for (const before of item.before) {
          const after = item.after.find((a) => a.axis === before.axis);
          if (!after || after.limit === before.limit) continue;
          row.append(node("span", "", label(before.axis) + " · " + limitText(before) + " → " + limitText(after)));
        }
        row.append(node("small", "", new Date(item.at).toLocaleString() + " · " + item.checkpointId));
        list.append(row);
      }
      this.replaceChildren();
      if (decisions.length) this.append(node("strong", "bp-caption", "预算调整记录"), list);
    }
  }

  customElements.define("atlas-resume-context", ResumeContext);
  customElements.define("atlas-budget-checkpoint", BudgetCheckpoint);
  customElements.define("atlas-budget-history", BudgetHistory);
})();
