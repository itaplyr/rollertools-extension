/*
 * Rollertools feature: room — interactive room planner tab + popup.
 *
 * A visual, clickable room (like the in-game room editor): rack tiles in a
 * room grid, click a rack to edit it, click "+ Add miner" or an inventory
 * miner card to place miners, drag inventory cards onto racks, remove miners,
 * adjust rack preset/bonus/capacity, and watch power/bonus stats update live.
 * Plan persists in storage.local["roomPlanner"]; pure logic lives in logic.js.
 */
(function () {
  "use strict";
  const registry = globalThis.RollertoolsTabs;
  if (!registry || typeof registry.registerTab !== "function") return;
  const ui = globalThis.RollertoolsUI;
  const logic = globalThis.RollertoolsFeatureLogic && globalThis.RollertoolsFeatureLogic.room;
  if (!ui || !logic) return;

  const STORAGE_KEY = "roomPlanner";
  const INVENTORY_PAGE_LIMIT = 60;

  async function fetchCatalogViaApi(api) {
    if (!api || typeof api.api !== "function") return [];
    try {
      const res = await api.api("/api/v1/catalog", { timeoutMs: 30000 });
      if (!res || !res.ok || !res.data) return [];
      const root =
        res.data.catalog && typeof res.data.catalog === "object" && !Array.isArray(res.data.catalog)
          ? res.data.catalog
          : res.data;
      if (Array.isArray(root.items)) return root.items;
      if (Array.isArray(res.data.items)) return res.data.items;
    } catch (_error) {
      /* ignore */
    }
    return [];
  }

  registry.registerTab({
    id: "room",
    label: "Room",
    order: 60,
    create(panel, ctx) {
      const h = ctx.h || ui.h;
      const core = ctx.core || globalThis.RollertoolsCore || {};
      const storage = ctx.api || globalThis.RollertoolsApi || {};

      let plan = logic.defaultPlan();
      let lastSavedJson = logic.serializePlan(plan);
      let unmounted = false;
      let catalogMiners = [];
      let inventoryQuery = "";
      let catalogLoading = false;
      let catalogLoaded = false;
      let saveTimer = null;
      let statusTimer = null;
      let catalogUnsub = null;
      let statusInfo = { text: "", kind: "" };

      let statsEl = null;
      let racksEl = null;
      let editorEl = null;
      let inventoryEl = null;
      let searchInput = null;
      let statusEl = null;
      let catalogCountEl = null;
      let budgetInput = null;

      /* ------------------------------ format ----------------------------- */

      function formatPowerPh(value) {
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
        if (!Number.isFinite(n)) return "—";
        if (typeof core.formatRatio === "function") return core.formatRatio(n, "ph");
        return `${Number(n.toPrecision(5))} RLT/PH`;
      }

      function imageBasename(url) {
        if (!url) return "";
        if (core && typeof core.imageBasename === "function") return core.imageBasename(url);
        return String(url).split("?")[0].split("/").pop() || "";
      }

      function setStatusMessage(text, kind = "") {
        statusInfo = { text: text || "", kind: kind || "" };
        if (!statusEl) return;
        statusEl.textContent = statusInfo.text;
        statusEl.className = `rt-inline-status${statusInfo.kind ? ` is-${statusInfo.kind}` : ""}`;
        if (statusTimer) {
          clearTimeout(statusTimer);
          statusTimer = null;
        }
        if (statusInfo.text && statusInfo.kind !== "error") {
          statusTimer = setTimeout(() => {
            statusTimer = null;
            if (!unmounted && statusEl && statusEl.textContent === statusInfo.text) {
              statusInfo = { text: "", kind: "" };
              statusEl.textContent = "";
              statusEl.className = "rt-inline-status";
            }
          }, 4500);
        }
      }

      /* ------------------------------ storage ---------------------------- */

      function saveSoon(delay = 220) {
        if (unmounted) return;
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          saveTimer = null;
          saveNow();
        }, delay);
      }

      function saveNow() {
        if (unmounted) return;
        plan = logic.normalizePlan(plan);
        lastSavedJson = logic.serializePlan(plan);
        if (typeof storage.storageSet !== "function") return;
        try {
          Promise.resolve(
            storage.storageSet({
              [STORAGE_KEY]: JSON.parse(JSON.stringify(plan)),
            })
          ).catch((error) => {
            if (!unmounted) setStatusMessage(`Could not save room plan: ${(error && error.message) || error}`, "error");
          });
        } catch (error) {
          setStatusMessage(`Could not save room plan: ${(error && error.message) || error}`, "error");
        }
      }

      async function loadStoredPlan() {
        if (typeof storage.storageGet !== "function") return;
        try {
          const stored = await storage.storageGet(STORAGE_KEY);
          if (unmounted) return;
          const raw = stored && stored[STORAGE_KEY];
          if (raw !== null && raw !== undefined) {
            const incoming = logic.normalizePlan(raw);
            const json = logic.serializePlan(incoming);
            if (json !== lastSavedJson) {
              plan = incoming;
              lastSavedJson = json;
              renderAll();
            }
          }
        } catch (_error) {
          /* keep in-memory default */
        }
      }

      function handleStorageChange(changes) {
        if (unmounted || !changes || !Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) return;
        const raw = changes[STORAGE_KEY] ? changes[STORAGE_KEY].newValue : null;
        const incoming = logic.normalizePlan(raw);
        const json = logic.serializePlan(incoming);
        if (json === lastSavedJson) return;
        plan = incoming;
        lastSavedJson = json;
        renderAll();
      }

      /* ------------------------------ catalog ---------------------------- */

      async function loadCatalogMiners({ force = false } = {}) {
        if (!force && catalogMiners.length) {
          renderInventoryList();
          updateCatalogCount();
          return;
        }
        catalogLoading = true;
        updateCatalogCount();
        let items = [];
        const cat = ctx.catalog || globalThis.RollertoolsCatalog;
        try {
          if (cat && typeof cat.listItems === "function") {
            items = cat.listItems("miner") || [];
          }
        } catch (_error) {
          items = [];
        }
        if (!items.length && cat && typeof cat.load === "function") {
          try {
            await cat.load();
          } catch (_error) {
            /* ignore */
          }
          try {
            if (typeof cat.listItems === "function") items = cat.listItems("miner") || [];
          } catch (_error) {
            items = [];
          }
        }
        if (!items.length) {
          const fetched = await fetchCatalogViaApi(storage);
          if (Array.isArray(fetched) && fetched.length) {
            items = fetched.filter((item) => item && item.itemType === "miner");
          }
        }
        if (unmounted) return;
        catalogMiners = logic.catalogMinerItems(items);
        catalogLoading = false;
        catalogLoaded = true;
        renderInventoryList();
        updateCatalogCount();
      }

      function updateCatalogCount() {
        if (!catalogCountEl) return;
        if (catalogLoading) catalogCountEl.textContent = "Loading miner inventory…";
        else if (!catalogMiners.length) catalogCountEl.textContent = "No miners in catalog yet";
        else catalogCountEl.textContent = `${catalogMiners.length} miner card${catalogMiners.length === 1 ? "" : "s"} available — click one to add to the selected rack`;
      }

      /* ------------------------------ actions ---------------------------- */

      function applyPlanResult(result, successMessage) {
        if (!result || !result.ok) {
          setStatusMessage((result && result.error) || "Action failed", "error");
          return false;
        }
        plan = logic.normalizePlan(result.plan);
        lastSavedJson = logic.serializePlan(plan);
        saveSoon();
        if (successMessage) setStatusMessage(successMessage, "ok");
        renderAll();
        return true;
      }

      function selectRack(rackId) {
        const result = logic.setSelectedRack(plan, rackId);
        if (!result.ok) return;
        plan = logic.normalizePlan(result.plan);
        saveSoon();
        renderRacks();
        renderEditor();
        renderInventoryList();
      }

      function addMinerToRack(rackId, item) {
        const rack = logic.findRack(plan, rackId);
        if (!rack) {
          setStatusMessage("Rack not found", "error");
          return;
        }
        const miner = logic.itemToMiner(item);
        if (!miner) {
          setStatusMessage("That catalog item cannot be placed as a miner", "error");
          return;
        }
        const result = logic.addMiner(plan, rackId, miner);
        if (!result.ok) {
          setStatusMessage(result.error || "Could not add miner", "error");
          return;
        }
        const rackAfter = logic.findRack(result.plan, rackId);
        applyPlanResult(result, `${miner.name} added to ${rackAfter ? rackAfter.name : "rack"}`);
      }

      function removeMinerFromRack(rackId, minerUid) {
        const result = logic.removeMiner(plan, rackId, minerUid);
        applyPlanResult(result, "Miner removed");
      }

      function addEmptyRack() {
        const result = logic.addRack(plan);
        applyPlanResult(result, "Rack added — select it and add miners");
      }

      function duplicateSelectedRack() {
        const rackId = plan.selectedRackId;
        const result = logic.duplicateRack(plan, rackId);
        applyPlanResult(result, "Rack duplicated");
      }

      function removeSelectedRack() {
        const rackId = plan.selectedRackId;
        const result = logic.removeRack(plan, rackId);
        applyPlanResult(result, "Rack removed");
      }

      function clearSelectedRack() {
        const rackId = plan.selectedRackId;
        const result = logic.clearRack(plan, rackId);
        applyPlanResult(result, "Rack cleared");
      }

      function updateRackField(patch) {
        const rackId = plan.selectedRackId;
        const result = logic.updateRack(plan, rackId, patch);
        if (!result || !result.ok) {
          setStatusMessage((result && result.error) || "Could not update rack", "error");
          return false;
        }
        plan = logic.normalizePlan(result.plan);
        saveSoon();
        renderAll();
        return true;
      }

      function focusInventorySearch() {
        if (searchInput) {
          searchInput.focus();
          searchInput.select?.();
        }
        const section = inventoryEl?.closest(".rt-room-int__inventory");
        if (section && typeof section.scrollIntoView === "function") {
          try {
            section.scrollIntoView({ block: "nearest", behavior: "smooth" });
          } catch (_error) {
            /* ignore */
          }
        }
        setStatusMessage("Choose a miner from the inventory below (or drag one onto a rack).", "info");
      }

      /* ------------------------------ rendering -------------------------- */

      function buildStatCard(label) {
        const card = h("div", { class: "rt-room-int__stat" });
        const labelEl = h("span", { class: "rt-room-int__stat-label", text: label });
        const valueEl = h("strong", { class: "rt-room-int__stat-value", text: "—" });
        const noteEl = h("span", { class: "rt-room-int__stat-note", text: "" });
        card.append(labelEl, valueEl, noteEl);
        return { card, valueEl, noteEl };
      }

      function renderStats() {
        if (!statsEl) return;
        const stats = logic.computeRoomStats(plan);
        const cards = [];
        const addCard = (label, value, note) => {
          const ref = buildStatCard(label);
          ref.valueEl.textContent = value;
          ref.noteEl.textContent = note;
          cards.push(ref.card);
        };
        addCard("Effective power", formatPowerPh(stats.effectivePowerPh), `${stats.minerCount} miner${stats.minerCount === 1 ? "" : "s"} across ${stats.rackCount} rack${stats.rackCount === 1 ? "" : "s"}`);
        addCard("Raw power", formatPowerPh(stats.rawPowerPh), `miner bonus sum ${formatPercent(stats.minerBonusSumPercent)}`);
        addCard("Cells used", `${stats.cellsUsed} / ${stats.capacity}`, stats.overCapacity ? "Over capacity" : `${stats.cellsFree} free`);
        addCard("Racks / bonus", String(stats.rackCount), `avg rack bonus ${formatPercent(stats.averageRackBonusPercent)}`);
        if (stats.rltPerPh !== null) addCard("RLT/PH estimate", formatRltPerPh(stats.rltPerPh), "budget ÷ effective power");
        else addCard("RLT/PH estimate", "—", "enter an optional RLT budget below");
        statsEl.replaceChildren(...cards);
      }

      function rackTile(rack) {
        const stats = logic.computeRackStats(rack);
        const selected = rack.id === plan.selectedRackId;
        const tile = h("button", {
          type: "button",
          class: `rt-room-tile${selected ? " is-selected" : ""}${stats.overCapacity ? " is-over" : ""}`,
          "data-rack-id": rack.id,
          "aria-pressed": selected ? "true" : "false",
        });
        const head = h("div", { class: "rt-room-tile__head" });
        if (stats.rackBonusPercent > 0) {
          head.append(h("span", { class: "rt-room-tile__bonus", text: `+${formatPercent(stats.rackBonusPercent)}` }));
        }
        const title = h("span", { class: "rt-room-tile__name", text: rack.name });
        const power = h("span", { class: "rt-room-tile__power", text: formatPowerPh(stats.effectivePowerPh) });
        head.append(title, power);
        const sub = h("span", {
          class: "rt-room-tile__meta",
          text: `${stats.minerCount} miner${stats.minerCount === 1 ? "" : "s"} · ${stats.cellsUsed}/${stats.capacity} cells`,
        });
        const preview = h("span", { class: "rt-room-tile__preview" });
        for (const miner of rack.miners.slice(0, 6)) {
          if (miner.imageUrl) {
            const img = h("img", { src: miner.imageUrl, alt: miner.name || "miner", loading: "lazy" });
            img.addEventListener("error", () => img.remove(), { once: true });
            preview.appendChild(img);
          }
        }
        if (!rack.miners.length) preview.append(h("span", { class: "rt-room-tile__empty", text: "Empty rack" }));
        tile.append(head, sub, preview);
        tile.addEventListener("click", () => selectRack(rack.id));
        tile.addEventListener("dragover", (event) => {
          event.preventDefault();
          tile.classList.add("is-drag-target");
        });
        tile.addEventListener("dragleave", () => tile.classList.remove("is-drag-target"));
        tile.addEventListener("drop", (event) => {
          event.preventDefault();
          tile.classList.remove("is-drag-target");
          let item = null;
          try {
            const text = event.dataTransfer.getData("application/x-rollertools-miner") || event.dataTransfer.getData("text/plain");
            if (text) item = JSON.parse(text);
          } catch (_error) {
            item = null;
          }
          if (!item) return;
          const source = catalogMiners.find((m) => String(m.itemId) === String(item.itemId));
          selectRack(rack.id);
          addMinerToRack(rack.id, source || item);
        });
        return tile;
      }

      function renderRacks() {
        if (!racksEl) return;
        const tiles = [];
        for (const rack of plan.racks) tiles.push(rackTile(rack));
        const addTile = h("button", {
          type: "button",
          class: "rt-room-tile rt-room-tile--add",
          title: "Add another rack",
        });
        addTile.append(h("span", { class: "rt-room-tile__plus", text: "+" }), h("span", { text: "Add rack" }));
        addTile.addEventListener("click", addEmptyRack);
        tiles.push(addTile);
        racksEl.replaceChildren(...tiles);
      }

      function renderEditor() {
        if (!editorEl) return;
        const rack = logic.findRack(plan, plan.selectedRackId) || plan.racks[0];
        if (!rack) {
          editorEl.replaceChildren(h("p", { class: "rt-note", text: "No rack selected." }));
          return;
        }
        const stats = logic.computeRackStats(rack);
        const nodes = [];

        const head = h("div", { class: "rt-room-editor__head" });
        const titleWrap = h("div", { class: "rt-room-editor__title" });
        titleWrap.append(
          h("span", { class: "rt-room-editor__eyebrow", text: "Edit" }),
          h("h3", { text: rack.name })
        );
        const actions = h("div", { class: "rt-room-editor__actions" });
        const dupBtn = h("button", { type: "button", class: "rt-btn rt-btn--ghost rt-room-editor__small", text: "Duplicate", title: "Duplicate this rack" });
        dupBtn.addEventListener("click", duplicateSelectedRack);
        const clearBtn = h("button", { type: "button", class: "rt-btn rt-btn--ghost rt-room-editor__small", text: "Clear", title: "Remove all miners from this rack" });
        clearBtn.addEventListener("click", clearSelectedRack);
        const removeBtn = h("button", { type: "button", class: "rt-btn rt-btn--ghost rt-room-editor__small rt-room-editor__danger", text: "Remove rack" });
        removeBtn.disabled = plan.racks.length <= 1;
        removeBtn.addEventListener("click", removeSelectedRack);
        actions.append(dupBtn, clearBtn, removeBtn);
        head.append(titleWrap, actions);
        nodes.push(head);

        // Rack settings box
        const settings = h("div", { class: "rt-room-editor__settings" });
        const nameField = h("label", { class: "rt-room-int__field" },
          h("span", { text: "Rack name" }),
          h("input", {
            type: "text",
            value: rack.name,
            maxlength: "32",
            onchange: (event) => {
              const ok = updateRackField({ name: event.target.value });
              if (!ok && editorEl) renderEditor();
            },
          })
        );
        const presetSelect = h("select", { "aria-label": "Rack preset" });
        for (const preset of logic.RACK_PRESETS) {
          const opt = h("option", { value: preset.id, text: preset.label });
          if (preset.id === rack.presetId) opt.selected = true;
          presetSelect.appendChild(opt);
        }
        presetSelect.addEventListener("change", () => {
          updateRackField({ presetId: presetSelect.value });
        });
        const bonusInput = h("input", {
          type: "number",
          min: "0",
          step: "0.1",
          value: String(Number(rack.bonusPercent) || 0),
          onchange: (event) => updateRackField({ bonusPercent: event.target.value }),
        });
        const capInput = h("input", {
          type: "number",
          min: String(logic.MIN_RACK_CAPACITY),
          max: String(logic.MAX_RACK_CAPACITY),
          step: "1",
          value: String(rack.capacity),
          onchange: (event) => updateRackField({ capacity: event.target.value }),
        });
        settings.append(
          nameField,
          h("label", { class: "rt-room-int__field" }, h("span", { text: "Preset" }), presetSelect),
          h("label", { class: "rt-room-int__field rt-room-int__field--short" }, h("span", { text: "Bonus %" }), bonusInput),
          h("label", { class: "rt-room-int__field rt-room-int__field--short" }, h("span", { text: "Capacity" }), capInput)
        );
        nodes.push(settings);

        // Rack slots grid
        const slots = h("div", { class: "rt-room-slots" });
        for (const miner of rack.miners) {
          const slot = h("div", { class: `rt-room-slot rt-room-slot--miner${miner.width > 1 ? " is-wide" : ""}`, title: `${miner.name} — ${formatPowerPh(miner.powerPh)}, bonus ${formatPercent(miner.bonusPercent)}` });
          const img = miner.imageUrl ? h("img", { src: miner.imageUrl, alt: "", loading: "lazy" }) : null;
          if (img) img.addEventListener("error", () => img.remove(), { once: true });
          const name = h("span", { class: "rt-room-slot__name", text: miner.name || "Miner" });
          const meta = h("span", { class: "rt-room-slot__meta", text: `${formatPowerPh(miner.powerPh)} · ${formatPercent(miner.bonusPercent)}` });
          const remove = h("button", { type: "button", class: "rt-room-slot__remove", title: "Remove miner", "aria-label": `Remove ${miner.name}`, text: "×" });
          remove.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            removeMinerFromRack(rack.id, miner.uid);
          });
          if (img) slot.append(img);
          slot.append(name, meta, remove);
          slots.appendChild(slot);
        }
        let freeCells = stats.cellsFree;
        const emptyCount = Math.max(0, Math.min(freeCells, 12));
        for (let i = 0; i < emptyCount; i += 1) {
          const addSlot = h("button", { type: "button", class: "rt-room-slot rt-room-slot--empty" });
          addSlot.append(h("span", { class: "rt-room-slot__plus", text: "+" }), h("span", { text: "Add miner" }));
          addSlot.addEventListener("click", () => {
            selectRack(rack.id);
            focusInventorySearch();
          });
          slots.appendChild(addSlot);
        }
        nodes.push(slots);

        const statsLine = h("p", {
          class: "rt-room-editor__stats",
          text: `${stats.minerCount} miner${stats.minerCount === 1 ? "" : "s"} · ${stats.cellsUsed}/${stats.capacity} cells · Raw ${formatPowerPh(stats.rawPowerPh)} · Effective ${formatPowerPh(stats.effectivePowerPh)} · Rack bonus ${formatPercent(stats.rackBonusPercent)}`,
        });
        nodes.push(statsLine);
        if (stats.overCapacity) {
          nodes.push(h("p", { class: "rt-inline-status is-error", text: "This rack is over capacity — remove miners or raise the capacity." }));
        }
        editorEl.replaceChildren(...nodes);
      }

      function minerCard(item) {
        const card = h("button", {
          type: "button",
          class: "rt-room-miner-card",
          draggable: "true",
          title: `Add ${item.name || "miner"} to ${logic.findRack(plan, plan.selectedRackId)?.name || "selected rack"}`,
        });
        const imgWrap = h("span", { class: "rt-room-miner-card__img" });
        if (item.imageUrl) {
          const img = h("img", { src: item.imageUrl, alt: item.name || "miner", loading: "lazy" });
          img.addEventListener("error", () => img.remove(), { once: true });
          imgWrap.appendChild(img);
        }
        const info = h("span", { class: "rt-room-miner-card__info" });
        const name = h("strong", { class: "rt-room-miner-card__name", text: item.name || item.itemId || "Miner" });
        const rarity = item.rarity || logic.RARITY_NAMES?.[Number(item.level)] || `Level ${item.level ?? 0}`;
        const meta = h("span", { class: "rt-room-miner-card__meta", text: `${rarity} · ${formatPowerPh(item.powerPh)}${item.bonusPercent ? ` · ${formatPercent(item.bonusPercent)}` : ""} · ${item.width > 1 ? "2 cells" : "1 cell"}` });
        info.append(name, meta);
        const add = h("span", { class: "rt-room-miner-card__add", text: "+" });
        card.append(imgWrap, info, add);
        card.addEventListener("click", () => addMinerToRack(plan.selectedRackId, item));
        card.addEventListener("dragstart", (event) => {
          try {
            event.dataTransfer.effectAllowed = "copy";
            const payload = JSON.stringify({
              itemType: "miner",
              itemId: item.itemId,
              name: item.name,
              power: item.power,
              powerPh: item.powerPh,
              bonusPercent: item.bonusPercent,
              width: item.width,
              level: item.level,
              rarity: item.rarity,
              rarityColor: item.rarityColor,
              imageUrl: item.imageUrl,
            });
            event.dataTransfer.setData("application/x-rollertools-miner", payload);
            event.dataTransfer.setData("text/plain", payload);
          } catch (_error) {
            /* ignore */
          }
        });
        return card;
      }

      function renderInventoryList() {
        if (!inventoryEl) return;
        if (catalogLoading) {
          inventoryEl.replaceChildren(h("p", { class: "rt-note", text: "Loading miner cards from the cached catalog…" }));
          return;
        }
        const matches = logic.filterMiners(catalogMiners, inventoryQuery, INVENTORY_PAGE_LIMIT);
        if (!matches.length) {
          inventoryEl.replaceChildren(
            h("p", {
              class: "rt-note",
              text: catalogMiners.length
                ? "No miners match that search."
                : "No miner cards loaded yet — try refreshing or check the API base in Settings & data.",
            })
          );
          return;
        }
        inventoryEl.replaceChildren(...matches.map(minerCard));
      }

      function renderAll() {
        if (unmounted) return;
        plan = logic.normalizePlan(plan);
        renderStats();
        renderRacks();
        renderEditor();
        renderInventoryList();
        updateCatalogCount();
      }

      /* ------------------------------ skeleton --------------------------- */

      const rootWrap = h("div", { class: "rt-room-int" });
      const top = h("div", { class: "rt-room-int__top" });
      const titleWrap = h("div", { class: "rt-room-int__title" });
      titleWrap.append(
        h("h2", { text: "My room" }),
        h("p", {
          class: "rt-note",
          text: "Interactive room planner — click a rack to edit it, click or drag miner cards from the inventory to place them. Stats are editable estimates (power × miner bonus × rack bonus).",
        })
      );
      const topActions = h("div", { class: "rt-room-int__top-actions" });
      const resetBtn = h("button", { type: "button", class: "rt-btn rt-btn--ghost", text: "Reset plan" });
      resetBtn.addEventListener("click", () => {
        plan = logic.defaultPlan();
        lastSavedJson = logic.serializePlan(plan);
        saveNow();
        setStatusMessage("Room plan reset.", "ok");
        renderAll();
      });
      const addRackBtn = h("button", { type: "button", class: "rt-btn rt-btn--cyan", text: "+ Add rack" });
      addRackBtn.addEventListener("click", addEmptyRack);
      topActions.append(resetBtn, addRackBtn);
      top.append(titleWrap, topActions);

      const statsWrap = h("div", { class: "rt-room-int__stats-wrap" });
      statsEl = h("div", { class: "rt-room-int__stats" });
      const budgetWrap = h("label", { class: "rt-room-int__budget" });
      budgetWrap.append(h("span", { text: "Optional RLT budget" }));
      budgetInput = h("input", {
        type: "number",
        min: "0",
        step: "0.01",
        placeholder: "e.g. 25",
        value: plan.budgetRlt !== null && plan.budgetRlt !== undefined ? String(plan.budgetRlt) : "",
      });
      budgetInput.addEventListener("input", () => {
        const result = logic.setBudget(plan, budgetInput.value);
        if (result && result.ok) {
          plan = result.plan;
          saveSoon();
          renderStats();
        }
      });
      budgetWrap.appendChild(budgetInput);
      statsWrap.append(statsEl, budgetWrap);

      const body = h("div", { class: "rt-room-int__body" });
      const roomPane = h("section", { class: "rt-room-int__room" });
      const roomHead = h("div", { class: "rt-room-int__room-head" });
      roomHead.append(h("span", { class: "rt-room-int__rooms-label", text: "Rooms" }));
      racksEl = h("div", { class: "rt-room-grid" });
      roomPane.append(roomHead, racksEl);
      const editorPane = h("aside", { class: "rt-room-int__editor" });
      editorEl = h("div", { class: "rt-room-editor" });
      editorPane.appendChild(editorEl);
      body.append(roomPane, editorPane);

      const inventorySection = h("section", { class: "rt-room-int__inventory" });
      const invHead = h("div", { class: "rt-room-int__inventory-head" });
      const invTitle = h("div", { class: "rt-room-int__inventory-title" });
      invTitle.append(h("h3", { text: "My inventory" }));
      catalogCountEl = h("span", { class: "rt-room-int__inventory-count", text: "Loading miner inventory…" });
      const searchWrap = h("label", { class: "rt-room-int__search" });
      searchWrap.append(h("span", { text: "Search" }));
      searchInput = h("input", {
        type: "search",
        placeholder: "Search miner name, rarity, level…",
        autocomplete: "off",
        spellcheck: "false",
      });
      searchInput.addEventListener("input", () => {
        inventoryQuery = searchInput.value || "";
        renderInventoryList();
      });
      searchWrap.appendChild(searchInput);
      invHead.append(invTitle, searchWrap);
      inventorySection.append(invHead, catalogCountEl);
      inventoryEl = h("div", { class: "rt-room-inventory-list" });
      inventorySection.appendChild(inventoryEl);

      statusEl = h("p", { class: "rt-inline-status", "aria-live": "polite" });
      rootWrap.append(top, statsWrap, body, inventorySection, statusEl);
      panel.replaceChildren(rootWrap);

      /* ------------------------------ startup ---------------------------- */

      renderAll();
      loadStoredPlan();
      loadCatalogMiners();
      if (ctx.catalog && typeof ctx.catalog.subscribe === "function") {
        try {
          catalogUnsub = ctx.catalog.subscribe(() => {
            if (!unmounted) loadCatalogMiners({ force: true });
          });
        } catch (_error) {
          catalogUnsub = null;
        }
      }
      if (statusInfo.text && statusEl) statusEl.textContent = statusInfo.text;

      return {
        onActivate() {},
        onDeactivate() {},
        onStorageChange: handleStorageChange,
        onCatalogChange() {
          if (!unmounted) loadCatalogMiners({ force: true });
        },
        onMarketChange() {},
        unmount() {
          unmounted = true;
          if (saveTimer) clearTimeout(saveTimer);
          if (statusTimer) clearTimeout(statusTimer);
          if (typeof catalogUnsub === "function") {
            try {
              catalogUnsub();
            } catch (_error) {
              /* ignore */
            }
          }
          catalogUnsub = null;
        },
      };
    },
  });
})();
