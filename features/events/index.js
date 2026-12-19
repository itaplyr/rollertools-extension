/*
 * Rollertools feature: events tab (Progression event tracker/planner).
 * Registers a hub tab through RollertoolsTabs.registerTab.
 * All planning is manual/offline; data persists in storage.local `eventsPlanner`.
 */
(function () {
  "use strict";

  const registry = globalThis.RollertoolsTabs;
  if (!registry || typeof registry.registerTab !== "function") return;
  const ui = globalThis.RollertoolsUI;
  if (!ui) return;

  const STORAGE_KEY = "eventsPlanner";

  function pad2(value) {
    return String(value).padStart(2, "0");
  }

  function localInputValue(ms) {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return "";
    const date = new Date(ms);
    if (!Number.isFinite(date.getTime())) return "";
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }

  function parseLocalInput(value) {
    if (!value) return null;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  function formatInputNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? String(n) : "0";
  }

  function numberValue(raw) {
    if (raw === "" || raw === null || raw === undefined) return 0;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }

  registry.registerTab({
    id: "events",
    label: "Events",
    order: 40,
    create(panel, ctx) {
      const h = ctx.h || ui.h;
      const logic = globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.events;
      if (!logic) {
        panel.replaceChildren(
          h("h2", { text: "Event planner" }),
          h("p", { class: "rt-note", text: "Events logic failed to load." })
        );
        return {};
      }

      const doc = panel.ownerDocument || document;
      const win = doc.defaultView || globalThis;
      const api = ctx.api || null;
      const setStatus = ctx.setStatus || ui.setStatus;
      const storageKey = logic.STORAGE_KEY || STORAGE_KEY;

      let state = logic.createDefaultState(Date.now());
      let active = false;
      let unmounted = false;
      let loading = true;
      let tickTimer = null;
      let saveTimer = null;
      let lastSavedJson = "";
      let pendingWrite = false;
      let previousExpired = null;
      let lastTierSelectSignature = "";

      const actionRefs = new Map();
      const tierRefs = new Map();

      function formatDateTime(value) {
        const ms = logic.toEpoch(value);
        if (ms === null) return "—";
        try {
          return new Date(ms).toLocaleString("en-US", {
            year: "numeric",
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          });
        } catch (_error) {
          return new Date(ms).toISOString();
        }
      }

      function field(label, forId, control, hint) {
        return h(
          "div",
          { class: "rt-field" },
          h("label", { for: forId, text: label }),
          control,
          hint ? h("span", { class: "rt-hint", text: hint }) : null
        );
      }

      /* ------------------------------ Header ---------------------------- */

      const noticeEl = h("div", { class: "rt-notice rt-events-notice" });
      const header = h(
        "div",
        { class: "rt-panel__head" },
        h(
          "div",
          {},
          h("h2", { text: "Event planner" }),
          h("p", {
            class: "rt-panel__sub",
            text: "Plan progression-event points, compare RLT efficiency, track reward tiers, and keep a manual archive. Everything is offline and based on the values you enter.",
          })
        ),
        h("span", { class: "rt-pill", text: "Offline planner" })
      );

      /* ------------------------------- Form ----------------------------- */

      const nameInput = h("input", {
        id: "rt-events-name",
        type: "text",
        placeholder: "e.g. Winter event",
        autocomplete: "off",
      });
      const endInput = h("input", { id: "rt-events-end", type: "datetime-local" });
      const currentInput = h("input", {
        id: "rt-events-current",
        type: "number",
        min: "0",
        step: "any",
        inputmode: "decimal",
      });
      const targetInput = h("input", {
        id: "rt-events-target",
        type: "number",
        min: "0",
        step: "any",
        inputmode: "decimal",
      });
      const budgetInput = h("input", {
        id: "rt-events-budget",
        type: "number",
        min: "0",
        step: "any",
        inputmode: "decimal",
      });
      const overrideInput = h("input", {
        id: "rt-events-override",
        type: "number",
        min: "0",
        step: "any",
        inputmode: "decimal",
      });
      const targetTierSelect = h("select", { id: "rt-events-target-tier" });

      const formEl = h(
        "div",
        { class: "rt-form rt-events-form" },
        field("Event name", "rt-events-name", nameInput),
        field("End date / time", "rt-events-end", endInput, "Local time; countdown updates live while this tab is active."),
        field("Current points", "rt-events-current", currentInput),
        field("Target points", "rt-events-target", targetInput),
        field("Target tier (optional)", "rt-events-target-tier", targetTierSelect, "Picks that tier's points as the target."),
        field("RLT budget", "rt-events-budget", budgetInput),
        field(
          "Multiplier override (pts / RLT)",
          "rt-events-override",
          overrideInput,
          "Leave 0 to use the best action's derived points per RLT."
        )
      );

      /* ----------------------------- Summary ---------------------------- */

      function makeCard(title) {
        const value = h("div", { class: "rt-status-value rt-events-card__value" });
        const extra = h("div", { class: "rt-events-card__extra" });
        const note = h("div", { class: "rt-hint rt-events-card__note" });
        const card = h("div", { class: "rt-status-card rt-events-card" }, h("h3", { text: title }), value, extra, note);
        return { card, value, extra, note };
      }

      const countdownCard = makeCard("Time left");
      countdownCard.card.setAttribute("aria-live", "polite");
      const progressBar = h("div", { class: "rt-events-progress" }, h("div", { class: "rt-events-progress__bar" }));
      const progressCard = makeCard("Target progress");
      progressCard.extra.appendChild(progressBar);
      const spendCard = makeCard("Estimated RLT spend");
      const budgetCard = makeCard("Budget");
      const summaryGrid = h(
        "div",
        { class: "rt-status-grid rt-events-summary" },
        countdownCard.card,
        progressCard.card,
        spendCard.card,
        budgetCard.card
      );
      const warningsEl = h("div", { class: "rt-events-warnings" });

      /* -------------------------- Actions editor ------------------------ */

      const actionsBody = h("tbody");
      const actionsTable = h(
        "table",
        { class: "rt-events-table rt-events-actions-table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", { text: "Action" }),
            h("th", { text: "Points / unit" }),
            h("th", { text: "Cost (RLT / unit)" }),
            h("th", { text: "Points / RLT" }),
            h("th", { text: "Units to target" }),
            h("th", { text: "Est. spend" }),
            h("th", { "aria-label": "Remove" })
          )
        ),
        actionsBody
      );
      const addActionBtn = h("button", {
        type: "button",
        class: "rt-btn rt-btn--ghost rt-events-mini",
        text: "Add action",
      });
      const actionsSection = h(
        "div",
        { class: "rt-events-section" },
        h(
          "div",
          { class: "rt-events-section__head" },
          h(
            "div",
            {},
            h("h3", { text: "Scoring actions" }),
            h("p", {
              class: "rt-note",
              text: "Enter what each action awards per unit and its RLT cost per unit. Points per RLT is derived and the best action is highlighted.",
            })
          ),
          addActionBtn
        ),
        h("div", { class: "rt-events-table-wrap" }, actionsTable)
      );

      /* --------------------------- Tiers editor ------------------------- */

      const tiersBody = h("tbody");
      const tiersTable = h(
        "table",
        { class: "rt-events-table rt-events-tiers-table" },
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", { text: "Level" }),
            h("th", { text: "Points" }),
            h("th", { text: "Reward" }),
            h("th", { text: "Status" }),
            h("th", { "aria-label": "Actions" })
          )
        ),
        tiersBody
      );
      const addTierBtn = h("button", {
        type: "button",
        class: "rt-btn rt-btn--ghost rt-events-mini",
        text: "Add tier",
      });
      const tiersSection = h(
        "div",
        { class: "rt-events-section" },
        h(
          "div",
          { class: "rt-events-section__head" },
          h(
            "div",
            {},
            h("h3", { text: "Event reward tiers" }),
            h("p", {
              class: "rt-note",
              text: "Editable tier table. Reached tiers are highlighted against current points; “Set target” copies a tier's points into target points.",
            })
          ),
          addTierBtn
        ),
        h("div", { class: "rt-events-table-wrap" }, tiersTable)
      );

      /* --------------------------- History section ---------------------- */

      const historySummaryEl = h("p", { class: "rt-note rt-events-history-summary" });
      const historyListEl = h("div", { class: "rt-events-history" });
      const archiveBtn = h("button", {
        type: "button",
        class: "rt-btn rt-btn--cyan rt-events-mini",
        text: "Archive snapshot",
      });
      const resetBtn = h("button", {
        type: "button",
        class: "rt-btn rt-btn--ghost rt-events-mini",
        text: "Reset to example",
      });
      const clearHistoryBtn = h("button", {
        type: "button",
        class: "rt-btn rt-btn--ghost rt-events-mini",
        text: "Clear history",
      });
      const historySection = h(
        "div",
        { class: "rt-events-section" },
        h(
          "div",
          { class: "rt-events-section__head" },
          h("div", {}, h("h3", { text: "Event history" }), historySummaryEl),
          h("div", { class: "rt-form__actions rt-events-inline-actions" }, archiveBtn, resetBtn, clearHistoryBtn)
        ),
        historyListEl
      );

      const statusEl = h("p", { class: "rt-inline-status", role: "status" });

      panel.replaceChildren(
        header,
        noticeEl,
        formEl,
        summaryGrid,
        warningsEl,
        actionsSection,
        tiersSection,
        historySection,
        statusEl
      );

      /* ----------------------------- State helpers ---------------------- */

      function markEdited() {
        if (!state.event.isExample) return;
        state.event.isExample = false;
        renderNotice();
      }

      function syncFormFromState() {
        nameInput.value = state.event.name || "";
        endInput.value = localInputValue(logic.toEpoch(state.event.endAt));
        currentInput.value = formatInputNumber(state.event.currentPoints);
        targetInput.value = formatInputNumber(state.event.targetPoints);
        budgetInput.value = formatInputNumber(state.event.budgetRlt);
        overrideInput.value = formatInputNumber(state.event.pointsPerRltOverride || 0);
      }

      function syncTierSelect() {
        const tiers = logic
          .normalizeTiers(state.event.tiers)
          .slice()
          .sort((a, b) => a.points - b.points || a.level - b.level);
        const signature = JSON.stringify(tiers.map((tier) => [tier.id, tier.level, tier.points, tier.reward]));
        if (signature !== lastTierSelectSignature) {
          lastTierSelectSignature = signature;
          const options = [h("option", { value: "", text: "Choose a tier to set target…" })];
          for (const tier of tiers) {
            options.push(
              h("option", {
                value: tier.id,
                text: `Lv ${tier.level} — ${logic.formatPoints(tier.points)} pts${tier.reward ? ` — ${tier.reward}` : ""}`,
              })
            );
          }
          targetTierSelect.replaceChildren(...options);
        }
        const match = tiers.find((tier) => tier.points === state.event.targetPoints);
        const nextValue = match ? match.id : "";
        if (targetTierSelect.value !== nextValue) targetTierSelect.value = nextValue;
      }

      function renderNotice() {
        if (state.event.isExample) {
          noticeEl.replaceChildren(
            h("strong", { text: "Editable example template. " }),
            "The event name, tiers, actions, and rewards below are placeholders to help you start — they are not live RollerCoin event data. Replace them with your own values; the planner never calls any game endpoint."
          );
        } else {
          noticeEl.replaceChildren(
            "Offline planner: calculations are estimates from the values you enter; no live RollerCoin event data is fetched."
          );
        }
      }

      function renderSummary() {
        const plan = logic.planEvent(state.event, Date.now());
        previousExpired = plan.countdown.expired;

        /* Countdown */
        countdownCard.value.textContent = plan.countdown.text;
        countdownCard.card.classList.toggle("is-expired", plan.countdown.expired);
        countdownCard.card.classList.toggle("is-ok", plan.countdown.valid && !plan.countdown.expired);
        const endEpoch = logic.toEpoch(state.event.endAt);
        countdownCard.note.textContent = endEpoch !== null ? `Ends ${formatDateTime(endEpoch)}` : "Set an end date/time.";

        /* Target progress */
        progressCard.value.textContent = plan.targetReached
          ? `Target reached (${logic.formatPoints(plan.currentPoints)} pts)`
          : `${logic.formatPoints(plan.currentPoints)} / ${logic.formatPoints(plan.targetPoints)} pts`;
        progressBar.style.width = `${Math.round(plan.progressPercent)}%`;
        progressCard.card.classList.toggle("is-complete", plan.targetReached);
        if (plan.targetPoints <= 0) {
          progressCard.note.textContent = "Set a target points value.";
        } else if (plan.targetReached) {
          progressCard.note.textContent = "No more points needed for the current target.";
        } else {
          progressCard.note.textContent = `${logic.formatPoints(plan.pointsNeeded)} points needed (${Math.round(plan.progressPercent)}%).`;
        }

        /* Estimated spend */
        spendCard.value.textContent = plan.estimatedSpend === null ? "—" : logic.formatRlt(plan.estimatedSpend);
        if (plan.estimatedSpend === null) {
          spendCard.note.textContent = plan.pointsNeeded === 0 ? "No points needed." : "Add a valid action (points > 0, cost > 0).";
        } else if (plan.pointsNeeded === 0) {
          spendCard.note.textContent = "Target already reached.";
        } else if (plan.multiplierSource === "override") {
          spendCard.note.textContent = `Manual multiplier · ${logic.formatPoints(plan.effectivePointsPerRlt)} pts/RLT.`;
        } else if (plan.bestAction) {
          const unitText =
            plan.estimatedUnits !== null ? ` · ${logic.formatPoints(plan.estimatedUnits)} units of best action` : "";
          spendCard.note.textContent = `Best: ${plan.bestAction.label || "Unnamed action"} · ${logic.formatPoints(plan.effectivePointsPerRlt)} pts/RLT${unitText}.`;
        } else {
          spendCard.note.textContent = "Spend estimate unavailable.";
        }

        /* Budget */
        if (plan.remainingBudget === null) {
          budgetCard.value.textContent = `${logic.formatRlt(plan.budgetRlt)} budget`;
          budgetCard.note.textContent = "Spend estimate unavailable.";
        } else if (plan.overBudget) {
          budgetCard.value.textContent = `Over by ${logic.formatRlt(plan.overBudgetBy)}`;
          budgetCard.note.textContent =
            plan.pointsShortfall !== null && plan.pointsShortfall > 0
              ? `Budget covers about ${logic.formatPoints(plan.budgetPoints)} pts; short ${logic.formatPoints(plan.pointsShortfall)} pts of target.`
              : `Budget ${logic.formatRlt(plan.budgetRlt)} · estimate ${logic.formatRlt(plan.estimatedSpend)}.`;
        } else {
          budgetCard.value.textContent = `${logic.formatRlt(plan.remainingBudget)} left`;
          budgetCard.note.textContent = `Budget ${logic.formatRlt(plan.budgetRlt)} · estimate ${logic.formatRlt(plan.estimatedSpend)}.`;
        }
        budgetCard.card.classList.toggle("is-over", plan.overBudget);

        /* Warnings */
        const warnings = [];
        plan.errors.forEach((text) => warnings.push({ kind: "error", text }));
        plan.warnings.forEach((text) => warnings.push({ kind: "warn", text }));
        if (warnings.length === 0) {
          warningsEl.replaceChildren();
        } else {
          warningsEl.replaceChildren(
            ...warnings.map((warning) =>
              h("div", {
                class:
                  warning.kind === "error"
                    ? "rt-alert rt-alert--danger rt-events-warning"
                    : "rt-notice rt-events-warning rt-events-warning--warn",
                text: warning.text,
              })
            )
          );
        }

        /* Action row derived values */
        for (const actionPlan of plan.actions) {
          const refs = actionRefs.get(actionPlan.id);
          if (!refs) continue;
          refs.row.classList.toggle("is-best", actionPlan.isBest);
          refs.ratio.textContent =
            actionPlan.pointsPerRlt === null ? "—" : `${logic.formatPoints(actionPlan.pointsPerRlt)} pts/RLT`;
          refs.units.textContent = actionPlan.unitsNeeded === null ? "—" : logic.formatPoints(actionPlan.unitsNeeded);
          refs.spend.textContent = actionPlan.spendNeeded === null ? "—" : logic.formatRlt(actionPlan.spendNeeded);
          refs.badge.hidden = !actionPlan.isBest;
        }

        /* Tier row reached/next highlighting */
        const tierById = new Map(plan.tiers.tiers.map((tier) => [tier.id, tier]));
        for (const [id, refs] of tierRefs) {
          const info = tierById.get(id);
          if (!info) continue;
          refs.row.classList.toggle("is-reached", info.reached);
          refs.row.classList.toggle("is-current", info.isCurrent);
          refs.row.classList.toggle("is-next", info.isNext);
          if (info.reached) {
            refs.badge.textContent = info.isCurrent ? "Current" : "Reached";
            refs.badge.className = "rt-badge rt-badge--ok rt-events-tier-badge";
          } else if (info.isNext) {
            refs.badge.textContent = "Next";
            refs.badge.className = "rt-badge rt-events-tier-badge rt-events-tier-badge--next";
          } else {
            refs.badge.textContent = "Locked";
            refs.badge.className = "rt-badge rt-events-tier-badge";
          }
        }

        syncTierSelect();
      }

      function renderActionRows() {
        actionRefs.clear();
        const rows = state.event.actions.map((action) => {
          const labelInput = h("input", {
            type: "text",
            value: action.label,
            placeholder: "Action label",
            "aria-label": "Action label",
          });
          const pointsInput = h("input", {
            type: "number",
            min: "0",
            step: "any",
            value: formatInputNumber(action.pointsPerUnit),
            "aria-label": "Points per unit",
          });
          const costInput = h("input", {
            type: "number",
            min: "0",
            step: "any",
            value: formatInputNumber(action.costRlt),
            "aria-label": "Cost in RLT per unit",
          });
          const ratio = h("td", { class: "rt-events-num", text: "—" });
          const units = h("td", { class: "rt-events-num", text: "—" });
          const spend = h("td", { class: "rt-events-num", text: "—" });
          const badge = h("span", { class: "rt-badge rt-badge--ok rt-events-best-badge", text: "Best", hidden: true });
          const removeBtn = h("button", {
            type: "button",
            class: "rt-btn rt-btn--ghost rt-btn--danger rt-events-mini",
            text: "Remove",
          });
          const row = h(
            "tr",
            {},
            h("td", { class: "rt-events-cell-action" }, labelInput, badge),
            h("td", {}, pointsInput),
            h("td", {}, costInput),
            ratio,
            units,
            spend,
            h("td", { class: "rt-events-cell-actions" }, removeBtn)
          );

          labelInput.addEventListener("input", () => {
            action.label = labelInput.value;
            markEdited();
            scheduleSave();
            renderSummary();
          });
          pointsInput.addEventListener("input", () => {
            action.pointsPerUnit = numberValue(pointsInput.value);
            markEdited();
            scheduleSave();
            renderSummary();
          });
          costInput.addEventListener("input", () => {
            action.costRlt = numberValue(costInput.value);
            markEdited();
            scheduleSave();
            renderSummary();
          });
          removeBtn.addEventListener("click", () => {
            state.event.actions = state.event.actions.filter((item) => item.id !== action.id);
            markEdited();
            scheduleSave();
            renderActionRows();
            renderSummary();
          });

          actionRefs.set(action.id, { row, ratio, units, spend, badge, labelInput });
          return row;
        });
        if (rows.length === 0) {
          actionsBody.replaceChildren(
            h(
              "tr",
              {},
              h("td", {
                colspan: "7",
                class: "rt-events-empty",
                text: "No scoring actions yet. Add at least one action with points and RLT cost.",
              })
            )
          );
          return;
        }
        actionsBody.replaceChildren(...rows);
      }

      function renderTierRows() {
        tierRefs.clear();
        const tiers = state.event.tiers;
        const rows = tiers.map((tier) => {
          const levelInput = h("input", {
            type: "number",
            min: "1",
            step: "1",
            value: String(tier.level),
            "aria-label": "Tier level",
          });
          const pointsInput = h("input", {
            type: "number",
            min: "0",
            step: "any",
            value: formatInputNumber(tier.points),
            "aria-label": "Tier points",
          });
          const rewardInput = h("input", {
            type: "text",
            value: tier.reward,
            placeholder: "Reward description",
            "aria-label": "Tier reward",
          });
          const badge = h("span", { class: "rt-badge rt-events-tier-badge", text: "Locked" });
          const useBtn = h("button", {
            type: "button",
            class: "rt-btn rt-btn--ghost rt-events-mini",
            text: "Set target",
          });
          const removeBtn = h("button", {
            type: "button",
            class: "rt-btn rt-btn--ghost rt-btn--danger rt-events-mini",
            text: "Remove",
          });
          const row = h(
            "tr",
            {},
            h("td", { class: "rt-events-cell-level" }, levelInput),
            h("td", { class: "rt-events-cell-points" }, pointsInput),
            h("td", { class: "rt-events-cell-reward" }, rewardInput),
            h("td", { class: "rt-events-cell-status" }, badge),
            h("td", { class: "rt-events-cell-actions" }, useBtn, removeBtn)
          );

          levelInput.addEventListener("input", () => {
            const n = Number(levelInput.value);
            tier.level = Number.isFinite(n) && n >= 1 ? Math.trunc(n) : 1;
            markEdited();
            scheduleSave();
            renderSummary();
          });
          pointsInput.addEventListener("input", () => {
            tier.points = numberValue(pointsInput.value);
            markEdited();
            scheduleSave();
            renderSummary();
          });
          rewardInput.addEventListener("input", () => {
            tier.reward = rewardInput.value;
            markEdited();
            scheduleSave();
            renderSummary();
          });
          useBtn.addEventListener("click", () => {
            state.event.targetPoints = tier.points;
            targetInput.value = formatInputNumber(tier.points);
            markEdited();
            scheduleSave();
            renderSummary();
          });
          removeBtn.addEventListener("click", () => {
            state.event.tiers = state.event.tiers.filter((item) => item.id !== tier.id);
            markEdited();
            scheduleSave();
            renderTierRows();
            renderSummary();
          });

          tierRefs.set(tier.id, { row, badge });
          return row;
        });
        if (rows.length === 0) {
          tiersBody.replaceChildren(
            h(
              "tr",
              {},
              h("td", {
                colspan: "5",
                class: "rt-events-empty",
                text: "No reward tiers yet. Add tiers to track rewards and target points.",
              })
            )
          );
        } else {
          tiersBody.replaceChildren(...rows);
        }
      }

      function renderHistory() {
        const history = state.history || [];
        const summary = logic.summarizeHistory(history);
        historySummaryEl.textContent = history.length
          ? `${summary.count} saved · ${summary.completed} completed target${summary.completed === 1 ? "" : "s"} · ${logic.formatPoints(summary.totalPoints)} pts tracked`
          : "No archived events yet. Use “Archive snapshot” to save the current event.";
        clearHistoryBtn.disabled = history.length === 0;
        if (history.length === 0) {
          historyListEl.replaceChildren();
          return;
        }
        const items = history.map((item) => {
          const archivedEpoch = logic.toEpoch(item.archivedAt);
          const endEpoch = logic.toEpoch(item.endAt);
          const detailParts = [
            `${logic.formatPoints(item.currentPoints)} / ${logic.formatPoints(item.targetPoints)} pts`,
            item.tiersTotal ? `${item.reachedCount}/${item.tiersTotal} tiers reached` : null,
            item.estimatedSpend !== null ? `est. ${logic.formatRlt(item.estimatedSpend)}` : null,
          ].filter(Boolean);
          const dateLine =
            (endEpoch !== null ? `Ends ${formatDateTime(endEpoch)}` : "No end date") +
            (archivedEpoch !== null ? ` · Archived ${formatDateTime(archivedEpoch)}` : " · Archived");
          const deleteBtn = h("button", {
            type: "button",
            class: "rt-btn rt-btn--ghost rt-btn--danger rt-events-mini",
            text: "Delete",
          });
          deleteBtn.addEventListener("click", () => {
            state.history = logic.removeHistoryEntry(state.history, item.id);
            scheduleSave();
            renderHistory();
            setStatus(statusEl, `Deleted snapshot “${item.name}”.`, "info");
          });
          return h(
            "article",
            { class: "rt-events-history-item" },
            h(
              "div",
              { class: "rt-events-history-item__head" },
              h(
                "div",
                { class: "rt-events-history-item__title" },
                h("strong", { text: item.name }),
                h("span", {
                  class: `rt-badge ${item.completed ? "rt-badge--ok" : ""}`,
                  text: item.completed ? "Target reached" : "Archived",
                })
              ),
              deleteBtn
            ),
            h("div", { class: "rt-events-history-item__meta", text: dateLine }),
            h("div", { class: "rt-events-history-item__meta", text: detailParts.join(" · ") }),
            h("div", { class: "rt-events-history-item__rewards", text: `Rewards: ${item.rewardsSummary}` })
          );
        });
        historyListEl.replaceChildren(...items);
      }

      function renderAll() {
        syncFormFromState();
        renderActionRows();
        renderTierRows();
        renderHistory();
        renderNotice();
        renderSummary();
      }

      function updateCountdown() {
        const countdown = logic.computeCountdown(state.event.endAt, Date.now());
        countdownCard.value.textContent = countdown.text;
        countdownCard.card.classList.toggle("is-expired", countdown.expired);
        countdownCard.card.classList.toggle("is-ok", countdown.valid && !countdown.expired);
        if (previousExpired !== null && previousExpired !== countdown.expired) {
          renderSummary();
        }
        previousExpired = countdown.expired;
      }

      /* ----------------------------- Persistence ------------------------ */

      function persistNow() {
        if (unmounted) return;
        const payload = {
          version: logic.STATE_VERSION,
          event: state.event,
          history: state.history,
          updatedAt: Date.now(),
        };
        state.version = logic.STATE_VERSION;
        let json = "";
        try {
          json = JSON.stringify(payload);
        } catch (_error) {
          json = "";
        }
        lastSavedJson = json;
        pendingWrite = true;
        if (api && typeof api.storageSet === "function") {
          Promise.resolve()
            .then(() => api.storageSet({ [storageKey]: payload }))
            .catch(() => {})
            .finally(() => {
              pendingWrite = false;
            });
        } else {
          try {
            if (win.localStorage) win.localStorage.setItem(storageKey, json);
          } catch (_error) {
            /* ignore storage errors */
          }
          pendingWrite = false;
        }
      }

      function scheduleSave() {
        if (loading || unmounted) return;
        if (saveTimer) win.clearTimeout(saveTimer);
        saveTimer = win.setTimeout(() => {
          saveTimer = null;
          persistNow();
        }, 250);
      }

      async function loadFromStorage() {
        let raw = null;
        if (api && typeof api.storageGet === "function") {
          try {
            const stored = await api.storageGet([storageKey]);
            if (stored && stored[storageKey] != null) raw = stored[storageKey];
          } catch (_error) {
            /* fall back to localStorage */
          }
        }
        if (raw == null) {
          try {
            const text = win.localStorage ? win.localStorage.getItem(storageKey) : null;
            if (text) raw = JSON.parse(text);
          } catch (_error) {
            // Ignore unreadable localStorage fallback.
          }
        }
        if (unmounted) return;
        if (raw && typeof raw === "object") {
          state = logic.normalizeState(raw, Date.now());
          try {
            lastSavedJson = JSON.stringify(raw);
          } catch (_error) {
            lastSavedJson = "";
          }
        } else {
          state = logic.createDefaultState(Date.now());
        }
        loading = false;
        renderAll();
        if (raw == null) persistNow();
      }

      function onStorageChange(changes) {
        if (unmounted || !changes) return;
        const change = changes[storageKey];
        if (!change || change.newValue == null) return;
        if (pendingWrite) return;
        let incomingJson = "";
        try {
          incomingJson = JSON.stringify(change.newValue);
        } catch (_error) {
          return;
        }
        if (incomingJson === lastSavedJson) return;
        state = logic.normalizeState(change.newValue, Date.now());
        lastSavedJson = incomingJson;
        renderAll();
      }

      /* ----------------------------- Form events ------------------------ */

      nameInput.addEventListener("input", () => {
        state.event.name = nameInput.value;
        markEdited();
        scheduleSave();
        renderSummary();
      });

      function onEndChange() {
        const ms = parseLocalInput(endInput.value);
        if (ms !== null) state.event.endAt = new Date(ms).toISOString();
        markEdited();
        scheduleSave();
        renderSummary();
      }
      endInput.addEventListener("input", onEndChange);
      endInput.addEventListener("change", onEndChange);

      currentInput.addEventListener("input", () => {
        state.event.currentPoints = numberValue(currentInput.value);
        markEdited();
        scheduleSave();
        renderSummary();
      });
      targetInput.addEventListener("input", () => {
        state.event.targetPoints = numberValue(targetInput.value);
        markEdited();
        scheduleSave();
        renderSummary();
      });
      budgetInput.addEventListener("input", () => {
        state.event.budgetRlt = numberValue(budgetInput.value);
        markEdited();
        scheduleSave();
        renderSummary();
      });
      overrideInput.addEventListener("input", () => {
        state.event.pointsPerRltOverride = numberValue(overrideInput.value);
        markEdited();
        scheduleSave();
        renderSummary();
      });
      targetTierSelect.addEventListener("change", () => {
        const tier = state.event.tiers.find((item) => item.id === targetTierSelect.value);
        if (!tier) return;
        state.event.targetPoints = tier.points;
        targetInput.value = formatInputNumber(tier.points);
        markEdited();
        scheduleSave();
        renderSummary();
      });

      addActionBtn.addEventListener("click", () => {
        const action = {
          id: logic.makeId("action"),
          label: "",
          pointsPerUnit: 0,
          costRlt: 1,
        };
        state.event.actions.push(action);
        markEdited();
        scheduleSave();
        renderActionRows();
        renderSummary();
        const refs = actionRefs.get(action.id);
        if (refs && refs.labelInput) refs.labelInput.focus();
      });

      addTierBtn.addEventListener("click", () => {
        const nextLevel = state.event.tiers.reduce((max, tier) => Math.max(max, tier.level || 0), 0) + 1;
        const lastPoints = state.event.tiers.reduce((max, tier) => Math.max(max, tier.points || 0), 0);
        const tier = {
          id: logic.makeId("tier"),
          level: nextLevel,
          points: lastPoints > 0 ? lastPoints + 1000 : 1000,
          reward: "",
        };
        state.event.tiers.push(tier);
        markEdited();
        scheduleSave();
        renderTierRows();
        renderSummary();
      });

      archiveBtn.addEventListener("click", () => {
        const result = logic.archiveEvent(state, Date.now());
        state = result.state;
        persistNow();
        renderHistory();
        renderSummary();
        setStatus(
          statusEl,
          `Archived snapshot “${result.snapshot.name}” (${logic.formatPoints(result.snapshot.currentPoints)} pts, ${result.snapshot.reachedCount}/${result.snapshot.tiersTotal} tiers).`,
          "ok"
        );
      });

      resetBtn.addEventListener("click", () => {
        const confirmed =
          typeof win.confirm === "function"
            ? win.confirm("Reset the active event to the editable example template? Saved history is kept.")
            : true;
        if (!confirmed) return;
        const history = state.history;
        state = { ...logic.createDefaultState(Date.now()), history };
        persistNow();
        renderAll();
        setStatus(statusEl, "Active event reset to the example template. History kept.", "info");
      });

      clearHistoryBtn.addEventListener("click", () => {
        if (!state.history.length) return;
        const confirmed =
          typeof win.confirm === "function" ? win.confirm(`Delete all ${state.history.length} saved event snapshots?`) : true;
        if (!confirmed) return;
        state.history = logic.clearHistory();
        persistNow();
        renderHistory();
        setStatus(statusEl, "History cleared.", "info");
      });

      /* ----------------------------- Lifecycle -------------------------- */

      function startTicker() {
        stopTicker();
        tickTimer = win.setInterval(() => {
          if (!active || unmounted) return;
          updateCountdown();
        }, 1000);
      }

      function stopTicker() {
        if (tickTimer) {
          win.clearInterval(tickTimer);
          tickTimer = null;
        }
      }

      function onActivate() {
        if (unmounted) return;
        active = true;
        renderSummary();
        startTicker();
      }

      function onDeactivate() {
        active = false;
        stopTicker();
      }

      function unmount() {
        active = false;
        stopTicker();
        if (saveTimer) {
          win.clearTimeout(saveTimer);
          saveTimer = null;
          persistNow();
        }
        unmounted = true;
        actionRefs.clear();
        tierRefs.clear();
      }

      renderAll();
      loadFromStorage();

      return { onActivate, onDeactivate, onStorageChange, unmount };
    },
  });
})();
