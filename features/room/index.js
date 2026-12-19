/*
 * Rollertools feature: room tab (Manual room / rack planner).
 * Registers a hub tab through RollertoolsTabs.registerTab.
 *
 * Uses the cached catalog (via IndexedDB cache or the existing catalog
 * endpoint through ctx.api) and keeps the plan in storage.local key
 * `roomPlanner`. All UI is scoped under #rollertools-page via style.css.
 */
(function () {
  "use strict";
  const registry = globalThis.RollertoolsTabs;
  if (!registry || typeof registry.registerTab !== "function") return;
  const ui = globalThis.RollertoolsUI;
  const logic = globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.room;
  if (!logic) return;

  const STORAGE_KEY = "roomPlanner";
  const CATALOG_DB = "rollertools";
  const CATALOG_STORE = "catalog";
  const CATALOG_KEY = "current";

  function readCachedCatalogItems() {
    return new Promise((resolve) => {
      if (typeof indexedDB === "undefined") {
        resolve(null);
        return;
      }
      let request;
      try {
        request = indexedDB.open(CATALOG_DB, 1);
      } catch (_error) {
        resolve(null);
        return;
      }
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          if (db && db.objectStoreNames && !db.objectStoreNames.contains(CATALOG_STORE)) {
            db.createObjectStore(CATALOG_STORE);
          }
        } catch (_error) {
          /* ignore */
        }
      };
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
      request.onsuccess = () => {
        const db = request.result;
        let settled = false;
        const done = (value) => {
          if (settled) return;
          settled = true;
          try {
            db.close();
          } catch (_error) {
            /* ignore */
          }
          resolve(value);
        };
        try {
          if (!db.objectStoreNames || !db.objectStoreNames.contains(CATALOG_STORE)) {
            done(null);
            return;
          }
          const tx = db.transaction(CATALOG_STORE, "readonly");
          const getReq = tx.objectStore(CATALOG_STORE).get(CATALOG_KEY);
          getReq.onsuccess = () => {
            const value = getReq.result;
            done(value && Array.isArray(value.items) ? value.items : null);
          };
          getReq.onerror = () => done(null);
          tx.onerror = () => done(null);
          tx.onabort = () => done(null);
        } catch (_error) {
          done(null);
        }
      };
    });
  }

  registry.registerTab({
    id: "room",
    label: "Room",
    order: 60,
    create(panel, ctx) {
      const h = ctx.h || ui.h;
      const core = ctx.core || {};
      const storage = ctx.api || {};

      let plan = logic.defaultPlan();
      let lastSavedJson = logic.serializePlan(plan);
      let unmounted = false;

      let catalogMiners = [];
      let catalogLoading = false;
      let catalogError = "";
      let catalogSeq = 0;

      let searchQuery = "";
      let importText = "";

      let statsStatus = { text: "", kind: "" };
      let layoutStatus = { text: "", kind: "" };
      let minerStatus = { text: "", kind: "" };
      let dataStatus = { text: "", kind: "" };
      let catalogNoteEl = null;
      let resultsEl = null;

      /* ---------------------------- formatting --------------------------- */

      function formatPh(value) {
        const n = Number(value);
        if (!Number.isFinite(n) || n < 0) return "—";
        if (typeof core.formatPowerPh === "function") return core.formatPowerPh(n);
        if (n === 0) return "0 PH";
        return `${Number(n.toPrecision(4))} PH`;
      }

      function formatPercent(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return "0%";
        return `${Number(n.toFixed(2))}%`;
      }

      function formatRlt(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return "—";
        if (typeof core.formatRlt === "function") return core.formatRlt(n);
        return `${Number(n.toPrecision(5))} RLT`;
      }

      function formatRltPerPh(value) {
        const n = Number(value);
        if (!Number.isFinite(n) || value === null) return "—";
        if (typeof core.formatRatio === "function") return core.formatRatio(n, "ph");
        return `${Number(n.toPrecision(5))} RLT/PH`;
      }

      function itemPowerPh(item) {
        const ph = Number(item && item.powerPh);
        if (Number.isFinite(ph) && item.powerPh !== null && item.powerPh !== "") return ph;
        const power = Number(item && item.power);
        if (Number.isFinite(power)) return power / 1000000;
        return 0;
      }

      function setObj(target, text, kind) {
        target.text = text || "";
        target.kind = kind || "";
        return target;
      }

      function statusClass(state) {
        return `rt-inline-status${state && state.kind ? ` is-${state.kind}` : ""}`;
      }

      function buildStatus(state) {
        return h("p", { class: statusClass(state), "aria-live": "polite", text: state ? state.text : "" });
      }

      function rackNameById(planRef, rackId) {
        const rack = logic.findRack(planRef, rackId);
        return rack ? rack.name : "rack";
      }

      /* ----------------------------- storage ----------------------------- */

      function persistPlan() {
        if (unmounted) return;
        plan = logic.normalizePlan(plan);
        lastSavedJson = logic.serializePlan(plan);
        if (typeof storage.storageSet !== "function") return;
        let payload;
        try {
          payload = JSON.parse(JSON.stringify(plan));
        } catch (_error) {
          payload = plan;
        }
        Promise.resolve(storage.storageSet({ [STORAGE_KEY]: payload })).catch((error) => {
          if (unmounted) return;
          setObj(dataStatus, `Storage save failed: ${(error && error.message) || error}`, "error");
          render();
        });
      }

      function handleStorageChange(changes) {
        if (unmounted || !changes || !Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) return;
        const change = changes[STORAGE_KEY] || {};
        const incoming = change.newValue === undefined ? logic.defaultPlan() : logic.normalizePlan(change.newValue);
        const incomingJson = logic.serializePlan(incoming);
        if (incomingJson === lastSavedJson) return;
        plan = incoming;
        lastSavedJson = incomingJson;
        render();
      }

      async function loadStoredPlan() {
        if (typeof storage.storageGet !== "function") {
          render();
          return;
        }
        let raw = null;
        try {
          const stored = await storage.storageGet(STORAGE_KEY);
          raw = stored ? stored[STORAGE_KEY] : null;
        } catch (_error) {
          raw = null;
        }
        if (unmounted) return;
        if (raw !== null && raw !== undefined) {
          plan = logic.normalizePlan(raw);
        }
        lastSavedJson = logic.serializePlan(plan);
        render();
      }

      /* ----------------------------- catalog ----------------------------- */

      function catalogState() {
        try {
          if (ctx.catalog && typeof ctx.catalog.getState === "function") return ctx.catalog.getState() || {};
        } catch (_error) {
          /* ignore */
        }
        return {};
      }

      async function loadCatalogItems() {
        const seq = ++catalogSeq;
        const state = catalogState();
        catalogLoading = true;
        catalogError = "";
        updateCatalogNote();
        renderSearchResults();

        let items = null;
        if (ctx.catalog && typeof ctx.catalog.listItems === "function") {
          try {
            const listed = ctx.catalog.listItems();
            if (Array.isArray(listed) && listed.length) items = listed;
          } catch (_error) {
            /* fall back to cache */
          }
        }
        if (!items || !items.length) items = await readCachedCatalogItems();
        if (unmounted || seq !== catalogSeq) return;

        if ((!items || !items.length) && state.loaded && typeof storage.api === "function") {
          try {
            const res = await storage.api("/api/v1/catalog", { timeoutMs: 60000 });
            if (unmounted || seq !== catalogSeq) return;
            if (res && res.ok && res.data) {
              let payload = null;
              if (ctx.catalog && typeof ctx.catalog.parseCatalogPayload === "function") {
                payload = ctx.catalog.parseCatalogPayload(res.data);
              }
              if (payload && Array.isArray(payload.items)) items = payload.items;
            } else if (res && res.error) {
              catalogError = res.error;
            }
          } catch (error) {
            catalogError = (error && error.message) || String(error);
          }
        }
        if (unmounted || seq !== catalogSeq) return;
        catalogMiners = items ? logic.catalogMinerItems(items) : [];
        catalogLoading = false;
        updateCatalogNote();
        renderSearchResults();
      }

      function updateCatalogNote() {
        if (!catalogNoteEl) return;
        const state = catalogState();
        let text;
        if (catalogLoading) {
          text = "Loading cached catalog…";
        } else if (catalogMiners.length > 0) {
          text = `Cached catalog ready: ${catalogMiners.length} miner variant(s). Only plan layout is stored — miner stats are saved snapshots.`;
        } else if (catalogError) {
          text = `Catalog unavailable: ${catalogError}. You can still edit, import or reset your saved plan.`;
        } else if (!state.loaded) {
          text = "Catalog is not loaded yet. Miner search will fill in as soon as the cached catalog is available.";
        } else {
          text = "No miner items found in the cached catalog yet.";
        }
        catalogNoteEl.textContent = text;
      }

      function addCatalogMiner(item) {
        const miner = logic.itemToMiner(item);
        const result = logic.addMiner(plan, plan.selectedRackId, miner);
        if (!result.ok) {
          setObj(minerStatus, result.error, "error");
          render();
          return;
        }
        const rackName = rackNameById(result.plan, result.rackId);
        plan = result.plan;
        setObj(minerStatus, `Added ${result.miner.name} to ${rackName}.`, "ok");
        persistPlan();
        render();
      }

      function renderSearchResults() {
        if (!resultsEl) return;
        const children = [];
        if (catalogMiners.length === 0) {
          children.push(
            h("p", {
              class: "rt-note",
              text: catalogLoading ? "Loading miners…" : "No catalog miners available to add yet.",
            })
          );
          resultsEl.replaceChildren(...children);
          return;
        }
        const matched = logic.filterMiners(catalogMiners, searchQuery, logic.MINER_SEARCH_LIMIT);
        children.push(
          h("p", {
            class: "rt-note rt-room__result-count",
            text: searchQuery.trim()
              ? `${matched.length} match(es) shown for “${searchQuery.trim()}” (capped at ${logic.MINER_SEARCH_LIMIT}).`
              : `${matched.length} of ${catalogMiners.length} miner variant(s) shown (capped at ${logic.MINER_SEARCH_LIMIT}). Type to search.`,
          })
        );
        if (matched.length === 0) {
          children.push(h("p", { class: "rt-note", text: "No miners match that search." }));
          resultsEl.replaceChildren(...children);
          return;
        }
        const list = h("div", { class: "rt-room__results" });
        for (const item of matched) {
          const width = logic.minerWidth(item.width);
          const level = item.level !== null && item.level !== undefined && item.level !== "" ? `Lv ${item.level}` : "Lv ?";
          const rarity = item.rarity || "Unknown rarity";
          const row = h(
            "div",
            { class: "rt-room__result" },
            h("div", { class: "rt-room__result-main" },
              h("div", { class: "rt-room__result-name", text: item.name || "Miner" }),
              h("div", {
                class: "rt-room__result-meta",
                text: `${level} · ${rarity} · ${formatPh(itemPowerPh(item))} raw · +${formatPercent(item.bonusPercent)} bonus · ${width} cell(s)`,
              })
            ),
            h("button", {
              type: "button",
              class: "rt-btn rt-btn--ghost rt-room__small-btn",
              text: "Add",
              onclick: () => addCatalogMiner(item),
            })
          );
          list.appendChild(row);
        }
        children.push(list);
        resultsEl.replaceChildren(...children);
      }

      /* ------------------------------ actions ---------------------------- */

      function applyPlanResult(result, okText, statusTarget) {
        if (!result.ok) {
          setObj(statusTarget, result.error || "Action failed.", "error");
          render();
          return false;
        }
        plan = result.plan;
        if (okText) setObj(statusTarget, okText, "ok");
        persistPlan();
        render();
        return true;
      }

      function addRackAction() {
        applyPlanResult(logic.addRack(plan, {}), "Rack added.", layoutStatus);
      }

      function selectRackAction(rackId) {
        const result = logic.setSelectedRack(plan, rackId);
        if (!result.ok) {
          setObj(layoutStatus, result.error, "error");
          render();
          return;
        }
        plan = result.plan;
        persistPlan();
        render();
      }

      function updateRackAction(rackId, patch) {
        const result = logic.updateRack(plan, rackId, patch);
        if (!result.ok) {
          setObj(layoutStatus, result.error, "error");
          render();
          return;
        }
        plan = result.plan;
        persistPlan();
        render();
      }

      function duplicateRackAction(rackId) {
        applyPlanResult(logic.duplicateRack(plan, rackId), "Rack duplicated.", layoutStatus);
      }

      function removeRackAction(rackId) {
        applyPlanResult(logic.removeRack(plan, rackId), "Rack removed.", layoutStatus);
      }

      function clearRackAction(rackId) {
        applyPlanResult(logic.clearRack(plan, rackId), "Rack cleared.", layoutStatus);
      }

      function removeMinerAction(rackId, minerUid) {
        applyPlanResult(logic.removeMiner(plan, rackId, minerUid), "Miner removed.", layoutStatus);
      }

      function moveMinerAction(fromRackId, minerUid, toRackId) {
        applyPlanResult(
          logic.moveMiner(plan, fromRackId, minerUid, toRackId),
          `Miner moved to ${rackNameById(plan, toRackId)}.`,
          layoutStatus
        );
      }

      function budgetAction(rawValue) {
        const trimmed = String(rawValue === undefined || rawValue === null ? "" : rawValue).trim();
        const result = logic.setBudget(plan, trimmed === "" ? null : trimmed);
        if (!result.ok) {
          setObj(statsStatus, result.error, "error");
          render();
          return;
        }
        plan = result.plan;
        setObj(
          statsStatus,
          trimmed === "" ? "Budget cleared." : `Budget set to ${formatRlt(plan.budgetRlt)}.`,
          "ok"
        );
        persistPlan();
        render();
      }

      function snapshotBaselineAction() {
        plan = logic.snapshotBaseline(plan);
        setObj(statsStatus, "Baseline snapshot stored.", "ok");
        persistPlan();
        render();
      }

      function clearBaselineAction() {
        plan = logic.clearBaseline(plan);
        setObj(statsStatus, "Baseline cleared.", "ok");
        persistPlan();
        render();
      }

      function saveNowAction() {
        persistPlan();
        setObj(dataStatus, "Plan saved to extension storage.", "ok");
        render();
      }

      function resetPlanAction() {
        let confirmed = true;
        try {
          if (typeof window !== "undefined" && typeof window.confirm === "function") {
            confirmed = window.confirm("Reset the room plan to a single empty rack?");
          }
        } catch (_error) {
          confirmed = true;
        }
        if (!confirmed) return;
        plan = logic.defaultPlan();
        setObj(layoutStatus, "Plan reset to default.", "ok");
        setObj(minerStatus, "", "");
        setObj(statsStatus, "", "");
        setObj(dataStatus, "Plan reset to default.", "ok");
        persistPlan();
        render();
      }

      function copyExportAction() {
        const text = logic.serializePlan(plan);
        const fallbackCopy = () => {
          try {
            const area = document.createElement("textarea");
            area.value = text;
            area.setAttribute("readonly", "");
            area.style.position = "fixed";
            area.style.opacity = "0";
            document.body.appendChild(area);
            area.select();
            const ok = document.execCommand("copy");
            area.remove();
            return ok;
          } catch (_error) {
            return false;
          }
        };
        const finish = (ok) => {
          setObj(
            dataStatus,
            ok ? "Plan JSON copied to clipboard." : "Could not copy automatically — select the export text and copy it manually.",
            ok ? "ok" : "error"
          );
          render();
        };
        try {
          if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
            navigator.clipboard.writeText(text).then(
              () => finish(true),
              () => finish(fallbackCopy())
            );
            return;
          }
        } catch (_error) {
          /* fall through to execCommand */
        }
        finish(fallbackCopy());
      }

      function downloadExportAction() {
        try {
          const blob = new Blob([logic.serializePlan(plan)], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = "rollertools-room-plan.json";
          link.rel = "noopener";
          document.body.appendChild(link);
          link.click();
          link.remove();
          setTimeout(() => {
            try {
              URL.revokeObjectURL(url);
            } catch (_error) {
              /* ignore */
            }
          }, 1000);
          setObj(dataStatus, "Download started: rollertools-room-plan.json", "ok");
        } catch (error) {
          setObj(dataStatus, `Download failed: ${(error && error.message) || error}`, "error");
        }
        render();
      }

      function importJsonAction() {
        const result = logic.deserializePlan(importText);
        if (!result.ok) {
          setObj(dataStatus, result.error, "error");
          render();
          return;
        }
        plan = result.plan;
        importText = "";
        const extra = result.warnings && result.warnings.length ? ` (${result.warnings[0]})` : "";
        setObj(dataStatus, `Plan imported.${extra}`, "ok");
        setObj(layoutStatus, "", "");
        setObj(minerStatus, "", "");
        setObj(statsStatus, "", "");
        persistPlan();
        render();
      }

      /* ------------------------------ render ----------------------------- */

      function statusCard(title, value, note) {
        return h(
          "div",
          { class: "rt-status-card rt-room__stat-card" },
          h("h3", { text: title }),
          h("p", { class: "rt-status-value rt-room__stat-value", text: value }),
          h("p", { class: "rt-note rt-room__stat-note", text: note })
        );
      }

      function buildComparison(comparison) {
        const rows = [
          ["Effective power (estimate)", formatPh(comparison.current.effectivePowerPh), formatPh(comparison.baseline.effectivePowerPh), `${comparison.delta.effectivePowerPh >= 0 ? "+" : ""}${formatPh(Math.abs(comparison.delta.effectivePowerPh))}${comparison.delta.effectivePowerPh < 0 ? " lower" : ""}`],
          ["Raw power", formatPh(comparison.current.rawPowerPh), formatPh(comparison.baseline.rawPowerPh), `${comparison.delta.rawPowerPh >= 0 ? "+" : ""}${formatPh(Math.abs(comparison.delta.rawPowerPh))}${comparison.delta.rawPowerPh < 0 ? " lower" : ""}`],
          ["Cells used", `${comparison.current.cellsUsed} / ${comparison.current.capacity}`, `${comparison.baseline.cellsUsed} / ${comparison.baseline.capacity}`, `${comparison.delta.cellsUsed >= 0 ? "+" : ""}${comparison.delta.cellsUsed}`],
          ["Miners", String(comparison.current.minerCount), String(comparison.baseline.minerCount), `${comparison.delta.minerCount >= 0 ? "+" : ""}${comparison.delta.minerCount}`],
          ["Miner bonus sum", `+${formatPercent(comparison.current.minerBonusSumPercent)}`, `+${formatPercent(comparison.baseline.minerBonusSumPercent)}`, `${comparison.delta.minerBonusSumPercent >= 0 ? "+" : ""}${formatPercent(comparison.delta.minerBonusSumPercent)}`],
          ["Effective PH / cell", formatPh(comparison.current.effectivePowerPerCell), formatPh(comparison.baseline.effectivePowerPerCell), null],
        ];
        const tbody = h("tbody");
        for (const [label, currentText, baselineText, deltaText] of rows) {
          tbody.appendChild(
            h(
              "tr",
              null,
              h("th", { scope: "row", text: label }),
              h("td", { text: currentText }),
              h("td", { text: baselineText }),
              h("td", { text: deltaText !== null ? deltaText : "" })
            )
          );
        }
        let savedLabel = "Baseline saved";
        if (comparison.savedAt) {
          try {
            savedLabel = `Baseline saved ${new Date(comparison.savedAt).toLocaleString()}`;
          } catch (_error) {
            /* keep fallback label */
          }
        }
        return h(
          "div",
          { class: "rt-room__compare-wrap" },
          h("p", { class: "rt-note", text: `${savedLabel}. Current vs baseline (planning estimate).` }),
          h(
            "table",
            { class: "rt-room__compare" },
            h(
              "thead",
              null,
              h("tr", null, h("th", { scope: "col", text: "Metric" }), h("th", { scope: "col", text: "Current" }), h("th", { scope: "col", text: "Baseline" }), h("th", { scope: "col", text: "Delta" }))
            ),
            tbody
          )
        );
      }

      function renderRackCard(rack, rackIndex, stats) {
        const isSelected = plan.selectedRackId === rack.id;
        const rs = stats.racks[rackIndex] || logic.computeRackStats(rack);
        const idBase = `rt-room-rack-${rackIndex}`;

        const nameInput = h("input", {
          id: `${idBase}-name`,
          type: "text",
          value: rack.name,
          maxlength: "60",
          onchange: (event) => updateRackAction(rack.id, { name: event.target.value }),
        });

        const presetSelect = h("select", {
          id: `${idBase}-preset`,
          onchange: (event) => updateRackAction(rack.id, { presetId: event.target.value }),
        });
        for (const preset of logic.RACK_PRESETS) {
          const option = h("option", { value: preset.id, text: preset.label });
          if (preset.id === rack.presetId) option.selected = true;
          presetSelect.appendChild(option);
        }

        const bonusInput = h("input", {
          id: `${idBase}-bonus`,
          type: "number",
          min: "0",
          step: "0.1",
          value: String(rack.bonusPercent),
          onchange: (event) => updateRackAction(rack.id, { bonusPercent: event.target.value }),
        });

        const capacityInput = h("input", {
          id: `${idBase}-capacity`,
          type: "number",
          min: String(logic.MIN_RACK_CAPACITY),
          max: String(logic.MAX_RACK_CAPACITY),
          step: "1",
          value: String(rack.capacity),
          onchange: (event) => updateRackAction(rack.id, { capacity: event.target.value }),
        });

        const head = h(
          "div",
          { class: "rt-room__rack-head" },
          h(
            "div",
            { class: "rt-room__rack-title" },
            isSelected ? h("span", { class: "rt-pill", text: "Add target" }) : null,
            h("strong", { text: rack.name })
          ),
          h(
            "div",
            { class: "rt-form__actions rt-room__rack-actions" },
            !isSelected
              ? h("button", {
                  type: "button",
                  class: "rt-btn rt-btn--ghost rt-room__small-btn",
                  text: "Use for adding",
                  onclick: () => selectRackAction(rack.id),
                })
              : null,
            h("button", {
              type: "button",
              class: "rt-btn rt-btn--ghost rt-room__small-btn",
              text: "Duplicate",
              onclick: () => duplicateRackAction(rack.id),
            }),
            h("button", {
              type: "button",
              class: "rt-btn rt-btn--ghost rt-btn--danger rt-room__small-btn",
              text: "Remove",
              onclick: () => removeRackAction(rack.id),
            })
          )
        );

        const form = h(
          "div",
          { class: "rt-form rt-room__rack-form" },
          h("div", { class: "rt-field" }, h("label", { for: `${idBase}-name`, text: "Rack name" }), nameInput),
          h("div", { class: "rt-field" }, h("label", { for: `${idBase}-preset`, text: "Rack preset (assumed, editable)" }), presetSelect),
          h("div", { class: "rt-field" }, h("label", { for: `${idBase}-bonus`, text: "Rack bonus %" }), bonusInput),
          h(
            "div",
            { class: "rt-field" },
            h("label", { for: `${idBase}-capacity`, text: `Capacity (${logic.MIN_RACK_CAPACITY}–${logic.MAX_RACK_CAPACITY} cells)` }),
            capacityInput
          )
        );

        const statsLine = h(
          "p",
          { class: "rt-room__rack-stats" },
          h("span", { class: "rt-badge", text: `${rs.minerCount} miner(s)` }),
          h("span", { text: `Raw ${formatPh(rs.rawPowerPh)}` }),
          h("span", { text: `Miner bonus sum +${formatPercent(rs.minerBonusSumPercent)}` }),
          h("span", { text: `Rack bonus +${formatPercent(rs.rackBonusPercent)}` }),
          h("span", { text: `Effective ${formatPh(rs.effectivePowerPh)}` }),
          h("span", { text: `Cells ${rs.cellsUsed}/${rs.capacity} (${rs.cellsFree} free)` }),
          h("span", { text: `${formatPh(rs.effectivePowerPerCell)} effective/cell` })
        );

        const cardChildren = [head, form, statsLine];
        if (rs.overCapacity) {
          cardChildren.push(
            h("p", {
              class: "rt-inline-status is-error",
              text: `Over capacity: ${rs.cellsUsed} cells used of ${rs.capacity}. Reduce miners or raise capacity.`,
            })
          );
        }

        if (rack.miners.length === 0) {
          cardChildren.push(h("p", { class: "rt-note rt-room__empty", text: "No miners placed in this rack yet." }));
        } else {
          const minerList = h("div", { class: "rt-room__miners" });
          for (const miner of rack.miners) {
            const imgUrl = typeof ctx.safeHttpUrl === "function" ? ctx.safeHttpUrl(miner.imageUrl) : null;
            const levelLabel = miner.level !== null && miner.level !== undefined ? `Lv ${miner.level}` : "Lv ?";
            const otherRacks = plan.racks.filter((other) => other.id !== rack.id);
            const moveSelect = h("select", {
              class: "rt-room__move",
              "aria-label": `Move ${miner.name} to another rack`,
              onchange: (event) => {
                const targetId = event.target.value;
                if (!targetId) return;
                moveMinerAction(rack.id, miner.uid, targetId);
              },
            });
            moveSelect.appendChild(h("option", { value: "", text: otherRacks.length ? "Move to…" : "No other rack" }));
            for (const other of otherRacks) {
              const free = other.capacity - logic.rackUsedCells(other);
              moveSelect.appendChild(h("option", { value: other.id, text: `${other.name} (${free} free)` }));
            }
            if (otherRacks.length === 0) moveSelect.disabled = true;

            const rowChildren = [];
            if (imgUrl) {
              rowChildren.push(h("img", { class: "rt-room__miner-icon", src: imgUrl, alt: "", loading: "lazy" }));
            }
            rowChildren.push(
              h(
                "div",
                { class: "rt-room__miner-main" },
                h("div", { class: "rt-room__miner-name", text: miner.name }),
                h("div", {
                  class: "rt-room__miner-meta",
                  text: `${levelLabel} · ${miner.rarity || "Unknown rarity"} · ${formatPh(miner.powerPh)} raw · +${formatPercent(miner.bonusPercent)} bonus · ${miner.width} cell(s)`,
                })
              ),
              moveSelect,
              h("button", {
                type: "button",
                class: "rt-btn rt-btn--ghost rt-btn--danger rt-room__small-btn",
                text: "Remove",
                onclick: () => removeMinerAction(rack.id, miner.uid),
              })
            );
            minerList.appendChild(h("div", { class: "rt-room__miner" }, rowChildren));
          }
          cardChildren.push(minerList);
        }

        cardChildren.push(
          h(
            "div",
            { class: "rt-room__rack-foot" },
            h("button", {
              type: "button",
              class: "rt-btn rt-btn--ghost rt-room__small-btn",
              text: "Clear rack",
              disabled: rack.miners.length === 0,
              onclick: () => clearRackAction(rack.id),
            })
          )
        );

        return h(
          "article",
          { class: `rt-room__rack${isSelected ? " is-selected" : ""}` },
          cardChildren
        );
      }

      function render() {
        if (unmounted) return;
        const stats = logic.computeRoomStats(plan);
        const comparison = logic.compareToBaseline(plan);

        const children = [];

        children.push(
          h(
            "div",
            { class: "rt-panel__head" },
            h(
              "div",
              null,
              h("h2", { text: "Manual room planner" }),
              h("p", {
                class: "rt-panel__sub",
                text: "Plan racks and miners offline with the cached catalog. Every number is an editable planning estimate, stored locally in your extension.",
              })
            ),
            h("span", { class: "rt-pill", text: "Local plan · estimate" })
          )
        );

        children.push(
          h(
            "div",
            { class: "rt-notice rt-room__formula" },
            h("strong", { text: "Formula (estimate): " }),
            "Rack effective PH = raw PH × (1 + sum of miner bonus % / 100) × (1 + rack bonus % / 100). ",
            "Room effective PH = sum of rack effective PH. RLT/PH = optional RLT budget ÷ room effective PH. ",
            "A miner width defaults to 1 cell when missing; rack capacity defaults to 12 cells (allowed 4–24) and rack bonus presets are editable assumptions, not live game data."
          )
        );

        children.push(
          h(
            "div",
            { class: "rt-status-grid rt-room__stats" },
            statusCard("Raw power", formatPh(stats.rawPowerPh), `${stats.minerCount} miner(s) across ${stats.rackCount} rack(s)`),
            statusCard(
              "Effective power (estimate)",
              formatPh(stats.effectivePowerPh),
              `Miner bonus sum +${formatPercent(stats.minerBonusSumPercent)} · Rack bonus sum +${formatPercent(stats.rackBonusSumPercent)}`
            ),
            statusCard(
              "Cells used",
              `${stats.cellsUsed} / ${stats.capacity}`,
              `${stats.cellsFree} free · ${formatPh(stats.effectivePowerPerCell)} effective PH/cell`
            ),
            statusCard(
              "RLT/PH (estimate)",
              stats.rltPerPh !== null ? formatRltPerPh(stats.rltPerPh) : "—",
              stats.budgetRlt === null
                ? "Enter an optional RLT budget below"
                : `Budget ${formatRlt(stats.budgetRlt)} ÷ ${formatPh(stats.effectivePowerPh)}`
            )
          )
        );

        children.push(
          h(
            "div",
            { class: "rt-form rt-room__budget-form" },
            h(
              "div",
              { class: "rt-field" },
              h("label", { for: "rt-room-budget", text: "Optional RLT budget (for RLT/PH)" }),
              h("input", {
                id: "rt-room-budget",
                type: "number",
                min: "0",
                step: "0.01",
                value: plan.budgetRlt !== null ? String(plan.budgetRlt) : "",
                placeholder: "e.g. 25",
                onchange: (event) => budgetAction(event.target.value),
              })
            )
          )
        );
        children.push(buildStatus(statsStatus));

        children.push(
          h(
            "div",
            { class: "rt-room__baseline" },
            h(
              "div",
              { class: "rt-form__actions" },
              h("button", {
                type: "button",
                class: "rt-btn rt-btn--ghost",
                text: plan.baseline ? "Update baseline" : "Store baseline",
                onclick: snapshotBaselineAction,
              }),
              plan.baseline
                ? h("button", {
                    type: "button",
                    class: "rt-btn rt-btn--ghost",
                    text: "Clear baseline",
                    onclick: clearBaselineAction,
                  })
                : null
            ),
            comparison
              ? buildComparison(comparison)
              : h("p", {
                  class: "rt-note rt-room__baseline-note",
                  text: "Store the current layout as a baseline to compare current vs planned effective power and cells.",
                })
          )
        );

        children.push(
          h(
            "div",
            { class: "rt-room__section-head" },
            h(
              "div",
              null,
              h("h3", { text: "Racks & layout" }),
              h("p", {
                class: "rt-note",
                text: "Select an add target rack. Each rack has an editable name, bonus %, preset and capacity (4–24 cells, default 12). Duplicate a rack to plan multiple racks quickly.",
              })
            ),
            h("button", {
              type: "button",
              class: "rt-btn rt-btn--ghost",
              text: "Add rack",
              onclick: addRackAction,
            })
          )
        );
        children.push(buildStatus(layoutStatus));

        for (let i = 0; i < plan.racks.length; i += 1) {
          children.push(renderRackCard(plan.racks[i], i, stats));
        }

        const targetSelect = h("select", {
          id: "rt-room-target-rack",
          onchange: (event) => {
            const result = logic.setSelectedRack(plan, event.target.value);
            if (!result.ok) {
              setObj(minerStatus, result.error, "error");
              render();
              return;
            }
            plan = result.plan;
            persistPlan();
            render();
          },
        });
        for (const rack of plan.racks) {
          const free = rack.capacity - logic.rackUsedCells(rack);
          const option = h("option", {
            value: rack.id,
            text: `${rack.name} — ${Math.max(0, free)} / ${rack.capacity} cells free`,
          });
          if (rack.id === plan.selectedRackId) option.selected = true;
          targetSelect.appendChild(option);
        }

        catalogNoteEl = h("p", { class: "rt-note rt-room__catalog-note" });
        resultsEl = h("div", { class: "rt-room__search-results" });

        children.push(
          h(
            "div",
            { class: "rt-room__add" },
            h("h3", { text: "Add miner from catalog" }),
            catalogNoteEl,
            h(
              "div",
              { class: "rt-form rt-room__add-form" },
              h("div", { class: "rt-field" },
                h("label", { for: "rt-room-target-rack", text: "Place into rack" }),
                targetSelect
              ),
              h("div", { class: "rt-field" },
                h("label", { for: "rt-room-search", text: "Search catalog miners" }),
                h("input", {
                  id: "rt-room-search",
                  type: "text",
                  value: searchQuery,
                  placeholder: "Name, rarity or level (e.g. rare level 2)",
                  oninput: (event) => {
                    searchQuery = event.target.value;
                    renderSearchResults();
                  },
                })
              )
            ),
            resultsEl,
            buildStatus(minerStatus)
          )
        );

        const exportArea = h("textarea", {
          class: "rt-room__json",
          readonly: true,
          rows: "8",
          spellcheck: "false",
          "aria-label": "Exported plan JSON",
        });
        exportArea.value = logic.serializePlan(plan);

        const importArea = h("textarea", {
          class: "rt-room__json",
          rows: "8",
          spellcheck: "false",
          placeholder: "Paste plan JSON here, then click Import JSON",
          "aria-label": "Import plan JSON",
          oninput: (event) => {
            importText = event.target.value;
          },
        });
        importArea.value = importText;

        children.push(
          h(
            "div",
            { class: "rt-room__data" },
            h("h3", { text: "Save, export & import" }),
            h("p", {
              class: "rt-note",
              text: "The plan auto-saves to extension storage (storage.local key roomPlanner). Export JSON for backup/sharing; importing replaces the current plan.",
            }),
            h(
              "div",
              { class: "rt-form__actions rt-room__data-actions" },
              h("button", { type: "button", class: "rt-btn rt-btn--ghost", text: "Save now", onclick: saveNowAction }),
              h("button", { type: "button", class: "rt-btn rt-btn--ghost rt-btn--danger", text: "Reset plan", onclick: resetPlanAction })
            ),
            buildStatus(dataStatus),
            h(
              "div",
              { class: "rt-room__io" },
              h(
                "div",
                { class: "rt-room__io-col" },
                h("label", { class: "rt-room__io-label", text: "Export JSON" }),
                exportArea,
                h(
                  "div",
                  { class: "rt-form__actions" },
                  h("button", { type: "button", class: "rt-btn rt-btn--ghost rt-room__small-btn", text: "Copy JSON", onclick: copyExportAction }),
                  h("button", { type: "button", class: "rt-btn rt-btn--ghost rt-room__small-btn", text: "Download JSON", onclick: downloadExportAction })
                )
              ),
              h(
                "div",
                { class: "rt-room__io-col" },
                h("label", { class: "rt-room__io-label", text: "Import JSON" }),
                importArea,
                h(
                  "div",
                  { class: "rt-form__actions" },
                  h("button", { type: "button", class: "rt-btn rt-btn--ghost rt-room__small-btn", text: "Import JSON", onclick: importJsonAction })
                )
              )
            )
          )
        );

        panel.replaceChildren(...children);
        updateCatalogNote();
        renderSearchResults();
      }

      /* ------------------------------ startup ---------------------------- */

      render();
      loadStoredPlan();
      loadCatalogItems();

      return {
        onActivate() {},
        onDeactivate() {},
        onStorageChange: handleStorageChange,
        onCatalogChange() {
          loadCatalogItems();
        },
        onMarketChange() {},
        unmount() {
          unmounted = true;
          catalogSeq += 1;
          catalogNoteEl = null;
          resultsEl = null;
        },
      };
    },
  });
})();
